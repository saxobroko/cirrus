import Capacitor
import UIKit

class CirrusBridgeViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(NowPlayingWidgetPlugin())
        bridge?.registerPluginInstance(CarPlayPlugin())
        bridge?.registerPluginInstance(NativeStreamPlayerPlugin())
        bridge?.registerPluginInstance(AudioRoutePlugin())
        bridge?.registerPluginInstance(VolumeButtonsPlugin())
        bridge?.registerPluginInstance(OfflineMediaPlugin())
        bridge?.registerPluginInstance(OnDeviceAIPlugin())
        bridge?.registerPluginInstance(OrientationPlugin())
    }

    override open var supportedInterfaceOrientations: UIInterfaceOrientationMask {
        OrientationLock.mask
    }

    override open var shouldAutorotate: Bool { true }

    override open func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        fillMacWindow()
        guard MacWindowChrome.isMac else { return }
        preferredContentSize = MacWindowChrome.preferredSize
        if let scene = view.window?.windowScene {
            MacWindowChrome.apply(to: scene)
        }
        bridge?.webView?.evaluateJavaScript(
            "document.documentElement.classList.add('cirrus-mac')"
        )
    }

    override open func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        fillMacWindow()
    }

    /// Capacitor can leave the web view at the launch size after the Mac window grows.
    private func fillMacWindow() {
        guard MacWindowChrome.isMac, let window = view.window else { return }
        MacWindowChrome.pinUIKitWindowToHost(window)
        bridge?.webView?.scrollView.contentInsetAdjustmentBehavior = .never
        if MacWindowChrome.layoutScaledRoot(view, in: window.bounds) {
            bridge?.webView?.evaluateJavaScript("window.dispatchEvent(new Event('resize'))")
        }
    }
}
