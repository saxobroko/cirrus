import AppIntents
import SwiftUI
import WidgetKit

private let appBackground = Color(red: 0.02, green: 0.027, blue: 0.051) // #05070d
private let nowPlayingURL = URL(string: "cirrus://now-playing")!

struct NowPlayingEntry: TimelineEntry {
    let date: Date
    let snapshot: NowPlayingSnapshot?
    let artwork: UIImage?
    let tint: Color

    static func current() -> NowPlayingEntry {
        let snapshot = NowPlayingStore.load()
        var artwork: UIImage?
        var tint = Color(red: 0.45, green: 0.5, blue: 0.95)
        if let snapshot, let info = NowPlayingStore.loadArtwork(), info.songId == snapshot.songId {
            if let url = NowPlayingStore.artworkURL {
                artwork = UIImage(contentsOfFile: url.path)
            }
            if info.tint.count == 3 {
                tint = Color(red: info.tint[0], green: info.tint[1], blue: info.tint[2])
            }
        }
        return NowPlayingEntry(date: Date(), snapshot: snapshot, artwork: artwork, tint: tint)
    }

    static let placeholder = NowPlayingEntry(
        date: Date(),
        snapshot: NowPlayingSnapshot(
            songId: "placeholder",
            title: "Song Title",
            artist: "Artist",
            album: "Album",
            isPlaying: false,
            position: 72,
            duration: 214,
            updatedAt: Date()
        ),
        artwork: nil,
        tint: Color(red: 0.45, green: 0.5, blue: 0.95)
    )
}

struct NowPlayingProvider: TimelineProvider {
    func placeholder(in context: Context) -> NowPlayingEntry { .placeholder }

    func getSnapshot(in context: Context, completion: @escaping (NowPlayingEntry) -> Void) {
        let entry = NowPlayingEntry.current()
        completion(context.isPreview && entry.snapshot == nil ? .placeholder : entry)
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<NowPlayingEntry>) -> Void) {
        // The app pushes a reload whenever the track or play state changes.
        completion(Timeline(entries: [.current()], policy: .never))
    }
}

// MARK: - Pieces

private extension Image {
    /// Tinted / clear Home Screens otherwise flatten the cover to a solid silhouette.
    @ViewBuilder
    func coverRendering() -> some View {
        if #available(iOS 18.0, *) {
            self.widgetAccentedRenderingMode(.desaturated)
        } else {
            self
        }
    }
}

private struct Artwork: View {
    @Environment(\.widgetRenderingMode) private var renderingMode
    let image: UIImage?
    let tint: Color
    var cornerRadius: CGFloat = 12

    var body: some View {
        let fullColor = renderingMode == .fullColor
        ZStack {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .coverRendering()
                    .aspectRatio(contentMode: .fill)
            } else {
                LinearGradient(
                    colors: fullColor
                        ? [tint.opacity(0.9), tint.opacity(0.35)]
                        : [.white.opacity(0.22), .white.opacity(0.1)],
                    startPoint: .topLeading,
                    endPoint: .bottomTrailing
                )
                Image(systemName: "music.note")
                    .font(.system(size: 22, weight: .semibold))
                    .foregroundStyle(.white.opacity(0.85))
            }
        }
        .aspectRatio(1, contentMode: .fit)
        .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
    }
}

private struct TrackProgress: View {
    let snapshot: NowPlayingSnapshot
    let tint: Color

    var body: some View {
        Group {
            if snapshot.duration <= 0 {
                ProgressView(value: 0)
            } else if snapshot.isPlaying {
                ProgressView(timerInterval: snapshot.startDate...snapshot.endDate, countsDown: false) {
                    EmptyView()
                } currentValueLabel: {
                    EmptyView()
                }
            } else {
                ProgressView(value: min(snapshot.position, snapshot.duration), total: snapshot.duration)
            }
        }
        .progressViewStyle(.linear)
        .tint(tint)
    }
}

private struct ControlButton<I: AppIntent>: View {
    @Environment(\.widgetRenderingMode) private var renderingMode
    let intent: I
    let systemName: String
    var size: CGFloat = 17
    var prominent = false

    var body: some View {
        // Tinted modes render every opaque pixel in one colour, so a dark
        // glyph on a white disc would vanish; use a translucent disc instead.
        let fullColor = renderingMode == .fullColor
        Button(intent: intent) {
            Image(systemName: systemName)
                .font(.system(size: size, weight: .bold))
                .foregroundStyle(prominent && fullColor ? Color.black : Color.white)
                .frame(width: prominent ? 38 : 32, height: prominent ? 38 : 32)
                .background {
                    if prominent { Circle().fill(.white.opacity(fullColor ? 1 : 0.22)) }
                }
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
    }
}

private struct EmptyState: View {
    var compact = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Image(systemName: "music.note")
                .font(.system(size: compact ? 20 : 24, weight: .semibold))
                .foregroundStyle(.white.opacity(0.7))
            Spacer(minLength: 0)
            Text("Nothing playing")
                .font(.headline)
                .foregroundStyle(.white)
            Text("Open Cirrus to start listening")
                .font(.caption)
                .foregroundStyle(.white.opacity(0.6))
                .lineLimit(2)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }
}

// MARK: - Families

private struct SmallView: View {
    let entry: NowPlayingEntry

