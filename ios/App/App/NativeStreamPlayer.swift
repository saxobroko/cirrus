import AVFoundation
import Capacitor
import MediaPlayer
import UIKit

/// In-process AVPlayer for all local iOS shell playback (speaker, BT, CarPlay).
/// WebKit HTML5 is idle on native; cast keepalive stays on a separate silent element.
final class NativeStreamPlayer: NSObject {
    static let shared = NativeStreamPlayer()

    private var player: AVPlayer?
    private var endObserver: NSObjectProtocol?
    private var timeObserver: Any?
    private var statusObservation: NSKeyValueObservation?
    private var bufferEmptyObservation: NSKeyValueObservation?
    private var keepUpObservation: NSKeyValueObservation?
    private var commandsBound = false
    private var sessionReady = false
    private var currentURL: URL?
    private(set) var songId: String?
    private var metadata: [String: Any] = [:]
    private var mediaHeaders: [String: String] = [:]
    private var outputVolume: Float = 1
    private var pendingPlay = false
    /// Bumped on every load/tearDown so a cancelled AVPlayerItem's `.failed`
    /// ("Operation Stopped") is not reported for the replacement item.
    private var loadEpoch: UInt64 = 0
    /// Resume after an audio session interruption if we were playing.
    private var resumeAfterInterruption = false
    private var interruptionObserver: NSObjectProtocol?
    /// CarPlay often fires a system `play` on scene connect — ignore briefly
    /// unless we intentionally adopted an already-playing snapshot.
    private var remotePlaySuppressedUntil: Date?

    weak var plugin: NativeStreamPlayerPlugin?

