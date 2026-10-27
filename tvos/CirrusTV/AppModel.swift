import Foundation
import Combine

@MainActor
final class AppModel: ObservableObject {
    @Published var signedIn = false
    @Published var busy = false
    @Published var error: String?
    @Published var apiBase: String
    @Published var username: String = ""
    @Published var password: String = ""
    @Published var player: PlayerModel?

    private let defaults = UserDefaults.standard
    private let baseKey = "cirrus.tv.apiBase"
    private let tokenKey = "cirrus.tv.token"
    private let userKey = "cirrus.tv.username"
    private let deviceIdKey = "cirrus.tv.deviceId"

    init() {
        apiBase = defaults.string(forKey: baseKey) ?? ""
        username = defaults.string(forKey: userKey) ?? ""
        if let token = defaults.string(forKey: tokenKey),
           let base = URL(string: apiBase.trimmingCharacters(in: CharacterSet(charactersIn: "/"))),
           !apiBase.isEmpty {
            Task { await restore(token: token, base: base) }
        }
    }

    func signIn() {
        Task { await performSignIn() }
    }

    func signOut() {
        player?.stop()
        player = nil
        signedIn = false
        defaults.removeObject(forKey: tokenKey)
        password = ""
    }

    private func performSignIn() async {
        error = nil
        busy = true
        defer { busy = false }
        let cleaned = apiBase.trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let base = URL(string: cleaned), cleaned.contains("://") else {
            error = "Enter a full Cirrus URL (https://…)"
            return
        }
        do {
            let api = CirrusAPI(baseURL: base)
            let (token, user) = try await api.login(username: username.trimmingCharacters(in: .whitespacesAndNewlines), password: password)
            defaults.set(cleaned, forKey: baseKey)
            defaults.set(token, forKey: tokenKey)
            defaults.set(user.username, forKey: userKey)
            try await boot(api: api)
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func restore(token: String, base: URL) async {
        let api = CirrusAPI(baseURL: base, token: token)
        do {
            try await boot(api: api)
        } catch {
            defaults.removeObject(forKey: tokenKey)
            self.error = "Session expired — sign in again"
        }
    }

    private func boot(api: CirrusAPI) async throws {
        let server = try await api.fetchServer()
        let deviceId = deviceId()
        let name = "Apple TV"
        let model = PlayerModel(api: api, server: server, deviceId: deviceId, deviceName: name)
        model.start()
        player = model
        signedIn = true
    }

    private func deviceId() -> String {
        if let existing = defaults.string(forKey: deviceIdKey), existing.count >= 8 {
            return existing
        }
        let id = UUID().uuidString
        defaults.set(id, forKey: deviceIdKey)
        return id
    }
}