    var body: some View {
        if let snapshot = entry.snapshot {
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .top) {
                    Artwork(image: entry.artwork, tint: entry.tint, cornerRadius: 10)
                        .frame(width: 58, height: 58)
                    Spacer(minLength: 4)
                    ControlButton(
                        intent: TogglePlaybackIntent(),
                        systemName: snapshot.isPlaying ? "pause.fill" : "play.fill",
                        size: 15,
                        prominent: true
                    )
                }
                Spacer(minLength: 6)
                Text(snapshot.title)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(.white)
                    .lineLimit(2)
                Text(snapshot.artist)
                    .font(.caption)
                    .foregroundStyle(.white.opacity(0.65))
                    .lineLimit(1)
                    .padding(.bottom, 6)
                TrackProgress(snapshot: snapshot, tint: .white)
            }
        } else {
            EmptyState(compact: true)
        }
    }
}

private struct MediumView: View {
    let entry: NowPlayingEntry

    var body: some View {
        if let snapshot = entry.snapshot {
            HStack(spacing: 14) {
                Artwork(image: entry.artwork, tint: entry.tint, cornerRadius: 14)
                VStack(alignment: .leading, spacing: 2) {
                    Text(snapshot.isPlaying ? "NOW PLAYING" : "PAUSED")
                        .font(.system(size: 10, weight: .bold))
                        .kerning(0.8)
                        .foregroundStyle(.white.opacity(0.55))
                    Text(snapshot.title)
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(.white)
                        .lineLimit(2)
                    Text(snapshot.artist)
                        .font(.subheadline)
                        .foregroundStyle(.white.opacity(0.7))
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    TrackProgress(snapshot: snapshot, tint: .white)
                        .padding(.bottom, 4)
                    HStack(spacing: 0) {
                        ControlButton(intent: PreviousTrackIntent(), systemName: "backward.fill")
                        Spacer(minLength: 0)
                        ControlButton(
                            intent: TogglePlaybackIntent(),
                            systemName: snapshot.isPlaying ? "pause.fill" : "play.fill",
                            prominent: true
                        )
                        Spacer(minLength: 0)
                        ControlButton(intent: NextTrackIntent(), systemName: "forward.fill")
                    }
                }
            }
        } else {
            EmptyState()
        }
    }
}

private struct RectangularView: View {
    let entry: NowPlayingEntry

    var body: some View {
        if let snapshot = entry.snapshot {
            VStack(alignment: .leading, spacing: 1) {
                Label {
                    Text(snapshot.title).font(.headline).lineLimit(1)
                } icon: {
                    Image(systemName: snapshot.isPlaying ? "waveform" : "pause.fill")
                }
                Text(snapshot.artist)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                TrackProgress(snapshot: snapshot, tint: .primary)
            }
            .widgetAccentable()
        } else {
            Label("Nothing playing", systemImage: "music.note")
                .font(.headline)
        }
    }
}

private struct CircularView: View {
    let entry: NowPlayingEntry

    var body: some View {
        ZStack {
            AccessoryWidgetBackground()
            if let snapshot = entry.snapshot, snapshot.duration > 0 {
                Group {
                    if snapshot.isPlaying {
                        ProgressView(timerInterval: snapshot.startDate...snapshot.endDate, countsDown: false) {
                            EmptyView()
                        } currentValueLabel: {
                            Image(systemName: "waveform")
                        }
                    } else {
                        ProgressView(value: min(snapshot.position, snapshot.duration), total: snapshot.duration) {
                            EmptyView()
                        } currentValueLabel: {
                            Image(systemName: "pause.fill")
                        }
                    }
                }
                .progressViewStyle(.circular)
            } else {
                Image(systemName: "music.note")
                    .font(.system(size: 20, weight: .semibold))
            }
        }
        .widgetAccentable()
    }
}

private struct InlineView: View {
    let entry: NowPlayingEntry

    var body: some View {
        if let snapshot = entry.snapshot {
            Label("\(snapshot.title) · \(snapshot.artist)", systemImage: snapshot.isPlaying ? "waveform" : "pause.fill")
        } else {
            Label("Cirrus", systemImage: "music.note")
        }
    }
}

struct NowPlayingWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: NowPlayingEntry

    var body: some View {
        content
            .widgetURL(nowPlayingURL)
            .containerBackground(for: .widget) { background }
    }

    @ViewBuilder
    private var content: some View {
        switch family {
        case .systemMedium: MediumView(entry: entry)
        case .accessoryRectangular: RectangularView(entry: entry)
        case .accessoryCircular: CircularView(entry: entry)
        case .accessoryInline: InlineView(entry: entry)
        default: SmallView(entry: entry)
        }
    }

    @ViewBuilder
    private var background: some View {
        switch family {
        case .systemSmall, .systemMedium:
            ZStack {
                appBackground
                LinearGradient(
                    colors: [entry.tint.opacity(entry.snapshot == nil ? 0.25 : 0.55), entry.tint.opacity(0.12)],
                    startPoint: .topLeading,
                    endPoint: .bottomTrailing
                )
                LinearGradient(
                    colors: [.clear, .black.opacity(0.35)],
                    startPoint: .top,
                    endPoint: .bottom
                )
            }
        default:
            Color.clear
        }
    }
}

struct NowPlayingWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: CirrusShared.nowPlayingWidgetKind, provider: NowPlayingProvider()) { entry in
            NowPlayingWidgetView(entry: entry)
        }
        .configurationDisplayName("Now Playing")
        .description("See what's playing and control Cirrus.")
        .supportedFamilies([
            .systemSmall,
            .systemMedium,
            .accessoryRectangular,
            .accessoryCircular,
            .accessoryInline,
        ])
    }
}

#Preview(as: .systemMedium) {
    NowPlayingWidget()
} timeline: {
    NowPlayingEntry.placeholder
}
