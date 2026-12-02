import CryptoKit
import Foundation

/// Minimal Subsonic client for CarPlay cold-start (no WKWebView).
enum NativeSubsonicClient {
    struct Song {
        let id: String
        let title: String
        let artist: String
        let album: String
        let albumId: String?
        let coverArt: String?
        let duration: Double
    }

    struct Page {
        let title: String
        let sections: [[String: Any]]
        let emptyMessage: String
        let artworkHeaders: [String: String]
    }

    private static let clientName = "Cirrus"
    private static let apiVersion = "1.16.1"
    private static var songLists: [String: [Song]] = [:]
    private static var mediaSalt: (key: String, salt: String, token: String)?
    /// Last REST root that answered — reused until it fails.
    private static var preferredRoot: String?

    static func hasSession() -> Bool {
        CarPlaySessionStore.load() != nil
    }

    static func browse(node: String, completion: @escaping (Result<Page, Error>) -> Void) {
        guard let session = CarPlaySessionStore.load() else {
            let msg = "No saved session. Open Cirrus on iPhone while signed in."
            CarPlayDiagnostics.log("browse-fail", msg)
            completion(.failure(Failure(msg)))
            return
        }
        DispatchQueue.global(qos: .userInitiated).async {
            do {
                let page = try browseSync(node: node, session: session)
                CarPlayDiagnostics.log("browse-ok", "node=\(node) roots=\(session.restRoots().count)")
                CarPlayDiagnostics.noteAudio()
                DispatchQueue.main.async { completion(.success(page)) }
            } catch {
                CarPlayDiagnostics.log("browse-fail", "\(node): \(error.localizedDescription)")
                DispatchQueue.main.async { completion(.failure(error)) }
            }
        }
    }

    static func play(
        node: String,
        songId: String?,
        index: Int?,
        shuffle: Bool,
        completion: @escaping (Result<Void, Error>) -> Void
    ) {
        guard let session = CarPlaySessionStore.load() else {
            let msg = "No saved session. Open Cirrus on iPhone while signed in."
            CarPlayDiagnostics.log("play-fail", msg)
            completion(.failure(Failure(msg)))
            return
        }
        DispatchQueue.global(qos: .userInitiated).async {
            do {
                try playSync(node: node, songId: songId, index: index, shuffle: shuffle, session: session)
                DispatchQueue.main.async { completion(.success(())) }
            } catch {
                CarPlayDiagnostics.log("play-fail", error.localizedDescription)
                DispatchQueue.main.async { completion(.failure(error)) }
            }
        }
    }

    /// Move whatever the phone/WebKit last reported as Now Playing onto AVPlayer.
    /// Call when the CarPlay scene connects so the car never resumes HTML5 audio.
    static func adoptPhoneNowPlaying() {
        guard let session = CarPlaySessionStore.load() else {
            CarPlayDiagnostics.log("adopt", "skip — no session")
            return
        }
        guard let snap = NowPlayingStore.load(), !snap.songId.isEmpty else {
            CarPlayDiagnostics.log("adopt", "skip — no phone now-playing snapshot")
            return
        }
        // Only adopt if something was recently active (avoid surprise autoplay
        // from a stale paused card hours later).
        let age = Date().timeIntervalSince(snap.updatedAt)
        guard age < 60 * 30 else {
            CarPlayDiagnostics.log("adopt", "skip — snapshot \(Int(age))s old")
            return
        }
        // Connecting CarPlay must not start music from a paused/idle phone.
        guard snap.isPlaying else {
            CarPlayDiagnostics.log(
                "adopt",
                "skip start — \(snap.title) paused at \(Int(snap.position(at: Date())))"
            )
            return
        }
        let urlStr = streamUrl(session, id: snap.songId)
        guard let url = URL(string: urlStr), !urlStr.isEmpty else {
            CarPlayDiagnostics.log("adopt", "bad stream URL for \(snap.songId)")
            return
        }
        let position = snap.position(at: Date())
        CarPlayDiagnostics.log(
            "adopt",
            "AVPlayer ← phone NP \(snap.title) id=\(snap.songId) pos=\(Int(position)) playing=true"
        )
        DispatchQueue.main.async {
            NativeStreamPlayer.shared.play(
                url: url,
                headers: requestHeaders(session, mediaId: snap.songId),
                songId: snap.songId,
                title: snap.title,
                artist: snap.artist,
                album: snap.album,
                artworkUrl: coverUrl(session, id: snap.songId),
                position: position,
                autoplay: true
            )
            NativeCarPlayQueue.shared.set(
                songs: [
                    Song(
                        id: snap.songId,
                        title: snap.title,
                        artist: snap.artist,
                        album: snap.album,
                        albumId: nil,
                        coverArt: snap.songId,
                        duration: snap.duration
                    ),
                ],
                index: 0,
                session: session
            )
        }
    }