    override init() {
        super.init()
        interruptionObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] note in
            self?.handleInterruption(note)
        }
    }

    deinit {
        if let interruptionObserver {
            NotificationCenter.default.removeObserver(interruptionObserver)
        }
    }

    var isPlaying: Bool {
        (player?.rate ?? 0) > 0.01
    }

    var currentTime: Double {
        guard let t = player?.currentTime(), t.isNumeric else { return 0 }
        return CMTimeGetSeconds(t)
    }

    var duration: Double {
        guard let item = player?.currentItem else { return 0 }
        let d = item.duration
        guard d.isNumeric, !d.isIndefinite else { return 0 }
        return CMTimeGetSeconds(d)
    }

    func play(
        url: URL,
        headers: [String: String],
        songId: String?,
        title: String?,
        artist: String?,
        album: String?,
        artworkUrl: String?,
        position: Double?,
        autoplay: Bool = true
    ) {
        configureSession()
        bindRemoteCommands()

        // WKWebView local downloads use Capacitor.convertFileSrc
        // (`capacitor://…/_capacitor_file_/…`). AVPlayer only speaks file/http(s).
        let playURL = Self.resolvePlayableURL(url)

        metadata = [
            "title": title ?? "",
            "artist": artist ?? "",
            "album": album ?? "",
        ]
        mediaHeaders = headers

        // Same track already loaded — keep buffer/position (CarPlay adopt / remount).
        // URL upgrades (live→cached, stream→download) must call `replace` instead.
        if let songId, songId == self.songId, player?.currentItem != nil,
           player?.currentItem?.status != .failed {
            CarPlayDiagnostics.log(
                "player",
                "reuse songId=\(songId) t=\(Int(currentTime)) autoplay=\(autoplay) ignoreURL=\(currentURL != playURL)"
            )
            // Phone foreground often passes position 0 — never yank mid-track.
            if let position, position > 2, abs(position - currentTime) > 3 {
                seek(to: position)
            }
            if autoplay {
                if !isPlaying { resume() }
            } else if isPlaying {
                pause()
            }
            publishNowPlaying(artworkUrl: artworkUrl)
            NotificationCenter.default.post(name: .cirrusNativeAudioTakeover, object: nil)
            return
        }

        load(
            playURL: playURL,
            headers: headers,
            songId: songId,
            artworkUrl: artworkUrl,
            position: position,
            reason: autoplay ? "play" : "preload",
            autoplay: autoplay
        )
    }

    /// Ignore CarPlay/lock-screen play commands until `deadline` (scene connect).
    func suppressRemotePlay(until deadline: Date) {
        remotePlaySuppressedUntil = deadline
    }

    private var remotePlaySuppressed: Bool {
        guard let until = remotePlaySuppressedUntil else { return false }
        if Date() >= until {
            remotePlaySuppressedUntil = nil
            return false
        }
        return true
    }

    /// Force a new AVPlayerItem at the current (or given) position — used for
    /// live→cached and stream→download upgrades without changing songId.
    func replace(
        url: URL,
        headers: [String: String],
        position: Double?,
        artworkUrl: String?
    ) {
        configureSession()
        bindRemoteCommands()
        let playURL = Self.resolvePlayableURL(url)
        mediaHeaders = headers
        let pos = position ?? (currentTime > 0.5 ? currentTime : nil)
        if let currentURL, Self.samePlayableAsset(currentURL, playURL) {
            CarPlayDiagnostics.log("player", "replace noop sameURL t=\(Int(pos ?? 0))")
            if let pos, abs(pos - currentTime) > 1 { seek(to: pos) }
            return
        }
        load(
            playURL: playURL,
            headers: headers,
            songId: songId,
            artworkUrl: artworkUrl,
            position: pos,
            reason: "replace"
        )
    }

    func setVolume(_ volume: Float) {
        outputVolume = max(0, min(1, volume))
        player?.volume = outputVolume
    }

    func setAllowsExternalPlayback(_ allowed: Bool) {
        player?.allowsExternalPlayback = allowed
    }

    private func load(
        playURL: URL,
        headers: [String: String],
        songId: String?,
        artworkUrl: String?,
        position: Double?,
        reason: String,
        autoplay: Bool = true
    ) {
        tearDownPlayer(keepCommands: true)

        self.songId = songId
        self.currentURL = playURL
        loadEpoch &+= 1
        let epoch = loadEpoch

        let scheme = playURL.scheme ?? "?"
        let host = playURL.host ?? (playURL.isFileURL ? "file" : "?")
        CarPlayDiagnostics.log(
            "player",
            "\(reason) songId=\(songId ?? "?") \(scheme)://\(host)\(playURL.isFileURL ? " …/\(playURL.lastPathComponent)" : "")"
        )

        var options: [String: Any] = [:]
        // Custom headers only apply to http(s); file:// rejects them.
        if !headers.isEmpty, scheme == "http" || scheme == "https" {
            options["AVURLAssetHTTPHeaderFieldsKey"] = headers
        }
        let asset = AVURLAsset(url: playURL, options: options.isEmpty ? nil : options)
        let item = AVPlayerItem(asset: asset)
        // Longer buffer on AirPlay/AVR — short buffers underrun on the receiver.
        let airplay = AVAudioSession.sharedInstance().currentRoute.outputs.contains {
            $0.portType == .airPlay
        }
        item.preferredForwardBufferDuration = airplay ? 15 : 6
        let player = AVPlayer(playerItem: item)
        player.automaticallyWaitsToMinimizeStalling = true
        // AirPlay/AVR mirroring fights CarPlay — keep external playback off
        // while the CarPlay scene owns the UI.
        player.allowsExternalPlayback = !CarPlayBridge.shared.sceneConnected
        player.volume = outputVolume
        self.player = player
        pendingPlay = autoplay
        resumeAfterInterruption = false

        statusObservation = item.observe(\.status, options: [.new]) { [weak self] item, _ in
            guard let self else { return }
            // Stale item after replaceCurrentItem / a newer load — ignore.
            guard epoch == self.loadEpoch else { return }
            if item.status == .failed {
                let ns = item.error as NSError?
                // replaceCurrentItem / a newer load cancels the previous asset
                if ns?.domain == NSURLErrorDomain && ns?.code == NSURLErrorCancelled {
                    CarPlayDiagnostics.log("player", "cancelled (ignored) songId=\(songId ?? "?")")
                    return
                }
                let msg = item.error?.localizedDescription ?? "Playback failed"
                let code = ns.map { "\($0.domain):\($0.code)" } ?? "?"
                let where_ = self.currentURL.map { u in
                    "\(u.scheme ?? "?")://\(u.host ?? (u.isFileURL ? "file" : "?"))"
                } ?? "?"
                CarPlayDiagnostics.log("player", "error \(msg) [\(code)] @ \(where_)")
                self.emit([
                    "state": "error",
                    "message": msg,
                    "songId": songId ?? "",
                    "code": code,
                ])
            } else if item.status == .readyToPlay {
                if self.pendingPlay {
                    self.startPlayback(position: position)
                } else if let position, position > 0.5 {
                    // Preload only — do not emit `paused` (that marks user-paused in JS).
                    self.seek(to: position)
                    self.updateNowPlaying(isPlaying: false)
                }
            }
        }

        bufferEmptyObservation = item.observe(\.isPlaybackBufferEmpty, options: [.new]) { [weak self] item, _ in
            if item.isPlaybackBufferEmpty {
                CarPlayDiagnostics.log("player", "stall bufferEmpty songId=\(self?.songId ?? "?") t=\(Int(self?.currentTime ?? 0))")
            }
        }
        keepUpObservation = item.observe(\.isPlaybackLikelyToKeepUp, options: [.new]) { [weak self] item, _ in
            guard let self, self.pendingPlay, item.isPlaybackLikelyToKeepUp else { return }
            self.startPlayback(position: position)
        }

        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] _ in
            self?.emit(["state": "ended", "songId": songId ?? ""])
            self?.updateNowPlaying(isPlaying: false)
        }

        timeObserver = player.addPeriodicTimeObserver(
            forInterval: CMTime(seconds: 0.5, preferredTimescale: 600),
            queue: .main
        ) { [weak self] time in
            guard let self, time.isNumeric else { return }
            self.emit([
                "state": "time",
                "position": CMTimeGetSeconds(time),
                "duration": self.duration,
                "songId": self.songId ?? "",
                "playing": self.isPlaying,
            ])
            self.updateNowPlaying(isPlaying: self.isPlaying)
        }

        // Fallback if KVO is slow — still prefer readyToPlay path above.
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in
            guard let self, self.pendingPlay else { return }
            self.startPlayback(position: position)
        }

        publishNowPlaying(artworkUrl: artworkUrl)
        NotificationCenter.default.post(name: .cirrusNativeAudioTakeover, object: nil)
    }

    /// True when two URLs point at the same asset (ignore auth query noise).
    static func samePlayableAsset(_ a: URL, _ b: URL) -> Bool {
        if a == b { return true }
        if a.isFileURL, b.isFileURL { return a.path == b.path }
        guard let ascheme = a.scheme?.lowercased(), let bscheme = b.scheme?.lowercased(),
              ascheme == bscheme
        else { return false }
        return a.host == b.host && a.path == b.path
    }

    private func startPlayback(position: Double?) {
        guard pendingPlay, let player else { return }
        pendingPlay = false
        if let position, position > 0.5 {
            let t = CMTime(seconds: position, preferredTimescale: 600)
            player.seek(to: t, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
                self?.player?.play()
            }
        } else {
            player.play()
        }
        emit(["state": "playing", "songId": songId ?? "", "position": position ?? 0, "duration": duration])
        CarPlayDiagnostics.log("player", "AVPlayer playing songId=\(songId ?? "?")")
        CarPlayDiagnostics.noteAudio()
        updateNowPlaying(isPlaying: true)
    }

    func pause() {
        pendingPlay = false
        resumeAfterInterruption = false
        player?.pause()
        updateNowPlaying(isPlaying: false)
        emit(["state": "paused", "songId": songId ?? "", "position": currentTime, "duration": duration])
    }

    func resume() {
        configureSession()
        pendingPlay = false
        resumeAfterInterruption = false
        player?.play()
        updateNowPlaying(isPlaying: true)
        emit(["state": "playing", "songId": songId ?? "", "position": currentTime, "duration": duration])
    }

    private func handleInterruption(_ notification: Notification) {
        guard let info = notification.userInfo,
              let typeVal = info[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: typeVal)
        else { return }

        switch type {
        case .began:
            if isPlaying {
                resumeAfterInterruption = true
                player?.pause()
                updateNowPlaying(isPlaying: false)
                // Do not emit `paused` — that would stick the JS store as user-paused.
            }
        case .ended:
            let opts = (info[AVAudioSessionInterruptionOptionKey] as? UInt)
                .map { AVAudioSession.InterruptionOptions(rawValue: $0) } ?? []
            if resumeAfterInterruption, opts.contains(.shouldResume) {
                resumeAfterInterruption = false
                configureSession()
                player?.play()
                updateNowPlaying(isPlaying: true)
                emit([
                    "state": "playing",
                    "songId": songId ?? "",
                    "position": currentTime,
                    "duration": duration,
                ])
            } else {
                resumeAfterInterruption = false
            }
        @unknown default:
            break
        }
    }

    func seek(to seconds: Double) {
        let t = CMTime(seconds: max(0, seconds), preferredTimescale: 600)
        player?.seek(to: t, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] ok in
            guard let self, ok else { return }
            self.updateNowPlaying(isPlaying: self.isPlaying)
            self.emit([
                "state": "time",
                "position": self.currentTime,
                "duration": self.duration,
                "songId": self.songId ?? "",
                "playing": self.isPlaying,
            ])
        }
    }

    func stop() {
        tearDownPlayer(keepCommands: false)
        songId = nil
        currentURL = nil
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        emit(["state": "stopped"])
    }

    func status() -> [String: Any] {
        [
            "playing": isPlaying,
            "position": currentTime,
            "duration": duration,
            "songId": songId ?? "",
        ]
    }

    /// Map Capacitor web-view file URLs to real `file://` paths AVPlayer accepts.
    static func resolvePlayableURL(_ url: URL) -> URL {
        resolvePlayableURL(url.absoluteString) ?? url
    }

    static func resolvePlayableURL(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        // Already a filesystem path (no scheme).
        if trimmed.hasPrefix("/") {
            return URL(fileURLWithPath: trimmed)
        }

        // Capacitor.convertFileSrc → capacitor://localhost/_capacitor_file_/ABS
        // or http(s)://localhost/_capacitor_file_/ABS
        let marker = "/_capacitor_file_/"
        if let range = trimmed.range(of: marker) {
            var path = String(trimmed[range.upperBound...])
            if let q = path.firstIndex(of: "?") {
                path = String(path[..<q])
            }
            path = path.removingPercentEncoding ?? path
            if !path.hasPrefix("/") { path = "/\(path)" }
            return URL(fileURLWithPath: path)
        }

        if let url = URL(string: trimmed) {
            let scheme = url.scheme?.lowercased()
            if scheme == "file" || scheme == "http" || scheme == "https" {
                return url
            }
            // Bare file URLs sometimes parse with unexpected schemes; fall through.
        }

        if trimmed.lowercased().hasPrefix("file:") {
            return URL(string: trimmed)
        }

        return URL(string: trimmed)
    }

    // MARK: - Session / Now Playing

    private func configureSession() {
        guard !sessionReady else { return }
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playback, mode: .default)
            try session.setActive(true)
            sessionReady = true
        } catch {
            print("[Cirrus] NativeStreamPlayer session: \(error)")
        }
    }

    private func publishNowPlaying(artworkUrl: String?) {
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: metadata["title"] as? String ?? "",
            MPMediaItemPropertyArtist: metadata["artist"] as? String ?? "",
            MPMediaItemPropertyAlbumTitle: metadata["album"] as? String ?? "",
            MPNowPlayingInfoPropertyPlaybackRate: 1.0,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: currentTime,
        ]
        if duration > 0 {
            info[MPMediaItemPropertyPlaybackDuration] = duration
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info

        guard let artworkUrl, let url = URL(string: artworkUrl) else { return }
        var req = URLRequest(url: url)
        for (key, value) in mediaHeaders {
            req.setValue(value, forHTTPHeaderField: key)
        }
        URLSession.shared.dataTask(with: req) { data, _, _ in
            guard let data, let image = UIImage(data: data) else { return }
            let art = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
            DispatchQueue.main.async {
                var current = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [:]
                current[MPMediaItemPropertyArtwork] = art
                MPNowPlayingInfoCenter.default().nowPlayingInfo = current
            }
        }.resume()
    }

    private func updateNowPlaying(isPlaying: Bool) {
        var info = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [:]
        info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = currentTime
        info[MPNowPlayingInfoPropertyPlaybackRate] = isPlaying ? 1.0 : 0.0
        if duration > 0 {
            info[MPMediaItemPropertyPlaybackDuration] = duration
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    private func bindRemoteCommands() {
        guard !commandsBound else { return }
        commandsBound = true
        let center = MPRemoteCommandCenter.shared()
        center.playCommand.isEnabled = true
        center.pauseCommand.isEnabled = true
        center.togglePlayPauseCommand.isEnabled = true
        center.nextTrackCommand.isEnabled = true
        center.previousTrackCommand.isEnabled = true
        center.changePlaybackPositionCommand.isEnabled = true

        center.playCommand.addTarget { [weak self] _ in
            guard let self else { return .commandFailed }
            // CarPlay scene connect often synthesizes play — don't surprise-start.
            if self.remotePlaySuppressed { return .success }
            self.resume()
            return .success
        }
        center.pauseCommand.addTarget { [weak self] _ in
            self?.pause()
            return .success
        }
        center.togglePlayPauseCommand.addTarget { [weak self] _ in
            guard let self else { return .commandFailed }
            if self.isPlaying {
                self.pause()
            } else if self.remotePlaySuppressed {
                return .success
            } else {
                self.resume()
            }
            return .success
        }
        center.nextTrackCommand.addTarget { [weak self] _ in
            NativeCarPlayQueue.shared.playNext()
            self?.emit(["state": "next"])
            return .success
        }
        center.previousTrackCommand.addTarget { [weak self] _ in
            NativeCarPlayQueue.shared.playPrevious()
            self?.emit(["state": "previous"])
            return .success
        }
        center.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let self, let e = event as? MPChangePlaybackPositionCommandEvent else {
                return .commandFailed
            }
            self.seek(to: e.positionTime)
            return .success
        }
    }

    private func tearDownPlayer(keepCommands: Bool) {
        pendingPlay = false
        loadEpoch &+= 1
        if let endObserver {
            NotificationCenter.default.removeObserver(endObserver)
            self.endObserver = nil
        }
        if let timeObserver, let player {
            player.removeTimeObserver(timeObserver)
            self.timeObserver = nil
        }
        statusObservation = nil
        bufferEmptyObservation = nil
        keepUpObservation = nil
        player?.pause()
        player?.replaceCurrentItem(with: nil)
        player = nil
        currentURL = nil
        if !keepCommands {
            // Leave remote commands registered for the app lifetime.
        }
    }

    private func emit(_ data: [String: Any]) {
        plugin?.notifyListeners("status", data: data)
    }
}

