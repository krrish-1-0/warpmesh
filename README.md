# WarpMesh

**WarpMesh** is a production-ready peer-to-peer (P2P) file, nested folder, and clipboard transfer web application engineered for **2,000+ GB (2 TB+) transfers** with **zero server file storage** and **zero browser RAM crashes**.

All file data streams directly between browsers over WebRTC DataChannels using a custom 24-byte binary framing protocol, parallel SCTP striping, and direct-to-disk streaming via the File System Access API.

---

## Turnkey Quick-Start (One Command)

### Prerequisites
- Node.js 20+ and npm

### macOS / Linux
```bash
./start.sh
```

### Windows
```bat
start.bat
```

### Or via npm from the project root
```bash
npm run install:all
npm run start:all
```

The turnkey launcher (`scripts/dev-launcher.mjs`) starts both the WebSocket signaling server (`0.0.0.0:8787`) and Vite dev client (`0.0.0.0:5173`) concurrently with color-coded logs, prints your **local LAN/Wi-Fi IPv4 URLs** so other devices on the same network can join immediately, and stops both processes cleanly on `Ctrl+C`.

---

## Core Architecture & Features

### 1. Custom 24-Byte Binary Framing Protocol
Every chunk transmitted over a binary WebRTC DataChannel is wrapped in a fixed **24-byte big-endian header** followed by the raw (or AES-256-GCM encrypted) payload:

| Offset | Size | Field | Description |
| :--- | :--- | :--- | :--- |
| `0` | 4 bytes | `magic` | Protocol magic identifier (`0x574D5031`, `"WMP1"`) |
| `4` | 4 bytes | `fileId` | Unsigned 32-bit batch file identifier |
| `8` | 8 bytes | `byteOffset` | Unsigned 64-bit `BigInt` offset (supports multi-terabyte / exabyte addressing without 53-bit JS number precision loss) |
| `16` | 4 bytes | `payloadLength` | Payload length in bytes |
| `20` | 4 bytes | `crc32` | IEEE 802.3 CRC32 checksum computed over the payload |

- **Off-Main-Thread Worker Pipeline**: `File.slice()` reads, CRC32 computation, binary framing, and optional AES-256-GCM encryption/decryption run in a dedicated Web Worker using transferable `ArrayBuffer` objects so the UI stays at 60 FPS even at gigabit LAN throughput.
- **SCTP Backpressure Control & Upload Speed Throttling**: Each channel monitors `bufferedAmount` against a high-water mark and pauses reads until `bufferedamountlow` fires. You can also cap upload bandwidth from **Settings → Upload Speed Limit** (`Unlimited`, `10 MB/s`, `25 MB/s`, `50 MB/s`, `100 MB/s`) with lightweight pacing and zero RAM accumulation.

### 2. Zero-RAM Direct-to-Disk Streaming & Resumability
- **Direct-to-Disk (Chrome, Edge, Brave Desktop)**: Receivers click **"Select Save Folder & Accept All"** once to grant a `FileSystemDirectoryHandle`. Incoming frames are written at their exact `BigInt` byte offset via `FileSystemWritableFileStream` (`seek` + `write`) with zero in-memory accumulation, preserving arbitrary nested folder hierarchies.
- **Fallback Modes (Firefox, Safari, Mobile)**: Automatically falls back to **Origin Private File System (OPFS)** streaming or streaming ZIP download with a clear browser capability banner.
- **IndexedDB Resume Checkpoints**: Byte offsets are checkpointed to IndexedDB every 16 MiB so interrupted multi-hour transfers can resume from the last verified offset via `MANIFEST_ACCEPT` / `RESUME_REQUEST`.
- **Screen Wake Lock + Unload Guard**: Automatically acquires `navigator.wakeLock.request('screen')` (re-acquiring on tab visibility changes) and attaches a `beforeunload` confirmation while transfers are active.

### 3. 1-to-Many Star Fan-Out + 4 MB Swarm / Mesh Boost
- **Parallel SCTP Striping**: Configurable `1`, `4`, or `8` parallel WebRTC DataChannels per peer to saturate 1 Gbps / 2.5 Gbps / 10 Gbps local networks.
- **1-to-Many Fan-Out**: Select all connected peers or a targeted subset from the Peer Panel to stream simultaneously.
- **Swarm / Mesh Boost Mode (3+ Peers)**: Splits files into **4 MB pieces**. As receivers finish pieces, they announce `SWARM_HAVE` to sibling peers in the room and serve `SWARM_REQUEST` pieces peer-to-peer, multiplying aggregate room bandwidth.

### 4. Zero-Trust WebCrypto Security
- **Fragment-Only Room Secret (`#k=`)**: Room URLs take the form `/?room=<roomId>#k=<256-bit-secret>` (also supporting `/r/<roomId>#k=...` and `/room/<roomId>#k=...`). Because URL fragments are never sent in HTTP requests or WebSocket handshakes, the signaling server never sees the room secret.
- **PBKDF2-SHA256 Room PIN**: Optionally strengthen the room key with a shared PIN derived via 100,000-iteration PBKDF2.
- **HMAC-SHA256 Peer Authentication**: Every connecting peer must pass a nonce-based `AUTH_CHALLENGE` / `AUTH_RESPONSE` HMAC handshake before any manifest or data channel traffic is accepted.
- **Host Approval Gate**: Optionally require explicit manual approval from the room host before newly authenticated peers are admitted.
- **Optional App-Layer AES-256-GCM**: Layered on top of mandatory WebRTC DTLS 1.2/1.3 transport encryption when enabled in Settings.

