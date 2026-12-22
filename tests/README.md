# DuoCall tests

End-to-end tests: real calls between the app (Electron) and/or browser pages, with fake camera
and microphone. Each file is one scenario and prints ✓ / ✗ per check.

## Run

```bash
cd client && npm install && cd ..
npm install -g playwright && npx playwright install chromium   # once
tests/run-all.sh             # everything (~10 minutes)
tests/run-all.sh crash       # only tests whose name contains "crash"
```

`run-all.sh` starts a small web server for `client/src` and a signaling server (ports 18091 / 18090),
runs each `*.test.js`, and writes logs and screenshots to `tests/out/`. On Linux without a screen
it wraps the tests in `xvfb-run` (`apt install xvfb`). The push-to-talk test presses keys with `xdotool`.

To test a built app instead of the source: `DUOCALL_EXE=client/dist/linux-unpacked/duocall-bin tests/run-all.sh`.

The app tests start DuoCall with a temporary data folder (`DUOCALL_USER_DATA`), so they never
touch your real chat history, files or settings.

## What is covered

| Test | Scenario |
|---|---|
| chats-separate | A+B, A+C, A+B+C keep separate chats; nothing leaks to someone who wasn't there |
| join-leave | host + guests joining/leaving in every order, sounds, host leaving (others keep talking) |
| reopen-room | host leaves → "Open room again" → the others move; version warning |
| host-crash | host's app killed: who we lost (1:1), crash message (3 people), per-friend volume sliders |
| socket-drop | only the guest's connection to the room breaks (VPN): the call goes on directly, otherwise comes back by itself |
| replies-ptt-reconnect | replies, push to talk, friend volume, own server stopping, reconnect + Retry now |
| edit-delete | edit with "see original", delete for everyone, offline friends get both later |
| files | avatar, picture + 30 MB file (hash checked), reactions, 200 MB limit |
| storage | append-only history file, deleted file removed from disk, received-files limit |
| history-migration | history from old versions split per friend |
| devices-viewer | mic / camera / speaker choice (found again by name), mic test, picture viewer |
| global-ptt | push to talk while DuoCall is minimized (needs X11 on Linux) |
| share-start | the first screen share starts at 1080p (no slow climb from 270p) |
| share-memory | start/stop sharing with sound many times: one reused audio engine, memory stays flat |
| settings-guard | an invite code pasted into the TURN box (or any bad TURN value) can't break calls |
| camera-quality | camera at 1080p with a 4 Mbit/s budget, H.264 Main/High profile, voice at 64 kbit/s |
| stats-perf | connection details panel; prints CPU / memory for voice, camera, screen sharing to 1 and 2 friends |
