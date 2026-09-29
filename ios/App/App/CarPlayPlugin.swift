import Capacitor
import Foundation

/// Request/response channel between the CarPlay scene and the web player,
/// which owns the library API, auth and the audio queue.
final class CarPlayBridge {
    static let shared = CarPlayBridge()

    struct Failure: Error {
        let message: String
    }

    typealias Completion = (Result<[String: Any], Failure>) -> Void

    fileprivate weak var plugin: CarPlayPlugin?
    private var webReady = false
    private var pending: [String: Completion] = [:]
    /// Requests made before the web player registered its listener.
    private var queued: [[String: Any]] = []

    /// Called when the web player reports that sign-in or library state changed.
    var onInvalidate: (() -> Void)?

    /// Must be called on the main queue; `completion` runs on the main queue.
    func request(
        _ action: String,
        _ params: [String: Any] = [:],
        timeout: TimeInterval = 20,
        completion: @escaping Completion
    ) {
        let id = UUID().uuidString
        pending[id] = completion
        var payload = params
        payload["requestId"] = id
        payload["action"] = action
        if webReady, let plugin {
            plugin.send(payload)
        } else {
            queued.append(payload)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + timeout) { [weak self] in
            self?.finish(id, .failure(Failure(
                message: "Cirrus isn't responding. Open Cirrus on your iPhone and try again."
            )))
        }
    }

    fileprivate func finish(_ id: String, _ result: Result<[String: Any], Failure>) {
        guard let completion = pending.removeValue(forKey: id) else { return }
        queued.removeAll { ($0["requestId"] as? String) == id }
        completion(result)
    }

    fileprivate func markReady(_ plugin: CarPlayPlugin) {
        self.plugin = plugin
        webReady = true
        let flush = queued
        queued.removeAll()
        flush.forEach { plugin.send($0) }
    }
}

@objc(CarPlayPlugin)
public class CarPlayPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "CarPlayPlugin"
    public let jsName = "CarPlay"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "ready", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "respond", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "invalidate", returnType: CAPPluginReturnPromise),
    ]

    fileprivate func send(_ payload: [String: Any]) {
        notifyListeners("request", data: payload)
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
}
