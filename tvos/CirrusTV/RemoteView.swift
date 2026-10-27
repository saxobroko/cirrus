import SwiftUI

/// 10-foot remote stage — mirrors desktop `/remote` (cover + dock | lyrics glass).
struct RemoteView: View {
    @ObservedObject var player: PlayerModel
    @FocusState private var focused: FocusField?

    private enum FocusField: Hashable {
        case shuffle, prev, play, next, repeatMode
        case mute, volume
        case offsetMinus, offsetReset, offsetPlus, follow
    }

    var body: some View {
        ZStack {
            background
            HStack(alignment: .center, spacing: 48) {
                playerColumn
                    .frame(maxWidth: 520)
                    .frame(maxWidth: .infinity)
                lyricsColumn
                    .frame(maxWidth: .infinity)
                    .frame(maxHeight: .infinity)
            }
            .padding(.horizontal, 64)
            .padding(.vertical, 48)
        }
        .onAppear {
            if focused == nil { focused = .play }
        }
    }

    // MARK: - Background (remote-desk-bg)

    private var background: some View {
        ZStack {
            Color(red: 0.043, green: 0.043, blue: 0.051)
            if let url = player.coverURL {
                AsyncImage(url: url) { phase in
                    if case .success(let img) = phase {
                        img
                            .resizable()
                            .scaledToFill()
                            .blur(radius: 80)
                            .saturation(1.4)
                            .opacity(0.45)
                            .scaleEffect(1.12)
                    }
                }
            }
            LinearGradient(
                colors: [
                    Color.black.opacity(0.35),
                    Color.black.opacity(0.82),
                ],
                startPoint: .top,
                endPoint: .bottom
            )
        }
        .ignoresSafeArea()
    }

    // MARK: - Player column

    private var playerColumn: some View {
        VStack(spacing: 20) {
            cover
            meta
            dock
            Spacer(minLength: 0)
        }
        .frame(maxWidth: 460)
    }

    private var cover: some View {
        Group {
            if let url = player.coverURL {
                AsyncImage(url: url) { phase in
                    switch phase {
                    case .success(let img):
                        img.resizable().scaledToFill()
                    default:
                        placeholderCover
                    }
                }
            } else {
                placeholderCover
            }
        }
        .aspectRatio(1, contentMode: .fit)
        .frame(maxWidth: 420)
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .shadow(color: .black.opacity(0.55), radius: 40, y: 18)
    }

    private var placeholderCover: some View {
        RoundedRectangle(cornerRadius: 14, style: .continuous)
            .fill(Color.white.opacity(0.06))
            .overlay {
                Image(systemName: "music.note")
                    .font(.system(size: 56))
                    .foregroundStyle(.white.opacity(0.35))
            }
    }

