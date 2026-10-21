import AVFoundation
import Foundation

/// Credentials + routing the phone app mirrors into the App Group so CarPlay
/// can browse/play after a cold launch without waiting for WKWebView.
///
/// Public (WAN) bases are preferred in the car — LAN IPs are unreachable
/// off the home network. LAN is kept as a fallback when home.
struct CarPlaySession: Codable, Equatable {
    /// Public Cirrus origin (or music server when direct).
    var apiBase: String
    /// Home-LAN Cirrus origin when known.
    var apiBaseLan: String?
    var accessToken: String?
    var hostHeaders: [String: String]
    var serverUrl: String
    var serverLanUrl: String?
    var username: String
    var password: String
    var legacyAuth: Bool
    var kind: String
    var musicHeaders: [String: String]
    /// Prefer proxy path (`…/api/proxy`) for Subsonic when true.
    var useProxy: Bool
    var updatedAt: Date

    /// Roots to try for REST, public first then LAN.
    func restRoots() -> [String] {
        var roots: [String] = []
        func add(_ raw: String?) {
            guard var s = raw?.trimmingCharacters(in: CharacterSet(charactersIn: "/")),
                  !s.isEmpty else { return }
            if kind == "local" || useProxy {
                if useProxy && kind != "local", !s.hasSuffix("/api/proxy") {
                    s = "\(s)/api/proxy"
                }
            }
            if !roots.contains(s) { roots.append(s) }
        }
        if kind == "local" || useProxy {
            add(apiBase)
            add(apiBaseLan)
        } else {
            add(serverUrl)
            add(serverLanUrl)
            add(apiBase)
            add(apiBaseLan)
        }
        return roots
    }
}

enum CarPlaySessionStore {
    private static let key = "carplay.session"

    static var defaults: UserDefaults? {
        UserDefaults(suiteName: CirrusShared.appGroup)
    }

    static func load() -> CarPlaySession? {
        guard let data = defaults?.data(forKey: key) else { return nil }
        return try? JSONDecoder().decode(CarPlaySession.self, from: data)
    }

    static func save(_ session: CarPlaySession) {
        guard let data = try? JSONEncoder().encode(session) else { return }
        defaults?.set(data, forKey: key)
        defaults?.synchronize()
    }

    static func clear() {
        defaults?.removeObject(forKey: key)
        defaults?.synchronize()
    }
}

/// Ring buffer of CarPlay events for the phone diagnostics UI.
enum CarPlayDiagnostics {
    private static let key = "carplay.diagnostics"
    private static let maxEvents = 40

    struct Snapshot: Codable {
        var events: [Event]
        var lastBrowseOk: Bool?
        var lastBrowseAt: Date?
        var lastError: String?
        var lastPlayer: String?
        var lastSampleRate: Double?
        var lastRoute: String?
    }

    struct Event: Codable {
        var at: Date
        var kind: String
        var detail: String
    }

    static func load() -> Snapshot {
        guard let data = CarPlaySessionStore.defaults?.data(forKey: key),
              let snap = try? JSONDecoder().decode(Snapshot.self, from: data) else {
            return Snapshot(
                events: [],
                lastBrowseOk: nil,
                lastBrowseAt: nil,
                lastError: nil,
                lastPlayer: nil,
                lastSampleRate: nil,
                lastRoute: nil
            )
        }
        return snap
    }

    static func log(_ kind: String, _ detail: String) {
        var snap = load()
        snap.events.insert(Event(at: Date(), kind: kind, detail: detail), at: 0)
        if snap.events.count > maxEvents {
            snap.events = Array(snap.events.prefix(maxEvents))
        }
        if kind == "error" || kind == "browse-fail" || kind == "play-fail" {
            snap.lastError = detail
        }
        if kind == "browse-ok" {
            snap.lastBrowseOk = true
            snap.lastBrowseAt = Date()
            snap.lastError = nil
        }
        if kind == "browse-fail" {
            snap.lastBrowseOk = false
            snap.lastBrowseAt = Date()
        }
        if kind == "player" { snap.lastPlayer = detail }
        if kind == "audio" {
            snap.lastRoute = detail
            if let r = detail.split(separator: " ").first(where: { $0.hasPrefix("rate=") }),
               let v = Double(r.dropFirst(5)) {
                snap.lastSampleRate = v
            }
        }
        if let data = try? JSONEncoder().encode(snap) {
            CarPlaySessionStore.defaults?.set(data, forKey: key)
        }
    }

    static func noteAudio() {
        let session = AVAudioSession.sharedInstance()
        let rate = session.sampleRate
        let outs = session.currentRoute.outputs
            .map { "\($0.portType.rawValue):\($0.portName)" }
            .joined(separator: ",")
        let scene = CarPlayBridge.shared.sceneConnected ? "scene=1" : "scene=0"
        log(
            "audio",
            "rate=\(Int(rate)) io=\(String(format: "%.3f", session.ioBufferDuration)) \(scene) outs=\(outs)"
        )
    }
}
