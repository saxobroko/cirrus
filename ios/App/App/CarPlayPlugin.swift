import AVFoundation
import Capacitor
import Foundation

/// CarPlay ↔ app bridge.
///
/// While the CarPlay scene is connected, browse/play always go through the
/// native Subsonic client + AVPlayer. WKWebView HTML5 audio on the CarPlay
/// route is what sounded terrible; the web bridge is only used when CarPlay
/// is not connected (shouldn't happen for template actions).
final class CarPlayBridge {
    static let shared = CarPlayBridge()

    struct Failure: Error {
        let message: String
    }

    typealias Completion = (Result<[String: Any], Failure>) -> Void

    fileprivate weak var plugin: CarPlayPlugin?
    private(set) var webReady = false
    /// True between CarPlay `didConnect` and `didDisconnect`.
    private(set) var sceneConnected = false
    private var pending: [String: Completion] = [:]
    private var queued: [[String: Any]] = []

    var onInvalidate: (() -> Void)?

    func setSceneConnected(_ connected: Bool) {
        sceneConnected = connected
        plugin?.notifyListeners("scene", data: ["connected": connected])
        // Tell AudioRoute listeners too — JS may key off carPlayScene.
        NotificationCenter.default.post(
            name: .cirrusCarPlaySceneChanged,
            object: nil,
            userInfo: ["connected": connected]
        )
    }

    func request(
        _ action: String,
        _ params: [String: Any] = [:],
        timeout: TimeInterval = 2.5,
        completion: @escaping Completion
    ) {
        // Always native while CarPlay UI is up — avoids HTML5 on the car route
        // and avoids waiting on a suspended WKWebView after cold launch.
        if sceneConnected || !webReady {
            fulfillNatively(action: action, params: params, completion: completion)
            return
        }

        CirrusWebHost.shared.ensureRunning()
        let id = UUID().uuidString
        pending[id] = completion
        var payload = params
        payload["requestId"] = id
        payload["action"] = action
        if let plugin {
            plugin.send(payload)
        } else {
            queued.append(payload)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + timeout) { [weak self] in
            guard let self, self.pending[id] != nil else { return }
            self.pending.removeValue(forKey: id)
            self.fulfillNatively(action: action, params: params, completion: completion)
        }
    }

    private func fulfillNatively(
        action: String,
        params: [String: Any],
        completion: @escaping Completion
    ) {
        if action == "browse" {
            let node = params["node"] as? String ?? "home"
            NativeSubsonicClient.browse(node: node) { result in
                switch result {
                case .success(let page):
                    completion(.success([
                        "title": page.title,
                        "sections": page.sections,
                        "emptyMessage": page.emptyMessage,
                        "artworkHeaders": page.artworkHeaders,
                    ]))
                case .failure(let err):
                    completion(.failure(Failure(message: err.localizedDescription)))
                }
            }
            return
        }
        if action == "play" {
            let node = params["node"] as? String ?? ""
            let songId = params["songId"] as? String
            // Capacitor / NSDictionary often boxes numbers — don't use `as? Int`.
            let index = (params["index"] as? NSNumber)?.intValue
            let shuffle = (params["shuffle"] as? Bool)
                ?? ((params["shuffle"] as? NSNumber)?.boolValue ?? false)
            CarPlayDiagnostics.log(
                "play-req",
                "native node=\(node) songId=\(songId ?? "-") shuffle=\(shuffle) index=\(index.map(String.init) ?? "-")"
            )
            NativeSubsonicClient.play(
                node: node,
                songId: songId,
                index: index,
                shuffle: shuffle
            ) { result in
                switch result {
                case .success:
                    completion(.success([:]))
                case .failure(let err):
                    completion(.failure(Failure(message: err.localizedDescription)))
                }
            }
            return
        }
        completion(.failure(Failure(message: "Unknown CarPlay action")))
    }

    fileprivate func finish(_ id: String, _ result: Result<[String: Any], Failure>) {
        guard let completion = pending.removeValue(forKey: id) else { return }
        queued.removeAll { ($0["requestId"] as? String) == id }
        completion(result)
    }

    fileprivate func markReady(_ plugin: CarPlayPlugin) {
        self.plugin = plugin
        webReady = true
        // Immediately tell JS whether CarPlay is already up (scene may have
        // connected before the web view finished loading).
        plugin.notifyListeners("scene", data: ["connected": sceneConnected])
        let flush = queued
        queued.removeAll()
        flush.forEach { plugin.send($0) }
    }

    fileprivate func syncSession(_ call: CAPPluginCall) {
        guard let apiBase = call.getString("apiBase"), !apiBase.isEmpty else {
            // Allow empty apiBase for direct-to-Navidrome setups.
            let server = call.getObject("server") ?? [:]
            let url = server["url"] as? String ?? ""
            if url.isEmpty && (server["kind"] as? String) != "local" {
                CarPlaySessionStore.clear()
                print("[Cirrus] CarPlay session cleared (no apiBase/server)")
                return
            }
            saveSession(call, apiBase: url)
            return
        }
        saveSession(call, apiBase: apiBase)
    }

