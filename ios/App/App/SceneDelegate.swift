import UIKit
import Capacitor

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        let window = UIWindow(windowScene: windowScene)
        window.backgroundColor = UIColor(red: 0.02, green: 0.027, blue: 0.051, alpha: 1) // #05070d
        // Shared with CarPlay — may already be loading after a car-only cold start.
        CirrusWebHost.shared.attachToPhoneWindow(window)
        window.makeKeyAndVisible()
        self.window = window
        // Expect exactly one window (no storyboard CAPBridgeViewController).
        assert(windowScene.windows.count == 1, "extra UIWindow — storyboard still loading?")
        OrientationLock.apply(allowed: true)

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
    }

    // No AVAudioSession.setActive(true) on foreground: WebKit plays <audio> out of
    // process, and re-activating the app's non-mixable session interrupts it
    // (audible pause/resume on every app switch). JS resumes after real interruptions.

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }
}
