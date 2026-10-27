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

struct LyricLineDTO: Codable, Equatable, Identifiable {
    var id: String { "\(start ?? -1)|\(text)" }
    var start: Double?
    var text: String
    var translation: String?

    enum CodingKeys: String, CodingKey { case start, text, translation }

    init(start: Double? = nil, text: String, translation: String? = nil) {
        self.start = start
        self.text = text
        self.translation = translation
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        text = (try? c.decode(String.self, forKey: .text)) ?? ""
        translation = try? c.decode(String.self, forKey: .translation)
        if let d = try? c.decode(Double.self, forKey: .start) {
            start = d
        } else if let i = try? c.decode(Int.self, forKey: .start) {
            start = Double(i)
        } else {
            start = nil
        }
    }
}

struct LyricsResultDTO {
    var lines: [LyricLineDTO]
    var synced: Bool
}

struct PresenceLyricsBody: Encodable {
    var songId: String
    var synced: Bool
    var lines: [LyricLineDTO]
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

    func publishLyrics(_ body: PresenceLyricsBody, deviceId: String) async throws {
        let enc = deviceId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? deviceId
        try await sendVoid("PUT", "/api/presence/\(enc)/lyrics", body: body)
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

    /// OpenSubsonic structured lyrics, then classic artist/title fallback.
    func fetchLyrics(server: MusicServerConfig, song: PresenceSongDTO) async -> LyricsResultDTO {
        if let structured = await fetchStructuredLyrics(server: server, songId: song.id, duration: song.duration) {
            return structured
        }
        if let plain = await fetchPlainLyrics(
            server: server,
            artist: song.artist ?? "",
            title: song.title
        ) {
            return plain
        }
        return LyricsResultDTO(lines: [], synced: false)
    }

    // MARK: - Lyrics fetch

    private struct StructuredLine: Decodable {
        var start: Double?
        var value: String?
        enum CodingKeys: String, CodingKey { case start, value }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            value = try? c.decode(String.self, forKey: .value)
            if let d = try? c.decode(Double.self, forKey: .start) {
                start = d
            } else if let i = try? c.decode(Int.self, forKey: .start) {
                start = Double(i)
            } else {
                start = nil
            }
        }
    }

    private struct StructuredEntry: Decodable {
        var lang: String?
        var kind: String?
        var synced: Bool?
        var line: [StructuredLine]?
    }

    private func fetchStructuredLyrics(
        server: MusicServerConfig,
        songId: String,
        duration: Double?
    ) async -> LyricsResultDTO? {
        struct Envelope: Decodable {
            var subsonicResponse: Inner?
            enum CodingKeys: String, CodingKey {
                case subsonicResponse = "subsonic-response"
            }
            struct Inner: Decodable {
                var status: String?
                var lyricsList: LyricsList?
                struct LyricsList: Decodable {
                    var structuredLyrics: [StructuredEntry]?
                }
            }
        }
        guard let url = mediaURL(server: server, action: "getLyricsBySongId.view", params: [
            "id": songId,
            "enhanced": "true",
        ]) else { return nil }
        guard let data = try? await mediaData(url: url),
              let env = try? JSONDecoder().decode(Envelope.self, from: data),
              let entries = env.subsonicResponse?.lyricsList?.structuredLyrics,
              !entries.isEmpty
        else { return nil }

        let withLines = entries.filter { !($0.line ?? []).isEmpty }
        guard !withLines.isEmpty else { return nil }
        let primaryIndex = withLines.firstIndex(where: {
            let k = ($0.kind ?? "main").lowercased()
            return k.isEmpty || k == "main"
        }) ?? 0
        let primary = withLines[primaryIndex]

        var lines = Self.mapStructured(primary.line ?? [], duration: duration)
        lines = Self.mergePairedTranslations(lines)
        guard !lines.isEmpty else { return nil }

        if let secondary = withLines.enumerated().first(where: { idx, entry in
            idx != primaryIndex && {
                let k = (entry.kind ?? "").lowercased()
                return k == "translation" || k == "pronunciation"
            }()
        })?.element {
            let secondaryLines = Self.mapStructured(secondary.line ?? [], duration: duration)
            lines = Self.attachTranslation(lines, secondaryLines)
        }

        let synced = lines.contains { $0.start != nil }
        return LyricsResultDTO(lines: lines, synced: synced)
    }

    private func fetchPlainLyrics(
        server: MusicServerConfig,
        artist: String,
        title: String
    ) async -> LyricsResultDTO? {
        struct Envelope: Decodable {
            var subsonicResponse: Inner?
            enum CodingKeys: String, CodingKey {
                case subsonicResponse = "subsonic-response"
            }
            struct Inner: Decodable {
                var lyrics: Lyrics?
                struct Lyrics: Decodable {
                    var value: String?
                }
            }
        }
        guard let url = mediaURL(server: server, action: "getLyrics.view", params: [
            "artist": artist,
            "title": title,
        ]) else { return nil }
        guard let data = try? await mediaData(url: url),
              let env = try? JSONDecoder().decode(Envelope.self, from: data),
              let text = env.subsonicResponse?.lyrics?.value?.trimmingCharacters(in: .whitespacesAndNewlines),
              !text.isEmpty
        else { return nil }

        if let parsed = Self.parseLRC(text), !parsed.isEmpty {
            return LyricsResultDTO(lines: parsed, synced: parsed.contains { $0.start != nil })
        }
        let lines = text
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
            .map { LyricLineDTO(text: $0) }
        guard !lines.isEmpty else { return nil }
        return LyricsResultDTO(lines: lines, synced: false)
    }

