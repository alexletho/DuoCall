# DuoCall — notes for Claude

## Owner rules
- Before building a new release version (bumping the version and making the Mac/Linux builds),
  always ask the owner first whether they want to include anything else in it.

## Project
- Electron app in `client/` (main.js, preload.js, src/), signaling server copy in `server/`.
- Builds: `npx electron-builder --linux` (in client/), Mac via `client/scripts/build-mac-from-linux.sh`
  with rcodesign and the self-signed key `client/build/signing/duocall-signing.key` (never commit the key).
- Release files go to `release/` with a source zip (`git archive`) and SHA256SUMS.
