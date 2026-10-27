import Foundation
import Combine

@MainActor
final class PlayerModel: ObservableObject {
    @Published var queue: [PresenceSongDTO] = []
    @Published var index: Int = 0
    @Published var isPlaying = false
    @Published var currentTime: Double = 0
    @Published var duration: Double = 0
    @Published var volume: Double = 0.85
    @Published var muted = false
    @Published var shuffle = false
    @Published var repeatMode: String = "all"
    @Published var statusText: String = "Waiting for a cast from your phone…"
    @Published var presenceStatus: String = "Connecting…"
    @Published var coverURL: URL?
    @Published var lyricLines: [LyricLineDTO] = []
    @Published var lyricsSynced = false
    @Published var lyricsStatus: String = ""
    @Published var activeLyricIndex: Int = 0
    @Published var lyricOffset: Double = 0
    @Published var followLyrics = true

    private let api: CirrusAPI
    private var server: MusicServerConfig?
    private let deviceId: String
    let deviceName: String
    private var pollTask: Task<Void, Never>?
    private var publishTask: Task<Void, Never>?
    private var lyricsTask: Task<Void, Never>?
    private var lyricClockTask: Task<Void, Never>?
    private var lyricsSongId: String?
    private let player = TvStreamPlayer.shared

    var currentSong: PresenceSongDTO? {
        guard index >= 0, index < queue.count else { return nil }
        return queue[index]
    }

    init(api: CirrusAPI, server: MusicServerConfig?, deviceId: String, deviceName: String) {
        self.api = api
        self.server = server
        self.deviceId = deviceId
        self.deviceName = deviceName

        player.onStatus = { [weak self] data in
            Task { @MainActor in
                self?.handlePlayerStatus(data)
            }
        }
    }

    func start() {
        pollTask?.cancel()
        publishTask?.cancel()
        lyricClockTask?.cancel()
        pollTask = Task { await pollLoop() }
        publishTask = Task { await publishLoop() }
        lyricClockTask = Task { await lyricClockLoop() }
        Task { await ensureRegistered(force: true) }
    }

    private func ensureRegistered(force: Bool = false) async {
        do {
            try await api.registerPresence(deviceId: deviceId, name: deviceName)
            presenceStatus = "Online — visible in Play on"
            await publishNow(force: true)
        } catch {
            presenceStatus = "Not visible: \(error.localizedDescription)"
            statusText = presenceStatus
        }
    }

    func stop() {
        pollTask?.cancel()
        publishTask?.cancel()
        lyricsTask?.cancel()
        lyricClockTask?.cancel()
        player.stop()
    }

    /// Independent of AVPlayer callbacks — keeps the active lyric lined up with `currentTime`.
    private func lyricClockLoop() async {
        while !Task.isCancelled {
            updateActiveLyric(at: currentTime)
            try? await Task.sleep(nanoseconds: 200_000_000)
        }
    }

    func togglePlay() {
        if isPlaying { pause() } else { resume() }
    }

    func pause() {
        isPlaying = false
        player.pause()
        Task { await publishNow(force: true) }
    }

    func resume() {
        isPlaying = true
        player.resume()
        Task { await publishNow(force: true) }
    }

    func next() {
        guard !queue.isEmpty else { return }
        if index + 1 < queue.count {
            index += 1
        } else if repeatMode != "off" {
            index = 0
        } else {
            pause()
            return
        }
        currentTime = 0
        loadCurrent(autoplay: true)
    }

    func prev() {
        if currentTime > 3 {
            seek(0)
            return
        }
        guard !queue.isEmpty else { return }
        if index > 0 {
            index -= 1
        } else if repeatMode != "off" {
            index = queue.count - 1
        }
        currentTime = 0
        loadCurrent(autoplay: true)
    }

    func seek(_ t: Double) {
        currentTime = max(0, t)
        player.seek(to: currentTime)
        updateActiveLyric(at: currentTime)
        Task { await publishNow(force: true) }
    }

    func toggleShuffle() {
        shuffle.toggle()
        Task { await publishNow(force: true) }
    }

    func cycleRepeat() {
        switch repeatMode {
        case "off": repeatMode = "all"
        case "all": repeatMode = "one"
        default: repeatMode = "off"
        }
        Task { await publishNow(force: true) }
    }