@objc(NativeStreamPlayerPlugin)
public class NativeStreamPlayerPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "NativeStreamPlayerPlugin"
    public let jsName = "NativeStreamPlayer"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "play", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "replace", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pause", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resume", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "seek", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setVolume", returnType: CAPPluginReturnPromise),
    ]

    override public func load() {
        NativeStreamPlayer.shared.plugin = self
    }

    @objc func play(_ call: CAPPluginCall) {
        guard let urlStr = call.getString("url"), !urlStr.isEmpty else {
            call.reject("url is required")
            return
        }
        // Prefer file-path resolution before URL(string:) — Capacitor local
        // URLs contain characters that confuse Foundation's parser.
        let url = NativeStreamPlayer.resolvePlayableURL(urlStr)
            ?? URL(string: urlStr)
        guard let url else {
            call.reject("url is required")
            return
        }
        let headers = call.getObject("headers") as? [String: String] ?? [:]
        let autoplay = call.getBool("autoplay") ?? true
        DispatchQueue.main.async {
            NativeStreamPlayer.shared.play(
                url: url,
                headers: headers,
                songId: call.getString("songId"),
                title: call.getString("title"),
                artist: call.getString("artist"),
                album: call.getString("album"),
                artworkUrl: call.getString("artworkUrl"),
                position: call.getDouble("position"),
                autoplay: autoplay
            )
            call.resolve()
        }
    }

    @objc func replace(_ call: CAPPluginCall) {
        guard let urlStr = call.getString("url"), !urlStr.isEmpty else {
            call.reject("url is required")
            return
        }
        let url = NativeStreamPlayer.resolvePlayableURL(urlStr)
            ?? URL(string: urlStr)
        guard let url else {
            call.reject("url is required")
            return
        }
        let headers = call.getObject("headers") as? [String: String] ?? [:]
        DispatchQueue.main.async {
            NativeStreamPlayer.shared.replace(
                url: url,
                headers: headers,
                position: call.getDouble("position"),
                artworkUrl: call.getString("artworkUrl")
            )
            call.resolve()
        }
    }

    @objc func pause(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            NativeStreamPlayer.shared.pause()
            call.resolve()
        }
    }

    @objc func setVolume(_ call: CAPPluginCall) {
        let volume = Float(call.getDouble("volume") ?? 1)
        DispatchQueue.main.async {
            NativeStreamPlayer.shared.setVolume(volume)
            call.resolve()
        }
    }

    @objc func resume(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            NativeStreamPlayer.shared.resume()
            call.resolve()
        }
    }

    @objc func seek(_ call: CAPPluginCall) {
        let position = call.getDouble("position") ?? 0
        DispatchQueue.main.async {
            NativeStreamPlayer.shared.seek(to: position)
            call.resolve()
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            NativeStreamPlayer.shared.stop()
            call.resolve()
        }
    }

    @objc func status(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            call.resolve(NativeStreamPlayer.shared.status())
        }
    }
}