    private var meta: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Playing on \(player.deviceName)")
                .font(.system(size: 13, weight: .semibold))
                .tracking(1.4)
                .textCase(.uppercase)
                .foregroundStyle(.white.opacity(0.5))
            Text(player.currentSong?.title ?? "Nothing playing")
                .font(.system(size: 32, weight: .bold))
                .foregroundStyle(.white)
                .lineLimit(2)
            Text(player.currentSong?.artist ?? "Cast from your iPhone")
                .font(.system(size: 20, weight: .medium))
                .foregroundStyle(.white.opacity(0.8))
            if let album = player.currentSong?.album {
                let year = player.currentSong?.year.map(String.init)
                Text([album, year].compactMap { $0 }.joined(separator: " · "))
                    .font(.system(size: 15))
                    .foregroundStyle(.white.opacity(0.5))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var dock: some View {
        VStack(spacing: 22) {
            progress
            transport
                .frame(height: 76)
            volumeRow
                .frame(height: 36)
        }
        .frame(maxWidth: .infinity)
    }

    private var progress: some View {
        VStack(spacing: 6) {
            GeometryReader { geo in
                let pct = player.duration > 0
                    ? min(1, max(0, player.currentTime / player.duration))
                    : 0
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.white.opacity(0.22))
                    Capsule()
                        .fill(Color.white)
                        .frame(width: max(4, geo.size.width * pct))
                }
            }
            .frame(height: 4)
            HStack {
                Text(formatTime(player.currentTime))
                Spacer()
                Text(formatTime(player.duration))
            }
            .font(.system(size: 14).monospacedDigit())
            .foregroundStyle(.white.opacity(0.55))
        }
    }

    private var transport: some View {
        HStack(spacing: 0) {
            chromeIcon("shuffle", field: .shuffle, on: player.shuffle) {
                player.toggleShuffle()
            }
            Spacer(minLength: 12)
            chromeIcon("backward.fill", field: .prev, size: 28) {
                player.prev()
            }
            playButton
                .padding(.horizontal, 22)
            chromeIcon("forward.fill", field: .next, size: 28) {
                player.next()
            }
            Spacer(minLength: 12)
            chromeIcon(repeatSymbol, field: .repeatMode, on: player.repeatMode != "off") {
                player.cycleRepeat()
            }
        }
        .padding(.horizontal, 2)
    }

    private var playButton: some View {
        Button { player.togglePlay() } label: {
            ZStack {
                Circle()
                    .fill(Color.white)
                    .frame(width: 64, height: 64)
                Image(systemName: player.isPlaying ? "pause.fill" : "play.fill")
                    .font(.system(size: 26, weight: .bold))
                    .foregroundStyle(.black)
                    .offset(x: player.isPlaying ? 0 : 1.5)
            }
            .frame(width: 80, height: 80)
            .scaleEffect(focused == .play ? 1.1 : 1)
            .opacity(focused == .play ? 1 : 0.96)
        }
        .buttonStyle(RemotePlainButtonStyle())
        .focused($focused, equals: .play)
        .focusEffectDisabled()
    }

    private var repeatSymbol: String {
        player.repeatMode == "one" ? "repeat.1" : "repeat"
    }

    private var volumeRow: some View {
        HStack(spacing: 12) {
            Button { player.toggleMute() } label: {
                Image(systemName: volumeIcon)
                    .font(.system(size: 15))
                    .foregroundStyle(.white.opacity(0.75))
                    .frame(width: 36, height: 36)
                    .scaleEffect(focused == .mute ? 1.12 : 1)
            }
            .buttonStyle(RemotePlainButtonStyle())
            .focused($focused, equals: .mute)
            .focusEffectDisabled()

            GeometryReader { geo in
                let pct = player.muted ? 0 : player.volume
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.white.opacity(0.22))
                    Capsule()
                        .fill(Color.white)
                        .frame(width: max(3, geo.size.width * pct))
                }
                .frame(maxHeight: .infinity, alignment: .center)
                .overlay {
                    if focused == .volume {
                        Capsule()
                            .stroke(Color.white.opacity(0.55), lineWidth: 2)
                            .padding(.vertical, -6)
                    }
                }
            }
            .frame(height: 28)
            .focusable(true)
            .focused($focused, equals: .volume)
            .focusEffectDisabled()
            .onMoveCommand { dir in
                switch dir {
                case .left: player.setVolume(player.volume - 0.05)
                case .right: player.setVolume(player.volume + 0.05)
                default: break
                }
            }
            .onPlayPauseCommand {
                player.toggleMute()
            }

            Image(systemName: "speaker.wave.3.fill")
                .font(.system(size: 15))
                .foregroundStyle(.white.opacity(0.55))
                .frame(width: 28)
        }
        .padding(.horizontal, 2)
    }

    private var volumeIcon: String {
        if player.muted || player.volume <= 0.001 { return "speaker.slash.fill" }
        if player.volume < 0.35 { return "speaker.wave.1.fill" }
        if player.volume < 0.7 { return "speaker.wave.2.fill" }
        return "speaker.wave.3.fill"
    }

    private func chromeIcon(
        _ system: String,
        field: FocusField,
        size: CGFloat = 22,
        on: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: system)
                .font(.system(size: size, weight: .semibold))
                .foregroundStyle(.white.opacity(on || focused == field ? 1 : 0.82))
                .frame(width: 48, height: 48)
                .scaleEffect(focused == field ? 1.12 : 1)
                .opacity(on ? 1 : 0.9)
        }
        .buttonStyle(RemotePlainButtonStyle())
        .focused($focused, equals: field)
        .focusEffectDisabled()
    }

    // MARK: - Lyrics column

    private var lyricsColumn: some View {
        VStack(alignment: .leading, spacing: 14) {
            lyricsHeader
            lyricsBody
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .fill(Color.white.opacity(0.05))
                .overlay(
                    RoundedRectangle(cornerRadius: 20, style: .continuous)
                        .stroke(Color.white.opacity(0.08), lineWidth: 1)
                )
        )
        .focusSection()
    }

    private var lyricsHeader: some View {
        HStack(spacing: 10) {
            Text("Lyrics")
                .font(.system(size: 13, weight: .semibold))
                .tracking(1.6)
                .textCase(.uppercase)
                .foregroundStyle(.white.opacity(0.5))

            Spacer(minLength: 8)

            if player.lyricsSynced, !player.lyricLines.isEmpty {
                HStack(spacing: 2) {
                    offsetChip("−", field: .offsetMinus) { player.nudgeLyricOffset(-0.1) }
                    Button { player.resetLyricOffset() } label: {
                        Text(formatOffset(player.lyricOffset))
                            .font(.system(size: 14, weight: .medium).monospacedDigit())
                            .frame(minWidth: 52, minHeight: 32)
                            .opacity(focused == .offsetReset ? 1 : (player.lyricOffset == 0 ? 0.45 : 0.85))
                    }
                    .buttonStyle(RemotePlainButtonStyle())
                    .focused($focused, equals: .offsetReset)
                    .focusEffectDisabled()
                    .disabled(player.lyricOffset == 0)
                    offsetChip("+", field: .offsetPlus) { player.nudgeLyricOffset(0.1) }
                }
                .foregroundStyle(.white.opacity(0.8))
                .padding(.horizontal, 4)
                .background(Capsule().fill(Color.white.opacity(0.08)))

                Button {
                    player.followLyrics.toggle()
                } label: {
                    Text(player.followLyrics ? "Following" : "Follow")
                        .font(.system(size: 14, weight: .semibold))
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(
                            Capsule().fill(
                                player.followLyrics || focused == .follow
                                    ? Color.white.opacity(0.18)
                                    : Color.white.opacity(0.08)
                            )
                        )
                }
                .buttonStyle(RemotePlainButtonStyle())
                .focused($focused, equals: .follow)
                .focusEffectDisabled()
                .foregroundStyle(.white.opacity(player.followLyrics ? 1 : 0.7))
            }
        }
    }

    private func offsetChip(_ title: String, field: FocusField, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 18, weight: .medium))
                .frame(width: 36, height: 32)
                .opacity(focused == field ? 1 : 0.75)
        }
        .buttonStyle(RemotePlainButtonStyle())
        .focused($focused, equals: field)
        .focusEffectDisabled()
    }

    private var lyricsBody: some View {
        Group {
            if player.lyricLines.isEmpty {
                Text(emptyLyricsCopy)
                    .font(.system(size: 22))
                    .foregroundStyle(.white.opacity(0.45))
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                    .padding(.top, 8)
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 18) {
                            ForEach(Array(player.lyricLines.enumerated()), id: \.offset) { index, line in
                                lyricRow(line, active: index == player.activeLyricIndex)
                                    .id(index)
                            }
                        }
                        .padding(.vertical, 10)
                        .padding(.trailing, 8)
                    }
                    .onChange(of: player.activeLyricIndex) { _, idx in
                        guard player.followLyrics else { return }
                        withAnimation(.easeInOut(duration: 0.35)) {
                            proxy.scrollTo(idx, anchor: UnitPoint(x: 0.5, y: 0.4))
                        }
                    }
                }
            }
        }
    }

    private var emptyLyricsCopy: String {
        if !player.lyricsStatus.isEmpty { return player.lyricsStatus }
        if player.currentSong == nil { return "Cast a song to see lyrics" }
        return "No lyrics for this track"
    }

    private func lyricRow(_ line: LyricLineDTO, active: Bool) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(line.text)
                .font(.system(size: active ? 34 : 24, weight: active ? .bold : .regular))
                .foregroundStyle(.white.opacity(active ? 1 : 0.3))
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
            if let tr = line.translation, !tr.isEmpty {
                Text(tr)
                    .font(.system(size: active ? 22 : 18))
                    .foregroundStyle(.white.opacity(active ? 0.65 : 0.2))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .animation(.easeInOut(duration: 0.22), value: active)
    }

    private func formatTime(_ t: Double) -> String {
        guard t.isFinite, t >= 0 else { return "0:00" }
        let s = Int(t.rounded())
        return String(format: "%d:%02d", s / 60, s % 60)
    }

    private func formatOffset(_ o: Double) -> String {
        let sign = o > 0 ? "+" : ""
        return String(format: "%@%.1fs", sign, o)
    }
}

/// Strip tvOS default platters so chrome matches the web remote.
private struct RemotePlainButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.7 : 1)
    }
}
