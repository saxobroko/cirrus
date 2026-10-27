# Cirrus for Apple TV

Remote-only **native** tvOS app (SwiftUI + AVPlayer). WebKit is not in the public tvOS SDK, so the TV UI is native; the phone still casts through the same presence API as Bedroom AVR.

## Build

```bash
cd tvos && xcodegen generate
open CirrusTV.xcodeproj
```

Or from repo root: `npm run cap:tvos` (regenerates the project; web sync is optional for this native shell).

Select an Apple TV **device** (or install a tvOS Simulator runtime), set your Team for signing, Run.

## Use

1. Open Cirrus on Apple TV → enter Cirrus server URL + account.
2. On iPhone: play something → speaker (Play on) → **Apple TV**.
3. Audio plays on the TV; remote view shows art + transport. Phone remotes the session.

## Architecture

- TV registers as presence `platform: tvos` and heartbeats even while idle.
- Phone `castToDevice` → `POST /api/presence/:id/cast` with queue slice.
- TV applies cast, plays via AVPlayer through `/api/proxy/rest/stream.view`.