    private static func mapStructured(_ lines: [StructuredLine], duration: Double?) -> [LyricLineDTO] {
        let mapped = lines.compactMap { line -> LyricLineDTO? in
            let text = (line.value ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { return nil }
            return LyricLineDTO(start: line.start, text: text)
        }
        return normalizeStarts(mapped, duration: duration)
    }

    /// OpenSubsonic structured lyrics use milliseconds (Cirrus library always does).
    private static func normalizeStarts(_ lines: [LyricLineDTO], duration: Double?) -> [LyricLineDTO] {
        let starts = lines.compactMap(\.start).filter { $0.isFinite }
        guard let maxStart = starts.max() else { return lines }
        let dur = duration ?? 0
        // Already seconds if the largest stamp fits in the track (+slack).
        let alreadySeconds =
            maxStart <= 600
            && (dur <= 0 || maxStart <= dur * 1.5)
            && !(dur > 0 && maxStart > dur * 2)
        if alreadySeconds { return lines }
        return lines.map { l in
            guard let s = l.start else { return l }
            return LyricLineDTO(start: s / 1000, text: l.text, translation: l.translation)
        }
    }

    private static func mergePairedTranslations(_ lines: [LyricLineDTO]) -> [LyricLineDTO] {
        guard !lines.isEmpty else { return lines }
        var out: [LyricLineDTO] = []
        var i = 0
        while i < lines.count {
            var cur = lines[i]
            if cur.translation == nil, cur.text.contains("||") {
                let parts = cur.text.components(separatedBy: "||")
                if parts.count >= 2 {
                    let primary = parts[0].trimmingCharacters(in: .whitespaces)
                    let secondary = parts[1].trimmingCharacters(in: .whitespaces)
                    if !primary.isEmpty, !secondary.isEmpty {
                        cur = LyricLineDTO(start: cur.start, text: primary, translation: secondary)
                    }
                }
            }
            if cur.translation == nil,
               i + 1 < lines.count,
               let a = cur.start,
               let b = lines[i + 1].start,
               abs(a - b) <= 0.08,
               !cur.text.isEmpty,
               !lines[i + 1].text.isEmpty,
               cur.text != lines[i + 1].text
            {
                out.append(LyricLineDTO(start: cur.start, text: cur.text, translation: lines[i + 1].text))
                i += 2
                continue
            }
            out.append(cur)
            i += 1
        }
        return out
    }

    private static func attachTranslation(_ primary: [LyricLineDTO], _ secondary: [LyricLineDTO]) -> [LyricLineDTO] {
        guard !primary.isEmpty, !secondary.isEmpty else { return primary }
        if primary.count == secondary.count {
            return zip(primary, secondary).map { p, s in
                LyricLineDTO(start: p.start, text: p.text, translation: p.translation ?? s.text)
            }
        }
        return primary.map { p in
            guard let start = p.start, p.translation == nil else { return p }
            var best: LyricLineDTO?
            var bestDelta = Double.infinity
            for s in secondary {
                guard let ss = s.start else { continue }
                let d = abs(ss - start)
                if d < bestDelta {
                    bestDelta = d
                    best = s
                }
            }
            guard let match = best, bestDelta <= 0.35 else { return p }
            return LyricLineDTO(start: p.start, text: p.text, translation: match.text)
        }
    }

    private static func parseLRC(_ text: String) -> [LyricLineDTO]? {
        let pattern = #"^\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\](.*)$"#
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return nil }
        var lines: [LyricLineDTO] = []
        for raw in text.components(separatedBy: .newlines) {
            let line = raw.trimmingCharacters(in: .whitespaces)
            guard !line.isEmpty else { continue }
            let range = NSRange(line.startIndex..<line.endIndex, in: line)
            guard let match = regex.firstMatch(in: line, range: range),
                  let minR = Range(match.range(at: 1), in: line),
                  let secR = Range(match.range(at: 2), in: line),
                  let textR = Range(match.range(at: 4), in: line)
            else { continue }
            let minutes = Double(line[minR]) ?? 0
            let seconds = Double(line[secR]) ?? 0
            var frac = 0.0
            if match.range(at: 3).location != NSNotFound,
               let fracR = Range(match.range(at: 3), in: line) {
                let digits = String(line[fracR])
                let padded = digits.count == 1 ? digits + "00" : (digits.count == 2 ? digits + "0" : digits)
                frac = (Double(padded) ?? 0) / 1000
            }
            let body = String(line[textR]).trimmingCharacters(in: .whitespaces)
            guard !body.isEmpty else { continue }
            lines.append(LyricLineDTO(start: minutes * 60 + seconds + frac, text: body))
        }
        return lines.isEmpty ? nil : lines
    }

    // MARK: - Media / HTTP

    private func mediaData(url: URL) async throws -> Data {
        var req = URLRequest(url: url)
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        let (data, resp) = try await URLSession.shared.data(for: req)
        guard let http = resp as? HTTPURLResponse, (200 ..< 300).contains(http.statusCode) else {
            throw URLError(.badServerResponse)
        }
        return data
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
