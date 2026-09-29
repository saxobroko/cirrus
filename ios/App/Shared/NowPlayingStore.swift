import Foundation
import WidgetKit

/// Compiled into both the app and the widget extension; they share state
/// through the App Group container.
enum CirrusShared {
    static let appGroup = "group.io.github.saxonbrooker.cirrus"
    static let nowPlayingWidgetKind = "CirrusNowPlaying"
}

struct NowPlayingSnapshot: Codable, Equatable {
    var songId: String
    var title: String
    var artist: String
    var album: String
    var isPlaying: Bool
    /// Seconds into the track at `updatedAt`.
    var position: Double
    var duration: Double
    var updatedAt: Date

    func position(at date: Date) -> Double {
        guard isPlaying else { return position }
        let live = position + date.timeIntervalSince(updatedAt)
        return duration > 0 ? min(duration, live) : live
    }

    var startDate: Date { updatedAt.addingTimeInterval(-position) }
    var endDate: Date { startDate.addingTimeInterval(max(duration, 1)) }
}

struct NowPlayingArtwork: Codable, Equatable {
    var songId: String
    /// Average cover colour, 0...1 RGB.
    var tint: [Double]
}

enum NowPlayingStore {
    private static let snapshotKey = "nowPlaying.snapshot"
    private static let artworkKey = "nowPlaying.artwork"

    static var defaults: UserDefaults? { UserDefaults(suiteName: CirrusShared.appGroup) }

    static var artworkURL: URL? {
        FileManager.default
            .containerURL(forSecurityApplicationGroupIdentifier: CirrusShared.appGroup)?
            .appendingPathComponent("now-playing-artwork.jpg")
    }

    static func load() -> NowPlayingSnapshot? {
        guard let data = defaults?.data(forKey: snapshotKey) else { return nil }
        return try? JSONDecoder().decode(NowPlayingSnapshot.self, from: data)
    }

    static func save(_ snapshot: NowPlayingSnapshot) {
        guard let data = try? JSONEncoder().encode(snapshot) else { return }
        defaults?.set(data, forKey: snapshotKey)
    }

    static func loadArtwork() -> NowPlayingArtwork? {
        guard let data = defaults?.data(forKey: artworkKey) else { return nil }
        return try? JSONDecoder().decode(NowPlayingArtwork.self, from: data)
    }

    static func saveArtwork(_ artwork: NowPlayingArtwork) {
        guard let data = try? JSONEncoder().encode(artwork) else { return }
        defaults?.set(data, forKey: artworkKey)
    }

    static func clear() {
        defaults?.removeObject(forKey: snapshotKey)
        defaults?.removeObject(forKey: artworkKey)
        if let url = artworkURL { try? FileManager.default.removeItem(at: url) }
    }

    static func reloadWidgets() {
        WidgetCenter.shared.reloadTimelines(ofKind: CirrusShared.nowPlayingWidgetKind)
    }
}
