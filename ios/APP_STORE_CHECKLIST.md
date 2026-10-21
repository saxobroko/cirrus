# Cirrus — App Store / App Store Connect checklist

**Bundle ID:** `io.github.saxonbrooker.cirrus`  
**Widget:** `io.github.saxonbrooker.cirrus.CirrusWidget`  
**Team:** `F2AHYWP9BX` (Saxon Brooker — Individual)  
**Version (repo):** marketing `1.1.1` · build `8` (`package.json` + Xcode aligned)

---

## Pre-submit blockers

| # | Item | Status / action |
|---|------|-----------------|
| 1 | **GM Xcode** | Machine currently uses **Xcode 27.0 Beta**. Install/select a release Xcode before Archive; beta toolchains are routinely rejected. |
| 2 | **Distribution signing** | Only **Apple Development** identity found; no local Provisioning Profiles dir. Open project in Xcode → Signing → enable Automatic → let it create **Apple Distribution** + App Store profiles for app + widget + App Group. |
| 3 | **App Store Connect app record** | Not verified from this machine (no ASC API issuer/env in shell). Create app if missing (see below). |
| 4 | **Account deletion (Guideline 5.1.1)** | App supports **Create account** when the host allows register; admin can delete *other* users; **no self-service “delete my account”**. Add in-app deletion (or remove account creation from the iOS client) before submit. |
| 5 | **Privacy policy URL** | Required in ASC for apps that collect account / server credentials. Host a public policy page and paste the URL. |
| 6 | **CarPlay decision** | Info.plist registers a CarPlay scene; device entitlements file is **`App.entitlements` (no `carplay-audio`)**. Simulator-only uses `App-CarPlay.entitlements`. Either (A) request **CarPlay Audio** entitlement and ship with CarPlay entitlements on device, or (B) remove CarPlay scene/code from the store binary until approved. |
| 7 | **Screenshots + metadata** | ASC listing incomplete until screenshots (6.7"/6.5"/iPad if universal), description, keywords, age rating, privacy nutrition labels are filled. |

## Warnings (review friction)

- **ATS / cleartext:** `NSAllowsArbitraryLoads` removed; `NSAllowsLocalNetworking` kept. Capacitor `server.cleartext: true` remains for LAN HTTP. Remote servers should be HTTPS (incl. Cloudflare).
- **`allowNavigation: ['*']`:** Needed for user-entered hosts; explain in Review Notes.
- **Local Network + Bonjour** (`_http._tcp`, `_https._tcp`): purpose string present — restate in Review Notes.
- **Cloudflare Zero Trust / Service Tokens:** reviewers cannot use your home NAS; provide a **demo host** or clear “N/A — self-hosted only” path with screenshots.
- **Background audio** only (no fetch/voip) — OK; ensure Media controls work locked.
- **Capacitor `appId`** in `capacitor.config.ts` is still Android’s `io.github.errnoresponse.cirrus`; iOS bundle id comes from Xcode. Do not “fix” by renaming without an Android migration plan.
- **Xcode Cloud** workflow id present (`xcodecloud/manifest.json`); `ci_post_clone.sh` builds web + `cap sync`. Prefer Cloud/GM Xcode over beta local for store builds.
- **iPad** is targeted (`TARGETED_DEVICE_FAMILY = 1,2`) — need iPad screenshots or uncheck iPad in ASC/Xcode if phone-only.

## Already in good shape

- Display name **Cirrus**, category **Music**
- `ITSAppUsesNonExemptEncryption` = false
- Marketing version **1.1.1** matches `package.json`
- App icons 1024³ (light/dark/tinted); dark icon alpha flattened for store
- LaunchScreen + splash assets present
- App Group `group.io.github.saxonbrooker.cirrus` on app + widget
- Privacy Manifests added for required-reason APIs (UserDefaults, file timestamps, disk space)
- Release `CAPACITOR_DEBUG=false` via `ios/release.xcconfig`

---

## App Store Connect — create / configure

