import Capacitor
import UIKit

class CirrusBridgeViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(NowPlayingWidgetPlugin())
        bridge?.registerPluginInstance(CarPlayPlugin())
        bridge?.registerPluginInstance(AudioRoutePlugin())
        bridge?.registerPluginInstance(VolumeButtonsPlugin())
        bridge?.registerPluginInstance(OfflineMediaPlugin())
        bridge?.registerPluginInstance(OnDeviceAIPlugin())
    }
}
