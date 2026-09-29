import CarPlay
import UIKit

/// Fetches list artwork natively. The web player supplies authenticated URLs
/// plus the Cloudflare Access headers they need.
final class CarPlayArtwork {
    static let shared = CarPlayArtwork()

    private let cache = NSCache<NSString, UIImage>()
    private let session: URLSession = {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 15
        config.requestCachePolicy = .returnCacheDataElseLoad
        return URLSession(configuration: config)
    }()

    private var pixelSize: CGFloat {
        let points = CPListItem.maximumImageSize
        return max(points.width, points.height) * 3
    }

    /// `completion` runs on the main queue and only on success.
    func load(_ urlString: String, headers: [String: String], completion: @escaping (UIImage) -> Void) {
        if let cached = cache.object(forKey: urlString as NSString) {
            completion(cached)
            return
        }
        guard let url = URL(string: urlString) else { return }
        var request = URLRequest(url: url)
        headers.forEach { request.setValue($0.value, forHTTPHeaderField: $0.key) }
        let target = pixelSize
        session.dataTask(with: request) { [weak self] data, response, _ in
            guard let data,
                  (response as? HTTPURLResponse).map({ (200..<300).contains($0.statusCode) }) ?? false,
                  let image = UIImage(data: data),
                  let scaled = Self.downscale(image, to: target) else { return }
            self?.cache.setObject(scaled, forKey: urlString as NSString)
            DispatchQueue.main.async { completion(scaled) }
        }.resume()
    }

    /// Rounded tile with a white SF Symbol, for action rows like Shuffle.
    static func symbolTile(_ name: String) -> UIImage? {
        let side = max(CPListItem.maximumImageSize.width, CPListItem.maximumImageSize.height)
        let size = CGSize(width: side, height: side)
        let config = UIImage.SymbolConfiguration(pointSize: side * 0.42, weight: .semibold)
        guard let symbol = UIImage(systemName: name, withConfiguration: config)?
            .withTintColor(.white, renderingMode: .alwaysOriginal) else { return nil }
        return UIGraphicsImageRenderer(size: size).image { _ in
            UIColor(red: 0.16, green: 0.18, blue: 0.24, alpha: 1).setFill()
            UIBezierPath(roundedRect: CGRect(origin: .zero, size: size), cornerRadius: side * 0.18).fill()
            let origin = CGPoint(
                x: (size.width - symbol.size.width) / 2,
                y: (size.height - symbol.size.height) / 2
            )
            symbol.draw(at: origin)
        }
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
}
