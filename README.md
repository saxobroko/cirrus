# Cirrus

**A modern self-hosted music app — either a full library server (Navidrome alternative) or a player for existing OpenSubsonic hosts, with first-class Cloudflare Zero Trust support.**

### Two ways to use it

1. **Cirrus library** — mount your music folders; Cirrus scans tags, streams audio, covers, playlists, and likes. No Navidrome required.
2. **External server** — connect to Navidrome / Gonic / Ampache (including hosts behind Cloudflare Access).

Feishin and most Subsonic clients break when your music server sits behind [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/). Browser login cookies never reach native players, and HTML5 `<audio>` cannot send custom auth headers. Cirrus is built around that problem.

![License](https://img.shields.io/badge/license-MIT-blue)
![Stack](https://img.shields.io/badge/stack-React%20%2B%20TypeScript%20%2B%20Vite-6c8cff)

Source: [github.com/saxobroko/cirrus](https://github.com/saxobroko/cirrus) · Issues: [github.com/saxobroko/cirrus/issues](https://github.com/saxobroko/cirrus/issues) · Privacy: [PRIVACY.md](PRIVACY.md)

## Screenshots

Shots use the copyright-safe demo library (fictional artists and original covers). Click a shot to open it full size.

<details open>
<summary>Show or hide screenshots</summary>

### iPhone

<p>
  <img src="docs/screenshots/iphone-home.png" alt="Cirrus Home on iPhone" width="220" /><img src="docs/screenshots/iphone-albums.png" alt="Cirrus Albums on iPhone" width="220" /><img src="docs/screenshots/iphone-now-playing.png" alt="Cirrus Now Playing on iPhone" width="220" />
</p>

### iPad

<p>
  <img src="docs/screenshots/ipad-home.png" alt="Cirrus Home on iPad" width="360" /><img src="docs/screenshots/ipad-now-playing.png" alt="Cirrus Now Playing with lyrics on iPad" width="360" />
</p>

### iPhone Duo

<p>
  <img src="docs/screenshots/duo-outer-albums.png" alt="Cirrus Albums on iPhone Duo outer display" width="190" /><img src="docs/screenshots/duo-outer-now-playing.png" alt="Cirrus Now Playing on iPhone Duo outer display" width="190" /><img src="docs/screenshots/duo-inner-home.png" alt="Cirrus Home on iPhone Duo inner display" width="190" /><img src="docs/screenshots/duo-inner-now-playing.png" alt="Cirrus Now Playing on iPhone Duo inner display" width="190" />
</p>

### Android

<p>
  <img src="docs/screenshots/android-home.png" alt="Cirrus Home on Android" width="220" /><img src="docs/screenshots/android-now-playing.png" alt="Cirrus Now Playing on Android" width="220" />
</p>

### Desktop and Mac

<p>
  <img src="docs/screenshots/desktop-home.png" alt="Cirrus Home on desktop" width="256" /><img src="docs/screenshots/desktop-albums.png" alt="Cirrus Albums on desktop" width="256" /><img src="docs/screenshots/desktop-now-playing.png" alt="Cirrus Now Playing with lyrics on desktop" width="256" />
</p>

</details>

## Why Cirrus?

| Problem with typical clients | Cirrus |
|---|---|
| Cloudflare Access login only works in a browser | **Service Token** auth (`CF-Access-Client-Id` / `CF-Access-Client-Secret`) |
| Media streams ignore custom headers | **Service worker** injects Access headers on every stream & cover-art request |
| JWT / cookie auth is awkward | Paste a `CF_Authorization` JWT, or add **custom headers** |
| Zero Trust is an afterthought | Zero Trust is a first-class setup step |

## Features

- **Multi-user accounts** — login / register on the Cirrus instance
- **Per-user music servers** — each account configures its own Navidrome/Subsonic URL (not shared)
- **Server-side persistence** — music server + Zero Trust settings sync across devices when signed in
- **OpenSubsonic / Subsonic / Navidrome** compatible REST API
- **Cloudflare Zero Trust** modes (service token, JWT, custom headers)
- Liked songs, playlists, unlimited autoplay, lyrics enrichment (self-hosted LRCLIB + public fallback)
- **Get music** — optional Lidarr requests from the Cirrus UI, with Soulseek through slskd when you want it
- Docker image with volume for user data
- **Progressive Web App (PWA)** — install to iPhone/Android home screen for an app-like experience

## Mobile apps (iOS & Android)

Cirrus is a Capacitor app (plus PWA). Native shells talk to your self-hosted Cirrus URL.

### Android (publish / sideload)

Requirements: [Android Studio](https://developer.android.com/studio), JDK 21+, Android SDK.

```bash
npm run cap:android
# or: npm run build:web && npx cap sync android && npx cap open android
```

In Android Studio:

1. Wait for Gradle sync.
2. Run on a device/emulator, or **Build → Generate Signed Bundle / APK** for Play Store / sideload.
3. On first launch enter your **Cirrus server URL** (HTTPS or LAN `http://192.168.x.x:9180`).

App id: `io.github.errnoresponse.cirrus`. Cleartext HTTP is allowed for home-lab servers.

### iOS

```bash
npm run cap:ios
# or: npm run build:web && npx cap sync ios && npx cap open ios
```

Open the project in Xcode, set your signing team, Run on a device.

**Version (in repo):** marketing `1.1.3` · bundle id `io.github.saxonbrooker.cirrus` (Android stays `io.github.errnoresponse.cirrus`)

Web UI changes are **not** live in the iOS shell until you rebuild and sync (`cap:sync` / `cap:ios`). The `ios/App/App/public/` folder is generated and gitignored.

TestFlight builds come from **Xcode Cloud** on pushes to `main` (`ios/App/ci_scripts/ci_post_clone.sh` builds the web bundle and runs `cap sync ios`). Xcode Cloud needs repo access to every Swift package, so `capacitor-swift-pm` resolves from the `saxobroko/capacitor-swift-pm` fork (rewritten after each `cap sync`); sync that fork on GitHub when upgrading Capacitor.

Manual upload instead:

1. `npm run build:web && npx cap sync ios`
2. Bump **Build** (`CURRENT_PROJECT_VERSION`) in Xcode (or `project.pbxproj`) — required every upload
3. Xcode → destination **Any iOS Device** → **Product → Archive**
4. **Distribute App** → **App Store Connect** → **Upload**
5. App Store Connect → **TestFlight** → wait for processing → assign to testers

### Install as a mobile app (PWA)

Cirrus is also a PWA. You do **not** need the App Store for basic use.

### iPhone / iPad (Safari)

1. Open your Cirrus URL in **Safari** (not Chrome).
2. Tap the **Share** button.
3. Tap **Add to Home Screen**.
4. Open **Cirrus** from the home screen — it runs full screen like an app.

### Android (Chrome)

1. Open Cirrus in Chrome.
2. Tap the menu → **Install app** / **Add to Home screen**, or use the in-app **Install** banner.
3. Launch from the home screen.

Requirements: **HTTPS** (or localhost). Cloudflare Tunnel / reverse proxy HTTPS is fine.

## Quick start

### Development

```bash
cd cirrus
npm install
npm install --prefix server
npm run dev:all    # web :5173 + API :9180
```

Open http://localhost:5173 (API proxied to :9180).

### Production / Docker

```bash
# Build & run
export CIRRUS_SECRET='a-long-random-secret'
docker compose up -d --build
```

Open http://localhost:9180

```yaml
volumes:
  - cirrus-data:/app/data
  - /path/to/your/music:/music:ro   # enables built-in library (optional)
environment:
  - CIRRUS_SECRET=...              # encrypts secrets at rest
  - CIRRUS_ALLOW_REGISTER=false    # public signup (default off)
  - CIRRUS_MUSIC_PATH=/music       # inside the container
  # Optional: create first admin on empty volume without the UI
  # - CIRRUS_ADMIN_USER=admin
  # - CIRRUS_ADMIN_PASSWORD=long-password
```

### Optional integrations

Cirrus runs without these. Turn on only what you already host.

| Integration | What it does | How to connect |
|---|---|---|
| **Lidarr** | Get music: search, request, and import. Uses Lidarr’s download clients, or slskd/Soulseek when those are also set | Get music settings, or `CIRRUS_LIDARR_URL` + `CIRRUS_LIDARR_API_KEY`. Optional `CIRRUS_SLSKD_URL` + `CIRRUS_SLSKD_API_KEY` |
| **MusicBrainz** | Song catalogue for Get music | Public musicbrainz.org by default. Get music settings or `CIRRUS_MUSICBRAINZ_URL` for a LAN mirror |
| **LRCLIB** | Synced lyrics | `CIRRUS_LRCLIB_URL` (falls back to public lrclib.net) |
| **beets** | Tag, ReplayGain, MusicBrainz match, inbox import | Bundled in the Docker image. Mount music writable. Optional `CIRRUS_BEETS_INBOX` |
| **lrcsmith** | Generate missing synced lyrics | `CIRRUS_LRCSMITH_CMD`, or a queue dir plus a separate GPU worker |
| **DLNA** | Cast to LAN renderers | SSDP, plus `CIRRUS_RENDERERS` when multicast cannot leave the container |

#### Get music (Lidarr, optional slskd)

Cirrus talks to Lidarr itself. You do not need a separate downloads dashboard. slskd is optional.

**Lidarr only.** Lidarr must already have a download client configured (qBittorrent, SABnzbd, and similar). Cirrus adds the request, tells Lidarr to search, and waits for the import.

1. Run Lidarr on the same LAN as Cirrus, with at least one download client set up in Lidarr.
2. Open **Get music**, tap the settings button, and enter the Lidarr URL and API key. Save, then use **Test Lidarr**.
3. Users request songs, albums, or artists from **Get music**. Cirrus adds the release to Lidarr and asks Lidarr to search with its download clients.

**Lidarr + slskd.** Cirrus grabs from Soulseek instead of Lidarr’s download clients.

1. Run Lidarr and slskd on the same LAN as Cirrus. slskd must be logged into Soulseek.
2. Mount slskd’s completed-download folder into the Cirrus container, for example `/downloads`.
3. In Lidarr, make sure that same folder is visible (the path Lidarr uses can differ from the Cirrus mount).
4. Open **Get music**, tap the settings button, and enter the Lidarr URL and API key, the slskd URL and API key, the Cirrus download path, and the Lidarr download path. Save, then use **Test**.
5. Users request songs, albums, or artists from **Get music**. Cirrus adds the release to Lidarr, searches Soulseek, downloads through slskd, and asks Lidarr to import.

Env vars for a Lidarr-only compose install:

```yaml
environment:
  - CIRRUS_LIDARR_URL=http://192.168.1.20:8686
  - CIRRUS_LIDARR_API_KEY=...
```

Add these when you also want Soulseek:

```yaml
environment:
  - CIRRUS_SLSKD_URL=http://192.168.1.20:5030
  - CIRRUS_SLSKD_API_KEY=...
  - CIRRUS_SLSKD_DOWNLOAD_DIR=/downloads
  - CIRRUS_LIDARR_DOWNLOAD_DIR=/downloads
volumes:
  - /path/to/slskd/downloads:/downloads
```

Song search uses MusicBrainz and returns the albums or singles that contain the track. Album and artist search uses Lidarr. Artist requests queue missing Lidarr albums of type Album or EP.

A background Soularr (or Lidarr + torrent client) setup can still fill Lidarr’s wanted list. Get music does not require Soularr.

#### MusicBrainz

Get music song search hits MusicBrainz. The public API is rate-limited. If you run a local MusicBrainz Docker mirror, set it under **Get music → Get music settings** or `CIRRUS_MUSICBRAINZ_URL`. Leave it off to use musicbrainz.org.

Library tools (beets) also match files against MusicBrainz.

#### Lyrics (LRCLIB and lrcsmith)

Cirrus looks for embedded or sidecar lyrics, then a self-hosted LRCLIB if `CIRRUS_LRCLIB_URL` is set, then public lrclib.net.

If a track still has no synced lyrics, Cirrus can queue it for lrcsmith. Point `CIRRUS_LRCSMITH_CMD` at a command that accepts the library path, or set `CIRRUS_LRCSMITH_QUEUE_DIR` and run a worker that drains that folder.

#### Library tools (beets)

The official image includes beets. Mount the music volume writable and open **You → Admin · library tools**. Inbox import needs `CIRRUS_BEETS_INBOX` (default `/inbox`). To run beets outside the container, set `CIRRUS_BEETS_CMD`.

#### DLNA

Cirrus can discover renderers over SSDP. Bridged Docker often blocks multicast, so list receiver IPs in `CIRRUS_RENDERERS`. Set `CIRRUS_LAN_URL` to a URL the renderer can use to fetch the stream.

### Cirrus as a Navidrome alternative

1. Mount your music folder at `/music` (or set `CIRRUS_MUSIC_PATH`).
2. Start Cirrus — it scans in the background.
3. Create the first admin account → choose **Cirrus library**.
4. Play. Rescan anytime under **You → Admin**.

OpenSubsonic-compatible API is exposed at `/rest/*` (other Subsonic clients can use Cirrus credentials).

### Import likes & playlists from Navidrome

After Cirrus has scanned the same music files:

1. Sign in → use **Cirrus library**.
2. **You → Import from Navidrome**.
3. Enter your Navidrome URL + credentials (and Cloudflare Service Token if needed).
4. Choose liked songs and/or playlists → **Start import**.

Tracks are matched by artist / album / title (not Navidrome IDs). Unmatched items are listed so you can fix tags or re-scan.

## Accounts & admins

| Who | What they can do |
|-----|------------------|
| **First user** (empty server) | Self-registers as **admin** |
| **Admin** | Create / delete accounts, promote other admins (You → Admin) |
| **User** | Sign in, own music server + prefs only |
| **Public** | Cannot register unless `CIRRUS_ALLOW_REGISTER=true` |

1. Deploy Cirrus → open the app (web or iOS) → **Create admin** on first launch.
2. Sign in → **You → Admin** → create accounts for other people.
3. Each user adds **their** Navidrome server (not shared).

Other people on the same Cirrus instance only see **their** accounts and **their** servers.

## Connecting a music server

1. Sign in → setup form for **your** Subsonic/Navidrome server.
2. Optional: Cloudflare Zero Trust service token / JWT.
3. **Test connection** → **Connect** (saved to your account on the Cirrus server).

### Cloudflare Service Token (recommended)

1. In **Zero Trust → Access → Service Auth**, create a **Service Token**.
2. Copy **Client ID** and **Client Secret** into Cirrus.
3. On the Access application that protects Navidrome, add a policy:
   - **Action:** Service Auth  
   - **Include:** Service Token → *your token*
4. Keep a separate policy for human browser logins if you still want the Navidrome web UI.

Cirrus sends:

```http
CF-Access-Client-Id: <client id>
CF-Access-Client-Secret: <client secret>
```

on every API call. A service worker attaches the same headers to `<audio>` streams and cover art images.

### Access JWT mode

1. Sign in to the Access-protected URL in a normal browser.
2. From DevTools → Application → Cookies, copy `CF_Authorization`.
3. Paste it into Cirrus as the JWT.

JWTs expire. Prefer service tokens for always-on setups.

### Custom headers

Use this for non-Cloudflare reverse proxies or experimental Access setups. Headers are merged onto every request (including media).

## Architecture

```
┌─────────────┐     fetch + CF headers      ┌──────────────────┐
│  Cirrus UI  │ ───────────────────────────▶│ Cloudflare Access│
│  (browser)  │                             │  (Zero Trust)    │
└──────┬──────┘                             └────────┬─────────┘
       │ Service Worker injects                      │
       │ CF headers on media/cover art               ▼
       └──────────────────────────────────▶  Navidrome / Subsonic
```

- **API layer** (`src/api/subsonic.ts`) — token/salt auth, JSON responses, CF header injection via `fetch`.
- **Cloudflare helpers** (`src/lib/cloudflare.ts`) — builds Access headers for each mode.
- **Service worker** (`public/sw.js`) — intercepts requests to the music server origin and injects Access credentials so streaming works without a backend proxy.

## Supported servers

Any server implementing Subsonic / OpenSubsonic APIs, including:

- [Navidrome](https://www.navidrome.org/)
- [gonic](https://github.com/sentriz/gonic)
- [Ampache](https://ampache.org/)
- [LMS](https://github.com/epoupon/lms)
- Other OpenSubsonic-compatible servers

## Scripts

| Command | Description |
|---|---|
| `npm run dev` | Vite dev server |
| `npm run build` | Typecheck + production build |
| `npm run preview` | Preview production build |
| `npm run lint` | Oxlint |

## Security notes

- Service tokens are powerful: treat Client Secret like a password.
- Prefer hosting Cirrus on a trusted device or behind its own Access app.
- Passwords are used only to compute Subsonic tokens (`md5(password + salt)`) unless legacy auth is enabled.
- The service worker only injects headers for the configured music server **origin**.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security reports: [SECURITY.md](SECURITY.md).

## License

MIT — inspired by the Feishin / Sonixd ecosystem, built for Zero Trust deployments.
