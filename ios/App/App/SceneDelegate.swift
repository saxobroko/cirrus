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
        if MacWindowChrome.isMac, let root = window.rootViewController?.view {
            window.rootViewController?.preferredContentSize = MacWindowChrome.preferredSize
            MacWindowChrome.layoutScaledRoot(root, in: window.bounds)
        }
        window.makeKeyAndVisible()
        self.window = window
        // Expect exactly one window (no storyboard CAPBridgeViewController).
        assert(windowScene.windows.count == 1, "extra UIWindow — storyboard still loading?")
        MacWindowChrome.apply(to: windowScene)
        OrientationLock.apply(allowed: true)

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        guard let windowScene = scene as? UIWindowScene else { return }
        MacWindowChrome.apply(to: windowScene)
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

/// iPhone-only binaries open on Mac as a tiny phone window. With iPad in the
/// device family the window can resize; this sets a desktop starting size.
enum MacWindowChrome {
    static let minimumSize = CGSize(width: 980, height: 680)
    static let preferredSize = CGSize(width: 1280, height: 820)
    /// iPad apps on Mac draw at 77% of iPad points; the web root scales back up
    /// by this so 1 CSS px is 1 Mac point.
    static let webZoom: CGFloat = 1 / 0.77

    static var isMac: Bool {
        ProcessInfo.processInfo.isiOSAppOnMac || ProcessInfo.processInfo.isMacCatalystApp
    }

