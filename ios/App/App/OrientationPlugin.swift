import Capacitor
import UIKit

/// Landscape allowed by default so a phone already on its side can enter the
/// remote-style stage (portrait-only lock left the WebView sideways with the
/// full browse chrome). JS may still tighten to portrait when nothing is queued.
enum OrientationLock {
    static var allowLandscape = true

    static var mask: UIInterfaceOrientationMask {
        allowLandscape ? .allButUpsideDown : .portrait
    }

    static func apply(allowed: Bool) {
        allowLandscape = allowed
        // Mac windows are freely sized; iOS geometry requests fight that.
        if MacWindowChrome.isMac { return }
        DispatchQueue.main.async {
            guard let scene = UIApplication.shared.connectedScenes
                .compactMap({ $0 as? UIWindowScene })
                .first
            else { return }
            let orientations: UIInterfaceOrientationMask = allowed
                ? .allButUpsideDown
                : .portrait
            // Update the mask on the root VC *before* requesting geometry,
            // otherwise iOS keeps the portrait interface while the device
            // is already landscape (sideways home UI — no stage open).
            if #available(iOS 16.0, *) {
                scene.windows.forEach {
                    $0.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
                }
                scene.requestGeometryUpdate(
                    .iOS(interfaceOrientations: orientations)
                ) { _ in }
            }
            if !UIDevice.current.isGeneratingDeviceOrientationNotifications {
                UIDevice.current.beginGeneratingDeviceOrientationNotifications()
            }
            UIViewController.attemptRotationToDeviceOrientation()
        }
    }
}

@objc(OrientationPlugin)
public class OrientationPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "OrientationPlugin"
    public let jsName = "Orientation"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "setLandscapeAllowed", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "current", returnType: CAPPluginReturnPromise),
    ]

    @objc func setLandscapeAllowed(_ call: CAPPluginCall) {
        let allowed = call.getBool("allowed") ?? false
        OrientationLock.apply(allowed: allowed)
        call.resolve(["allowed": allowed])
    }

    @objc func current(_ call: CAPPluginCall) {
        var interfaceLandscape = false
        if let scene = UIApplication.shared.connectedScenes
            .compactMap({ $0 as? UIWindowScene })
            .first
        {
            let o = scene.interfaceOrientation
            interfaceLandscape = o == .landscapeLeft || o == .landscapeRight
        }
        let device = UIDevice.current.orientation
        let deviceLandscape = device.isLandscape
        call.resolve([
            "landscape": interfaceLandscape,
            "deviceLandscape": deviceLandscape,
            "allowed": OrientationLock.allowLandscape,
            "mac": MacWindowChrome.isMac,
        ])
    }
}
