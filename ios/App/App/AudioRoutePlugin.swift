import AVFoundation
import Capacitor

/// Reports where the app's audio would go, so casting can avoid starting
/// local audio that would pull an AirPlay receiver off its current input.
///
/// `carPlayScene` is true while our CarPlay template scene is connected —
/// Wireless CarPlay often does **not** expose `.carAudio` on AVAudioSession,
/// so JS must not key handoff only on the port type.
@objc(AudioRoutePlugin)
public class AudioRoutePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "AudioRoutePlugin"
    public let jsName = "AudioRoute"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "current", returnType: CAPPluginReturnPromise),
    ]

    private var sceneObserver: NSObjectProtocol?

    override public func load() {
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(onRouteChange),
            name: AVAudioSession.routeChangeNotification,
            object: nil
        )
        sceneObserver = NotificationCenter.default.addObserver(
            forName: .cirrusCarPlaySceneChanged,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.notifyListeners("change", data: Self.snapshot())
        }
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
        if let sceneObserver {
            NotificationCenter.default.removeObserver(sceneObserver)
        }
    }

    @objc func current(_ call: CAPPluginCall) {
        call.resolve(Self.snapshot())
    }

    @objc private func onRouteChange() {
        notifyListeners("change", data: Self.snapshot())
    }

    private static func snapshot() -> [String: Any] {
        let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
        let carPort = outputs.contains { $0.portType == .carAudio }
        let scene = CarPlayBridge.shared.sceneConnected
        return [
            "airplay": outputs.contains { $0.portType == .airPlay },
            // JS treats carAudio as "use AVPlayer". Wireless CarPlay often omits
            // .carAudio, so the connected template scene is the real signal.
            "carAudio": carPort || scene,
            "carPlayScene": scene,
            "outputs": outputs.map { ["type": $0.portType.rawValue, "name": $0.portName] },
        ]
    }
}
