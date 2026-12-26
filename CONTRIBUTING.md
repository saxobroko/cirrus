# Contributing to Cirrus

Thanks for helping. Cirrus is a self-hosted music server and player (web, iOS, Android).

## Development

```bash
npm install
npm install --prefix server
npm run dev:all    # web :5173 + API :9180
```

```bash
npm run lint
npm run build
```

The API stores local state under `data/` (gitignored). Do not commit `.env`, App Store keys, or real library data.

## Pull requests

1. Fork the repo and branch from `main`.
2. Keep changes focused. Match the existing TypeScript / React style.
3. Prefer phone-width layout first; desktop should keep working.
4. Describe what changed and how you verified it.

## iOS / Android

Native shells need a Mac or Android Studio. Set your own Apple development team before running on a device. Bundle IDs and signing in this repo belong to the current App Store listing; forks should use their own identifiers.

## Security

Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).
