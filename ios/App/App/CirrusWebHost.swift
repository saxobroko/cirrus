import UIKit

/// Owns the single Capacitor web view (and with it the audio player) so the
/// phone and CarPlay scenes share it. CarPlay can cold-launch the app without a
/// phone scene; WKWebView will not run JS (or the CarPlay bridge) until it is
/// attached to a `UIWindowScene`, so we activate the phone scene when needed.
final class CirrusWebHost {
    static let shared = CirrusWebHost()

    private(set) lazy var bridgeViewController: CirrusBridgeViewController = {
        let bridge = CirrusBridgeViewController()
        // Draw under status bar / home indicator — CSS env(safe-area-inset-*) pads UI
        bridge.additionalSafeAreaInsets = .zero
        return bridge
    }()

    /// True once the bridge VC has been installed in a phone `UIWindow`.
    var isAttachedToPhoneWindow: Bool {
        bridgeViewController.viewIfLoaded?.window != nil
    }

    /// Ensure the web player can boot. Call from CarPlay `didConnect`.
    func ensureRunning() {
        if isAttachedToPhoneWindow { return }
        requestPhoneSceneIfNeeded()
    }

    /// Phone `SceneDelegate` takes ownership of the shared bridge VC.
    func attachToPhoneWindow(_ window: UIWindow) {
        window.rootViewController = bridgeViewController
    }

    private func requestPhoneSceneIfNeeded() {
        let scenes = UIApplication.shared.connectedScenes
        if scenes.contains(where: { $0.session.role == .windowApplication }) {
            // Scene exists but our VC isn't attached yet — SceneDelegate will claim it.
            return
        }
        // Cold CarPlay launch: only the CarPlay scene is connected. Ask UIKit for
        // the phone window scene so Capacitor/WKWebView can finish loading.
        UIApplication.shared.requestSceneSessionActivation(
            nil,
            userActivity: nil,
            options: nil
        ) { error in
            print("[Cirrus] phone scene activation for CarPlay failed: \(error)")
        }
    }
}
