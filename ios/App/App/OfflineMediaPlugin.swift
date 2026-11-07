import AVFoundation
import Capacitor
import Foundation
import Network

/// On-device storage for offline listening: downloaded tracks (a background
/// URLSession, so albums keep downloading while the app is suspended) and a
/// cover-art cache the web view reads through Capacitor's file URLs.
///
/// Layout:
///   Application Support/CirrusOffline/tracks   downloaded audio (kept until removed)
///   Application Support/CirrusOffline/covers   art for downloaded music (kept)
///   Caches/CirrusCovers                        browsing art (iOS may purge)
final class OfflineDownloadManager: NSObject, URLSessionDownloadDelegate {
    static let shared = OfflineDownloadManager()
    static let sessionIdentifier = "io.github.errnoresponse.cirrus.offline"

    /// Handed over by the AppDelegate when iOS wakes us for finished downloads
    var backgroundCompletionHandler: (() -> Void)?
    /// Event sink while the web view is alive
    weak var plugin: OfflineMediaPlugin?

    /// Delegate callbacks arrive on the session's serial queue, so these need no lock
    private var lastProgressAt: [Int: CFAbsoluteTime] = [:]
    private var finished: [Int: Result<Int64, DownloadFailure>] = [:]

    struct DownloadFailure: Error {
        let message: String
    }

    lazy var session: URLSession = {
        let config = URLSessionConfiguration.background(withIdentifier: Self.sessionIdentifier)
        config.sessionSendsLaunchEvents = true
        config.isDiscretionary = false
        config.httpMaximumConnectionsPerHost = 3
        config.allowsCellularAccess = true
        return URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }()

    // MARK: Directories

    static let rootDir: URL = {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return base.appendingPathComponent("CirrusOffline", isDirectory: true)
    }()
    static let tracksDir = rootDir.appendingPathComponent("tracks", isDirectory: true)
    /// Song metadata mirror — survives WKWebView IndexedDB wipes that lose the JS catalogue
    static let tracksMetaFile = rootDir.appendingPathComponent("tracks-meta.json", isDirectory: false)
    static let pinnedCoversDir = rootDir.appendingPathComponent("covers", isDirectory: true)
    static let coversDir: URL = {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        return base.appendingPathComponent("CirrusCovers", isDirectory: true)
    }()

    static func ensureDirectories() {
        let fm = FileManager.default
        for dir in [tracksDir, pinnedCoversDir, coversDir] {
            try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        }
        // Re-downloadable content — keep it out of iCloud backups
        var root = rootDir
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? root.setResourceValues(values)
    }

    /// Only plain file names are accepted from JS — never paths
    static func safeName(_ name: String) -> String? {
        guard !name.isEmpty, !name.contains("/"), !name.contains(".."), name.count < 200 else { return nil }
        return name
    }

    // MARK: Queueing

    struct Item {
        let id: String
        let file: String
        let url: URL
        let headers: [String: String]
        /// false = hold the transfer until a non-expensive network (Wi-Fi); iOS resumes it by itself
        let allowExpensive: Bool
    }

    /// Queue items, replacing any transfer already running for the same id
    func enqueue(_ items: [Item], completion: @escaping () -> Void) {
        let ids = Set(items.map(\.id))
        session.getAllTasks { [self] tasks in
            for task in tasks {
                if let info = Self.parse(task.taskDescription), ids.contains(info.id) {
                    task.cancel()
                }
            }
            for item in items {
                var request = URLRequest(url: item.url)
                for (key, value) in item.headers {
                    request.setValue(value, forHTTPHeaderField: key)
                }
                request.allowsExpensiveNetworkAccess = item.allowExpensive
                let task = session.downloadTask(with: request)
                task.taskDescription = "\(item.id)\n\(item.file)"
                task.resume()
            }
            completion()
        }
    }

    func cancel(ids: Set<String>, completion: @escaping () -> Void) {
        session.getAllTasks { tasks in
            for task in tasks {
                if let info = Self.parse(task.taskDescription), ids.contains(info.id) {
                    task.cancel()
                }
            }
            completion()
        }
    }