    /// Lightweight ping for the phone diagnostics UI.
    static func probe(completion: @escaping (Result<String, Error>) -> Void) {
        guard let session = CarPlaySessionStore.load() else {
            completion(.failure(Failure("No saved session")))
            return
        }
        DispatchQueue.global(qos: .userInitiated).async {
            do {
                _ = try playlists(session)
                let roots = session.restRoots().joined(separator: " | ")
                let msg = "OK via \(preferredRoot ?? "?") · tried order: \(roots)"
                CarPlayDiagnostics.log("probe-ok", msg)
                DispatchQueue.main.async { completion(.success(msg)) }
            } catch {
                CarPlayDiagnostics.log("probe-fail", error.localizedDescription)
                DispatchQueue.main.async { completion(.failure(error)) }
            }
        }
    }

    // MARK: - Browse

    private static func browseSync(node: String, session: CarPlaySession) throws -> Page {
        let parts = split(node)
        let kind = parts.0
        let arg = parts.1
        let headers = requestHeaders(session)

        switch kind {
        case "home":
            let newest = (try? albumList(session, type: "newest", size: 8)) ?? []
            let items: [[String: Any]] = [
                [
                    "title": "Shuffle all",
                    "subtitle": "Endless random mix",
                    "symbol": "shuffle",
                    "play": ["node": "radio"] as [String: Any],
                ],
                [
                    "title": "Liked songs",
                    "symbol": "heart.fill",
                    "browse": "liked",
                ],
            ]
            return Page(
                title: "Home",
                sections: [
                    ["items": items],
                    ["title": "Recently added", "items": newest.map { albumRow($0) }],
                ],
                emptyMessage: "Nothing here yet",
                artworkHeaders: headers
            )

        case "playlists":
            let list = try playlists(session)
            return Page(
                title: "Playlists",
                sections: [[
                    "items": list.map { p -> [String: Any] in
                        var row: [String: Any] = [
                            "title": p["name"] as? String ?? "Playlist",
                            "symbol": "music.note.list",
                            "browse": "playlist:\(p["id"] as? String ?? "")",
                        ]
                        if let n = p["songCount"] as? Int { row["subtitle"] = "\(n) songs" }
                        if let art = p["coverArt"] as? String {
                            row["artworkUrl"] = coverUrl(session, id: art)
                        }
                        return row
                    },
                ]],
                emptyMessage: "No playlists",
                artworkHeaders: headers
            )

        case "albums":
            if arg.isEmpty {
                let lists: [(String, String, String)] = [
                    ("newest", "Recently added", "sparkles"),
                    ("recent", "Recently played", "clock.arrow.circlepath"),
                    ("frequent", "Most played", "flame.fill"),
                    ("starred", "Starred", "star.fill"),
                    ("random", "Random", "dice.fill"),
                    ("alphabeticalByName", "A–Z", "textformat"),
                ]
                return Page(
                    title: "Albums",
                    sections: [[
                        "items": lists.map {
                            ["title": $0.1, "symbol": $0.2, "browse": "albums:\($0.0)"] as [String: Any]
                        },
                    ]],
                    emptyMessage: "No albums",
                    artworkHeaders: headers
                )
            }
            let albums = try albumList(session, type: arg, size: 100)
            return Page(
                title: "Albums",
                sections: [["items": albums.map { albumRow($0) }]],
                emptyMessage: "No albums",
                artworkHeaders: headers
            )

        case "artists":
            let artists = try artists(session)
            if arg.isEmpty {
                var counts: [String: Int] = [:]
                for a in artists {
                    let letter = artistLetter(a["name"] as? String ?? "")
                    counts[letter, default: 0] += 1
                }
                let letters = counts.keys.sorted { a, b in
                    if a == "#" { return false }
                    if b == "#" { return true }
                    return a < b
                }
                return Page(
                    title: "Artists",
                    sections: [[
                        "items": letters.map {
                            [
                                "title": $0,
                                "subtitle": "\(counts[$0] ?? 0) artists",
                                "symbol": "music.mic",
                                "browse": "artists:\($0)",
                            ] as [String: Any]
                        },
                    ]],
                    emptyMessage: "No artists",
                    artworkHeaders: headers
                )
            }
            let inLetter = artists
                .filter { artistLetter($0["name"] as? String ?? "") == arg }
                .sorted {
                    ($0["name"] as? String ?? "").localizedCaseInsensitiveCompare($1["name"] as? String ?? "")
                        == .orderedAscending
                }
            return Page(
                title: arg,
                sections: [[
                    "items": inLetter.map { a -> [String: Any] in
                        var row: [String: Any] = [
                            "title": a["name"] as? String ?? "Artist",
                            "symbol": "music.mic",
                            "browse": "artist:\(a["id"] as? String ?? "")",
                        ]
                        if let n = a["albumCount"] as? Int { row["subtitle"] = "\(n) albums" }
                        if let art = a["coverArt"] as? String {
                            row["artworkUrl"] = coverUrl(session, id: art)
                        }
                        return row
                    },
                ]],
                emptyMessage: "No artists",
                artworkHeaders: headers
            )

        case "artist":
            let artist = try getArtist(session, id: arg)
            let albums = (artist["album"] as? [[String: Any]] ?? [])
                .sorted { ($0["year"] as? Int ?? 0) > ($1["year"] as? Int ?? 0) }
            return Page(
                title: artist["name"] as? String ?? "Artist",
                sections: [["items": albums.map { albumRow($0) }]],
                emptyMessage: "No albums",
                artworkHeaders: headers
            )

        case "album":
            let album = try getAlbum(session, id: arg)
            let songs = parseSongs(album["song"] as? [[String: Any]] ?? [])
            return songPage(node: node, title: album["name"] as? String ?? "Album", songs: songs, session: session, withArt: false)

        case "playlist":
            let playlist = try getPlaylist(session, id: arg)
            let songs = parseSongs(playlist["entry"] as? [[String: Any]] ?? [])
            return songPage(node: node, title: playlist["name"] as? String ?? "Playlist", songs: songs, session: session, withArt: true)

        case "liked":
            let starred = try getStarred(session)
            let songs = parseSongs(starred["song"] as? [[String: Any]] ?? [])
            return songPage(node: node, title: "Liked songs", songs: songs, session: session, withArt: true)

        case "queue":
            // Native cold-start has no shared JS queue — show current native track only.
            if let id = NativeStreamPlayer.shared.songId {
                return Page(
                    title: "Up Next",
                    sections: [[
                        "title": "Now playing",
                        "items": [[
                            "title": "Now playing",
                            "subtitle": id,
                            "symbol": "music.note",
                            "playing": true,
                        ] as [String: Any]],
                    ]],
                    emptyMessage: "Queue is empty",
                    artworkHeaders: headers
                )
            }
            return Page(title: "Up Next", sections: [], emptyMessage: "Queue is empty", artworkHeaders: headers)

        default:
            throw Failure("Unknown CarPlay page: \(node)")
        }
    }