    static func apply(to windowScene: UIWindowScene) {
        guard isMac else { return }
        if let restrictions = windowScene.sizeRestrictions {
            restrictions.minimumSize = minimumSize
            restrictions.maximumSize = CGSize(width: 10_000, height: 10_000)
        }
        requestPreferredFrame(windowScene)
        relayout(windowScene)
        // AppKit restores the last SceneWindow after UIKit connects, which can
        // shrink the window back to a phone-sized box. Keep asking until the
        // host window is a real desktop size.
        for delay in [0.2, 0.6, 1.2, 2.0, 3.5] {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
                requestPreferredFrame(windowScene)
                relayout(windowScene)
            }
        }
    }

    private static func relayout(_ windowScene: UIWindowScene) {
        windowScene.windows.forEach { window in
            pinUIKitWindowToHost(window)
            guard let root = window.rootViewController?.view else { return }
            layoutScaledRoot(root, in: window.bounds)
            root.setNeedsLayout()
            root.layoutIfNeeded()
        }
    }

    /// Lays the web root out at 1/webZoom of `bounds` and scales it back up to fill.
    /// WKWebView pageZoom and viewport initial-scale only change the paint on
    /// iPad-on-Mac, leaving fixed chrome laid out past the window edge.
    /// Returns true when the CSS viewport size changed.
    @discardableResult
    static func layoutScaledRoot(_ root: UIView, in bounds: CGRect) -> Bool {
        let size = CGSize(width: bounds.width / webZoom, height: bounds.height / webZoom)
        root.autoresizingMask = []
        let scale = CGAffineTransform(scaleX: webZoom, y: webZoom)
        if root.transform != scale {
            root.transform = scale
        }
        let resized = root.bounds.size != size
        if resized {
            root.bounds = CGRect(origin: .zero, size: size)
        }
        let center = CGPoint(x: bounds.midX, y: bounds.midY)
        if root.center != center {
            root.center = center
        }
        return resized
    }

    static func pinUIKitWindowToHost(_ window: UIWindow?) {
        guard isMac, let window else { return }
        if let host = window.superview, window.frame != host.bounds {
            window.frame = host.bounds
        } else if window.frame.origin != .zero {
            window.frame.origin = .zero
        }
    }

    private static func requestPreferredFrame(_ windowScene: UIWindowScene) {
        let window = windowScene.windows.first
        let uiSize = window?.bounds.size ?? .zero
        let hostSize = appKitContentSize() ?? uiSize
        // Trust the AppKit host size. UIKit can still report an iPad canvas
        // while the Mac window itself stays small.
        if hostSize.width >= minimumSize.width, hostSize.height >= minimumSize.height {
            return
        }
        // Don't clamp to windowScene.screen — on Mac that can still report an
        // iPad-sized canvas and would keep the window small.
        let frame = CGRect(
            x: 72,
            y: 56,
            width: preferredSize.width,
            height: preferredSize.height
        )
        if #available(iOS 16.0, *) {
            requestMacGeometry(windowScene, frame: frame)
        }
        // Screen coordinates belong on the AppKit host. Putting them on the
        // UIWindow insets the scene and leaves a dark margin around the UI.
        pinUIKitWindowToHost(window)
        resizeAppKitWindows(to: preferredSize)
        NSLog("[Cirrus] Mac window UIKit \(uiSize) AppKit \(appKitContentSize() ?? .zero) wanted \(preferredSize)")
    }

    /// iOS apps on Mac are hosted in AppKit windows; UIKit geometry requests are often ignored.
    private static func resizeAppKitWindows(to size: CGSize) {
        let windows = appKitWindows()
        NSLog("[Cirrus] AppKit windows: %d", windows.count)
        for host in windows {
            guard host.responds(to: NSSelectorFromString("setContentSize:")) else { continue }
            if bool(host, "isMiniaturized") { continue }
            callFlag(host, "setRestorable:", false)
            callSize(host, "setMinSize:", minimumSize)
            callSize(host, "setContentMinSize:", minimumSize)
            callSize(host, "setContentSize:", size)
            growAppKitFrame(host, to: size)
        }
    }

    private static func appKitContentSize() -> CGSize? {
        for host in appKitWindows() {
            if bool(host, "isMiniaturized") { continue }
            if let frame = rect(host, "frame"), frame.width > 1, frame.height > 1 {
                return frame.size
            }
        }
        return nil
    }

    private static func appKitWindows() -> [NSObject] {
        guard let appClass = NSClassFromString("NSApplication") as? NSObject.Type else {
            NSLog("[Cirrus] NSApplication missing on this Mac host")
            return []
        }
        let shared = NSSelectorFromString("sharedApplication")
        guard appClass.responds(to: shared),
              let app = appClass.perform(shared)?.takeUnretainedValue() as? NSObject
        else { return [] }
        var windows: [NSObject] = []
        if let listed = app.perform(NSSelectorFromString("windows"))?.takeUnretainedValue() as? [NSObject] {
            windows.append(contentsOf: listed)
        }
        for key in ["keyWindow", "mainWindow"] {
            if let host = app.perform(NSSelectorFromString(key))?.takeUnretainedValue() as? NSObject,
               !windows.contains(where: { $0 === host })
            {
                windows.append(host)
            }
        }
        return windows
    }

    private static func growAppKitFrame(_ window: NSObject, to size: CGSize) {
        guard var frame = rect(window, "frame") else { return }
        if frame.width >= size.width, frame.height >= size.height { return }
        frame.size.width = max(frame.size.width, size.width)
        frame.size.height = max(frame.size.height, size.height)
        let sel = NSSelectorFromString("setFrame:display:")
        guard window.responds(to: sel) else { return }
        typealias Fn = @convention(c) (NSObject, Selector, CGRect, Bool) -> Void
        unsafeBitCast(window.method(for: sel), to: Fn.self)(window, sel, frame, true)
    }

    private static func rect(_ object: NSObject, _ name: String) -> CGRect? {
        let sel = NSSelectorFromString(name)
        guard object.responds(to: sel) else { return nil }
        typealias Fn = @convention(c) (NSObject, Selector) -> CGRect
        return unsafeBitCast(object.method(for: sel), to: Fn.self)(object, sel)
    }

    private static func bool(_ object: NSObject, _ name: String) -> Bool {
        let sel = NSSelectorFromString(name)
        guard object.responds(to: sel) else { return false }
        typealias Fn = @convention(c) (NSObject, Selector) -> Bool
        return unsafeBitCast(object.method(for: sel), to: Fn.self)(object, sel)
    }

    private static func callSize(_ window: NSObject, _ name: String, _ size: CGSize) {
        let sel = NSSelectorFromString(name)
        guard window.responds(to: sel) else { return }
        typealias Fn = @convention(c) (NSObject, Selector, CGSize) -> Void
        unsafeBitCast(window.method(for: sel), to: Fn.self)(window, sel, size)
    }

    private static func callFlag(_ window: NSObject, _ name: String, _ value: Bool) {
        let sel = NSSelectorFromString(name)
        guard window.responds(to: sel) else { return }
        typealias Fn = @convention(c) (NSObject, Selector, Bool) -> Void
        unsafeBitCast(window.method(for: sel), to: Fn.self)(window, sel, value)
    }

    @available(iOS 16.0, *)
    private static func requestMacGeometry(_ windowScene: UIWindowScene, frame: CGRect) {
        // GeometryPreferencesMac is Catalyst-only in the iOS SDK headers, but the
        // runtime class exists for iOS apps running on Mac.
        guard let cls = NSClassFromString("UIWindowSceneGeometryPreferencesMac") as? NSObject.Type else {
            return
        }
        let prefs = cls.init()
        prefs.setValue(NSValue(cgRect: frame), forKey: "systemFrame")
        guard let geometry = prefs as? UIWindowScene.GeometryPreferences else { return }
        windowScene.requestGeometryUpdate(geometry) { error in
            NSLog("[Cirrus] Mac window resize failed: \(error)")
        }
    }
}
