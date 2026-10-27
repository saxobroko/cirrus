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

    enum CodingKeys: String, CodingKey {
        case id, title, artist, album, albumId, coverArt, duration, year, path
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = (try? c.decode(String.self, forKey: .title)) ?? "Unknown"
        artist = try? c.decode(String.self, forKey: .artist)
        album = try? c.decode(String.self, forKey: .album)
        albumId = try? c.decode(String.self, forKey: .albumId)
        coverArt = try? c.decode(String.self, forKey: .coverArt)
        path = try? c.decode(String.self, forKey: .path)
        duration = Self.flexDouble(c, .duration)
        if let y = Self.flexDouble(c, .year) {
            year = Int(y)
        } else {
            year = try? c.decode(Int.self, forKey: .year)
        }
    }

    init(
        id: String,
        title: String,
        artist: String? = nil,
        album: String? = nil,
        albumId: String? = nil,
        coverArt: String? = nil,
        duration: Double? = nil,
        year: Int? = nil,
        path: String? = nil
    ) {
        self.id = id
        self.title = title
        self.artist = artist
        self.album = album
        self.albumId = albumId
        self.coverArt = coverArt
        self.duration = duration
        self.year = year
        self.path = path
    }

    private static func flexDouble(_ c: KeyedDecodingContainer<CodingKeys>, _ key: CodingKeys) -> Double? {
        if let d = try? c.decode(Double.self, forKey: key) { return d }
        if let i = try? c.decode(Int.self, forKey: key) { return Double(i) }
        if let s = try? c.decode(String.self, forKey: key), let d = Double(s) { return d }
        return nil
    }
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

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        songs = (try? c.decode([PresenceSongDTO].self, forKey: .songs)) ?? []
        if let i = try? c.decode(Int.self, forKey: .index) {
            index = i
        } else if let d = try? c.decode(Double.self, forKey: .index) {
            index = Int(d)
        } else {
            index = 0
        }
        startTime = {
            if let d = try? c.decode(Double.self, forKey: .startTime) { return d }
            if let i = try? c.decode(Int.self, forKey: .startTime) { return Double(i) }
            return nil
        }()
        playing = try? c.decode(Bool.self, forKey: .playing)
        repeatMode = try? c.decode(String.self, forKey: .repeatMode)
        shuffle = try? c.decode(Bool.self, forKey: .shuffle)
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
        if let i = try? c.decode(Int.self) { self = .number(Double(i)); return }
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

    enum CodingKeys: String, CodingKey {
        case name, url, lanUrl, username, password, legacyAuth, kind
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try? c.decode(String.self, forKey: .name)
        url = (try? c.decode(String.self, forKey: .url)) ?? ""
        lanUrl = try? c.decode(String.self, forKey: .lanUrl)
        username = (try? c.decode(String.self, forKey: .username)) ?? ""
        password = try? c.decode(String.self, forKey: .password)
        legacyAuth = try? c.decode(Bool.self, forKey: .legacyAuth)
        kind = try? c.decode(String.self, forKey: .kind)
    }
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
        // Prefer tvos; fall back to web if the server build predates that platform.
        // Ignore response body — server device objects aren't flat string maps.
        do {
            try await sendVoid(
                "POST",
                "/api/presence/register",
                body: Body(deviceId: deviceId, name: name, platform: "tvos")
            )
        } catch {
            try await sendVoid(
                "POST",
                "/api/presence/register",
                body: Body(deviceId: deviceId, name: name, platform: "web")
            )
        }
    }

    func publishState(_ state: PresenceStateBody, deviceId: String) async throws {
        let enc = deviceId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? deviceId
        try await sendVoid("PUT", "/api/presence/\(enc)/state", body: state)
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

    private func sendVoid<B: Encodable>(_ method: String, _ path: String, body: B?) async throws {
        let _: EmptyOK = try await send(method, path, body: body, allowEmpty: true)
    }

    private struct EmptyOK: Decodable {}

    private func send<T: Decodable, B: Encodable>(
        _ method: String,
        _ path: String,
        body: B?,
        allowEmpty: Bool = false
    ) async throws -> T {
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
        if data.isEmpty || allowEmpty {
            if T.self == EmptyOK.self {
                return EmptyOK() as! T
            }
            return try JSONDecoder().decode(T.self, from: Data("{}".utf8))
        }
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            let snippet = String(data: data, encoding: .utf8).map { String($0.prefix(200)) } ?? ""
            throw NSError(domain: "CirrusAPI", code: -1, userInfo: [
                NSLocalizedDescriptionKey: "Bad JSON (\(error.localizedDescription)) \(snippet)",
            ])
        }
    }
}