    private static func songPage(
        node: String,
        title: String,
        songs: [Song],
        session: CarPlaySession,
        withArt: Bool
    ) -> Page {
        songLists[node] = songs
        var items: [[String: Any]] = [
            ["title": "Shuffle", "symbol": "shuffle", "play": ["node": node, "shuffle": true] as [String: Any]],
        ]
        items += songs.map { songRow($0, node: node, session: session, withArt: withArt) }
        return Page(
            title: title,
            sections: songs.isEmpty ? [] : [["items": items]],
            emptyMessage: "No songs",
            artworkHeaders: requestHeaders(session)
        )
    }

    // MARK: - Play

    private static func playSync(
        node: String,
        songId: String?,
        index: Int?,
        shuffle: Bool,
        session: CarPlaySession
    ) throws {
        let songs: [Song]
        if node == "radio" {
            let albums = try albumList(session, type: "random", size: 20)
            var collected: [Song] = []
            for album in albums.prefix(8) {
                guard let id = album["id"] as? String else { continue }
                if let full = try? getAlbum(session, id: id) {
                    collected += parseSongs(full["song"] as? [[String: Any]] ?? [])
                }
                if collected.count >= 40 { break }
            }
            songs = collected.shuffled()
        } else {
            if songLists[node] == nil {
                _ = try browseSync(node: node, session: session)
            }
            var list = songLists[node] ?? []
            if shuffle { list = list.shuffled() }
            songs = list
        }
        guard !songs.isEmpty else { throw Failure("Nothing to play.") }

        let start: Int
        if let songId, let i = songs.firstIndex(where: { $0.id == songId }) {
            start = i
        } else if let index, index >= 0, index < songs.count {
            start = index
        } else {
            start = 0
        }
        let song = songs[start]
        let urlStr = streamUrl(session, id: song.id)
        guard let url = URL(string: urlStr) else { throw Failure("Bad stream URL") }
        let headers = requestHeaders(session, mediaId: song.id)
        let art = song.coverArt.flatMap { coverUrl(session, id: $0) }
            ?? song.albumId.flatMap { coverUrl(session, id: $0) }

        // Play on the main queue synchronously from this worker via semaphore so
        // diagnostics always see AVPlayer start before we report success.
        let sem = DispatchSemaphore(value: 0)
        DispatchQueue.main.async {
            NativeStreamPlayer.shared.play(
                url: url,
                headers: headers,
                songId: song.id,
                title: song.title,
                artist: song.artist,
                album: song.album,
                artworkUrl: art,
                position: nil
            )
            NativeCarPlayQueue.shared.set(songs: songs, index: start, session: session)
            CarPlayDiagnostics.log(
                "player",
                "AVPlayer play \(song.title) id=\(song.id) node=\(node)"
            )
            CarPlayDiagnostics.noteAudio()
            sem.signal()
        }
        sem.wait()
    }