    func activeIds(completion: @escaping ([String]) -> Void) {
        session.getAllTasks { tasks in
            let ids = tasks
                .filter { $0.state == .running || $0.state == .suspended }
                .compactMap { Self.parse($0.taskDescription)?.id }
            completion(ids)
        }
    }

    private static func parse(_ description: String?) -> (id: String, file: String)? {
        guard let parts = description?.split(separator: "\n", maxSplits: 1), parts.count == 2 else { return nil }
        return (String(parts[0]), String(parts[1]))
    }

    private func emit(_ event: String, _ data: [String: Any]) {
        DispatchQueue.main.async { [weak self] in
            self?.plugin?.notifyListeners(event, data: data)
        }
    }

    // MARK: URLSessionDownloadDelegate

    func urlSession(
        _ session: URLSession,
        downloadTask: URLSessionDownloadTask,
        didWriteData bytesWritten: Int64,
        totalBytesWritten: Int64,
        totalBytesExpectedToWrite: Int64
    ) {
        guard let info = Self.parse(downloadTask.taskDescription) else { return }
        let now = CFAbsoluteTimeGetCurrent()
        let key = downloadTask.taskIdentifier
        if let last = lastProgressAt[key], now - last < 0.5 { return }
        lastProgressAt[key] = now
        emit("downloadProgress", [
            "id": info.id,
            "written": totalBytesWritten,
            "total": max(totalBytesExpectedToWrite, 0),
        ])
    }

    func urlSession(
        _ session: URLSession,
        downloadTask: URLSessionDownloadTask,
        didFinishDownloadingTo location: URL
    ) {
        let key = downloadTask.taskIdentifier
        // The temp file is deleted when this returns, so move it now
        guard let info = Self.parse(downloadTask.taskDescription),
              let file = Self.safeName(info.file) else {
            finished[key] = .failure(DownloadFailure(message: "bad task"))
            return
        }
        let http = downloadTask.response as? HTTPURLResponse
        let status = http?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            finished[key] = .failure(DownloadFailure(message: "HTTP \(status)"))
            return
        }
        // Subsonic reports errors as a 200 with a JSON/XML body
        let mime = (http?.mimeType ?? "").lowercased()
        if mime.contains("json") || mime.contains("xml") || mime.contains("html") {
            finished[key] = .failure(DownloadFailure(message: "server returned \(mime) instead of audio"))
            return
        }
        let fm = FileManager.default
        Self.ensureDirectories()
        let dest = Self.tracksDir.appendingPathComponent(file)
        do {
            let size = (try fm.attributesOfItem(atPath: location.path)[.size] as? NSNumber)?.int64Value ?? 0
            guard size > 4096 else {
                finished[key] = .failure(DownloadFailure(message: "file too small (\(size) bytes)"))
                return
            }
            if fm.fileExists(atPath: dest.path) {
                try fm.removeItem(at: dest)
            }
            try fm.moveItem(at: location, to: dest)
            finished[key] = .success(size)
        } catch {
            finished[key] = .failure(DownloadFailure(message: error.localizedDescription))
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let key = task.taskIdentifier
        lastProgressAt[key] = nil
        let outcome = finished.removeValue(forKey: key)
        guard let info = Self.parse(task.taskDescription) else { return }

        if let error {
            let cancelled = (error as NSError).code == NSURLErrorCancelled
            emit("downloadFailed", [
                "id": info.id,
                "error": cancelled ? "cancelled" : error.localizedDescription,
                "cancelled": cancelled,
            ])
            return
        }
        switch outcome {
        case .success(let size):
            emit("downloadComplete", ["id": info.id, "file": info.file, "size": size])
        case .failure(let failure):
            emit("downloadFailed", ["id": info.id, "error": failure.message, "cancelled": false])
        case .none:
            emit("downloadFailed", ["id": info.id, "error": "no data", "cancelled": false])
        }
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        DispatchQueue.main.async { [weak self] in
            self?.backgroundCompletionHandler?()
            self?.backgroundCompletionHandler = nil
        }
    }
}

