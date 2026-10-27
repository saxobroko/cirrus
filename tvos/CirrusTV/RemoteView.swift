import SwiftUI

struct RemoteView: View {
    @ObservedObject var player: PlayerModel

    var body: some View {
        ZStack {
            background
            HStack(alignment: .center, spacing: 48) {
                leftPane
                    .frame(maxWidth: .infinity)
                lyricsPane
                    .frame(maxWidth: .infinity)
            }
            .padding(48)
        }
    }

    private var background: some View {
        Group {
            if let url = player.coverURL {
                AsyncImage(url: url) { phase in
                    switch phase {
                    case .success(let img):
                        img.resizable().scaledToFill().blur(radius: 48).opacity(0.45)
                    default:
                        Color.black
                    }
                }
            } else {
                Color(red: 0.02, green: 0.03, blue: 0.05)
            }
        }
        .ignoresSafeArea()
        .overlay(Color.black.opacity(0.35))
    }

    private var leftPane: some View {
        VStack(alignment: .leading, spacing: 20) {
            cover
            Text(player.statusText.uppercased())
                .font(.caption.weight(.semibold))
                .tracking(2)
                .foregroundStyle(.white.opacity(0.55))
            Text(player.presenceStatus)
                .font(.caption)
                .foregroundStyle(.white.opacity(0.4))
            Text(player.currentSong?.title ?? "Nothing playing")
                .font(.system(size: 44, weight: .bold))
                .foregroundStyle(.white)
                .lineLimit(2)
            Text(player.currentSong?.artist ?? "Cast from your iPhone")
                .font(.title2)
                .foregroundStyle(.white.opacity(0.85))
            if let album = player.currentSong?.album {
                let year = player.currentSong?.year.map(String.init)
                Text([album, year].compactMap { $0 }.joined(separator: " · "))
                    .font(.title3)
                    .foregroundStyle(.white.opacity(0.5))
            }
            progress
            transport
        }
    }

    private var cover: some View {
        Group {
            if let url = player.coverURL {
                AsyncImage(url: url) { phase in
                    switch phase {
                    case .success(let img):
                        img.resizable().scaledToFit()
                    default:
                        placeholderCover
                    }
                }
            } else {
                placeholderCover
            }
        }
        .frame(maxWidth: 420, maxHeight: 420)
        .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        .shadow(color: .black.opacity(0.45), radius: 24, y: 12)
    }

    private var placeholderCover: some View {
        RoundedRectangle(cornerRadius: 18, style: .continuous)
            .fill(Color.white.opacity(0.08))
            .overlay {
                Image(systemName: "music.note")
                    .font(.system(size: 64))
                    .foregroundStyle(.white.opacity(0.35))
            }
            .aspectRatio(1, contentMode: .fit)
    }

    private var progress: some View {
        VStack(spacing: 8) {
            ProgressView(value: player.duration > 0 ? min(1, player.currentTime / player.duration) : 0)
                .tint(.white)
            HStack {
                Text(formatTime(player.currentTime))
                Spacer()
                Text(formatTime(player.duration))
            }
            .font(.caption.monospacedDigit())
            .foregroundStyle(.white.opacity(0.55))
        }
        .padding(.top, 8)
    }

    private var transport: some View {
        HStack(spacing: 28) {
            Button { player.prev() } label: {
                Image(systemName: "backward.fill").font(.title)
            }
            Button { player.togglePlay() } label: {
                Image(systemName: player.isPlaying ? "pause.fill" : "play.fill")
                    .font(.system(size: 40))
            }
            Button { player.next() } label: {
                Image(systemName: "forward.fill").font(.title)
            }
        }
        .padding(.top, 8)
    }

    private var lyricsPane: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Lyrics")
                .font(.caption.weight(.semibold))
                .tracking(2)
                .foregroundStyle(.white.opacity(0.45))

            if player.lyricLines.isEmpty {
                Text(player.lyricsStatus.isEmpty
                       ? (player.currentSong == nil ? "Cast a song to see lyrics" : "No lyrics for this track")
                       : player.lyricsStatus)
                    .font(.title3)
                    .foregroundStyle(.white.opacity(0.55))
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 18) {
                            ForEach(Array(player.lyricLines.enumerated()), id: \.offset) { index, line in
                                lyricRow(line, active: index == player.activeLyricIndex)
                                    .id(index)
                            }
                        }
                        .padding(.vertical, 8)
                    }
                    .onChange(of: player.activeLyricIndex) { _, idx in
                        withAnimation(.easeInOut(duration: 0.35)) {
                            proxy.scrollTo(idx, anchor: .center)
                        }
                    }
                }
            }
        }
        .padding(28)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(
            RoundedRectangle(cornerRadius: 24, style: .continuous)
                .fill(Color.white.opacity(0.08))
        )
        .focusSection()
    }

    private func lyricRow(_ line: LyricLineDTO, active: Bool) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(line.text)
                .font(.system(size: active ? 36 : 28, weight: active ? .bold : .regular))
                .foregroundStyle(.white.opacity(active ? 1 : 0.38))
                .multilineTextAlignment(.leading)
            if let tr = line.translation, !tr.isEmpty {
                Text(tr)
                    .font(.system(size: active ? 24 : 20, weight: .regular))
                    .foregroundStyle(.white.opacity(active ? 0.7 : 0.28))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .scaleEffect(active ? 1.02 : 1, anchor: .leading)
        .animation(.easeInOut(duration: 0.25), value: active)
    }

    private func formatTime(_ t: Double) -> String {
        guard t.isFinite, t >= 0 else { return "0:00" }
        let s = Int(t.rounded())
        return String(format: "%d:%02d", s / 60, s % 60)
    }
}