    // MARK: - REST

    private static func albumList(_ session: CarPlaySession, type: String, size: Int) throws -> [[String: Any]] {
        let body = try get(session, endpoint: "getAlbumList2.view", params: ["type": type, "size": "\(size)"])
        return (body["albumList2"] as? [String: Any])?["album"] as? [[String: Any]] ?? []
    }

    private static func playlists(_ session: CarPlaySession) throws -> [[String: Any]] {
        let body = try get(session, endpoint: "getPlaylists.view")
        return (body["playlists"] as? [String: Any])?["playlist"] as? [[String: Any]] ?? []
    }

    private static func getPlaylist(_ session: CarPlaySession, id: String) throws -> [String: Any] {
        let body = try get(session, endpoint: "getPlaylist.view", params: ["id": id])
        return body["playlist"] as? [String: Any] ?? [:]
    }

    private static func artists(_ session: CarPlaySession) throws -> [[String: Any]] {
        let body = try get(session, endpoint: "getArtists.view")
        let index = (body["artists"] as? [String: Any])?["index"] as? [[String: Any]] ?? []
        return index.flatMap { $0["artist"] as? [[String: Any]] ?? [] }
    }

    private static func getArtist(_ session: CarPlaySession, id: String) throws -> [String: Any] {
        let body = try get(session, endpoint: "getArtist.view", params: ["id": id])
        return body["artist"] as? [String: Any] ?? [:]
    }