    private func saveSession(_ call: CAPPluginCall, apiBase: String) {
        let server = call.getObject("server") ?? [:]
        let session = CarPlaySession(
            apiBase: apiBase,
            apiBaseLan: call.getString("apiBaseLan"),
            accessToken: call.getString("accessToken"),
            hostHeaders: call.getObject("hostHeaders") as? [String: String] ?? [:],
            serverUrl: server["url"] as? String ?? "",
            serverLanUrl: server["lanUrl"] as? String,
            username: server["username"] as? String ?? "",
            password: server["password"] as? String ?? "",
            legacyAuth: server["legacyAuth"] as? Bool ?? false,
            kind: server["kind"] as? String ?? "external",
            musicHeaders: call.getObject("musicHeaders") as? [String: String] ?? [:],
            useProxy: call.getBool("useProxy") ?? false,
            updatedAt: Date()
        )
        if session.username.isEmpty || session.restRoots().isEmpty {
            CarPlaySessionStore.clear()
            CarPlayDiagnostics.log("session", "cleared (missing username/url)")
        } else {
            CarPlaySessionStore.save(session)
            CarPlayDiagnostics.log(
                "session",
                "saved kind=\(session.kind) proxy=\(session.useProxy) public=\(session.apiBase) lan=\(session.apiBaseLan ?? "-") roots=\(session.restRoots().count)"
            )
        }
    }
}

extension Notification.Name {
    static let cirrusCarPlaySceneChanged = Notification.Name("cirrusCarPlaySceneChanged")
    static let cirrusNativeAudioTakeover = Notification.Name("cirrusNativeAudioTakeover")
}

@objc(CarPlayPlugin)
public class CarPlayPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "CarPlayPlugin"
    public let jsName = "CarPlay"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "ready", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "respond", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "invalidate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "syncSession", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sceneState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "diagnostics", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "probe", returnType: CAPPluginReturnPromise),
    ]

    fileprivate func send(_ payload: [String: Any]) {
        notifyListeners("request", data: payload)
    }

    private var takeoverObserver: NSObjectProtocol?

    override public func load() {
        takeoverObserver = NotificationCenter.default.addObserver(
            forName: .cirrusNativeAudioTakeover,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.notifyListeners("takeover", data: [:])
        }
    }

    deinit {
        if let takeoverObserver {
            NotificationCenter.default.removeObserver(takeoverObserver)
        }
    }

    @objc func ready(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            CarPlayBridge.shared.markReady(self)
        }
        call.resolve()
    }

    @objc func respond(_ call: CAPPluginCall) {
        guard let id = call.getString("requestId") else {
            call.reject("requestId is required")
            return
        }
        let result: Result<[String: Any], CarPlayBridge.Failure>
        if let error = call.getString("error") {
            result = .failure(.init(message: error))
        } else {
            result = .success(call.getObject("result") ?? [:])
        }
        DispatchQueue.main.async {
            CarPlayBridge.shared.finish(id, result)
        }
        call.resolve()
    }

    @objc func invalidate(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            CarPlayBridge.shared.onInvalidate?()
        }
        call.resolve()
    }

    @objc func syncSession(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            CarPlayBridge.shared.syncSession(call)
            call.resolve()
        }
    }

    @objc func sceneState(_ call: CAPPluginCall) {
        call.resolve(["connected": CarPlayBridge.shared.sceneConnected])
    }

    @objc func diagnostics(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            CarPlayDiagnostics.noteAudio()
            let snap = CarPlayDiagnostics.load()
            let session = CarPlaySessionStore.load()
            let audio = AVAudioSession.sharedInstance()
            let player = NativeStreamPlayer.shared.status()
            let iso = ISO8601DateFormatter()
            call.resolve([
                "sceneConnected": CarPlayBridge.shared.sceneConnected,
                "webReady": CarPlayBridge.shared.webReady,
                "hasSession": session != nil,
                "session": session.map { s -> [String: Any] in
                    [
                        "kind": s.kind,
                        "useProxy": s.useProxy,
                        "apiBase": s.apiBase,
                        "apiBaseLan": s.apiBaseLan ?? "",
                        "serverUrl": s.serverUrl,
                        "serverLanUrl": s.serverLanUrl ?? "",
                        "username": s.username,
                        "hasPassword": !s.password.isEmpty,
                        "hasToken": !(s.accessToken ?? "").isEmpty,
                        "legacyAuth": s.legacyAuth,
                        "roots": s.restRoots(),
                        "updatedAt": iso.string(from: s.updatedAt),
                    ]
                } as Any,
                "audio": [
                    "sampleRate": audio.sampleRate,
                    "ioBufferDuration": audio.ioBufferDuration,
                    "category": audio.category.rawValue,
                    "outputs": audio.currentRoute.outputs.map {
                        ["type": $0.portType.rawValue, "name": $0.portName]
                    },
                ],
                "player": player,
                "lastBrowseOk": snap.lastBrowseOk as Any,
                "lastBrowseAt": snap.lastBrowseAt.map { iso.string(from: $0) } as Any,
                "lastError": snap.lastError as Any,
                "lastPlayer": snap.lastPlayer as Any,
                "lastRoute": snap.lastRoute as Any,
                "events": snap.events.prefix(20).map {
                    ["at": iso.string(from: $0.at), "kind": $0.kind, "detail": $0.detail]
                },
            ])
        }
    }

    @objc func probe(_ call: CAPPluginCall) {
        NativeSubsonicClient.probe { result in
            switch result {
            case .success(let msg):
                call.resolve(["ok": true, "message": msg])
            case .failure(let err):
                call.resolve(["ok": false, "message": err.localizedDescription])
            }
        }
    }
}