1. [appstoreconnect.apple.com](https://appstoreconnect.apple.com) → **My Apps** → **+** → New App  
   - Platforms: iOS  
   - Name: **Cirrus**  
   - Primary language: English (U.S.)  
   - Bundle ID: select `io.github.saxonbrooker.cirrus` (create in Certificates, Identifiers & Profiles if missing — also App Group + Widget ID)  
   - SKU: e.g. `cirrus-ios`  
   - User access: Full Access  
2. **Pricing:** Free (or your choice).  
3. **App Privacy:** Nutrition labels — at minimum declare data linked to user if accounts exist (e.g. Contact Info / User ID / Product Interaction as applicable to *your* server). Cirrus itself is a client to a user-run server; be accurate.  
4. **Age rating:** questionnaire — typically **4+** if no UGC chat, no unrestricted web browsing UI, no gambling; answer “No” to unrestricted web unless you embed arbitrary browsing. Music libraries may include user content — answer UGC items carefully (users’ own libraries, not social feed).  
5. **App Review Information:** contact email/phone; demo account **or** notes explaining self-hosted (see draft below).  
6. **Version 1.1.1** → prepare for submission → upload build via Xcode / Transporter / Xcode Cloud.

### Auth on this Mac (as of audit)

| Tool | Result |
|------|--------|
| Xcode | Beta only at `/Applications/Xcode-27.0.0-Beta.2.app` |
| `xcrun altool` | Present under that Xcode |
| `asc` / fastlane / Transporter.app | Not installed |
| ASC API `.p8` in `~/Downloads` | `AuthKey_7Q4242DY77`, `CLJFF6666F`, `Z2SGK2WKYS` — **Issuer ID not in env**; cannot list apps |
| Keychain App Store password | Not found for `altool` |
| Paid team | `F2AHYWP9BX` (not free provisioning) |

To query ASC from CLI later:

```bash
export APP_STORE_CONNECT_API_KEY_ID="7Q4242DY77"   # or whichever key is for this team
export APP_STORE_CONNECT_ISSUER_ID="<from ASC → Users and Access → Integrations → App Store Connect API>"
export APP_STORE_CONNECT_API_KEY_PATH="$HOME/Downloads/AuthKey_${APP_STORE_CONNECT_API_KEY_ID}.p8"
# then use fastlane spaceship, a small JWT script, or Apple’s API
```

---

## Metadata drafts

### Subtitle (30 chars)

`Self-hosted music player`

### Description

```
Cirrus is a modern music player for your own Subsonic or Navidrome server.

Stream your library with a polished Now Playing experience, offline downloads, widgets, and optional Cloudflare Zero Trust (Access) service-token support so your home server stays private.

• Connect to a Cirrus host you run (or compatible Subsonic API)
• Browse albums, artists, playlists, and recommendations
• Background audio and Lock Screen / Control Center controls
• Local network discovery for home-lab setups
• Optional Cloudflare Access headers for Zero Trust tunnels

Cirrus does not host your music. You bring the server.
```

### Keywords (100 chars max, comma-separated, no spaces after commas preferred)

```
navidrome,subsonic,music,self-hosted,streaming,offline,cloudflare,audiophile,library,player
```

### Support URL / Marketing URL

- Support: your GitHub issues or a status page (required)  
- Marketing: optional (repo or site)

### Privacy policy (must exist)

Cover: account credentials stored for the user’s Cirrus/Subsonic host, optional CF Access client id/secret on device, local offline media cache, no sale of data, data lives on user’s server.

### App Review Notes

**Demo host (copyright-safe SoundHelix library only):**

| Field | Value |
|-------|--------|
| Server URL | `https://cirrus-review.saxobroko.com` |
| Username | `appreview` |
| Password | See `tmp/review-credentials.txt` (NAS: `/mnt/SSDs/Castiel/Apps/cirrus-review/review-credentials.txt`) |

```
Cirrus is a client for a user-operated music server (Subsonic-compatible API). It does not host or sell music.

DEMO SERVER (copyright-safe)
• Server URL: https://cirrus-review.saxobroko.com
• Username: appreview
• Password: (Demo Account Password field)
• Library contains ONLY freely redistributable SoundHelix demo tracks — no commercial/copyrighted catalog.

HOW TO TEST
1. On first launch, enter the demo Server URL above.
2. Sign in with the demo username/password.
3. Browse the album and play any track. Lock Screen / Control Center controls should work with background audio.
4. Registration is disabled on the demo host.

LOCAL NETWORK
The app may prompt for Local Network access for home-lab LAN hosts. Not required for this demo (public HTTPS).

Cloudflare Access / Zero Trust is NOT required for the demo host.

Encryption: ITSAppUsesNonExemptEncryption=false.
```

---

## Archive / upload / submit

### Preferred: Xcode (GM)

```bash
cd /Users/saxonbrooker/Projects/cirrus
npm run build:web && npx cap sync ios
# Open GM Xcode (not beta), select team F2AHYWP9BX, scheme App, Any iOS Device
open ios/App/App.xcodeproj
# Product → Archive → Distribute App → App Store Connect → Upload
```

### CLI (after GM Xcode + signing work)

```bash
cd /Users/saxonbrooker/Projects/cirrus
npm run build:web && npx cap sync ios

xcodebuild -project ios/App/App.xcodeproj -scheme App -configuration Release \
  -destination 'generic/platform=iOS' \
  -archivePath build/Cirrus.xcarchive \
  clean archive

xcodebuild -exportArchive \
  -archivePath build/Cirrus.xcarchive \
  -exportOptionsPlist ios/ExportOptions.plist \
  -exportPath build/export
# With destination=upload in ExportOptions, this uploads to ASC when credentials work.
```

### TestFlight → Submit

1. ASC → TestFlight → wait for processing / compliance questionnaire (export compliance already in Info.plist).  
2. Internal or external testing as needed.  
3. App Store version → select build → Add for Review → Submit.

### Xcode Cloud (optional)

Workflow already referenced in-repo. Confirm Cloud uses a **release** Xcode image, runs `ci_post_clone.sh`, archives **App**, and distributes to TestFlight.

---

## Identifiers to confirm in Developer portal

- App ID `io.github.saxonbrooker.cirrus` — App Groups, (optional) CarPlay Audio  
- App Group `group.io.github.saxonbrooker.cirrus`  
- Widget `io.github.saxonbrooker.cirrus.CirrusWidget` — App Groups  
- Associated Domains: not required unless you add universal links later  
- URL scheme `cirrus://` — already in Info.plist  

---

## Open questions

1. Public **privacy policy** and **support** URLs?  
2. Ship **CarPlay** in 1.1.1 (entitlement request) or strip for first release?  
3. Demo **Cirrus URL + user + password** (+ CF service token if needed) for App Review?  
4. Which ASC API key/issuer is for team `F2AHYWP9BX`?  
5. Phone-only or keep **iPad** universal?  
6. Timeline for **self-service account deletion**?