    private static func getAlbum(_ session: CarPlaySession, id: String) throws -> [String: Any] {
        let body = try get(session, endpoint: "getAlbum.view", params: ["id": id])
        return body["album"] as? [String: Any] ?? [:]
    }

    private static func getStarred(_ session: CarPlaySession) throws -> [String: Any] {
        let body = try get(session, endpoint: "getStarred2.view")
        return body["starred2"] as? [String: Any] ?? [:]
    }

    private static func get(
        _ session: CarPlaySession,
        endpoint: String,
        params: [String: String] = [:]
    ) throws -> [String: Any] {
        var roots = session.restRoots()
        if roots.isEmpty {
            throw Failure("No server URL saved. Open Cirrus on iPhone and sign in.")
        }
        // Prefer last working root, then the public-first list.
        if let pref = preferredRoot, let i = roots.firstIndex(of: pref) {
            roots.remove(at: i)
            roots.insert(pref, at: 0)
        }
        var lastError: Error = Failure("All server URLs failed")
        for root in roots {
            do {
                let url = try restUrl(root: root, session: session, endpoint: endpoint, params: params, stableAuth: false)
                let body = try fetchJson(url: url, headers: requestHeaders(session))
                preferredRoot = root
                return body
            } catch {
                lastError = error
                if preferredRoot == root { preferredRoot = nil }
                CarPlayDiagnostics.log("root-fail", "\(root) → \(error.localizedDescription)")
            }
        }
        throw lastError
    }

    private static func fetchJson(url: URL, headers: [String: String]) throws -> [String: Any] {
        var req = URLRequest(url: url, timeoutInterval: 12)
        for (k, v) in headers {
            req.setValue(v, forHTTPHeaderField: k)
        }
        let sem = DispatchSemaphore(value: 0)
        var data: Data?
        var error: Error?
        var status = 0
        URLSession.shared.dataTask(with: req) { d, res, e in
            data = d
            error = e
            status = (res as? HTTPURLResponse)?.statusCode ?? 0
            sem.signal()
        }.resume()
        sem.wait()
        if let error { throw error }
        guard let data, !data.isEmpty else { throw Failure("Empty response (HTTP \(status))") }
        if status == 401 || status == 403 {
            throw Failure("Auth failed (HTTP \(status)) — re-open Cirrus on iPhone")
        }
        let json = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        guard let body = json?["subsonic-response"] as? [String: Any] else {
            let preview = String(data: data.prefix(80), encoding: .utf8) ?? ""
            throw Failure("Not Subsonic JSON (HTTP \(status)): \(preview)")
        }
        if body["status"] as? String == "failed" {
            let msg = (body["error"] as? [String: Any])?["message"] as? String ?? "Request failed"
            throw Failure(msg)
        }
        return body
    }

    // MARK: - URLs / auth

    private static func restUrl(
        root: String,
        session: CarPlaySession,
        endpoint: String,
        params: [String: String],
        stableAuth: Bool
    ) throws -> URL {
        guard var components = URLComponents(string: "\(root)/rest/\(endpoint)") else {
            throw Failure("Bad API base: \(root)")
        }
        var items = authItems(session, stable: stableAuth)
        for (k, v) in params {
            items.append(URLQueryItem(name: k, value: v))
        }
        if session.useProxy || session.kind == "local", let token = session.accessToken, !token.isEmpty {
            items.append(URLQueryItem(name: "access_token", value: token))
        }
        components.queryItems = items
        guard let url = components.url else { throw Failure("Bad URL") }
        return url
    }

    private static func restUrl(
        _ session: CarPlaySession,
        endpoint: String,
        params: [String: String],
        stableAuth: Bool
    ) throws -> URL {
        let roots = session.restRoots()
        let root = preferredRoot ?? roots.first
        guard let root else { throw Failure("No server URL saved") }
        return try restUrl(root: root, session: session, endpoint: endpoint, params: params, stableAuth: stableAuth)
    }

