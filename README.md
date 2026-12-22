# DuoCall

DuoCall is a small app for video calls and screen sharing among friends (**up to 3 people**): voice, camera, chat with
history, and screen or window sharing at **720p/1080p · 30/60 fps** **with sound**. It runs on macOS and Linux;
calls go directly between the participants.
Works on macOS and Linux (X11 and Wayland).

- `client/`: an Electron app (UI, WebRTC, screen capture)
- `server/`: a tiny signaling server (~100 lines). It only helps the two clients find each other.
  Video and audio go **directly between you** (P2P) and never pass through the server.

## Install (no console)

**Linux, Ubuntu / Debian / Mint:** double-click `duocall_0.1.0_amd64.deb`, then "Install".
DuoCall appears in the app menu.

**Linux, other distros:** `DuoCall-0.1.0.AppImage` → right-click → Properties → Permissions →
"Allow executing file as program" → double-click.

**macOS:** unzip the zip (`AppleSilicon` for M1/M2/M3/M4, `Intel` for older Macs) and drag DuoCall
into "Applications". On first launch macOS says it can't verify the developer:
- macOS 15+: click "Done" → System Settings → Privacy & Security → at the bottom "Open Anyway";
- macOS 14 and earlier: right-click the app → "Open" → "Open".

## How to call

1. One of you clicks **"Start a room"**. An invite code (`duo:…`) is copied to the clipboard.
2. Send the code to the other person (by any messenger or e-mail).
3. They paste the code and click **"Join"**.

The server starts right inside the app of whoever created the room. It also tries to open a port
on the router automatically (UPnP). The top bar shows where the code will work:

| What it says | What it means |
|---|---|
| ✓ Port opened on the router | works over the internet |
| Works over the internet (you have a public IP) | works over the internet |
| …only in the same Wi-Fi network… | over the internet you need **Tailscale** (below), or let the other person create the room |

**Tailscale** is a free app (tailscale.com, regular installer, no console). Both of you install it
and sign in to one account (or share the device with each other), then recreate the room.
Its address gets into the code automatically, and from then on it works on any network.

On first launch, allow the app access to the microphone, the camera,
"Local network" and incoming connections (macOS asks for each separately).

## For developers

You need Node.js 20+.

```bash
cd client
npm install
npm start
```

Builds:

```bash
cd client
npm run dist:linux                                         # .deb + .AppImage
npm run dist:mac                                           # on a Mac: .zip with DuoCall.app
RCODESIGN=/path/rcodesign scripts/build-mac-from-linux.sh  # Mac version from Linux (ad-hoc signature)
```

DuoCall is for macOS and Linux only.

A standalone signaling server (if you want a permanent one on a VPS; `server/signaling.js` is a copy of `client/signaling.js`):
`cd server && npm install && npm start`. Set the environment variables `PORT` (default 8080) and `DUOCALL_PASSWORD` —
choose your own long random value and keep it out of the repository; it is checked by HMAC and also serves as the
encryption key for messages between participants. Then open the browser version (`client/src/index.html` served over
http) and use "Connect to a server" (the app itself only starts rooms and joins them by invite code).

## Controls

| | |
|---|---|
| **M** | microphone on/off |
| **V** | camera |
| **S** | show screen / stop showing |
| **I** | statistics (resolution, fps, bitrate, codec, ping, direct connection) |
| **F** / double-click on video / "Full screen" button | fullscreen for the viewer (Esc to exit) |
| **C** | chat (Enter sends, Shift+Enter starts a new line) |

Quality can be changed **while sharing**, without restarting it.

| Preset | Bitrate limit | ~Upload needed |
|---|---|---|
| 720p · 30 | 4 Mbit/s | 5 Mbit/s |
| 720p · 60 | 6 Mbit/s | 7 Mbit/s |
| 1080p · 30 | 8 Mbit/s | 9 Mbit/s |
| 1080p · 60 | 12 Mbit/s | 13 Mbit/s |

