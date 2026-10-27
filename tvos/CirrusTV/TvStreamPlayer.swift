import AVFoundation
import Foundation
import MediaPlayer
import UIKit

/// Simplified AVPlayer for the Apple TV shell (no CarPlay / Capacitor).
final class TvStreamPlayer: NSObject {
    static let shared = TvStreamPlayer()

    private var player: AVPlayer?
    private var endObserver: NSObjectProtocol?
    private var timeObserver: Any?
    private var statusObservation: KSObservation?
    private var mediaHeaders: [String: String] = [:]
    private var metadata: [String: Any] = [:]
    private var outputVolume: Float = 1
    private var pendingPlay = false
    private var commandsBound = false
    private(set) var songId: String?

    var onStatus: (([String: Any]) -> Void)?

    private typealias KSObservation = NSKeyValueObservation

    var isPlaying: Bool { (player?.rate ?? 0) > 0.01 }

    var currentTime: Double {
        guard let t = player?.currentTime(), t.isNumeric else { return 0 }
        return CMTimeGetSeconds(t)
    }

    var duration: Double {
        guard let item = player?.currentItem else { return 0 }
        let d = item.duration
        guard d.isNumeric, !d.isIndefinite else { return 0 }
        return CMTimeGetSeconds(d)
    }

    func play(
        url: URL,
        headers: [String: String],
        songId: String?,
        title: String?,
        artist: String?,
        album: String?,
        artworkUrl: String?,
        position: Double?,
        autoplay: Bool
    ) {
        bindRemoteCommands()
        mediaHeaders = headers
        self.songId = songId
        metadata = [
            "title": title ?? "",
            "artist": artist ?? "",
            "album": album ?? "",
        ]
        tearDownPlayer()

        var request = URLRequest(url: url)
        for (k, v) in headers {
            request.setValue(v, forHTTPHeaderField: k)
        }
        let item = AVPlayerItem(asset: AVURLAsset(url: url, options: [
            "AVURLAssetHTTPHeaderFieldsKey": headers,
        ]))
        item.preferredForwardBufferDuration = 12

        let player = AVPlayer(playerItem: item)
        player.volume = outputVolume
        self.player = player
        pendingPlay = autoplay

        statusObservation = item.observe(\.status, options: [.new]) { [weak self] item, _ in
            guard let self else { return }
            if item.status == .readyToPlay {
                if let position, position > 0.25 {
                    self.seek(to: position) {
                        if self.pendingPlay { self.resume() }
                    }
                } else if self.pendingPlay {
                    self.resume()
                }
                self.emit([
                    "state": self.isPlaying ? "playing" : "paused",
                    "songId": self.songId ?? "",
                    "position": self.currentTime,
                    "duration": self.duration,
                    "playing": self.isPlaying,
                ])
            } else if item.status == .failed {
                self.emit([
                    "state": "error",
                    "message": item.error?.localizedDescription ?? "Failed to load",
                    "songId": self.songId ?? "",
                ])
            }
        }

        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] _ in
            self?.emit(["state": "ended", "songId": self?.songId ?? ""])
        }

        timeObserver = player.addPeriodicTimeObserver(
            forInterval: CMTime(seconds: 0.5, preferredTimescale: 600),
            queue: .main
        ) { [weak self] time in
            guard let self, time.isNumeric else { return }
            self.emit([
                "state": "time",
                "songId": self.songId ?? "",
                "position": CMTimeGetSeconds(time),
                "duration": self.duration,
                "playing": self.isPlaying,
            ])
            self.updateNowPlaying(isPlaying: self.isPlaying)
        }

        publishNowPlaying(artworkUrl: artworkUrl)
    }

    func replace(url: URL, headers: [String: String], position: Double?, artworkUrl: String?) {
        play(
            url: url,
            headers: headers,
            songId: songId,
            title: metadata["title"] as? String,
            artist: metadata["artist"] as? String,
            album: metadata["album"] as? String,
            artworkUrl: artworkUrl,
            position: position,
            autoplay: isPlaying || pendingPlay
        )
    }

    func pause() {
        pendingPlay = false
        player?.pause()
        updateNowPlaying(isPlaying: false)
        emit([
            "state": "paused",
            "songId": songId ?? "",
            "position": currentTime,
            "duration": duration,
            "playing": false,
        ])
    }

    func resume() {
        pendingPlay = true
        player?.play()
        updateNowPlaying(isPlaying: true)
        emit([
            "state": "playing",
            "songId": songId ?? "",
            "position": currentTime,
            "duration": duration,
            "playing": true,
        ])
    }

    func seek(to position: Double, completion: (() -> Void)? = nil) {
        let t = CMTime(seconds: max(0, position), preferredTimescale: 600)
        player?.seek(to: t, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
            self?.updateNowPlaying(isPlaying: self?.isPlaying ?? false)
            completion?()
        }
    }

    func stop() {
        tearDownPlayer()
        songId = nil
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        emit(["state": "stopped", "playing": false, "position": 0, "duration": 0])
    }

    func setVolume(_ volume: Float) {
        outputVolume = max(0, min(1, volume))
        player?.volume = outputVolume
    }

    func status() -> [String: Any] {
        [
            "playing": isPlaying,
            "position": currentTime,
            "duration": duration,
            "songId": songId ?? "",
        ]
    }

    private func tearDownPlayer() {
        pendingPlay = false
        if let endObserver {
            NotificationCenter.default.removeObserver(endObserver)
            self.endObserver = nil
        }
        if let timeObserver, let player {
            player.removeTimeObserver(timeObserver)
            self.timeObserver = nil
        }
        statusObservation = nil
        player?.pause()
        player?.replaceCurrentItem(with: nil)
        player = nil
    }

    private func emit(_ data: [String: Any]) {
        onStatus?(data)
    }

    private func publishNowPlaying(artworkUrl: String?) {
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: metadata["title"] as? String ?? "",
            MPMediaItemPropertyArtist: metadata["artist"] as? String ?? "",
            MPMediaItemPropertyAlbumTitle: metadata["album"] as? String ?? "",
            MPNowPlayingInfoPropertyPlaybackRate: 1.0,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: currentTime,
        ]
        if duration > 0 {
            info[MPMediaItemPropertyPlaybackDuration] = duration
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info

        guard let artworkUrl, let url = URL(string: artworkUrl) else { return }
        var req = URLRequest(url: url)
        for (key, value) in mediaHeaders {
            req.setValue(value, forHTTPHeaderField: key)
        }
        URLSession.shared.dataTask(with: req) { data, _, _ in
            guard let data, let image = UIImage(data: data) else { return }
            let art = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
            DispatchQueue.main.async {
                var current = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [:]
                current[MPMediaItemPropertyArtwork] = art
                MPNowPlayingInfoCenter.default().nowPlayingInfo = current
            }
        }.resume()
    }

    private func updateNowPlaying(isPlaying: Bool) {
        var info = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [:]
        info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = currentTime
        info[MPNowPlayingInfoPropertyPlaybackRate] = isPlaying ? 1.0 : 0.0
        if duration > 0 {
            info[MPMediaItemPropertyPlaybackDuration] = duration
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    private func bindRemoteCommands() {
        guard !commandsBound else { return }
        commandsBound = true
        let center = MPRemoteCommandCenter.shared()
        center.playCommand.isEnabled = true
        center.pauseCommand.isEnabled = true
        center.togglePlayPauseCommand.isEnabled = true
        center.nextTrackCommand.isEnabled = true
        center.previousTrackCommand.isEnabled = true
        center.changePlaybackPositionCommand.isEnabled = true

        center.playCommand.addTarget { [weak self] _ in
            self?.resume()
            return .success
        }
        center.pauseCommand.addTarget { [weak self] _ in
            self?.pause()
            return .success
        }
        center.togglePlayPauseCommand.addTarget { [weak self] _ in
            guard let self else { return .commandFailed }
            if self.isPlaying { self.pause() } else { self.resume() }
            return .success
        }
        center.nextTrackCommand.addTarget { [weak self] _ in
            self?.emit(["state": "next"])
            return .success
        }
        center.previousTrackCommand.addTarget { [weak self] _ in
            self?.emit(["state": "previous"])
            return .success
        }
        center.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let self, let e = event as? MPChangePlaybackPositionCommandEvent else {
                return .commandFailed
            }
            self.seek(to: e.positionTime)
            return .success
        }
    }
}