    private static func authItems(_ session: CarPlaySession, stable: Bool) -> [URLQueryItem] {
        var items: [URLQueryItem] = [
            URLQueryItem(name: "u", value: session.username),
            URLQueryItem(name: "v", value: apiVersion),
            URLQueryItem(name: "c", value: clientName),
        ]
        if !stable {
            items.append(URLQueryItem(name: "f", value: "json"))
        }
        if session.legacyAuth {
            items.append(URLQueryItem(name: "p", value: session.password))
        } else if stable {
            let key = "\(session.serverUrl)|\(session.username)"
            if let cached = mediaSalt, cached.key == key {
                items.append(URLQueryItem(name: "t", value: cached.token))
                items.append(URLQueryItem(name: "s", value: cached.salt))
            } else {
                let salt = randomSalt(16)
                let token = md5(session.password + salt)
                mediaSalt = (key, salt, token)
                items.append(URLQueryItem(name: "t", value: token))
                items.append(URLQueryItem(name: "s", value: salt))
            }
        } else {
            let salt = randomSalt(12)
            items.append(URLQueryItem(name: "t", value: md5(session.password + salt)))
            items.append(URLQueryItem(name: "s", value: salt))
        }
        return items
    }

    /// Cirrus library entity ids are 16 lowercase hex (sha1 prefix). Navidrome ids are longer mixed-case.
    private static func isCirrusLibraryMediaId(_ id: String) -> Bool {
        id.count == 16 && id.range(of: "^[a-f0-9]{16}$", options: .regularExpression) != nil
    }

    /// Cirrus host roots (no `/api/proxy`) for built-in library media while Navidrome is the music server.
    private static func cirrusLibraryRoots(_ session: CarPlaySession) -> [String] {
        var roots: [String] = []
        func add(_ raw: String?) {
            guard var s = raw?.trimmingCharacters(in: CharacterSet(charactersIn: "/")),
                  !s.isEmpty else { return }
            if s.hasSuffix("/api/proxy") {
                s = String(s.dropLast("/api/proxy".count)).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            }
            guard !s.isEmpty, !roots.contains(s) else { return }
            roots.append(s)
        }
        add(session.apiBase)
        add(session.apiBaseLan)
        return roots
    }

    private static func restUrlForMedia(
        _ session: CarPlaySession,
        id: String,
        endpoint: String,
        params: [String: String],
        stableAuth: Bool
    ) throws -> URL {
        if isCirrusLibraryMediaId(id) {
            let roots = cirrusLibraryRoots(session)
            guard let root = roots.first else { throw Failure("No Cirrus URL saved for library track") }
            guard var components = URLComponents(string: "\(root)/rest/\(endpoint)") else {
                throw Failure("Bad Cirrus URL: \(root)")
            }
            var items: [URLQueryItem] = [
                URLQueryItem(name: "v", value: apiVersion),
                URLQueryItem(name: "c", value: clientName),
            ]
            for (k, v) in params {
                items.append(URLQueryItem(name: k, value: v))
            }
            if let token = session.accessToken, !token.isEmpty {
                items.append(URLQueryItem(name: "access_token", value: token))
            }
            components.queryItems = items
            guard let url = components.url else { throw Failure("Bad URL") }
            return url
        }
        return try restUrl(
            session,
            endpoint: endpoint,
            params: params,
            stableAuth: stableAuth
        )
    }

    static func streamUrl(_ session: CarPlaySession, id: String) -> String {
        let url = try? restUrlForMedia(
            session,
            id: id,
            endpoint: "stream.view",
            params: ["id": id, "maxBitRate": "320", "format": "mp3"],
            stableAuth: true
        )
        return url?.absoluteString ?? ""
    }

    static func coverUrl(_ session: CarPlaySession, id: String) -> String {
        let url = try? restUrlForMedia(
            session,
            id: id,
            endpoint: "getCoverArt.view",
            params: ["id": id, "size": "200"],
            stableAuth: true
        )
        return url?.absoluteString ?? ""
    }

    static func requestHeaders(_ session: CarPlaySession, mediaId: String? = nil) -> [String: String] {
        var headers = session.hostHeaders
        let library = mediaId.map(isCirrusLibraryMediaId) ?? false
        if session.useProxy || session.kind == "local" || library {
            if let token = session.accessToken, !token.isEmpty {
                headers["Authorization"] = "Bearer \(token)"
            }
        } else {
            for (k, v) in session.musicHeaders {
                headers[k] = v
            }
        }
        return headers
    }