If the stats (I) show `⚠ network`, there isn't enough upload: pick a lower preset.
If they show `⚠ cpu`, the encoder can't keep up: try 1080p30 or 720p.

## Screen sound

The **Share computer sound** switch (in the menu next to the Share button, on by default) sends your computer's sound
along with the picture: games, video, music. It goes out in stereo at ~160 kbit/s, and viewers get a separate
volume slider for it (the speaker button).

- **macOS 14.2+:** on the first share with sound, macOS asks for "System Audio Recording" permission. Older macOS shares without sound.
- **Linux + PipeWire** (Mint 22, Ubuntu 22.10+, Fedora): the app creates a virtual source `DuoCall-share` and plugs **every app except
  DuoCall** into it (pw-link). Games and video keep playing as usual, and the call simply never gets into the shared sound, like on macOS.
  The source disappears when the share stops.
- **Linux + PulseAudio** (Mint 21 and older): system sound is taken in full and the call is subtracted from it (see below).

**How the call gets cut out of the shared sound (macOS without exclusion / PulseAudio).** System sound also contains the call itself (your friends' voices), so they would
hear themselves. A browser echo canceller can't be used here: it's built for voice and strips out music and video sound
(that was the bug in 0.3: the video's sound vanished and only bits of voice got through). Instead, DuoCall:
1. plays friends' voices through its own audio graph, so it knows exactly what reached the speakers;
2. finds the delay between "played" and "captured" (GCC-PHAT);
3. builds the path model by least squares over a ~3 s window and subtracts only the call;
4. if the system sound contains nothing but the call (you aren't playing anything), it mutes the shared sound entirely.

Measured on PulseAudio: the voice in shared sound drops by about 15 dB under music and to near-silence on its own,
while **music and video sound stay untouched** (stereo intact, level unchanged). It needs 3–4 seconds after a share starts
to calibrate. It's always on.

## Noise suppression

The arrow next to the microphone button opens the noise suppression mode:

| Mode | What it does |
|---|---|
| Off | just echo cancellation |
| Basic | the browser's built-in filter (hum, fans) |
| **AI** (default) | RNNoise neural net: removes keyboard, fans, street noise, leaves the voice volume alone. Light on CPU |
| AI Max | GTCRN neural net: removes noise most thoroughly, but makes the voice somewhat quieter and loads the CPU more |

Measured (synthetic speech + fan + hum + keyboard): noise between words is −18 dB with Off, −38 dB with AI, −48 dB with AI Max.
The models run locally (WebAssembly in an AudioWorklet), nothing is sent anywhere. Libraries: `@sapphi-red/web-noise-suppressor` (MIT),
RNNoise (BSD), GTCRN (MIT).

## Appearance

The palette button (top right on the start screen and in a call): 8 themes — **Dark**, **Midnight**, **Forest**, **Plum**, **Mono**,
**OLED** (pure black), **Light**, **Frost** — and 12 accent colors (tangerine, coral, rose, magenta, grape, indigo, sky, teal, mint,
lime, lemon, cocoa). It's remembered.

**Enlarging your own video.** Click your camera tile ("You") or your screen preview: it fills the main area, and the other participants
move to the side. Click again to put it back.

## Security

- **Calls, chat and files** go straight between participants, encrypted by WebRTC (DTLS-SRTP / DTLS-SCTP).
- **Signaling** (connection setup through the host's server): every message between participants is sealed with AES-GCM using a key
  derived from the invite code. The server and anyone on the network see only opaque "boxes" and can't read or alter them,
  so nobody can slip in their own encryption keys. Tested with a man-in-the-middle proxy: the password, names and keys never show up in traffic,
  tampered and injected messages are rejected.
- **The room password is never transmitted**: the server sends a one-time nonce and the client answers with an HMAC proof.
- **Safety codes**: the "Encrypted" button in the top bar shows 4 emoji for each friend, computed from the actual encryption keys of
  your connection. Read them to each other: if they match, nobody is in the middle.
- **Linux sandbox**: Chromium's sandbox is on. The .deb installs a setuid helper (like Google Chrome); an AppImage falls back to `--no-sandbox`
  only on systems that forbid user namespaces (it prints a warning).
- **Files**: the app only lets the interface read the `attachments` folder and files you picked yourself; everything else is blocked
  at the main-process level. On macOS received files get a "downloaded from the internet" mark, so Gatekeeper checks them when opened.
- Not yet covered: history and files on disk aren't encrypted; no auto-updates; builds are self-signed.

## Performance

- **Video codec — H.264 by default.** Each sender picks the codec for their own video (`RTCRtpEncodingParameters.codec`). On a Mac
  H.264 is compressed by the GPU (VideoToolbox); on Linux by OpenH264, which in our measurement needs about half the CPU of VP8
  (screen 1080p60 with moving content: 13% vs 24% of a core for the encoder, 31% vs 42% for the whole app).
- **Echo remover turns itself off** if after ~20 s of conversation the call never showed up in the system sound (the system already
  excludes DuoCall, typical on macOS) — no point burning CPU.
- **PipeWire**: links new sound sources on the `pactl subscribe` event instead of constantly polling `pw-dump`.
- Spellcheck in Chromium is off (it downloaded dictionaries and held them in memory); the chat keeps only the latest messages in the window.
- **Only English Chromium language files** are packed (the other 54 took ~47 MB on disk).
- **Video calls at full quality.** The camera is sent at 1080p · 30 fps (if the camera can; otherwise its best mode)
  with up to 4 Mbit/s, voice at 64 kbit/s Opus (Chromium's default is ~32). Video uses the best H.264 profile both sides
  can encode: High on a Mac (hardware), Main on Linux — sharper than Baseline at the same bitrate. While a screen
  is shared too, the screen keeps priority on a slow connection.
- **Screen sharing starts sharp.** WebRTC normally starts a call guessing ~0.3 Mbit/s and needs 10–20 s to climb, so a
  first share began at 270p. DuoCall starts the guess at 5 Mbit/s: the first share is 1080p within a second. On a slower
  connection it drops to what fits within 1–2 s (measured with a 2 Mbit/s limit: no voice lost).
- **Starting and stopping a share doesn't pile up memory.** The echo remover (computer sound while sharing) used to build a
  new audio engine each time, and Chromium never fully frees those: ~0.7 MB more per share. Now one engine is kept (paused
  between shares) and reused. Measured over 60 shares with real computer sound: no steady growth left.
- **Minimized window:** the speaking highlight and connection-details timers pause while the window is hidden; the call keeps running.
- **Chat:** messages are looked up by id (no scanning thousands of messages on every file-progress update), and history is saved
  by appending changed messages instead of rewriting the whole file.
- The window remembers its size and position; the number of unread messages shows on the app icon and in the window title.

## Updating Chromium (by hand)

There are no auto-updates, so every couple of months (or when a serious Chrome vulnerability is in the news) it's worth rebuilding the app
on a fresh Electron. Within one Electron branch (43.x) only security and bug fixes ship, so that's safe:

```bash
cd client
npm view electron dist-tags              # see the line "43-x-y": "43.8.N"
npm install --save-exact --save-dev electron@43.8.N
npm run dist:linux                       # .deb + .AppImage
RCODESIGN=/path/to/rcodesign scripts/build-mac-from-linux.sh   # Mac (zip)
cd dist && sha256sum *.zip *.deb *.AppImage > SHA256SUMS.txt
```

Moving to a new major branch (44, 45…) is better done with checks: screen and sound capture, PipeWire, noise suppression.
The Mac signing key `client/build/signing/duocall-signing.key` isn't stored in git: keep it, or macOS will ask for permissions again
after an update signed with a different key.

## Changelog

**1.1.4** — a call goes on when only the connection to the room breaks (for example with a VPN); otherwise DuoCall gets back in
after a second. It no longer says a friend's app crashed when it can't know that.
**1.1.3** — video calls at full quality: camera 1080p up to 4 Mbit/s, H.264 High/Main profile, voice at 64 kbit/s.
**1.1.2** — simpler start screen: just your name, "Start a room" and the invite code. The Advanced section (TURN server,
video codec, Linux hardware-video switch, own server) is gone — an invite code pasted into the TURN box had broken every call.
**1.1.1** — screen sharing starts at full quality right away (no more climbing from 270p); starting and stopping a share
no longer adds memory each time.
**1.1.0** — Settings window (⚙): sounds, push to talk, storage; a volume slider per friend in the 🔊 menu;
a clear message when the host's app crashes; choose microphone / speakers / camera with a mic test; push to talk in
other apps (games); a picture viewer; tests in the project (`tests/run-all.sh`); auto-reconnect with "Retry now";
"Open room again" after the host leaves; replies; version check between friends; tidier chat and Advanced section.
**1.0.3** — edit and delete messages, message sounds, received-files size limit, clearer chat-switch notes,
faster chat saving, smaller app (English-only Chromium), less CPU while minimized.
**1.0.2** — join/leave/room sounds; when the host leaves, the others keep talking; a chat is strictly the people in the call.
**1.0.1** — separate chats: each group of friends has its own history, which is synced only with the people who were in it.
**1.0.0** — 8 themes and 12 accent colors; Electron 43.8.7 (current Chromium security patches).
**0.7** — encrypted signaling and safety codes, Linux sandbox, file access hardening, enlarging your own video, 24 reactions.
**0.6** — avatars, reactions, files up to 200 MB, H.264 by default, durable settings storage.
**0.5** — AI noise suppression (RNNoise / GTCRN), sharing sound on PipeWire without the call.
**0.4** — sound of the shared screen without echo, English UI and redesign, permanent Mac signature.
**0.3** — rooms of up to 3 people, chat history with sync, new icon.
**0.2** — names, chat, fullscreen, screen sound.
**0.1** — calls and 720p/1080p · 30/60 screen sharing, room by invite code.

## Up to 3 people

Up to three people can be in a room; a fourth gets "the room is full". Everyone connects to everyone directly, with no server in between.
**Who comes and goes** (A is the host, B and C are guests):
- B or C leaves and comes back — any number of times, as long as A's room is open. Each comes back into the chat of whoever is there.
- **The host leaves** — the room lives in the host's app, so nobody new can join any more. Whoever is still in the call
  stays connected and keeps talking and chatting (the status says "room closed to new people"). Anyone still there who uses
  the app gets an **"Open room again"** button: it opens a new room on their computer, copies its invite code, and the others
  in the call move over by themselves (a second or two of silence). Send the new code to whoever left.
- **Your connection drops** (Wi-Fi blinks, laptop sleeps): a bar says "Connection lost" and DuoCall tries to get back in
  after a second, then every minute, 3 times, then stops. **"Retry now"** tries at once, also after the 3 tries. Your mic, camera and sharing stay on.
- **Only the connection to the room breaks** (a VPN or router can do that): the call goes on directly, because sound and picture
  never pass through the room. Both of you need a version with this feature; otherwise DuoCall gets back in by itself after a second.
- **The host's app crashes** (or the host loses their connection) without saying goodbye: with three people, the two others
  stay connected, see "Anya's DuoCall closed unexpectedly" and get "Open room again". One-to-one, DuoCall can't tell a crash from
  a broken connection, so it says "Lost the connection to Anya", tries at once, then 3 more times, and then says to ask for a
  new invite code.
- **Different versions:** when a friend runs another DuoCall version you get a notice and a ⚠️ on their tile — update both.
- Sounds: a chime when you start a room, when someone joins and when someone leaves; a soft pop when you send a message and a
  chime when one arrives. Both kinds can be switched off in Settings (⚙).

## Settings (⚙)

The gear button (top right, on the start screen and in a call):
- **Devices** — microphone, speakers or headphones, camera ("System default" follows the system setting). A level bar shows
  whether the chosen microphone hears you, "Play" sends a test sound to the chosen speakers. Changes apply right away, also
  in a call. DuoCall remembers the device by name too, so it finds your headset again after you replug it.
- **Sounds** — join/leave chimes and message sounds, each on or off.
- **Push to talk** — the mic stays off until you hold a key (Space by default; click the key button and press another key to
  change it). While it's on, M shows a hint instead of unmuting.
  **"Also in other apps"** makes the key work while you're in a game or any other window — only during calls.
  macOS asks once for Accessibility permission (System Settings → Privacy & Security → Accessibility → DuoCall).
  On Linux it needs X11 (Linux Mint's default); under Wayland it only sees keys while an X11 app is in front.
  The key watcher runs as a separate small process, so a problem with it can't crash DuoCall.
- **Storage** — how much the received files may take (500 MB / 2 GB / 10 GB / no limit), how much they use now, and "Open folder".

Each friend's volume is in the call itself: the 🔊 button has one slider per person (one in a 1:1 call, two with three
people) plus one for a shared screen's sound. DuoCall remembers each friend's level.

There is no Advanced section any more (since 1.1.2): rooms are always started from the app and joined with the invite code.

If several people share a screen at once, the viewer has one screen on the stage and the rest as small tiles on the side. Click a tile to swap.

The cost of direct connections: **whoever shares sends a separate stream to each viewer**. With two viewers at 1080p · 60 that means ~26 Mbit/s
of upload and two encodes at once (the app shows a reminder about this). If viewers stutter, pick 1080p · 30 or 720p.

## Chat

The chat goes directly between participants, not through a server. Links open in the regular browser. While the window isn't focused,
new messages trigger a system notification. In fullscreen mode they appear as pop-ups at the bottom.

**Separate chats.** Each installation has a permanent random ID. A chat belongs to the exact set of people in the call:
you + Borya is one chat, you + Vanya is another, all three of you is a third. The header shows who the chat is with.
Someone joins → everyone switches to the chat of the bigger group; they leave → you're back in your previous chat. Each switch
shows a note as a popup and as a grey line in the chat, e.g. "New chat with Borya and Vanya. Your chat with Borya comes back when
it's just you again." and "Vanya left. You're back in your chat with Borya."
A friend never receives (or can request) messages or files from a chat they weren't part of.
History from before 1.0.1 is split automatically: a friend's message goes to your chat with that friend, your own message to the chat
of the nearest message from someone else.

**History is saved** on each computer (the last 5000 messages per chat, file `chat-log.jsonl` in the app's data folder) and
survives restarts and even crashes. A new message only adds a line to that file (it used to rewrite the whole history,
picture previews included, every time). When someone joins the room, you exchange the messages and reactions you're missing,
but only from the chats you share. The chat shows the latest 150 messages; the rest load with the "Show earlier messages" button.
"Delete" (trash can) clears the current chat only on your computer.

**Avatars.** Click the circle next to the name on the start screen and pick a picture (it gets cropped to a square and shrunk to
~15 KB). The avatar goes straight to the other participants and shows on their tile and next to your messages, including old ones.

**Pictures.** Click a picture in the chat to see it big inside DuoCall; ← / → go through the pictures of this chat,
Esc or a click beside it closes. "Open in app" and "Show in folder" are at the top.

**Replies.** Hover any message and click ↩. A bar above the input shows what you're answering (Esc or ✕ cancels).
The reply shows a small quote of the original; click it to jump there. If the original is edited or deleted, the quote follows.

**Edit and delete.** Hover your own message: ✎ edits it (Enter saves, Esc cancels), 🗑 deletes it for everyone.
An edited message shows "edited · see original" — click it to see the text before the edit. A deleted message becomes a grey
"Message deleted" line, and a deleted file is removed from friends' attachments folders (never the original you sent from).
Friends who are offline get the edit or deletion the next time you're in a call together. Of course, someone could have copied
the message before you deleted it.

**Reactions.** Hover a message and click ☺ — 24 to choose from (👍 😂 ❤️ 🔥 … 💩 🍿 🎮). Click a reaction under a message to add or remove your own.
Hovering a reaction shows who reacted.

**Files up to 200 MB.** The paperclip button, dragging a file onto the window, or Ctrl/⌘+V (for example a screenshot).
- Files go straight between participants over a separate channel, so a big file doesn't hold up messages.
- Images get a preview; any file has "Open" and "Show in folder" buttons.
- Received files are saved to the `attachments` folder in the app's data folder (on Mac `~/Library/Application Support/DuoCall`,
  on Linux `~/.config/DuoCall`). Files you send are taken from where they lie, without copying.
- If you weren't in the room when a file was sent, it arrives in the history with a "Download" button: the app asks for it from
  anyone from that chat who is currently online and has it.
- **Size limit for received files:** Settings (⚙) → Storage: keep up to 500 MB / 2 GB (default) / 10 GB / no limit.
  When the folder is full, the oldest received files are removed; their messages stay, with a "Download" button while a friend
  still has the file. Files you sent are never touched.
- Measured: 190 MB over a local network in 4.5 s, the app's memory grows by ~120 MB at most (the file is written to disk in pieces).

## Platform notes

**macOS:** on the first screen share macOS asks for "Screen & System Audio Recording" permission. After granting it, **restart
the app** (if permission is missing, the app shows a window with "Open System Settings" and "Restart DuoCall" buttons).
Starting with 0.4.0 the app is signed with a permanent self-signed certificate (`client/build/signing`; the private
key is not stored in git), so macOS **remembers permissions across updates**. Before 0.4.0 every build was signed ad-hoc,
and macOS treated it as a new app: in settings the switch looked on, but it belonged to the old copy. If that happens,
select DuoCall in the list, remove it with "–", and grant permission again.

**Linux, Wayland** (GNOME/KDE): capture goes through PipeWire, and a system picker for the screen or window opens instead of the app's own one.
You need `pipewire` and `xdg-desktop-portal` plus the backend for your desktop (`-gnome` / `-kde` / `-wlr`).
If the picker doesn't appear (dev mode), run it like this:

```bash
npm start -- --ozone-platform-hint=auto
```

**Linux, X11:** works out of the box and uses the app's own picker for screens and windows.

## If it won't connect

Both of you are behind a strict NAT (often mobile internet or some ISPs): direct connections can't get through.
Use Tailscale (free): install it on both computers, log in, and the invite code's Tailscale address will work.
(DuoCall no longer has a TURN relay setting — since 1.1.2 there are no server settings to get wrong.)

## Not done yet (ideas for next steps)

- Sound of a single app only (instead of the whole system), on Linux via PipeWire.
- Choice of microphone/camera/output device, push-to-talk.
- Chat history between sessions, sending files and pictures.
- Auto-reconnect when the network drops.
- Separate volume for the shared stream.

## Tests

`tests/run-all.sh` runs every end-to-end test (calls between the app and browser pages with a fake camera and microphone).
See [tests/README.md](tests/README.md). App tests use a throw-away data folder, never your real history.

## Licenses

DuoCall includes open-source components (Electron/Chromium, RNNoise, GTCRN, libuiohook, the Nunito font and others),
each under its own license — see [client/licenses/THIRD_PARTY_NOTICES.md](client/licenses/THIRD_PARTY_NOTICES.md).
The same folder ships inside the app (Settings → About → Open-source licenses). Product and company names mentioned in
this README belong to their owners and are used only to describe compatibility.
