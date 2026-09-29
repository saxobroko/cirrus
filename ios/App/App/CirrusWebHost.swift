import UIKit

/// Owns the single Capacitor web view (and with it the audio player) so the
/// phone and CarPlay scenes share it. CarPlay can launch the app without a
/// phone scene, in which case the web view runs headless until one connects.
final class CirrusWebHost {
    static let shared = CirrusWebHost()

    private(set) lazy var bridgeViewController: CirrusBridgeViewController = {
        let bridge = CirrusBridgeViewController()
        // Draw under status bar / home indicator — CSS env(safe-area-inset-*) pads UI
        bridge.additionalSafeAreaInsets = .zero
        return bridge
    }()

    func ensureRunning() {
        bridgeViewController.loadViewIfNeeded()
    }
}
