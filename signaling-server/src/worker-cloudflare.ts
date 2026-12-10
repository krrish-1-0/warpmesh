/// <reference types="@cloudflare/workers-types" />

export interface Env {
  ROOMS: DurableObjectNamespace;
  TURN_KEY_ID?: string;
  TURN_API_TOKEN?: string;
}

interface PeerAttachment {
  peerId: string;
  deviceName: string;
  isHost: boolean;
  roomId: string;
}

type ClientSignal =
  | { type: 'join'; roomId: string; peerId: string; deviceName: string; isHost?: boolean }
  | { type: 'offer'; from: string; to: string; sdp: unknown }
  | { type: 'answer'; from: string; to: string; sdp: unknown }
  | { type: 'ice-candidate'; from: string; to: string; candidate: unknown }
  | { type: 'ping' };

const MAX_PAYLOAD_BYTES = 128 * 1024;
const textEncoder = new TextEncoder();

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

function sendJson(ws: WebSocket, payload: unknown): void {
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // Socket already closed; cleanup occurs in webSocketClose/webSocketError
  }
}

export class WarpMeshRoom implements DurableObject {
  private readonly state: DurableObjectState;

  constructor(state: DurableObjectState) {
    this.state = state;
  }

  async fetch(request: Request): Promise<Response> {
    const upgradeHeader = request.headers.get('Upgrade');
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    // Use WebSocket Hibernation API for low-cost, zero-idle-memory rooms
    this.state.acceptWebSocket(server);

    return new Response(null, {
      status: 101,
      webSocket: client,
    });
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    const byteLength =
      typeof message === 'string'
        ? textEncoder.encode(message).byteLength
        : message.byteLength;

    if (byteLength > MAX_PAYLOAD_BYTES) {
      sendJson(ws, { type: 'error', message: 'Payload exceeds maximum allowed size.' });
      return;
    }

    const raw =
      typeof message === 'string'
        ? message
        : new TextDecoder().decode(message);

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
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
        this.handleJoin(ws, msg);
        break;
      case 'offer':
      case 'answer':
      case 'ice-candidate':
        this.handleRelay(ws, msg);
        break;
      case 'ping':
        sendJson(ws, { type: 'pong' });
        break;
      default:
        sendJson(ws, { type: 'error', message: 'Unsupported signaling message type.' });
    }
  }

  webSocketClose(ws: WebSocket): void {
    this.broadcastLeave(ws);
  }

  webSocketError(ws: WebSocket): void {
    this.broadcastLeave(ws);
  }

  private getJoinedSockets(): Array<{ ws: WebSocket; meta: PeerAttachment }> {
    const result: Array<{ ws: WebSocket; meta: PeerAttachment }> = [];
    for (const sock of this.state.getWebSockets()) {
      const meta = sock.deserializeAttachment() as PeerAttachment | null;
      if (meta && meta.peerId) {
        result.push({ ws: sock, meta });
      }
    }
    return result;
  }

  private handleJoin(ws: WebSocket, msg: Extract<ClientSignal, { type: 'join' }>): void {
    const roomId = sanitizeId(msg.roomId, 64);
    const peerId = sanitizeId(msg.peerId, 64);
    if (!roomId || !peerId) {
      sendJson(ws, { type: 'error', message: 'Invalid roomId or peerId.' });
      return;
    }

    const existing = this.getJoinedSockets();

    // Replace stale socket cleanly if same peerId reconnects (never emit spurious peer-left)
    let wasHost = false;
    for (const item of existing) {
      if (item.meta.peerId === peerId && item.ws !== ws) {
        if (item.meta.roomId === roomId && item.meta.isHost) {
          wasHost = true;
        }
        try {
          item.ws.serializeAttachment(null);
          item.ws.close(1000, 'Replaced by reconnected peer');
        } catch {
          // Ignore close errors on stale socket
        }
      }
    }

    const activePeers = existing.filter(
      (item) => item.ws !== ws && item.meta.peerId !== peerId && item.meta.roomId === roomId
    );
    const hasHost = activePeers.some((item) => item.meta.isHost);
    const isHost = wasHost || (!hasHost && (msg.isHost === true || activePeers.length === 0));

    const attachment: PeerAttachment = {
      peerId,
      deviceName: sanitizeName(msg.deviceName),
      isHost,
      roomId,
    };

    ws.serializeAttachment(attachment);

    const hostPeer = activePeers.find((item) => item.meta.isHost);
    sendJson(ws, {
      type: 'room-peers',
      roomId,
      peers: activePeers.map((item) => ({
        peerId: item.meta.peerId,
        deviceName: item.meta.deviceName,
        isHost: item.meta.isHost,
      })),
      hostId: hostPeer ? hostPeer.meta.peerId : peerId,
    });

    for (const item of activePeers) {
      sendJson(item.ws, {
        type: 'peer-joined',
        peer: {
          peerId: attachment.peerId,
          deviceName: attachment.deviceName,
          isHost: attachment.isHost,
        },
      });
    }
  }

  private handleRelay(
    ws: WebSocket,
    msg: Extract<ClientSignal, { type: 'offer' | 'answer' | 'ice-candidate' }>
  ): void {
    const sender = ws.deserializeAttachment() as PeerAttachment | null;
    if (!sender || !sender.peerId) {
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

    for (const item of this.getJoinedSockets()) {
      if (item.meta.peerId === targetId && item.meta.roomId === sender.roomId) {
        if (msg.type === 'offer' || msg.type === 'answer') {
          if (!isPlainObject(msg.sdp)) {
            sendJson(ws, { type: 'error', message: 'Invalid SDP payload.' });
            return;
          }
          sendJson(item.ws, {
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
        sendJson(item.ws, {
          type: 'ice-candidate',
          from: sender.peerId,
          to: targetId,
          candidate: msg.candidate,
        });
        return;
      }
    }
  }

  private broadcastLeave(ws: WebSocket): void {
    const leaving = ws.deserializeAttachment() as PeerAttachment | null;
    if (!leaving || !leaving.peerId) return;

    // Make leave broadcast idempotent across webSocketError + webSocketClose
    try {
      ws.serializeAttachment(null);
    } catch {
      // Ignore attachment errors on closed socket
    }

    const activeInRoom = this.getJoinedSockets().filter(
      (item) => item.ws !== ws && item.meta.roomId === leaving.roomId
    );

    // If another socket already took over this peerId, do not emit a spurious peer-left
    if (activeInRoom.some((item) => item.meta.peerId === leaving.peerId)) {
      return;
    }

    const remaining = activeInRoom;

    let newHostId: string | undefined;
    if (leaving.isHost && remaining.length > 0 && !remaining.some((item) => item.meta.isHost)) {
      const nextHost = remaining[0];
      const updatedMeta: PeerAttachment = {
        ...nextHost.meta,
        isHost: true,
      };
      try {
        nextHost.ws.serializeAttachment(updatedMeta);
        newHostId = updatedMeta.peerId;
      } catch {
        // Ignore if nextHost socket is already closing
      }
    }

    for (const item of remaining) {
      sendJson(
        item.ws,
        newHostId
          ? { type: 'peer-left', peerId: leaving.peerId, newHostId }
          : { type: 'peer-left', peerId: leaving.peerId }
      );
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      const corsHeaders = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Cache-Control': 'no-store',
      };

      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders });
      }

      return new Response(
        JSON.stringify({
          status: 'ok',
          service: 'warpmesh-signaling-cf',
          runtime: 'cloudflare-workers-durable-objects',
          turnEnabled: Boolean(env.TURN_KEY_ID && env.TURN_API_TOKEN),
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            ...corsHeaders,
          },
        }
      );
    }

    if (url.pathname === '/ice-servers') {
      const corsHeaders = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Cache-Control': 'no-store',
      };

      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders });
      }

      const fallbackIceServers = [
        { urls: 'stun:stun.cloudflare.com:3478' },
        { urls: 'stun:stun.l.google.com:19302' },
      ];

      if (env.TURN_KEY_ID && env.TURN_API_TOKEN) {
        try {
          const cfRes = await fetch(
            `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${env.TURN_API_TOKEN}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ ttl: 86400 }),
            }
          );

          if (cfRes.ok) {
            const data = (await cfRes.json()) as { iceServers?: unknown[] };
            if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
              return new Response(JSON.stringify({ iceServers: data.iceServers, turn: true }), {
                status: 200,
                headers: {
                  'Content-Type': 'application/json',
                  ...corsHeaders,
                },
              });
            }
          }
        } catch {
          // Fall through to STUN fallback
        }
      }

      return new Response(JSON.stringify({ iceServers: fallbackIceServers, turn: false }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          ...corsHeaders,
        },
      });
    }

    if (!isAllowedWsPath(url.pathname)) {
      return new Response(JSON.stringify({ error: 'Not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Match /, /ws, /ws/:roomId, or ?room=<roomId>
    let roomId = url.searchParams.get('room') ?? '';
    if (!roomId && url.pathname.startsWith('/ws/')) {
      roomId = url.pathname.slice('/ws/'.length).split('/')[0] ?? '';
    }
    roomId = sanitizeId(roomId, 64);

    if (!roomId) {
      const isWsUpgrade =
        (request.headers.get('Upgrade') ?? '').toLowerCase() === 'websocket';
      if (isWsUpgrade) {
        roomId = 'default';
      } else {
        return new Response(
          JSON.stringify({ error: 'Missing room identifier (/ws/:roomId or ?room=ID)' }),
          {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }
    }

    const id = env.ROOMS.idFromName(roomId);
    const stub = env.ROOMS.get(id);
    return stub.fetch(request);
  },
} satisfies ExportedHandler<Env>;
