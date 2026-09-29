import Capacitor
import UIKit

class CirrusBridgeViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(NowPlayingWidgetPlugin())
    }
}
