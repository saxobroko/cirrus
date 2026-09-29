import UIKit
import AVFoundation
import Capacitor

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        let window = UIWindow(windowScene: windowScene)
        window.backgroundColor = UIColor(red: 0.02, green: 0.027, blue: 0.051, alpha: 1) // #05070d
        let bridge = CirrusBridgeViewController()
        // Draw under status bar / home indicator — CSS env(safe-area-inset-*) pads UI
        bridge.additionalSafeAreaInsets = .zero
        window.rootViewController = bridge
        window.makeKeyAndVisible()
        self.window = window

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
    }

    func sceneWillEnterForeground(_ scene: UIScene) {
        reactivateAudioSession()
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        reactivateAudioSession()
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }

    private func reactivateAudioSession() {
        do {
            try AVAudioSession.sharedInstance().setActive(true)
        } catch {
            print("[Cirrus] AVAudioSession re-activate failed: \(error)")
        }
    }
}
