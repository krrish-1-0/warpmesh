import http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';

interface PeerEntry {
  ws: WebSocket;
  peerId: string;
  deviceName: string;
  isHost: boolean;
  roomId: string;
  missedPongs: number;
}

type ClientSignal =
  | { type: 'join'; roomId: string; peerId: string; deviceName: string; isHost?: boolean }
  | { type: 'offer'; from: string; to: string; sdp: unknown }
  | { type: 'answer'; from: string; to: string; sdp: unknown }
  | { type: 'ice-candidate'; from: string; to: string; candidate: unknown }
  | { type: 'ping' };

const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? '0.0.0.0';
const MAX_PAYLOAD_BYTES = 128 * 1024;
const HEARTBEAT_INTERVAL_MS = 25_000;
const MAX_MISSED_PONGS = 2;

// In-memory room registry: roomId -> (peerId -> PeerEntry)
// Stateless relay only: NEVER inspects or stores file bytes or URL #k= secrets.
const rooms = new Map<string, Map<string, PeerEntry>>();
const socketToPeer = new WeakMap<WebSocket, PeerEntry>();

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore send errors on closing sockets; close/error handler cleans up
    }
  }
}

function sanitizeId(raw: unknown, maxLen = 64): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().slice(0, maxLen).replace(/[^a-zA-Z0-9_-]/g, '');
}

