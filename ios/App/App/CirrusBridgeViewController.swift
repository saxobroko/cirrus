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
        let bounds = window.bounds
        view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        if view.frame != bounds {
            view.frame = bounds
        }
        guard let webView = bridge?.webView else { return }
        webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        if webView.frame != view.bounds {
            webView.frame = view.bounds
            webView.evaluateJavaScript("window.dispatchEvent(new Event('resize'))")
        }
    }
}
