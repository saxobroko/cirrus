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
}
