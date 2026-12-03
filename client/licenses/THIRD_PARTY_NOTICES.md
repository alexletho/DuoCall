# Third-party software in DuoCall

DuoCall includes the open-source components listed below. Each is used under its own license;
the full license texts are in this folder. All names and trademarks belong to their owners.

| Component | Used for | License | Source | License text |
|---|---|---|---|---|
| Electron 43 (includes Chromium, Node.js, FFmpeg) | the app runtime | MIT (Electron); Chromium and its components: various, listed in `LICENSES.chromium.html` shipped next to the app | https://github.com/electron/electron | `electron-MIT.txt`, `LICENSES.chromium.html` (in the app package) |
| ws 8 | the room (signaling) server | MIT | https://github.com/websockets/ws | `ws-MIT.txt` |
| @sapphi-red/web-noise-suppressor 0.4 | AI noise suppression (audio worklets) | MIT | https://github.com/sapphi-red/web-noise-suppressor | `web-noise-suppressor-MIT.txt` |
| RNNoise | noise suppression model and code ("AI" mode) | BSD-3-Clause | https://github.com/xiph/rnnoise | `rnnoise-BSD-3-Clause.txt` |
| rnnoise-wasm | RNNoise compiled to WebAssembly | Apache-2.0 | https://github.com/shiguredo/rnnoise-wasm | `rnnoise-wasm-Apache-2.0.txt` |
| GTCRN | noise suppression model ("AI Max" mode) | MIT | https://github.com/Xiaobin-Rong/gtcrn | `gtcrn-MIT.txt` |
| gtcrn-wasm | GTCRN compiled to WebAssembly | MIT | https://github.com/sapphi-red/gtcrn-wasm | `gtcrn-wasm-MIT.txt` |
| uiohook-napi 1.5 | push to talk in other apps (keyboard hook) | MIT | https://github.com/SnosMe/uiohook-napi | `uiohook-napi-MIT.txt` |
| libuiohook (inside uiohook-napi) | the native keyboard hook | **LGPL-3.0-or-later** | https://github.com/kwhat/libuiohook | `libuiohook-LGPL-3.0.md` (+ `libuiohook-GPL-3.0.md`, which the LGPL refers to) |
| Nunito font | the interface font | SIL Open Font License 1.1 | https://github.com/googlefonts/nunito | `Nunito-OFL-1.1.txt` |

## libuiohook (LGPL-3.0)

libuiohook is compiled into the native module `uiohook-napi.node`, which DuoCall loads as a
separate file (in the app package under `app.asar.unpacked/node_modules/uiohook-napi/prebuilds/`).
You may replace that file with your own build of uiohook-napi / libuiohook. The corresponding
source code is available at the links above (the exact version used is uiohook-napi 1.5.5 from
npm, which contains the libuiohook sources it was built from). DuoCall's own source code is
public as well.

## Network services

To find a direct path between participants, DuoCall asks Google's public STUN servers
(`stun.l.google.com`) for the computer's public address. No audio, video, chat or files go
through them — calls connect directly between the participants.