    func setVolume(_ v: Double) {
        volume = min(1, max(0, v))
        if volume > 0 { muted = false }
        player.setVolume(Float(muted ? 0 : volume))
        Task { await publishNow(force: true) }
    }

    func toggleMute() {
        muted.toggle()
        player.setVolume(Float(muted ? 0 : volume))
        Task { await publishNow(force: true) }
    }

    func nudgeLyricOffset(_ delta: Double) {
        lyricOffset = (lyricOffset + delta * 10).rounded() / 10
        updateActiveLyric(at: currentTime)
    }

    func resetLyricOffset() {
        lyricOffset = 0
        updateActiveLyric(at: currentTime)
    }

    // MARK: - Cast / commands

    private func applyCast(_ cast: PresenceCastDTO) {
        guard !cast.songs.isEmpty else { return }
        queue = cast.songs
        index = min(max(0, cast.index), queue.count - 1)
        shuffle = cast.shuffle ?? false
        if let r = cast.repeatMode, ["off", "all", "one"].contains(r) {
            repeatMode = r
        }
        let start = max(0, cast.startTime ?? 0)
        currentTime = start
        duration = queue[index].duration ?? 0
        statusText = "Playing on \(deviceName)"
        loadCurrent(autoplay: cast.playing ?? true, position: start > 0.5 ? start : nil)
    }

    private func handleCommand(_ cmd: PresenceCommandDTO) {
        switch cmd.type {
        case "cast":
            if let cast = cmd.cast {
                applyCast(cast)
            } else if let raw = cmd.value?.string,
                      let data = raw.data(using: .utf8),
                      let cast = try? JSONDecoder().decode(PresenceCastDTO.self, from: data) {
                applyCast(cast)
            }
        case "play":
            resume()
        case "pause":
            pause()
        case "toggle":
            togglePlay()
        case "next":
            next()
        case "prev":
            prev()
        case "seek":
            if let t = cmd.value?.number { seek(t) }
        case "volume":
            if let v = cmd.value?.number {
                volume = min(1, max(0, v))
                player.setVolume(Float(muted ? 0 : volume))
            }
        case "mute":
            muted = cmd.value?.bool ?? false
            player.setVolume(Float(muted ? 0 : volume))
        case "shuffle":
            shuffle = cmd.value?.bool ?? false
        case "repeat":
            if let s = cmd.value?.string, ["off", "all", "one"].contains(s) {
                repeatMode = s
            }
        default:
            break
        }
        Task { await publishNow(force: true) }
    }

    private func loadCurrent(autoplay: Bool, position: Double? = nil) {
        guard let song = currentSong, let server else {
            statusText = server == nil
                ? "No music server linked to this account"
                : "Waiting for a cast from your phone…"
            clearLyrics()
            return
        }
        guard let url = api.streamURL(server: server, songId: song.id) else { return }
        duration = song.duration ?? 0
        coverURL = api.coverURL(server: server, coverArt: song.coverArt ?? song.albumId)
        player.play(
            url: url,
            headers: [:],
            songId: song.id,
            title: song.title,
            artist: song.artist,
            album: song.album,
            artworkUrl: coverURL?.absoluteString,
            position: position ?? (currentTime > 0.5 ? currentTime : nil),
            autoplay: autoplay
        )
        isPlaying = autoplay
        statusText = "Playing on \(deviceName)"
        loadLyrics(for: song, server: server)
        Task { await publishNow(force: true) }
    }

    private func clearLyrics() {
        lyricsTask?.cancel()
        lyricsSongId = nil
        lyricLines = []
        lyricsSynced = false
        activeLyricIndex = 0
        lyricsStatus = ""
        lyricOffset = 0
        followLyrics = true
    }

