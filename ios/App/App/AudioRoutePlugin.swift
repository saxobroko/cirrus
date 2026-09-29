import AVFoundation
import Capacitor

/// Reports where the app's audio would go, so casting can avoid starting
/// local audio that would pull an AirPlay receiver off its current input.
@objc(AudioRoutePlugin)
public class AudioRoutePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "AudioRoutePlugin"
    public let jsName = "AudioRoute"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "current", returnType: CAPPluginReturnPromise),
    ]

    override public func load() {
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(onRouteChange),
            name: AVAudioSession.routeChangeNotification,
            object: nil
        )
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    @objc func current(_ call: CAPPluginCall) {
        call.resolve(Self.snapshot())
    }

    @objc private func onRouteChange() {
        notifyListeners("change", data: Self.snapshot())
    }

    private static func snapshot() -> [String: Any] {
        let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
        return [
            "airplay": outputs.contains { $0.portType == .airPlay },
            "outputs": outputs.map { ["type": $0.portType.rawValue, "name": $0.portName] },
        ]
    }
}
