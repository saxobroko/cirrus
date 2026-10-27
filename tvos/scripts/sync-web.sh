#!/bin/sh
# Copy Vite dist/ into the tvOS app's public folder for bundling.
set -e
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEST="$ROOT/tvos/CirrusTV/public"
SRC="$ROOT/dist"

if [ ! -f "$SRC/index.html" ]; then
  echo "dist/ missing — run npm run build:web first" >&2
  exit 1
fi

rm -rf "$DEST"
mkdir -p "$DEST"
# Prefer ditto/rsync to preserve structure; fall back to cp
if command -v rsync >/dev/null 2>&1; then
  rsync -a --delete "$SRC"/ "$DEST"/
else
  cp -R "$SRC"/. "$DEST"/
fi
echo "Synced web assets → tvos/CirrusTV/public"