    private func loadLyrics(for song: PresenceSongDTO, server: MusicServerConfig) {
        if lyricsSongId == song.id, !lyricLines.isEmpty { return }
        lyricsTask?.cancel()
        lyricsSongId = song.id
        lyricLines = []
        lyricsSynced = false
        activeLyricIndex = 0
        lyricOffset = 0
        followLyrics = true
        lyricsStatus = "Looking up lyrics…"
        let songId = song.id
        lyricsTask = Task {
            let result = await api.fetchLyrics(server: server, song: song)
            guard !Task.isCancelled, lyricsSongId == songId else { return }
            lyricLines = result.lines
            lyricsSynced = result.synced
            activeLyricIndex = 0
            if result.lines.isEmpty {
                lyricsStatus = "No lyrics for this track"
            } else {
                lyricsStatus = ""
                updateActiveLyric(at: currentTime)
                let body = PresenceLyricsBody(
                    songId: songId,
                    synced: result.synced,
                    lines: Array(result.lines.prefix(800))
                )
                try? await api.publishLyrics(body, deviceId: deviceId)
            }
        }
    }

    private func updateActiveLyric(at time: Double) {
        guard !lyricLines.isEmpty else {
            activeLyricIndex = 0
            return
        }
        let timed = lyricLines.enumerated().compactMap { i, line -> (Int, Double)? in
            guard let start = line.start, start.isFinite else { return nil }
            return (i, start)
        }
        guard !timed.isEmpty else {
            // Plain lyrics — keep first line lit so the pane never looks “dead”
            if !lyricsSynced { lyricsSynced = false }
            activeLyricIndex = 0
            return
        }
        if !lyricsSynced { lyricsSynced = true }
        let t = time + lyricOffset
        var idx = timed[0].0
        for (i, start) in timed {
            if start <= t + 0.08 {
                idx = i
            } else {
                break
            }
        }
        if idx != activeLyricIndex {
            activeLyricIndex = idx
        }
    }

    private static func doubleValue(_ any: Any?) -> Double? {
        if let d = any as? Double { return d }
        if let f = any as? Float { return Double(f) }
        if let n = any as? NSNumber { return n.doubleValue }
        if let i = any as? Int { return Double(i) }
        return nil
    }

    private func handlePlayerStatus(_ data: [String: Any]) {
        if let pos = Self.doubleValue(data["position"]) {
            currentTime = pos
            updateActiveLyric(at: pos)
        }
        if let dur = Self.doubleValue(data["duration"]), dur > 0 { duration = dur }
        if let playing = data["playing"] as? Bool {
            isPlaying = playing
        } else if let n = data["playing"] as? NSNumber {
            isPlaying = n.boolValue
        }
        let state = data["state"] as? String
        if state == "ended" {
            if repeatMode == "one" {
                seek(0)
                resume()
            } else {
                next()
            }
        } else if state == "next" {
            next()
        } else if state == "previous" {
            prev()
        }
    }

    private func pollLoop() async {
        while !Task.isCancelled {
            do {
                let cmds = try await api.pollCommands(deviceId: deviceId)
                for cmd in cmds {
                    handleCommand(cmd)
                }
            } catch {
                try? await Task.sleep(nanoseconds: 2_000_000_000)
            }
        }
    }

    private func publishLoop() async {
        var ticks = 0
        while !Task.isCancelled {
            // Re-register every ~30s so a server restart doesn't drop us
            if ticks % 30 == 0 {
                await ensureRegistered(force: ticks == 0)
            }
            await publishNow(force: false)
            ticks += 1
            try? await Task.sleep(nanoseconds: 1_000_000_000)
        }
    }

    private var lastFingerprint = ""

    private func publishNow(force: Bool) async {
        let song = currentSong
        let preview = Array(queue.dropFirst(index + 1).prefix(5))
        let body = PresenceStateBody(
            song: song,
            isPlaying: isPlaying,
            currentTime: currentTime,
            duration: duration > 0 ? duration : (song?.duration ?? 0),
            volume: volume,
            muted: muted,
            shuffle: shuffle,
            repeat: repeatMode,
            queuePreview: preview
        )
        let fp = "\(song?.id ?? "")|\(isPlaying)|\(Int(currentTime))|\(volume)|\(muted)|\(shuffle)|\(repeatMode)"
        if !force && fp == lastFingerprint { return }
        lastFingerprint = fp
        do {
            try await api.publishState(body, deviceId: deviceId)
        } catch {
            // stay quiet — poll loop will keep us alive
        }
    }
}
