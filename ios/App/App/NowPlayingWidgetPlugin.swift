import Capacitor
import UIKit

@objc(NowPlayingWidgetPlugin)
public class NowPlayingWidgetPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "NowPlayingWidgetPlugin"
    public let jsName = "NowPlayingWidget"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "update", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setArtwork", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clear", returnType: CAPPluginReturnPromise),
    ]

    /// Widgets reject oversized images; this is plenty for a medium widget @3x.
    private static let artworkPixels: CGFloat = 360

    override public func load() {
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(onWidgetCommand(_:)),
            name: .cirrusWidgetCommand,
            object: nil
        )
        if let pending = WidgetCommand.takePending() {
            deliver(pending.rawValue)
        }
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    @objc private func onWidgetCommand(_ notification: Notification) {
        guard let action = notification.userInfo?["action"] as? String else { return }
        WidgetCommand.clearPending()
        deliver(action)
    }

    private func deliver(_ action: String) {
        notifyListeners("command", data: ["action": action], retainUntilConsumed: true)
    }

    @objc func update(_ call: CAPPluginCall) {
        guard let songId = call.getString("songId"), !songId.isEmpty else {
            call.reject("songId is required")
            return
        }
        let snapshot = NowPlayingSnapshot(
            songId: songId,
            title: call.getString("title") ?? "",
            artist: call.getString("artist") ?? "",
            album: call.getString("album") ?? "",
            isPlaying: call.getBool("isPlaying") ?? false,
            position: max(0, call.getDouble("position") ?? 0),
            duration: max(0, call.getDouble("duration") ?? 0),
            updatedAt: Date()
        )
        NowPlayingStore.save(snapshot)
        NowPlayingStore.reloadWidgets()
        call.resolve()
    }

    @objc func setArtwork(_ call: CAPPluginCall) {
        guard let songId = call.getString("songId"),
              let dataUrl = call.getString("dataUrl") else {
            call.reject("songId and dataUrl are required")
            return
        }
        DispatchQueue.global(qos: .utility).async {
            guard let image = Self.decode(dataUrl: dataUrl),
                  let scaled = Self.downscale(image, to: Self.artworkPixels),
                  let jpeg = scaled.jpegData(compressionQuality: 0.85),
                  let url = NowPlayingStore.artworkURL else {
                DispatchQueue.main.async { call.reject("Could not decode artwork") }
                return
            }
            do {
                try jpeg.write(to: url, options: .atomic)
            } catch {
                DispatchQueue.main.async { call.reject("Could not write artwork", nil, error) }
                return
            }
            NowPlayingStore.saveArtwork(
                NowPlayingArtwork(songId: songId, tint: Self.averageColor(of: scaled))
            )
            if NowPlayingStore.load()?.songId == songId {
                NowPlayingStore.reloadWidgets()
            }
            DispatchQueue.main.async { call.resolve() }
        }
    }

    @objc func clear(_ call: CAPPluginCall) {
        NowPlayingStore.clear()
        NowPlayingStore.reloadWidgets()
        call.resolve()
    }

    private static func decode(dataUrl: String) -> UIImage? {
        let base64 = dataUrl.split(separator: ",", maxSplits: 1).last.map(String.init) ?? dataUrl
        guard let data = Data(base64Encoded: base64, options: .ignoreUnknownCharacters) else { return nil }
        return UIImage(data: data)
    }

    private static func downscale(_ image: UIImage, to maxPixels: CGFloat) -> UIImage? {
        let size = image.size
        guard size.width > 0, size.height > 0 else { return nil }
        let scale = min(1, maxPixels / max(size.width, size.height))
        let target = CGSize(width: floor(size.width * scale), height: floor(size.height * scale))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        return UIGraphicsImageRenderer(size: target, format: format).image { _ in
            image.draw(in: CGRect(origin: .zero, size: target))
        }
    }

    private static func averageColor(of image: UIImage) -> [Double] {
        guard let cg = image.cgImage else { return [0.2, 0.2, 0.25] }
        var pixel = [UInt8](repeating: 0, count: 4)
        let drawn: Bool = pixel.withUnsafeMutableBytes { buffer in
            guard let ctx = CGContext(
                data: buffer.baseAddress,
                width: 1,
                height: 1,
                bitsPerComponent: 8,
                bytesPerRow: 4,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ) else { return false }
            ctx.interpolationQuality = .medium
            ctx.draw(cg, in: CGRect(x: 0, y: 0, width: 1, height: 1))
            return true
        }
        guard drawn else { return [0.2, 0.2, 0.25] }
        return pixel.prefix(3).map { Double($0) / 255 }
    }
}