    // MARK: - Helpers

    private static func parseSongs(_ raw: [[String: Any]]) -> [Song] {
        raw.compactMap { s in
            guard let id = s["id"] as? String else { return nil }
            return Song(
                id: id,
                title: s["title"] as? String ?? "Track",
                artist: s["artist"] as? String ?? "",
                album: s["album"] as? String ?? "",
                albumId: s["albumId"] as? String,
                coverArt: s["coverArt"] as? String,
                duration: (s["duration"] as? Double) ?? Double(s["duration"] as? Int ?? 0)
            )
        }
    }

    private static func albumRow(_ album: [String: Any]) -> [String: Any] {
        var row: [String: Any] = [
            "title": album["name"] as? String ?? "Album",
            "subtitle": album["artist"] as? String ?? "",
            "browse": "album:\(album["id"] as? String ?? "")",
        ]
        if let art = album["coverArt"] as? String ?? album["id"] as? String,
           let session = CarPlaySessionStore.load() {
            row["artworkUrl"] = coverUrl(session, id: art)
        }
        return row
    }

    private static func songRow(_ song: Song, node: String, session: CarPlaySession, withArt: Bool) -> [String: Any] {
        var row: [String: Any] = [
            "title": song.title,
            "subtitle": song.artist,
            "symbol": "music.note",
            "play": ["node": node, "songId": song.id] as [String: Any],
            "playing": song.id == NativeStreamPlayer.shared.songId,
        ]
        if withArt {
            let artId = song.coverArt ?? song.albumId
            if let artId {
                row["artworkUrl"] = coverUrl(session, id: artId)
            }
        }
        return row
    }

    private static func artistLetter(_ name: String) -> String {
        let first = name.trimmingCharacters(in: .whitespaces).prefix(1).uppercased()
        if first.rangeOfCharacter(from: CharacterSet.letters) != nil { return first }
        return "#"
    }

    private static func split(_ node: String) -> (String, String) {
        if let i = node.firstIndex(of: ":") {
            return (String(node[..<i]), String(node[node.index(after: i)...]))
        }
        return (node, "")
    }

    private static func randomSalt(_ length: Int) -> String {
        let chars = Array("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")
        return String((0..<length).map { _ in chars.randomElement()! })
    }

    private static func md5(_ string: String) -> String {
        let digest = Insecure.MD5.hash(data: Data(string.utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    struct Failure: LocalizedError {
        let message: String
        init(_ message: String) { self.message = message }
        var errorDescription: String? { message }
    }
}

/// Simple next/previous queue for native CarPlay playback.
final class NativeCarPlayQueue {
    static let shared = NativeCarPlayQueue()
    private var songs: [NativeSubsonicClient.Song] = []
    private var index = 0
    private var session: CarPlaySession?

    func set(songs: [NativeSubsonicClient.Song], index: Int, session: CarPlaySession) {
        self.songs = songs
        self.index = index
        self.session = session
    }

    func playNext() {
        guard let session, !songs.isEmpty else { return }
        index = (index + 1) % songs.count
        playCurrent(session)
    }

    func playPrevious() {
        guard let session, !songs.isEmpty else { return }
        index = (index - 1 + songs.count) % songs.count
        playCurrent(session)
    }

    private func playCurrent(_ session: CarPlaySession) {
        let song = songs[index]
        guard let url = URL(string: NativeSubsonicClient.streamUrl(session, id: song.id)) else { return }
        let art = song.coverArt.flatMap { NativeSubsonicClient.coverUrl(session, id: $0) }
        NativeStreamPlayer.shared.play(
            url: url,
            headers: NativeSubsonicClient.requestHeaders(session, mediaId: song.id),
            songId: song.id,
            title: song.title,
            artist: song.artist,
            album: song.album,
            artworkUrl: art,
            position: nil
        )
    }
}
