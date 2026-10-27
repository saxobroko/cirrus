# Cirrus Privacy Policy

Cirrus is a music player client for a server you run yourself (for example Subsonic or Navidrome, or a Cirrus host). We do not operate a public music hosting service for your library.

## What the app stores on your device

- Server URL and account credentials you enter, so the app can sign in to *your* host
- Optional Cloudflare Access (Zero Trust) service-token client ID and secret, if you use them
- Preferences such as playback and display settings
- Offline / downloaded media and cover caches you choose to keep on device
- Local playback and widget state for Lock Screen and home-screen widgets

## What we collect

Cirrus (the iOS app) does not send your library, listens, or credentials to Saxon Brooker or to a Cirrus-operated analytics backend. Traffic goes to the host URL you configure.

If you enable features that contact third-party services you choose (for example a lyrics provider or ListenBrainz), those services receive whatever that feature needs under their own policies.

## Your server

Music files, accounts, and listen history on your Cirrus / Subsonic / Navidrome host are controlled by you (or your administrator).

## Account deletion

When you use a Cirrus account on a host, you can delete that account in the app: **You → Delete account**. That removes your account record on that host (including stored music-server credentials and synced preferences). Offline downloads and caches on the device are cleared when you sign out. If you only use “Navidrome directly” (no Cirrus account), there is no Cirrus account to delete — remove the connection under You, or uninstall the app to clear on-device data.

Admins can also remove other users from the Admin panel on the host.

## Contact

Questions: open an issue at https://github.com/saxobroko/cirrus/issues
