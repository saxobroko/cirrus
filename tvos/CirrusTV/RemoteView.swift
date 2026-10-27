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
        GeometryReader { geo in
            let padX: CGFloat = 56
            let padY: CGFloat = 40
            let gap: CGFloat = 48
            let contentW = geo.size.width - padX * 2
            let contentH = geo.size.height - padY * 2
            // Player column ~42% like remote-desk; cover sized to vh like `min(100%, 44vh, 460px)`.
            let playerW = min(520, contentW * 0.42)
            let coverSize = min(playerW, contentH * 0.44, 460)

            ZStack {
                background
                HStack(alignment: .center, spacing: gap) {
                    playerColumn(coverSize: coverSize, width: playerW)
                        .frame(width: playerW, height: contentH, alignment: .center)

                    lyricsColumn
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                .padding(.horizontal, padX)
                .padding(.vertical, padY)
                .frame(width: geo.size.width, height: geo.size.height)
            }
        }
        .ignoresSafeArea()
        .onAppear {
            if focused == nil { focused = .play }
        }
    }

    // MARK: - Background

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

    // MARK: - Player column (remote-desk-player)

    private func playerColumn(coverSize: CGFloat, width: CGFloat) -> some View {
        VStack(spacing: 18) {
            cover(size: coverSize)
            meta
                .frame(width: width, alignment: .leading)
            dock
                .frame(width: width)
        }
        // Fixed intrinsic height — never compress the cover to fit lyrics.
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: width)
    }

    private func cover(size: CGFloat) -> some View {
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
        .frame(width: size, height: size)
        .clipped()
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .shadow(color: .black.opacity(0.55), radius: 40, y: 18)
        .layoutPriority(10)
    }

    private var placeholderCover: some View {
        ZStack {
            Color.white.opacity(0.06)
            Image(systemName: "music.note")
                .font(.system(size: 56))
                .foregroundStyle(.white.opacity(0.35))
        }
    }

    private var meta: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Playing on \(player.deviceName)")
                .font(.system(size: 13, weight: .semibold))
                .tracking(1.4)
                .textCase(.uppercase)
                .foregroundStyle(.white.opacity(0.5))
            Text(player.currentSong?.title ?? "Nothing playing")
                .font(.system(size: 30, weight: .bold))
                .foregroundStyle(.white)
                .lineLimit(2)
                .minimumScaleFactor(0.85)
            Text(player.currentSong?.artist ?? "Cast from your iPhone")
                .font(.system(size: 18, weight: .medium))
                .foregroundStyle(.white.opacity(0.8))
                .lineLimit(1)
            if let album = player.currentSong?.album {
                let year = player.currentSong?.year.map(String.init)
                Text([album, year].compactMap { $0 }.joined(separator: " · "))
                    .font(.system(size: 14))
                    .foregroundStyle(.white.opacity(0.5))
                    .lineLimit(1)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var dock: some View {
        VStack(spacing: 12) {
            progress
            transport
            volumeRow
        }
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
            Spacer(minLength: 8)
            chromeIcon("backward.fill", field: .prev, size: 26) {
                player.prev()
            }
            playButton
                .padding(.horizontal, 18)
            chromeIcon("forward.fill", field: .next, size: 26) {
                player.next()
            }
            Spacer(minLength: 8)
            chromeIcon(repeatSymbol, field: .repeatMode, on: player.repeatMode != "off") {
                player.cycleRepeat()
            }
        }
        .frame(height: 72)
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
            .frame(width: 72, height: 72)
            .scaleEffect(focused == .play ? 1.08 : 1)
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
                    .frame(width: 32, height: 32)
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
            .frame(height: 4)
            .frame(maxHeight: 28)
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

            Image(systemName: "speaker.wave.3.fill")
                .font(.system(size: 15))
                .foregroundStyle(.white.opacity(0.55))
                .frame(width: 28)
        }
        .frame(height: 32)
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
                .frame(width: 44, height: 44)
                .scaleEffect(focused == field ? 1.12 : 1)
        }
        .buttonStyle(RemotePlainButtonStyle())
        .focused($focused, equals: field)
        .focusEffectDisabled()
    }

    // MARK: - Lyrics column

    private var lyricsColumn: some View {
        VStack(alignment: .leading, spacing: 12) {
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
                        LazyVStack(alignment: .leading, spacing: 16) {
                            // Top pad so first lines can scroll to center when active
                            Color.clear.frame(height: 80)
                            ForEach(Array(player.lyricLines.enumerated()), id: \.offset) { index, line in
                                lyricRow(line, active: index == player.activeLyricIndex)
                                    .id(index)
                            }
                            Color.clear.frame(height: 120)
                        }
                        .padding(.trailing, 8)
                    }
                    .onAppear {
                        if player.followLyrics {
                            proxy.scrollTo(player.activeLyricIndex, anchor: UnitPoint(x: 0.5, y: 0.4))
                        }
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
            Text(line.text.isEmpty ? " " : line.text)
                .font(.system(size: active ? 36 : 24, weight: active ? .bold : .regular))
                .foregroundStyle(.white.opacity(active ? 1 : 0.28))
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
            if let tr = line.translation, !tr.isEmpty {
                Text(tr)
                    .font(.system(size: active ? 22 : 18))
                    .foregroundStyle(.white.opacity(active ? 0.65 : 0.18))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .animation(.easeInOut(duration: 0.2), value: active)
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

private struct RemotePlainButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.7 : 1)
    }
}