@objc(OfflineMediaPlugin)
public class OfflineMediaPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "OfflineMediaPlugin"
    public let jsName = "OfflineMedia"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getInfo", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listTracks", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "download", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancel", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "activeDownloads", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "removeTracks", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "removeAllTracks", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "transcodeTrack", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveTracksMeta", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "loadTracksMeta", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cacheCover", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listCovers", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "removePinnedCovers", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearCoverCache", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "trimCoverCache", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "usage", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "networkStatus", returnType: CAPPluginReturnPromise),
    ]

    private let pathMonitor = NWPathMonitor()

    private typealias Manager = OfflineDownloadManager
    private let io = DispatchQueue(label: "cirrus.offline.io", qos: .utility)
    private lazy var coverSession: URLSession = {
        let config = URLSessionConfiguration.default
        config.httpMaximumConnectionsPerHost = 4
        config.timeoutIntervalForRequest = 20
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.urlCache = nil
        return URLSession(configuration: config)
    }()

    override public func load() {
        Manager.ensureDirectories()
        Manager.shared.plugin = self
        // Reconnect to downloads still running from a previous launch
        _ = Manager.shared.session
        pathMonitor.pathUpdateHandler = { [weak self] path in
            guard let self else { return }
            let info = self.pathInfo(path)
            DispatchQueue.main.async { self.notifyListeners("networkChange", data: info) }
        }
        pathMonitor.start(queue: io)
    }

    @objc func getInfo(_ call: CAPPluginCall) {
        call.resolve([
            "tracksDir": Manager.tracksDir.path,
            "pinnedCoversDir": Manager.pinnedCoversDir.path,
            "coversDir": Manager.coversDir.path,
        ])
    }

    @objc func listTracks(_ call: CAPPluginCall) {
        io.async {
            // Audio only — ignore stray sidecars / temp files in the tracks folder
            let audioExts: Set<String> = ["mp3", "m4a", "aac", "flac", "ogg", "opus", "wav", "aiff", "aif", "alac"]
            let files = Self.listFiles(in: Manager.tracksDir)
                .filter { audioExts.contains(($0.name as NSString).pathExtension.lowercased()) }
                .map { ["file": $0.name, "size": $0.size] }
            call.resolve(["files": files])
        }
    }

    @objc func saveTracksMeta(_ call: CAPPluginCall) {
        guard let json = call.getString("json") else {
            call.reject("json required")
            return
        }
        io.async {
            Manager.ensureDirectories()
            do {
                try Data(json.utf8).write(to: Manager.tracksMetaFile, options: .atomic)
                call.resolve()
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func loadTracksMeta(_ call: CAPPluginCall) {
        io.async {
            guard let data = try? Data(contentsOf: Manager.tracksMetaFile),
                  let json = String(data: data, encoding: .utf8) else {
                call.resolve(["json": NSNull()])
                return
            }
            call.resolve(["json": json])
        }
    }

    @objc func download(_ call: CAPPluginCall) {
        guard let items = call.getArray("items") as? [[String: Any]] else {
            call.reject("items required")
            return
        }
        Manager.ensureDirectories()
        let parsed: [Manager.Item] = items.compactMap { item in
            guard let id = item["id"] as? String,
                  let file = (item["file"] as? String).flatMap(Manager.safeName),
                  let urlString = item["url"] as? String,
                  let url = URL(string: urlString) else { return nil }
            let headers = (item["headers"] as? [String: Any] ?? [:]).compactMapValues { $0 as? String }
            let wifiOnly = item["wifiOnly"] as? Bool ?? false
            return Manager.Item(id: id, file: file, url: url, headers: headers, allowExpensive: !wifiOnly)
        }
        Manager.shared.enqueue(parsed) { call.resolve(["queued": parsed.count]) }
    }

    @objc func networkStatus(_ call: CAPPluginCall) {
        call.resolve(pathInfo(pathMonitor.currentPath))
    }

    private func pathInfo(_ path: NWPath) -> [String: Any] {
        [
            "online": path.status == .satisfied,
            // Cellular and Personal Hotspot count as expensive
            "expensive": path.isExpensive,
            "constrained": path.isConstrained,
        ]
    }

    @objc func cancel(_ call: CAPPluginCall) {
        let ids = Set((call.getArray("ids") as? [String]) ?? [])
        Manager.shared.cancel(ids: ids) { call.resolve() }
    }

    @objc func activeDownloads(_ call: CAPPluginCall) {
        Manager.shared.activeIds { ids in call.resolve(["ids": ids]) }
    }

    @objc func removeTracks(_ call: CAPPluginCall) {
        let files = ((call.getArray("files") as? [String]) ?? []).compactMap(Manager.safeName)
        io.async {
            for file in files {
                try? FileManager.default.removeItem(at: Manager.tracksDir.appendingPathComponent(file))
            }
            call.resolve()
        }
    }

    @objc func removeAllTracks(_ call: CAPPluginCall) {
        Manager.shared.session.getAllTasks { tasks in
            tasks.forEach { $0.cancel() }
            self.io.async {
                let fm = FileManager.default
                try? fm.removeItem(at: Manager.tracksDir)
                try? fm.removeItem(at: Manager.pinnedCoversDir)
                try? fm.removeItem(at: Manager.tracksMetaFile)
                Manager.ensureDirectories()
                call.resolve()
            }
        }
    }

    /// Re-encode a cached track to AAC/M4A on device (iOS has no MP3 encoder).
    @objc func transcodeTrack(_ call: CAPPluginCall) {
        guard let file = call.getString("file").flatMap(Manager.safeName),
              let outFile = call.getString("outFile").flatMap(Manager.safeName) else {
            call.reject("file and outFile required")
            return
        }
        let bitrateKbps = max(96, min(320, call.getInt("bitrateKbps") ?? 320))
        let src = Manager.tracksDir.appendingPathComponent(file)
        let dest = Manager.tracksDir.appendingPathComponent(outFile)
        let fm = FileManager.default
        guard fm.fileExists(atPath: src.path) else {
            call.reject("source missing")
            return
        }

        Manager.ensureDirectories()
        if fm.fileExists(atPath: dest.path) {
            try? fm.removeItem(at: dest)
        }

        let asset = AVURLAsset(url: src)
        guard let session = AVAssetExportSession(asset: asset, presetName: AVAssetExportPresetAppleM4A) else {
            call.reject("export session unavailable")
            return
        }
        session.outputURL = dest
        session.outputFileType = .m4a
        // AppleM4A is the supported on-device path; bitrate is approximate (no MP3 encoder).
        _ = bitrateKbps

        session.exportAsynchronously {
            if session.status != .completed {
                try? fm.removeItem(at: dest)
                call.reject(session.error?.localizedDescription ?? "transcode failed")
                return
            }
            let size = (try? fm.attributesOfItem(atPath: dest.path)[.size] as? NSNumber)?.int64Value ?? 0
            guard size > 4096 else {
                try? fm.removeItem(at: dest)
                call.reject("transcoded file too small")
                return
            }
            call.resolve(["file": outFile, "size": size])
        }
    }

    @objc func cacheCover(_ call: CAPPluginCall) {
        guard let file = call.getString("file").flatMap(Manager.safeName),
              let urlString = call.getString("url"),
              let url = URL(string: urlString) else {
            call.reject("file and url required")
            return
        }
        let pinned = call.getBool("pinned") ?? false
        let dir = pinned ? Manager.pinnedCoversDir : Manager.coversDir
        let dest = dir.appendingPathComponent(file)
        let fm = FileManager.default

        if fm.fileExists(atPath: dest.path) {
            call.resolve(["path": dest.path])
            return
        }
        // Promote an already-cached browsing cover instead of refetching
        let cached = Manager.coversDir.appendingPathComponent(file)
        if pinned, fm.fileExists(atPath: cached.path) {
            Manager.ensureDirectories()
            if (try? fm.copyItem(at: cached, to: dest)) != nil {
                call.resolve(["path": dest.path])
                return
            }
        }

        var request = URLRequest(url: url)
        for (key, value) in (call.getObject("headers") ?? [:]).compactMapValues({ $0 as? String }) {
            request.setValue(value, forHTTPHeaderField: key)
        }
        coverSession.dataTask(with: request) { data, response, error in
            if let error {
                call.reject(error.localizedDescription)
                return
            }
            let http = response as? HTTPURLResponse
            let status = http?.statusCode ?? 0
            let mime = (http?.mimeType ?? "").lowercased()
            guard (200..<300).contains(status), let data, data.count > 64, mime.hasPrefix("image/") else {
                call.reject("not an image (HTTP \(status), \(mime))")
                return
            }
            do {
                Manager.ensureDirectories()
                try data.write(to: dest, options: .atomic)
                call.resolve(["path": dest.path])
            } catch {
                call.reject(error.localizedDescription)
            }
        }.resume()
    }

    @objc func listCovers(_ call: CAPPluginCall) {
        io.async {
            call.resolve([
                "cached": Self.listFiles(in: Manager.coversDir).map(\.name),
                "pinned": Self.listFiles(in: Manager.pinnedCoversDir).map(\.name),
            ])
        }
    }

    @objc func removePinnedCovers(_ call: CAPPluginCall) {
        let files = ((call.getArray("files") as? [String]) ?? []).compactMap(Manager.safeName)
        io.async {
            for file in files {
                try? FileManager.default.removeItem(at: Manager.pinnedCoversDir.appendingPathComponent(file))
            }
            call.resolve()
        }
    }

    @objc func clearCoverCache(_ call: CAPPluginCall) {
        io.async {
            try? FileManager.default.removeItem(at: Manager.coversDir)
            Manager.ensureDirectories()
            call.resolve()
        }
    }

    /// Keep the newest `max` browsing covers
    @objc func trimCoverCache(_ call: CAPPluginCall) {
        let maxCount = call.getInt("max") ?? 1500
        io.async {
            let files = Self.listFiles(in: Manager.coversDir).sorted { $0.modified > $1.modified }
            var removed: [String] = []
            for entry in files.dropFirst(maxCount) {
                try? FileManager.default.removeItem(at: Manager.coversDir.appendingPathComponent(entry.name))
                removed.append(entry.name)
            }
            call.resolve(["removed": removed])
        }
    }

    @objc func usage(_ call: CAPPluginCall) {
        io.async {
            let sum = { (dir: URL) in Self.listFiles(in: dir).reduce(Int64(0)) { $0 + $1.size } }
            var free: Int64 = 0
            if let values = try? Manager.rootDir.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]),
               let capacity = values.volumeAvailableCapacityForImportantUsage {
                free = capacity
            }
            call.resolve([
                "tracksBytes": sum(Manager.tracksDir),
                "pinnedCoversBytes": sum(Manager.pinnedCoversDir),
                "coversBytes": sum(Manager.coversDir),
                "freeBytes": free,
            ])
        }
    }

    private struct FileEntry {
        let name: String
        let size: Int64
        let modified: Date
    }

    private static func listFiles(in dir: URL) -> [FileEntry] {
        let keys: [URLResourceKey] = [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey]
        guard let urls = try? FileManager.default.contentsOfDirectory(
            at: dir,
            includingPropertiesForKeys: keys,
            options: [.skipsHiddenFiles]
        ) else { return [] }
        return urls.compactMap { url in
            guard let values = try? url.resourceValues(forKeys: Set(keys)), values.isRegularFile == true else {
                return nil
            }
            return FileEntry(
                name: url.lastPathComponent,
                size: Int64(values.fileSize ?? 0),
                modified: values.contentModificationDate ?? .distantPast
            )
        }
    }
}
