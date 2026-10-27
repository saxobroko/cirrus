import SwiftUI
import AVFoundation

@main
struct CirrusTVApp: App {
    init() {
        configureAudioSession()
    }

    var body: some Scene {
        WindowGroup {
            RootView()
        }
    }

    private func configureAudioSession() {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playback, mode: .default)
            try session.setActive(true)
        } catch {
            print("[CirrusTV] audio session: \(error)")
        }
    }
}