function sanitizeName(raw: unknown, maxLen = 64): string {
  if (typeof raw !== 'string') return 'Unknown Device';
  const cleaned = raw.trim().slice(0, maxLen);
  return cleaned.length > 0 ? cleaned : 'Unknown Device';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAllowedWsPath(pathname: string): boolean {
  return pathname === '/' || pathname === '/ws' || pathname === '/ws/' || pathname.startsWith('/ws/');
}

function removePeer(ws: WebSocket): void {
  const entry = socketToPeer.get(ws);
  if (!entry) return;
  socketToPeer.delete(ws);

  const room = rooms.get(entry.roomId);
  if (!room) return;

  const current = room.get(entry.peerId);
  // Only remove and broadcast peer-left if this socket is still the active socket for peerId
  if (current && current.ws === ws) {
    room.delete(entry.peerId);

    // Reassign host deterministically if the current host disconnected and peers remain
    let newHostId: string | undefined;
    if (entry.isHost && room.size > 0) {
      const existingHost = Array.from(room.values()).find((p) => p.isHost);
      if (!existingHost) {
        const nextHost = room.values().next().value as PeerEntry | undefined;
        if (nextHost) {
          nextHost.isHost = true;
          newHostId = nextHost.peerId;
        }
      }
    }

    for (const peer of room.values()) {
      sendJson(
        peer.ws,
        newHostId
          ? { type: 'peer-left', peerId: entry.peerId, newHostId }
          : { type: 'peer-left', peerId: entry.peerId }
      );
    }
    if (room.size === 0) {
      rooms.delete(entry.roomId);
    }
  }
}

function handleJoin(ws: WebSocket, msg: Extract<ClientSignal, { type: 'join' }>): void {
  const roomId = sanitizeId(msg.roomId, 64);
  const peerId = sanitizeId(msg.peerId, 64);
  if (!roomId || !peerId) {
    sendJson(ws, { type: 'error', message: 'Invalid roomId or peerId.' });
    return;
  }

  // Handle re-join on the exact same socket without emitting peer-left
  const prevOnSocket = socketToPeer.get(ws);
  if (prevOnSocket) {
    if (prevOnSocket.roomId === roomId && prevOnSocket.peerId === peerId) {
      prevOnSocket.deviceName = sanitizeName(msg.deviceName);
      prevOnSocket.missedPongs = 0;
      const sameRoom = rooms.get(roomId);
      if (sameRoom) {
        const otherPeers = Array.from(sameRoom.values())
          .filter((p) => p.peerId !== peerId)
          .map((p) => ({
            peerId: p.peerId,
            deviceName: p.deviceName,
            isHost: p.isHost,
          }));
        const hostPeer = Array.from(sameRoom.values()).find((p) => p.isHost);
        sendJson(ws, {
          type: 'room-peers',
          roomId,
          peers: otherPeers,
          hostId: hostPeer ? hostPeer.peerId : peerId,
        });
        return;
      }
    } else {
      removePeer(ws);
    }
  }

  let room = rooms.get(roomId);
  if (!room) {
    room = new Map<string, PeerEntry>();
    rooms.set(roomId, room);
  }

  // Replace stale socket cleanly if same peerId reconnects (NEVER emit spurious peer-left)
  let wasHost = false;
  const existingSameId = room.get(peerId);
  if (existingSameId && existingSameId.ws !== ws) {
    wasHost = existingSameId.isHost;
    socketToPeer.delete(existingSameId.ws);
    room.delete(peerId);
    try {
      existingSameId.ws.terminate();
    } catch {
      // Ignore terminate errors
    }
  }

  const hasHost = Array.from(room.values()).some((p) => p.isHost);
  const isHost = wasHost || (!hasHost && (msg.isHost === true || room.size === 0));

  const entry: PeerEntry = {
    ws,
    peerId,
    deviceName: sanitizeName(msg.deviceName),
    isHost,
    roomId,
    missedPongs: 0,
  };

  // Snapshot existing peers before adding joiner
  const existingPeers = Array.from(room.values()).map((p) => ({
    peerId: p.peerId,
    deviceName: p.deviceName,
    isHost: p.isHost,
  }));

  room.set(peerId, entry);
  socketToPeer.set(ws, entry);

  const hostPeer = Array.from(room.values()).find((p) => p.isHost);
  sendJson(ws, {
    type: 'room-peers',
    roomId,
    peers: existingPeers,
    hostId: hostPeer ? hostPeer.peerId : peerId,
  });

  // Notify existing peers in the room
  for (const peer of room.values()) {
    if (peer.peerId !== peerId) {
      sendJson(peer.ws, {
        type: 'peer-joined',
        peer: {
          peerId: entry.peerId,
          deviceName: entry.deviceName,
          isHost: entry.isHost,
        },
      });
    }
  }
}

function handleRelay(
  ws: WebSocket,
  msg: Extract<ClientSignal, { type: 'offer' | 'answer' | 'ice-candidate' }>
): void {
  const sender = socketToPeer.get(ws);
  if (!sender) {
    sendJson(ws, { type: 'error', message: 'Must join a room before signaling.' });
    return;
  }

  const targetId = sanitizeId(msg.to, 64);
  if (!targetId) {
    sendJson(ws, { type: 'error', message: 'Invalid target peerId.' });
    return;
  }

  if (targetId === sender.peerId) {
    return;
  }

  const room = rooms.get(sender.roomId);
  if (!room) return;

  // Strictly scope relay to sender's own room (blocks cross-room relay)
  const target = room.get(targetId);
  if (!target || target.roomId !== sender.roomId) return;

  // Enforce authenticated sender ID and whitelist fields
  if (msg.type === 'offer' || msg.type === 'answer') {
    if (!isPlainObject(msg.sdp)) {
      sendJson(ws, { type: 'error', message: 'Invalid SDP payload.' });
      return;
    }
    sendJson(target.ws, {
      type: msg.type,
      from: sender.peerId,
      to: targetId,
      sdp: msg.sdp,
    });
    return;
  }

  if (!isPlainObject(msg.candidate)) {
    sendJson(ws, { type: 'error', message: 'Invalid ICE candidate payload.' });
    return;
  }
  sendJson(target.ws, {
    type: 'ice-candidate',
    from: sender.peerId,
    to: targetId,
    candidate: msg.candidate,
  });
}

const server = http.createServer((req, res) => {
  const parsedUrl = new URL(req.url ?? '/', 'http://localhost');

  if (parsedUrl.pathname === '/health') {
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Cache-Control': 'no-store',
    };

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    if (req.method === 'GET') {
      let totalPeers = 0;
      for (const room of rooms.values()) {
        totalPeers += room.size;
      }
      res.writeHead(200, {
        'Content-Type': 'application/json',
        ...corsHeaders,
      });
      res.end(
        JSON.stringify({
          status: 'ok',
          service: 'warpmesh-signaling',
          rooms: rooms.size,
          peers: totalPeers,
          uptimeSec: Math.floor(process.uptime()),
        })
      );
      return;
    }
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: MAX_PAYLOAD_BYTES,
});

server.on('upgrade', (req, socket, head) => {
  const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
  if (!isAllowedWsPath(parsedUrl.pathname)) {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
});

wss.on('connection', (ws: WebSocket) => {
  ws.on('pong', () => {
    const entry = socketToPeer.get(ws);
    if (entry) entry.missedPongs = 0;
  });

  ws.on('message', (data) => {
    const activeEntry = socketToPeer.get(ws);
    if (activeEntry) activeEntry.missedPongs = 0;

    const byteLength =
      typeof data === 'string'
        ? Buffer.byteLength(data, 'utf8')
        : Array.isArray(data)
          ? data.reduce((sum, buf) => sum + buf.byteLength, 0)
          : data.byteLength;

    if (byteLength > MAX_PAYLOAD_BYTES) {
      sendJson(ws, { type: 'error', message: 'Payload exceeds maximum allowed size.' });
      return;
    }

    let parsed: unknown;
    try {
      const text = typeof data === 'string' ? data : data.toString('utf8');
      parsed = JSON.parse(text);
    } catch {
      sendJson(ws, { type: 'error', message: 'Malformed JSON payload.' });
      return;
    }

    if (!isPlainObject(parsed) || typeof parsed.type !== 'string') {
      sendJson(ws, { type: 'error', message: 'Missing message type.' });
      return;
    }

    const msg = parsed as ClientSignal;
    switch (msg.type) {
      case 'join':
        handleJoin(ws, msg);
        break;
      case 'offer':
      case 'answer':
      case 'ice-candidate':
        handleRelay(ws, msg);
        break;
      case 'ping': {
        const entry = socketToPeer.get(ws);
        if (entry) entry.missedPongs = 0;
        sendJson(ws, { type: 'pong' });
        break;
      }
      default:
        sendJson(ws, { type: 'error', message: 'Unsupported signaling message type.' });
    }
  });

  ws.on('close', () => removePeer(ws));
  ws.on('error', () => removePeer(ws));
});

const heartbeatTimer = setInterval(() => {
  for (const room of rooms.values()) {
    for (const entry of room.values()) {
      if (entry.missedPongs >= MAX_MISSED_PONGS) {
        removePeer(entry.ws);
        try {
          entry.ws.terminate();
        } catch {
          // Ignore terminate errors
        }
        continue;
      }
      entry.missedPongs += 1;
      if (entry.ws.readyState === WebSocket.OPEN) {
        try {
          entry.ws.ping();
        } catch {
          removePeer(entry.ws);
        }
      }
    }
  }
}, HEARTBEAT_INTERVAL_MS);

function shutdown(): void {
  clearInterval(heartbeatTimer);
  wss.close(() => {
    server.close(() => process.exit(0));
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, HOST, () => {
  console.log(`[WarpMesh Signaling] Listening on http://${HOST}:${PORT} (ws://${HOST}:${PORT}/ws)`);
});
