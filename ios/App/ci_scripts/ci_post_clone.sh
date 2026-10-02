#!/bin/sh
set -euo pipefail

# Xcode Cloud: build the Capacitor web bundle and sync it (plus SPM plugin paths) into ios/App
export HOMEBREW_NO_INSTALL_CLEANUP=1
export HOMEBREW_NO_AUTO_UPDATE=1
brew install node@22
export PATH="$(brew --prefix node@22)/bin:$PATH"

cd "$CI_PRIMARY_REPOSITORY_PATH"
npm ci
npm run build:web
npx cap sync ios
