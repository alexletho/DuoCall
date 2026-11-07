#!/bin/sh
# Builds DuoCall.app for macOS on Linux and ad-hoc signs it with rcodesign
# (an unsigned arm64 app shows "damaged" on macOS; ad-hoc signed opens via "Open Anyway").
# Usage: RCODESIGN=/path/to/rcodesign scripts/build-mac-from-linux.sh
set -e
cd "$(dirname "$0")/.."
RCODESIGN="${RCODESIGN:-rcodesign}"
VERSION=$(node -p "require('./package.json').version")
npx electron-builder --mac dir --arm64 --x64
for d in dist/mac-arm64 dist/mac; do
  [ -d "$d/DuoCall.app" ] || continue
  arch=$([ "$d" = dist/mac-arm64 ] && echo AppleSilicon || echo Intel)
  "$RCODESIGN" sign "$d/DuoCall.app"
  (cd "$d" && rm -f ../DuoCall-$VERSION-mac-$arch.zip && zip -qry ../DuoCall-$VERSION-mac-$arch.zip DuoCall.app)
  echo "built dist/DuoCall-$VERSION-mac-$arch.zip"
done
