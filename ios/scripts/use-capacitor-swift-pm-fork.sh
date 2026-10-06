#!/bin/sh
# Xcode Cloud must be granted access to every SPM repo, so point capacitor-swift-pm at our fork.
# Runs after `cap sync` (capacitor:update:after), which regenerates CapApp-SPM/Package.swift.
set -eu

ROOT="${CAPACITOR_ROOT_DIR:-$(cd "$(dirname "$0")/../.." && pwd)}"
cd "$ROOT"

UPSTREAM="https://github.com/ionic-team/capacitor-swift-pm.git"
FORK="https://github.com/saxobroko/capacitor-swift-pm.git"

for f in ios/App/CapApp-SPM/Package.swift node_modules/@capacitor/*/Package.swift node_modules/*/Package.swift; do
  [ -f "$f" ] || continue
  if grep -q "$UPSTREAM" "$f"; then
    perl -pi -e "s#\Q$UPSTREAM\E#$FORK#g" "$f"
    echo "capacitor-swift-pm → fork: $f"
  fi
done
