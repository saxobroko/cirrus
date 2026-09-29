import AppIntents
import Foundation

extension Notification.Name {
    static let cirrusWidgetCommand = Notification.Name("CirrusWidgetCommand")
}

enum WidgetCommand: String {
    case toggle
    case next
    case previous

    private static let pendingKey = "nowPlaying.pendingCommand"
    private static let pendingAtKey = "nowPlaying.pendingCommandAt"
    /// A command older than this is stale by the time the web player boots.
    private static let pendingTTL: TimeInterval = 15

    /// AudioPlaybackIntents that are also compiled into the app target run in
    /// the app process, so the plugin hears this notification directly. The
    /// pending copy covers a cold launch where the plugin is not loaded yet.
    @MainActor
    static func dispatch(_ command: WidgetCommand) {
        if command == .toggle, var snapshot = NowPlayingStore.load() {
            let now = Date()
            snapshot.position = snapshot.position(at: now)
            snapshot.isPlaying.toggle()
            snapshot.updatedAt = now
            NowPlayingStore.save(snapshot)
        }
        NowPlayingStore.defaults?.set(command.rawValue, forKey: pendingKey)
        NowPlayingStore.defaults?.set(Date().timeIntervalSince1970, forKey: pendingAtKey)
        NotificationCenter.default.post(
            name: .cirrusWidgetCommand,
            object: nil,
            userInfo: ["action": command.rawValue]
        )
        NowPlayingStore.reloadWidgets()
    }

    static func takePending() -> WidgetCommand? {
        guard let defaults = NowPlayingStore.defaults,
              let raw = defaults.string(forKey: pendingKey) else { return nil }
        let at = defaults.double(forKey: pendingAtKey)
        clearPending()
        guard Date().timeIntervalSince1970 - at < pendingTTL else { return nil }
        return WidgetCommand(rawValue: raw)
    }

    static func clearPending() {
        NowPlayingStore.defaults?.removeObject(forKey: pendingKey)
        NowPlayingStore.defaults?.removeObject(forKey: pendingAtKey)
    }
}

@available(iOS 17.0, *)
struct TogglePlaybackIntent: AudioPlaybackIntent {
    static let title: LocalizedStringResource = "Play or Pause"
    static let description = IntentDescription("Plays or pauses Cirrus.")

    init() {}

    func perform() async throws -> some IntentResult {
        await WidgetCommand.dispatch(.toggle)
        return .result()
    }
}

@available(iOS 17.0, *)
struct NextTrackIntent: AudioPlaybackIntent {
    static let title: LocalizedStringResource = "Next Track"
    static let description = IntentDescription("Skips to the next track in Cirrus.")

    init() {}

    func perform() async throws -> some IntentResult {
        await WidgetCommand.dispatch(.next)
        return .result()
    }
}

@available(iOS 17.0, *)
struct PreviousTrackIntent: AudioPlaybackIntent {
    static let title: LocalizedStringResource = "Previous Track"
    static let description = IntentDescription("Goes back to the previous track in Cirrus.")

    init() {}

    func perform() async throws -> some IntentResult {
        await WidgetCommand.dispatch(.previous)
        return .result()
    }
}
