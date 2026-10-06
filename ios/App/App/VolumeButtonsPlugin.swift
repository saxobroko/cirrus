import AVFoundation
import Capacitor
import MediaPlayer
import UIKit

/// While enabled, the hardware volume buttons are reported to JS instead of
/// changing the phone's volume — used to drive a receiver's volume while casting.
/// Needs an active audio session (the cast keep-alive provides one).
@objc(VolumeButtonsPlugin)
public class VolumeButtonsPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "VolumeButtonsPlugin"
    public let jsName = "VolumeButtons"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
    ]

    /// Parked here so presses in both directions always register
    private static let rest: Float = 0.5
    /// Re-park before the system volume hits an end, where presses stop registering
    private static let edge: Float = 0.2

    /// KVO on `outputVolume` doesn't fire inside the web view host; this private
    /// notification does, and is posted (often twice) for every button press.
    private static let systemVolumeDidChange = Notification.Name("SystemVolumeDidChange")

    private var systemObserver: NSObjectProtocol?
    private var lastVolume: Float = 0
    private var lastSequence: Int?
    private var volumeView: MPVolumeView?
    private var savedVolume: Float?
    /// The system change our own re-park will produce — not a press
    private var pendingPark = false

    @objc func start(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.begin()
            call.resolve()
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.end()
            call.resolve()
        }
    }

    private func begin() {
        guard systemObserver == nil, let host = bridge?.viewController?.view else { return }
        let session = AVAudioSession.sharedInstance()
        try? session.setActive(true)

        // An MPVolumeView in the hierarchy suppresses the system volume HUD
        let view = MPVolumeView(frame: CGRect(x: -200, y: -200, width: 100, height: 40))
        view.alpha = 0.01
        view.isUserInteractionEnabled = false
        host.addSubview(view)
        volumeView = view

        savedVolume = session.outputVolume
        lastVolume = session.outputVolume
        lastSequence = nil
        systemObserver = NotificationCenter.default.addObserver(
            forName: Self.systemVolumeDidChange,
            object: nil,
            queue: .main
        ) { [weak self] note in
            self?.received(note)
        }

        // The view's slider ignores values until it has been laid out
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in
            guard let self, self.systemObserver != nil else { return }
            self.setSystemVolume(Self.rest)
        }
    }

    private func end() {
        if let token = systemObserver { NotificationCenter.default.removeObserver(token) }
        systemObserver = nil
        if let saved = savedVolume { setSystemVolume(saved) }
        savedVolume = nil
        let view = volumeView
        volumeView = nil
        // Give the restore a moment to land before the HUD suppressor goes away
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { view?.removeFromSuperview() }
    }

    private func received(_ note: Notification) {
        guard let info = note.userInfo, let new = info["Volume"] as? Float else { return }
        if let seq = info["SequenceNumber"] as? Int {
            if seq == lastSequence { return }
            lastSequence = seq
        }
        let old = lastVolume
        lastVolume = new
        guard info["Reason"] as? String == "ExplicitVolumeChange" else { return }
        handle(old: old, new: new)
    }

    private func handle(old: Float, new: Float) {
        guard abs(new - old) > 0.001 else { return }
        if pendingPark && abs(new - Self.rest) < 0.001 {
            pendingPark = false
            return
        }
        notifyListeners("press", data: ["direction": new > old ? "up" : "down"])
        if new >= 1 - Self.edge || new <= Self.edge {
            setSystemVolume(Self.rest)
        }
    }

    private func setSystemVolume(_ value: Float) {
        guard let slider = volumeView?.subviews.compactMap({ $0 as? UISlider }).first else { return }
        pendingPark = abs(lastVolume - value) > 0.001
        slider.value = value
    }
}