### 5. Live Connection Diagnostics, Custom STUN/TURN & UX Polish
- **Custom STUN / TURN ICE Servers**: Configure enterprise or self-hosted TURN relays either via `client/.env.local` (`VITE_TURN_URLS`, `VITE_TURN_USERNAME`, `VITE_TURN_CREDENTIAL`) or at runtime inside **Settings → Custom STUN / TURN Servers**.
- **Diagnostics Modal & One-Click ICE Restart**: Click **Diagnostics** in the header to inspect live per-peer route badges, local/remote ICE candidate types, RTT, SCTP `maxMessageSize`, negotiated chunk size, open channels, buffered bytes, and TX/RX totals—with a one-click **Restart ICE** button per peer to recover from flaky mobile networks or stuck TURN relays.
- **Web Audio Synthesized Sound Alerts**: Zero external audio assets—pure Web Audio API subtle chimes on peer join, incoming transfer offers, and transfer completion (toggleable in Settings).
- **Queue Filters, Image Thumbnails & Clipboard Controls**: Filter transfers by `All` / `Active` / `Completed`, search filenames in multi-file batches, clear completed transfers or clipboard history in one click, and preview staged/pasted images (`Ctrl+V`) with automatic object URL cleanup.

---

## Automated Verification & Build Commands

```bash
# Run the full automated verification suite (Protocol, SwarmCoordinator, CryptoAuth, Live Signaling Server)
npm test

# Type-check & build both signaling-server and client
npm run build:all
```

---

## Environment Configuration

Copy the included `.env.example` templates if you want custom ports, signaling URLs, or TURN relays:

- `client/.env.example` → `client/.env.local` (`VITE_SIGNALING_URL`, `VITE_TURN_URLS`, `VITE_TURN_USERNAME`, `VITE_TURN_CREDENTIAL`)
- `signaling-server/.env.example` → `signaling-server/.env` (`PORT`, `HOST`)

> **Note on HTTPS for File System Access API on LAN**: Chrome/Edge allow `showDirectoryPicker()` on `http://localhost`, while remote LAN IPs may require HTTPS (or adding `http://<YOUR_LAN_IP>:5173` to `chrome://flags/#unsafely-treat-insecure-origin-as-secure` during local testing).

---

## Deploying to Vercel + Cloudflare Workers (Fixing `wss://*.vercel.app/ws`)

Static hosts like **Vercel** do not run persistent WebSocket servers. If you deploy `client/` to Vercel without setting `VITE_SIGNALING_URL`, the app will attempt to connect to `wss://<your-app>.vercel.app/ws` and loop in reconnecting state.

Fix it in 3 steps:

1. **Deploy the signaling server to Cloudflare Workers (free tier, global Durable Objects):**
   ```bash
   cd signaling-server
   npx wrangler login
   npx wrangler deploy
   ```
   Copy the deployed Worker URL printed by Wrangler (e.g. `wss://warpmesh-signaling.<your-subdomain>.workers.dev`).

   *(Alternative: Deploy `signaling-server/` to Render, Railway, or Fly.io in 1 click using the included root `render.yaml` Blueprint or `signaling-server/Dockerfile`, then use your `wss://<service>.onrender.com/ws` URL.)*

2. **Set `VITE_SIGNALING_URL` in Vercel & Redeploy:**
   - Open your Vercel project → **Settings → Environment Variables**
   - Add `VITE_SIGNALING_URL` = `wss://warpmesh-signaling.<your-subdomain>.workers.dev`
   - Trigger a **Redeploy** (or paste the `wss://...` URL directly into the inline banner input for an instant runtime connection without rebuilding).
   - `client/vercel.json` is included so `/r/<roomId>` SPA deep links never 404.

3. **Zero-Server Option — Direct Pair (No Server):**
   - Don't want to deploy a signaling server at all? Click **Direct Pair (No Server)** in the banner, header, or pairing card to exchange a one-time `WM1:` WebRTC Offer/Answer code directly between two browsers—complete with embedded ICE candidates, parallel DataChannels, and HMAC-SHA256 authentication.

---

## Production Deployment

### 1. Deploy Signaling Server to Cloudflare Workers + Durable Objects
Each WarpMesh room maps cleanly to a single **Durable Object** instance for low-latency, globally distributed WebSocket signaling with automatic hibernation.

```bash
cd signaling-server
npm install
npx wrangler login
npx wrangler deploy
```

Note the deployed worker URL printed by Wrangler, e.g.:
`wss://warpmesh-signaling.<your-subdomain>.workers.dev`

### 2. Deploy the Frontend (`client/`)

#### Option A: Cloudflare Pages
1. Set **Root directory** to `client`, **Build command** to `npm run build`, and **Build output directory** to `dist`.
2. Add environment variable `VITE_SIGNALING_URL=wss://warpmesh-signaling.<your-subdomain>.workers.dev` (and optional `VITE_TURN_*` variables).

#### Option B: Vercel
1. Set **Root Directory** to `client` with Framework Preset **Vite** (`npm run build`, output `dist`).
2. Add `VITE_SIGNALING_URL=wss://warpmesh-signaling.<your-subdomain>.workers.dev` and deploy with `vercel --prod`.

Users can also override the Signaling Server URL and Custom STUN/TURN servers at runtime from the **Settings** popover in the WarpMesh header.
