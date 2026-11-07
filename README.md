# DuoCall

A minimal Discord replacement for two people: voice, camera and screen or window sharing at **720p/1080p · 30/60 fps**.
Works on macOS and Linux (X11 and Wayland).

- `client/`: an Electron app (UI, WebRTC, screen capture)
- `server/`: a tiny signaling server (~100 lines). It only helps the two clients find each other.
  Video and audio go **directly between you** (P2P) and never pass through the server.

## Quick start

You need Node.js 20+ (`brew install node` / `sudo apt install nodejs npm`, or nvm).

### 1. Signaling server (run by one of you, or on a VPS)

```bash
cd server
npm install
PORT=8080 DUOCALL_PASSWORD=secret npm start
```

`DUOCALL_PASSWORD` is optional but recommended if the port is reachable from the internet.

The other person must be able to reach this server. Options, from simplest to most involved:

| Option | What to enter in the "Server" field |
|---|---|
| **Tailscale** on both machines (free, recommended) | `ws://100.x.y.z:8080` (Tailscale IP of the server machine) |
| Cloudflare tunnel: `cloudflared tunnel --url http://localhost:8080` | `https://xxxx.trycloudflare.com` (converted to wss automatically) |
| VPS for ~$4/month | `ws://IP:8080` |
| Port forwarding on the router | `ws://your-external-IP:8080` |
| Same local network | `ws://192.168.x.x:8080` |

With Tailscale, P2P connects almost always and you don't need TURN.

### 2. Client (both of you)

```bash
cd client
npm install
npm start
```

Enter the server address and the **same room name**, then click "Войти".

### Building an app

```bash
cd client
npm run dist:mac      # → dist/DuoCall-*.dmg   (build on a Mac)
npm run dist:linux    # → dist/*.AppImage, *.deb
```

The macOS app is unsigned, so the first launch shows a warning. Fix it with:

```bash
xattr -cr /Applications/DuoCall.app
```

## Controls

| | |
|---|---|
| **M** | microphone on/off |
| **V** | camera |
| **S** | show screen / stop showing |
| **I** | statistics (resolution, fps, bitrate, codec, ping, P2P or TURN) |
| double-click on video | fullscreen |

Quality can be changed **while sharing**, without restarting it.

| Preset | Bitrate limit | ~Upload needed |
|---|---|---|
| 720p · 30 | 4 Mbit/s | 5 Mbit/s |
| 720p · 60 | 6 Mbit/s | 7 Mbit/s |
| 1080p · 30 | 8 Mbit/s | 9 Mbit/s |
| 1080p · 60 | 12 Mbit/s | 13 Mbit/s |

WebRTC ramps the bitrate up gradually, so in the first 5–10 seconds the picture can be softer.
If the stats show `ограничение: bandwidth`, there isn't enough upload: pick a lower preset.
If it shows `cpu`, the encoder can't keep up: try 1080p30, or the H.264 codec on a Mac (under "Дополнительно").

## Platform notes

**macOS:** on the first screen share the system asks for "Screen Recording" permission
(System Settings → Privacy & Security → Screen Recording). After granting it, **restart the app**.

**Linux, Wayland** (GNOME/KDE): capture goes through PipeWire, and a system picker for the screen or window opens instead of the app's own one.
You need `pipewire` and `xdg-desktop-portal` plus the backend for your desktop (`-gnome` / `-kde` / `-wlr`).
If the picker doesn't appear, run it like this:

```bash
npm start -- --ozone-platform-hint=auto
```

**Linux, X11:** works out of the box and uses the app's own picker for screens and windows.

## If it won't connect ("нужен TURN?")

Both of you are behind a strict NAT (often mobile internet or some ISPs). Either:
- use Tailscale (simplest), or
- set up TURN on a VPS:

```bash
sudo apt install coturn
```

`/etc/turnserver.conf`:

```
listening-port=3478
fingerprint
lt-cred-mech
user=duo:strongpassword
realm=duocall
external-ip=VPS_IP
```

```bash
sudo systemctl enable --now coturn
```

In the client under "Дополнительно": `turn:VPS_IP:3478`, login `duo`, password `strongpassword`.
Open ports 3478/udp+tcp and 49152–65535/udp. Video then goes through the VPS, so it eats the VPS's bandwidth.

## Not in the MVP yet (ideas for next steps)

- **System / app audio while sharing.** This is the hardest part: on macOS it needs ScreenCaptureKit, on Linux a PipeWire/Pulse monitor source.
- Text chat (one DataChannel).
- Choice of microphone/camera/output device, push-to-talk.
- Auto-reconnect when the network drops.
- Separate volume for the shared stream.
