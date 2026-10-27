import Foundation
import CryptoKit

struct CirrusUser: Decodable {
    let id: String
    let username: String
}

struct PresenceSongDTO: Codable, Equatable, Identifiable {
    var id: String
    var title: String
    var artist: String?
    var album: String?
    var albumId: String?
    var coverArt: String?
    var duration: Double?
    var year: Int?
    var path: String?
}

struct PresenceCastDTO: Decodable {
    var songs: [PresenceSongDTO]
    var index: Int
    var startTime: Double?
    var playing: Bool?
    var repeatMode: String?
    var shuffle: Bool?

    enum CodingKeys: String, CodingKey {
        case songs, index, startTime, playing, shuffle
        case repeatMode = "repeat"
    }
}

struct PresenceCommandDTO: Decodable {
    var id: String
    var type: String
    var value: AnyCodableValue?
    var cast: PresenceCastDTO?
}

enum AnyCodableValue: Decodable {
    case number(Double)
    case bool(Bool)
    case string(String)

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if let n = try? c.decode(Double.self) { self = .number(n); return }
        if let b = try? c.decode(Bool.self) { self = .bool(b); return }
        self = .string((try? c.decode(String.self)) ?? "")
    }

    var number: Double? { if case .number(let n) = self { return n }; return nil }
    var bool: Bool? { if case .bool(let b) = self { return b }; return nil }
    var string: String? { if case .string(let s) = self { return s }; return nil }
}

struct MusicServerConfig: Decodable {
    var name: String?
    var url: String
    var lanUrl: String?
    var username: String
    var password: String?
    var legacyAuth: Bool?
    var kind: String?
}

struct PresenceStateBody: Encodable {
    var song: PresenceSongDTO?
    var isPlaying: Bool
    var currentTime: Double
    var duration: Double
    var volume: Double
    var muted: Bool
    var shuffle: Bool
    var `repeat`: String
    var queuePreview: [PresenceSongDTO]?
}

final class CirrusAPI {
    var baseURL: URL
    var token: String?
    /// Stable media auth salt for the session (AVPlayer-friendly URLs)
    private var mediaSalt: String?
    private var mediaToken: String?
    private var mediaPassword: String?

    init(baseURL: URL, token: String? = nil) {
        self.baseURL = baseURL
        self.token = token
    }

    func login(username: String, password: String) async throws -> (token: String, user: CirrusUser) {
        struct Body: Encodable { let username: String; let password: String }
        struct Res: Decodable { let token: String; let user: CirrusUser }
        let res: Res = try await send("POST", "/api/auth/login", body: Body(username: username, password: password))
        token = res.token
        return (res.token, res.user)
    }

    func fetchServer() async throws -> MusicServerConfig? {
        struct Res: Decodable { let server: MusicServerConfig? }
        let res: Res = try await send("GET", "/api/me/server", body: nil as Bool?)
        return res.server
    }

    func registerPresence(deviceId: String, name: String) async throws {
        struct Body: Encodable {
            let deviceId: String
            let name: String
            let platform: String
        }
        struct Res: Decodable { let device: [String: String]? }
        // Prefer tvos; fall back to web if the server build predates that platform enum.
        do {
            let _: Res = try await send(
                "POST",
                "/api/presence/register",
                body: Body(deviceId: deviceId, name: name, platform: "tvos")
            )
        } catch {
            let _: Res = try await send(
                "POST",
                "/api/presence/register",
                body: Body(deviceId: deviceId, name: name, platform: "web")
            )
        }
    }

    func publishState(_ state: PresenceStateBody, deviceId: String) async throws {
        struct Res: Decodable { let ok: Bool? }
        let enc = deviceId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? deviceId
        let _: Res = try await send("PUT", "/api/presence/\(enc)/state", body: state)
    }

    func pollCommands(deviceId: String, waitMs: Int = 25_000) async throws -> [PresenceCommandDTO] {
        struct Res: Decodable { let commands: [PresenceCommandDTO] }
        let enc = deviceId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? deviceId
        let res: Res = try await send("GET", "/api/presence/\(enc)/commands/poll?wait=\(waitMs)", body: nil as Bool?)
        return res.commands
    }

    func coverURL(server: MusicServerConfig, coverArt: String?, size: Int = 800) -> URL? {
        guard let coverArt, !coverArt.isEmpty else { return nil }
        return mediaURL(server: server, action: "getCoverArt.view", params: [
            "id": coverArt,
            "size": String(size),
        ])
    }

    func streamURL(server: MusicServerConfig, songId: String) -> URL? {
        mediaURL(server: server, action: "stream.view", params: [
            "id": songId,
            "format": "mp3",
            "maxBitRate": "320",
        ])
    }

    /// Always go through the Cirrus host proxy so CF Access / local library work.
    private func mediaURL(server: MusicServerConfig, action: String, params: [String: String]) -> URL? {
        let root = baseURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard var components = URLComponents(string: "\(root)/api/proxy/rest/\(action)") else { return nil }
        let password = server.password ?? ""
        ensureMediaAuth(password: password)
        var items: [URLQueryItem] = [
            URLQueryItem(name: "c", value: "CirrusTV"),
            URLQueryItem(name: "v", value: "1.16.1"),
            URLQueryItem(name: "f", value: "json"),
            URLQueryItem(name: "u", value: server.username),
        ]
        if server.legacyAuth == true {
            items.append(URLQueryItem(name: "p", value: password))
        } else if let t = mediaToken, let s = mediaSalt {
            items.append(URLQueryItem(name: "t", value: t))
            items.append(URLQueryItem(name: "s", value: s))
        }
        if let token {
            items.append(URLQueryItem(name: "access_token", value: token))
        }
        for (k, v) in params.sorted(by: { $0.key < $1.key }) {
            items.append(URLQueryItem(name: k, value: v))
        }
        components.queryItems = items
        return components.url
    }

    private func ensureMediaAuth(password: String) {
        if mediaPassword == password, mediaToken != nil, mediaSalt != nil { return }
        let salt = randomSalt(16)
        let token = md5Hex(password + salt)
        mediaSalt = salt
        mediaToken = token
        mediaPassword = password
    }

    private func randomSalt(_ length: Int) -> String {
        let chars = Array("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")
        return String((0 ..< length).map { _ in chars.randomElement()! })
    }

    private func md5Hex(_ string: String) -> String {
        let digest = Insecure.MD5.hash(data: Data(string.utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    private func send<T: Decodable, B: Encodable>(_ method: String, _ path: String, body: B?) async throws -> T {
        let base = baseURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: base + path) else { throw URLError(.badURL) }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.timeoutInterval = method == "GET" && path.contains("poll") ? 35 : 30
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if body != nil {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONEncoder().encode(body)
        }
        if let token {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        let (data, resp) = try await URLSession.shared.data(for: req)
        guard let http = resp as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        guard (200 ..< 300).contains(http.statusCode) else {
            let msg = String(data: data, encoding: .utf8) ?? "HTTP \(http.statusCode)"
            throw NSError(domain: "CirrusAPI", code: http.statusCode, userInfo: [
                NSLocalizedDescriptionKey: String(msg.prefix(160)),
            ])
        }
        if data.isEmpty {
            return try JSONDecoder().decode(T.self, from: Data("{}".utf8))
        }
        return try JSONDecoder().decode(T.self, from: data)
    }
}
