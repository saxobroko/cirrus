import AVFoundation
import UIKit

/// Sets the playback category once at launch. CarPlay / `.carAudio` playback
/// is owned by `NativeStreamPlayer` (AVPlayer). Do not bounce sample rates or
/// re-activate the session on route changes — that interrupts WebKit and
/// fights the native player.
enum AudioSessionCoordinator {
    static func start() {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playback, mode: .default)
            try session.setActive(true)
        } catch {
            print("[Cirrus] AVAudioSession setup failed: \(error)")
        }
    }

    /// Kept for CarPlaySceneDelegate call sites; avoid re-activating if the
    /// session is already ours — that hitch can pause AVPlayer briefly.
    static func prepareForCarPlay() {
        let session = AVAudioSession.sharedInstance()
        if session.category == .playback, session.isOtherAudioPlaying == false {
            return
        }
        do {
            try session.setCategory(.playback, mode: .default)
            try session.setActive(true)
        } catch {
            print("[Cirrus] AVAudioSession CarPlay prepare failed: \(error)")
        }
    }
}
