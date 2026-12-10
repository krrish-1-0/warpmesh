import type {
  ClipboardItem,
  ConnectionRoute,
  ControlMessage,
  FileManifestEntry,
  FileTransferState,
  LocalFileEntry,
  PeerInfo,
  PeerTelemetry,
  PendingOffer,
  RoomSettings,
  SaveMode,
  SignalingPeerInfo,
  SignalingServerMessage,
  ToastMessage,
  TransferBatch,
  WorkerInMessage,
  WorkerOutMessage,
} from '../types';
import {
  computeHmac,
  deriveAesGcmRawKey,
  deriveAuthKey,
  encryptPayload,
  generateNonce,
  importAesGcmKey,
  isWebCryptoAvailable,
  verifyHmac,
  type DerivedAuthKey,
} from './CryptoAuth';
import { DataChannelPool } from './DataChannelPool';
import { detectBrowserCapabilities, DiskBatchWriter } from './FileSystemEngine';
import {
  DEFAULT_CHUNK_SIZE,
  decodeControlMessage,
  encodeBinaryFrame,
  encodeControlMessage,
  negotiateChunkSize,
  SWARM_PIECE_SIZE,
} from './Protocol';
import {
  clearBatchCheckpoints,
  clearFileCheckpoint,
  getBatchCheckpoints,
  saveCheckpoint,
} from './ResumeStore';
import { SignalingClient, type SignalingConnectionState } from './SignalingClient';
import { SwarmCoordinator, type SwarmPeerMetric } from './SwarmCoordinator';

const CHECKPOINT_INTERVAL_BYTES = 16 * 1024 * 1024; // 16 MiB
const TELEMETRY_INTERVAL_MS = 1000;
const HISTORY_LENGTH = 60;
const MAX_CLIPBOARD_HISTORY = 100;

const DEFAULT_STUN_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

const MANUAL_PAIR_PREFIX = 'WM1:';
const ICE_GATHER_TIMEOUT_MS = 3500;

export interface ManualOfferToken {
  v: 1;
  kind: 'offer';
  peerId: string;
  deviceName: string;
  roomId: string;
  roomSecret: string;
  sdp: string;
}

export interface ManualAnswerToken {
  v: 1;
  kind: 'answer';
  peerId: string;
  deviceName: string;
  roomId: string;
  sdp: string;
}

export type ManualPairToken = ManualOfferToken | ManualAnswerToken;

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(b64url: string): Uint8Array {
  const normalized = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  const binary = atob(normalized + '='.repeat(padLen));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function encodeManualPairToken(payload: ManualPairToken): string {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  return `${MANUAL_PAIR_PREFIX}${bytesToBase64Url(bytes)}`;
}

export function decodeManualPairToken(rawCode: string): ManualPairToken {
  const cleaned = rawCode.trim().replace(/\s+/g, '');
  if (!cleaned.startsWith(MANUAL_PAIR_PREFIX)) {
    throw new Error('Invalid pairing code: must start with "WM1:".');
  }
  const encoded = cleaned.slice(MANUAL_PAIR_PREFIX.length);
  if (!encoded) {
    throw new Error('Invalid pairing code: missing payload.');
  }
  let parsed: unknown;
  try {
    const json = new TextDecoder().decode(base64UrlToBytes(encoded));
    parsed = JSON.parse(json);
  } catch {
    throw new Error('Invalid pairing code: corrupted or truncated token.');
  }

  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('Invalid pairing code: malformed token object.');
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.v !== 1) {
    throw new Error('Unsupported pairing code version.');
  }
  if (typeof obj.peerId !== 'string' || !obj.peerId.trim()) {
    throw new Error('Invalid pairing code: missing peerId.');
  }
  if (typeof obj.roomId !== 'string' || !obj.roomId.trim()) {
    throw new Error('Invalid pairing code: missing roomId.');
  }
  if (typeof obj.sdp !== 'string' || !obj.sdp.includes('v=0')) {
    throw new Error('Invalid pairing code: missing or malformed SDP.');
  }
  const deviceName =
    typeof obj.deviceName === 'string' && obj.deviceName.trim()
      ? obj.deviceName.trim()
      : 'Direct Peer';

  if (obj.kind === 'offer') {
    if (typeof obj.roomSecret !== 'string' || !obj.roomSecret.trim()) {
      throw new Error('Invalid offer code: missing roomSecret.');
    }
    return {
      v: 1,
      kind: 'offer',
      peerId: obj.peerId.trim(),
      deviceName,
      roomId: obj.roomId.trim(),
      roomSecret: obj.roomSecret.trim(),
      sdp: obj.sdp,
    };
  }

  if (obj.kind === 'answer') {
    return {
      v: 1,
      kind: 'answer',
      peerId: obj.peerId.trim(),
      deviceName,
      roomId: obj.roomId.trim(),
      sdp: obj.sdp,
    };
  }

  throw new Error('Invalid pairing code: unknown token kind.');
}

function waitForIceGatheringComplete(
  pc: RTCPeerConnection,
  timeoutMs = ICE_GATHER_TIMEOUT_MS
): Promise<void> {
  if (pc.iceGatheringState === 'complete') {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onStateChange);
      pc.removeEventListener('icecandidate', onCandidate);
      resolve();
    };
    const onStateChange = () => {
      if (pc.iceGatheringState === 'complete') {
        finish();
      }
    };
    const onCandidate = (event: RTCPeerConnectionIceEvent) => {
      if (event.candidate === null) {
        finish();
      }
    };
    const timer = setTimeout(finish, timeoutMs);
    pc.addEventListener('icegatheringstatechange', onStateChange);
    pc.addEventListener('icecandidate', onCandidate);
  });
}

export interface PeerManagerOptions {
  roomId: string;
  roomSecret: string;
  isHost: boolean;
  deviceName: string;
  signalingUrl: string;
  settings: RoomSettings;
  onStateChange: () => void;
  onToast: (toast: Omit<ToastMessage, 'id' | 'timestamp'>) => void;
  onOfferReceived?: (offer: PendingOffer) => void;
  onTransferComplete?: (batch: TransferBatch) => void;
  onPeerAuthenticated?: (peer: PeerInfo) => void;
}

interface WorkerPendingRequest {
  resolve: (msg: WorkerOutMessage) => void;
  reject: (err: Error) => void;
}

interface PeerRuntime {
  info: PeerInfo;
  pc: RTCPeerConnection;
  ctrlChannel: RTCDataChannel | null;
  pool: DataChannelPool;
  isOfferer: boolean;
  isPolite: boolean;
  makingOffer: boolean;
  ignoreOffer: boolean;
  pendingIceCandidates: RTCIceCandidateInit[];
  sentNonce: string | null;
  hmacVerified: boolean;
  remoteAcceptedUs: boolean;
  awaitingLocalApproval: boolean;
  iceRestartInProgress: boolean;
  iceRestartTimer: ReturnType<typeof setTimeout> | null;
  connectWatchdogTimer: ReturnType<typeof setTimeout> | null;
  lastStatsBytesSent: number;
  lastStatsBytesRecv: number;
  lastStatsTs: number;
  // Tracked app-level bytes for instantaneous speed when SCTP counters lag
  appBytesSent: number;
  appBytesRecv: number;
  lastAppBytesSent: number;
  lastAppBytesRecv: number;
  isManual?: boolean;
  manualRoomId?: string;
  manualRoomSecret?: string;
  authKeyPromise?: Promise<DerivedAuthKey>;
}

interface PeerTransferSession {
  batchId: string;
  peerId: string;
  fileOffsets: Map<number, bigint>;
  pausedAll: boolean;
  pausedFiles: Set<number>;
  cancelledFiles: Set<number>;
  completedFiles: Set<number>;
  cancelledAll: boolean;
  active: boolean;
  abortController: AbortController;
  resumeWaiters: Set<() => void>;
}

interface OutgoingBatchRuntime {
  batch: TransferBatch;
  localFiles: Map<number, LocalFileEntry>;
  sessions: Map<string, PeerTransferSession>;
  lastBytesSnapshot: number;
  lastSpeedTs: number;
}

interface IncomingBatchRuntime {
  batch: TransferBatch;
  fromPeerId: string;
  writer: DiskBatchWriter;
  fileWrittenBytes: Map<number, bigint>;
  fileLastCheckpoint: Map<number, bigint>;
  fileCompleted: Set<number>;
  pendingCompleteFiles: Set<number>;
  pausedAll: boolean;
  pausedFiles: Set<number>;
  cancelledAll: boolean;
  lastBytesSnapshot: number;
  lastSpeedTs: number;
}

function generateId(prefix: string): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${hex}`;
}

function isPrivateIp(address?: string): boolean {
  if (!address) return false;
  if (address.endsWith('.local')) return true;
  if (address.startsWith('10.') || address.startsWith('192.168.')) return true;
  if (address.startsWith('172.')) {
    const second = Number(address.split('.')[1]);
    if (second >= 16 && second <= 31) return true;
  }
  if (address.startsWith('fe80:') || address.startsWith('fd') || address.startsWith('fc')) {
    return true;
  }
  return false;
}

function createEmptyTelemetry(): PeerTelemetry {
  return {
    bytesSent: 0,
    bytesReceived: 0,
    sendSpeedBps: 0,
    receiveSpeedBps: 0,
    rttMs: 0,
    route: 'unknown',
    localCandidateType: '',
    remoteCandidateType: '',
    activeChannels: 0,
    bufferedBytes: 0,
    negotiatedChunkSize: DEFAULT_CHUNK_SIZE,
    history: new Array<number>(HISTORY_LENGTH).fill(0),
  };
}

export class PeerManager {
  public readonly localPeerId: string;
  public readonly roomId: string;
  public readonly roomSecret: string;
  public readonly isHost: boolean;

  private readonly deviceName: string;
  private readonly signalingUrl: string;
  private readonly onStateChange: () => void;
  private readonly onToast: (toast: Omit<ToastMessage, 'id' | 'timestamp'>) => void;
  private readonly onOfferReceived?: (offer: PendingOffer) => void;
  private readonly onTransferComplete?: (batch: TransferBatch) => void;
  private readonly onPeerAuthenticated?: (peer: PeerInfo) => void;
  private readonly capabilities = detectBrowserCapabilities();
  private readonly swarm = new SwarmCoordinator();

  private settings: RoomSettings;
  private signaling: SignalingClient | null = null;
  private signalingState: SignalingConnectionState = 'disconnected';
  private signalingError: string | null = null;
  private reconnectAttempt = 0;
  private authKeyPromise: Promise<DerivedAuthKey>;
  private worker: Worker | null = null;
  private workerReqCounter = 1;
  private readonly workerPending = new Map<number, WorkerPendingRequest>();

  private readonly peers = new Map<string, PeerRuntime>();
  private readonly pendingManualPeers = new Map<string, PeerRuntime>();
  private readonly outgoingBatches = new Map<string, OutgoingBatchRuntime>();
  private readonly incomingBatches = new Map<string, IncomingBatchRuntime>();
  private readonly fileIdToIncomingBatch = new Map<number, string>();
  private readonly pendingOffers = new Map<string, PendingOffer>();
  private readonly clipboardHistory: ClipboardItem[] = [];
  private readonly aggregateSpeedHistory: number[] = new Array<number>(HISTORY_LENGTH).fill(0);

  private telemetryTimer: ReturnType<typeof setInterval> | null = null;
  private wakeLock: WakeLockSentinel | null = null;
  private destroyed = false;
  private fetchedIceServers: RTCIceServer[] = [];
  private iceServersPromise: Promise<void> | null = null;

  constructor(options: PeerManagerOptions) {
    this.localPeerId = generateId('peer');
    this.roomId = options.roomId;
    this.roomSecret = options.roomSecret;
    this.isHost = options.isHost;
    this.deviceName = options.deviceName;
    this.signalingUrl = options.signalingUrl;
    this.settings = {
      ...options.settings,
      extraEncryption: options.settings.extraEncryption && isWebCryptoAvailable(),
      customIceServers: options.settings.customIceServers.map((s) => ({ ...s })),
    };
    this.onStateChange = options.onStateChange;
    this.onToast = options.onToast;
    this.onOfferReceived = options.onOfferReceived;
    this.onTransferComplete = options.onTransferComplete;
    this.onPeerAuthenticated = options.onPeerAuthenticated;

    this.authKeyPromise = deriveAuthKey(
      this.roomSecret,
      this.roomId,
      this.settings.pin
    );

    this.initWorker();
    void this.syncWorkerAesKey().catch(() => {
      // Ignore worker key sync errors if destroyed early or WebCrypto unavailable
    });
  }

  // ==================== Public Reactive Getters ====================

  getSignalingState(): 'connecting' | 'connected' | 'reconnecting' | 'disconnected' {
    return this.signalingState;
  }

  getSignalingError(): string | null {
    return this.signalingError;
  }

  getReconnectAttempt(): number {
    return this.reconnectAttempt;
  }

  retrySignaling(): void {
    if (this.destroyed) return;
    if (this.signaling) {
      this.signalingError = null;
      this.reconnectAttempt = 0;
      this.signalingState = 'connecting';
      this.notify();
      this.signaling.retryNow();
    } else {
      this.connect();
    }
  }

  // ==================== Direct Serverless Pairing (Manual SDP Exchange) ====================

  private createManualRuntime(params: {
    peerId: string;
    deviceName: string;
    isHost: boolean;
    isOfferer: boolean;
    manualRoomId?: string;
    manualRoomSecret?: string;
  }): PeerRuntime {
    const pc = new RTCPeerConnection({ iceServers: this.buildIceServers() });
    const pool = new DataChannelPool();

    const runtime: PeerRuntime = {
      info: {
        peerId: params.peerId,
        deviceName: params.deviceName || 'Direct Peer',
        browser: 'Unknown',
        supportsDirectDisk: false,
        maxSctpMessageSize: DEFAULT_CHUNK_SIZE,
        isHost: params.isHost,
        authState: 'connecting',
        connectionState: pc.connectionState,
        iceConnectionState: pc.iceConnectionState,
        selectedAsTarget: true,
        telemetry: createEmptyTelemetry(),
      },
      pc,
      ctrlChannel: null,
      pool,
      isOfferer: params.isOfferer,
      isPolite: !params.isOfferer,
      makingOffer: false,
      ignoreOffer: false,
      pendingIceCandidates: [],
      sentNonce: null,
      hmacVerified: false,
      remoteAcceptedUs: false,
      awaitingLocalApproval: false,
      iceRestartInProgress: false,
      iceRestartTimer: null,
      connectWatchdogTimer: null,
      lastStatsBytesSent: 0,
      lastStatsBytesRecv: 0,
      lastStatsTs: Date.now(),
      appBytesSent: 0,
      appBytesRecv: 0,
      lastAppBytesSent: 0,
      lastAppBytesRecv: 0,
      isManual: true,
      manualRoomId: params.manualRoomId,
      manualRoomSecret: params.manualRoomSecret,
      authKeyPromise:
        params.manualRoomId && params.manualRoomSecret
          ? deriveAuthKey(params.manualRoomSecret, params.manualRoomId, this.settings.pin)
          : undefined,
    };

    pool.onBinaryMessage((buffer) => {
      runtime.appBytesRecv += buffer.byteLength;
      void this.handleBinaryFrame(runtime, buffer);
    });

    pool.onOpenChange((openCount) => {
      runtime.info.telemetry.activeChannels = openCount;
      if (openCount > 0 && runtime.info.authState === 'authenticated') {
        this.sendResumeRequestsForPeer(runtime);
      }
      this.notify();
    });

    pc.onconnectionstatechange = () => {
      runtime.info.connectionState = pc.connectionState;
      if (pc.connectionState === 'closed') {
        runtime.info.authState = 'disconnected';
      }
      this.notify();
    };

    pc.oniceconnectionstatechange = () => {
      runtime.info.iceConnectionState = pc.iceConnectionState;
      this.notify();
    };

    pc.ondatachannel = (event) => {
      const ch = event.channel;
      if (ch.label === 'ctrl') {
        this.attachControlChannel(runtime, ch);
      } else if (ch.label.startsWith('data-')) {
        runtime.pool.addChannel(ch);
      }
    };

    return runtime;
  }

  async createManualOffer(): Promise<{ peerId: string; code: string }> {
    if (this.destroyed) {
      throw new Error('WarpMesh session is closed.');
    }

    const pendingPeerId = generateId('manual');
    const runtime = this.createManualRuntime({
      peerId: pendingPeerId,
      deviceName: 'Direct Peer',
      isHost: false,
      isOfferer: true,
    });

    const ctrl = runtime.pc.createDataChannel('ctrl', { ordered: true });
    this.attachControlChannel(runtime, ctrl);

    const count = this.settings.channelCount;
    for (let i = 0; i < count; i++) {
      const dc = runtime.pc.createDataChannel(`data-${i}`, { ordered: true });
      runtime.pool.addChannel(dc);
    }

    try {
      const offer = await runtime.pc.createOffer();
      await runtime.pc.setLocalDescription(offer);
      await waitForIceGatheringComplete(runtime.pc, ICE_GATHER_TIMEOUT_MS);

      const sdp = runtime.pc.localDescription?.sdp ?? offer.sdp;
      if (!sdp) {
        throw new Error('Failed to generate local WebRTC offer SDP.');
      }

      this.pendingManualPeers.set(pendingPeerId, runtime);
      const code = encodeManualPairToken({
        v: 1,
        kind: 'offer',
        peerId: this.localPeerId,
        deviceName: this.deviceName,
        roomId: this.roomId,
        roomSecret: this.roomSecret,
        sdp,
      });

      return { peerId: pendingPeerId, code };
    } catch (err) {
      runtime.pool.closeAll();
      try {
        runtime.pc.close();
      } catch {
        // Ignore
      }
      throw err;
    }
  }

  async acceptManualOffer(code: string): Promise<{ peerId: string; answerCode: string }> {
    if (this.destroyed) {
      throw new Error('WarpMesh session is closed.');
    }

    const token = decodeManualPairToken(code);
    if (token.kind !== 'offer') {
      throw new Error('Expected an Offer code from the host, but received an Answer code.');
    }
    if (token.peerId === this.localPeerId) {
      throw new Error('You pasted your own Offer code. Paste it on the second device instead.');
    }

    if (this.peers.has(token.peerId)) {
      this.teardownPeer(token.peerId);
    }

    const runtime = this.createManualRuntime({
      peerId: token.peerId,
      deviceName: token.deviceName,
      isHost: true,
      isOfferer: false,
      manualRoomId: token.roomId,
      manualRoomSecret: token.roomSecret,
    });

    this.peers.set(token.peerId, runtime);
    this.startTelemetryLoop();
    this.notify();

    try {
      await runtime.pc.setRemoteDescription({ type: 'offer', sdp: token.sdp });
      const answer = await runtime.pc.createAnswer();
      await runtime.pc.setLocalDescription(answer);
      await waitForIceGatheringComplete(runtime.pc, ICE_GATHER_TIMEOUT_MS);

      const sdp = runtime.pc.localDescription?.sdp ?? answer.sdp;
      if (!sdp) {
        throw new Error('Failed to generate local WebRTC answer SDP.');
      }

      const answerCode = encodeManualPairToken({
        v: 1,
        kind: 'answer',
        peerId: this.localPeerId,
        deviceName: this.deviceName,
        roomId: token.roomId,
        sdp,
      });

      this.notify();
      return { peerId: token.peerId, answerCode };
    } catch (err) {
      this.teardownPeer(token.peerId);
      this.notify();
      throw err;
    }
  }

  async completeManualOffer(peerId: string, answerCode: string): Promise<void> {
    if (this.destroyed) {
      throw new Error('WarpMesh session is closed.');
    }

    const token = decodeManualPairToken(answerCode);
    if (token.kind !== 'answer') {
      throw new Error('Expected an Answer code from the joining peer, but received an Offer code.');
    }
    if (token.peerId === this.localPeerId) {
      throw new Error('You pasted your own pairing code. Paste the Answer code from the second device.');
    }
    if (token.roomId !== this.roomId) {
      throw new Error('Answer code belongs to a different room or offer. Generate a fresh Offer code and try again.');
    }

    const runtime = this.pendingManualPeers.get(peerId);
    if (!runtime) {
      throw new Error('No pending offer found. Click "Generate Offer Code" first.');
    }

    this.pendingManualPeers.delete(peerId);

    if (this.peers.has(token.peerId)) {
      this.teardownPeer(token.peerId);
    }

    runtime.info.peerId = token.peerId;
    runtime.info.deviceName = token.deviceName;
    this.peers.set(token.peerId, runtime);
    this.startTelemetryLoop();

    try {
      await runtime.pc.setRemoteDescription({ type: 'answer', sdp: token.sdp });
      this.onToast({
        type: 'info',
        title: `Connecting to ${token.deviceName}…`,
        description: 'Direct serverless WebRTC handshake in progress.',
      });
      this.notify();
    } catch (err) {
      this.teardownPeer(token.peerId);
      this.notify();
      throw err;
    }
  }

  getPeers(): PeerInfo[] {
    return Array.from(this.peers.values()).map((p) => ({
      ...p.info,
      telemetry: {
        ...p.info.telemetry,
        history: [...p.info.telemetry.history],
      },
    }));
  }

  getTransfers(): TransferBatch[] {
    const list: TransferBatch[] = [];
    for (const out of this.outgoingBatches.values()) {
      list.push({
        ...out.batch,
        files: out.batch.files.map((f) => ({ ...f, peerProgress: { ...f.peerProgress } })),
      });
    }
    for (const inc of this.incomingBatches.values()) {
      list.push({
        ...inc.batch,
        files: inc.batch.files.map((f) => ({ ...f, peerProgress: { ...f.peerProgress } })),
      });
    }
    list.sort((a, b) => b.createdAt - a.createdAt);
    return list;
  }

  getPendingOffers(): PendingOffer[] {
    return Array.from(this.pendingOffers.values()).sort(
      (a, b) => b.receivedAt - a.receivedAt
    );
  }

  getClipboardHistory(): ClipboardItem[] {
    return [...this.clipboardHistory];
  }

  getAggregateSpeedHistory(): number[] {
    return [...this.aggregateSpeedHistory];
  }

  getSettings(): RoomSettings {
    return {
      ...this.settings,
      customIceServers: this.settings.customIceServers.map((s) => ({ ...s })),
    };
  }

  hasActiveTransfers(): boolean {
    for (const out of this.outgoingBatches.values()) {
      if (
        out.batch.status === 'transferring' ||
        out.batch.status === 'offering' ||
        out.batch.status === 'queued'
      ) {
        return true;
      }
    }
    for (const inc of this.incomingBatches.values()) {
      if (inc.batch.status === 'transferring' || inc.batch.status === 'queued') {
        return true;
      }
    }
    return false;
  }

  // ==================== Lifecycle & Settings ====================

  private deriveIceEndpoint(wsUrl: string): string | null {
    try {
      const parsed = new URL(wsUrl);
      if (parsed.protocol === 'wss:') {
        parsed.protocol = 'https:';
      } else if (parsed.protocol === 'ws:') {
        parsed.protocol = 'http:';
      } else if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return null;
      }
      parsed.pathname = '/ice-servers';
      parsed.search = '';
      parsed.hash = '';
      return parsed.toString();
    } catch {
      return null;
    }
  }

  private async ensureIceServersLoaded(): Promise<void> {
    if (this.fetchedIceServers.length > 0) return;
    if (this.iceServersPromise) return this.iceServersPromise;

    const endpoint = this.deriveIceEndpoint(this.signalingUrl);
    if (!endpoint) return;

    this.iceServersPromise = (async () => {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 2500);
      try {
        const res = await fetch(endpoint, {
          method: 'GET',
          signal: controller.signal,
        });
        if (!res.ok) return;
        const data = (await res.json()) as { iceServers?: unknown };
        if (Array.isArray(data.iceServers)) {
          const valid = data.iceServers.filter(
            (entry): entry is RTCIceServer =>
              typeof entry === 'object' &&
              entry !== null &&
              ('urls' in entry || 'url' in entry),
          );
          if (valid.length > 0) {
            this.fetchedIceServers = valid;
          }
        }
      } catch {
        // Fall back to default STUN + custom ICE servers
      } finally {
        clearTimeout(timeoutId);
      }
    })();

    return this.iceServersPromise;
  }

  connect(): void {
    if (this.destroyed) return;
    if (this.signaling) {
      this.signaling.disconnect();
    }

    // Build signaling URL with room query param for Cloudflare Durable Objects compatibility
    let wsUrl = this.signalingUrl;
    try {
      const parsed = new URL(wsUrl);
      if (!parsed.searchParams.has('room')) {
        parsed.searchParams.set('room', this.roomId);
      }
      wsUrl = parsed.toString();
    } catch {
      // Keep raw URL if relative or custom
    }

    this.signalingState = 'connecting';
    this.signalingError = null;
    this.reconnectAttempt = 0;
    this.notify();

    const signaling = new SignalingClient(wsUrl, {
      onOpen: () => {
        this.signalingState = 'connected';
        this.signalingError = null;
        this.reconnectAttempt = 0;
        this.signaling?.send({
          type: 'join',
          roomId: this.roomId,
          peerId: this.localPeerId,
          deviceName: this.deviceName,
          isHost: this.isHost,
        });
        this.notify();
      },
      onClose: () => {
        if (!this.destroyed) {
          this.signalingState = 'disconnected';
          this.signalingError = this.signaling?.getLastError() ?? this.signalingError;
          this.notify();
        }
      },
      onReconnecting: (attempt, _delayMs, lastError) => {
        if (!this.destroyed) {
          this.signalingState = 'reconnecting';
          this.reconnectAttempt = attempt;
          this.signalingError = lastError;
          this.notify();
        }
      },
      onMessage: (msg) => {
        void this.handleSignalingMessage(msg);
      },
      onError: (_err, message) => {
        if (!this.destroyed) {
          this.signalingError = message;
          this.notify();
        }
      },
    });

    this.signaling = signaling;
    this.startTelemetryLoop();

    void this.ensureIceServersLoaded().finally(() => {
      if (!this.destroyed && this.signaling === signaling) {
        signaling.connect();
      }
    });
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;

    if (this.telemetryTimer !== null) {
      clearInterval(this.telemetryTimer);
      this.telemetryTimer = null;
    }

    this.signaling?.disconnect();
    this.signaling = null;
    this.signalingState = 'disconnected';
    this.signalingError = null;
    this.reconnectAttempt = 0;

    // Abort all outgoing sessions
    for (const out of this.outgoingBatches.values()) {
      for (const session of out.sessions.values()) {
        session.cancelledAll = true;
        session.abortController.abort();
        this.wakeSession(session);
      }
    }
    this.outgoingBatches.clear();

    // Close all incoming disk writers cleanly
    const closePromises: Array<Promise<void>> = [];
    for (const inc of this.incomingBatches.values()) {
      inc.cancelledAll = true;
      closePromises.push(inc.writer.closeAll(true));
    }
    await Promise.allSettled(closePromises);
    this.incomingBatches.clear();
    this.fileIdToIncomingBatch.clear();
    this.pendingOffers.clear();

    // Close all peer connections and pools
    for (const peerId of Array.from(this.peers.keys())) {
      this.teardownPeer(peerId);
    }
    for (const runtime of this.pendingManualPeers.values()) {
      runtime.pool.closeAll();
      try {
        runtime.ctrlChannel?.close();
      } catch {
        // Ignore
      }
      try {
        runtime.pc.close();
      } catch {
        // Ignore
      }
    }
    this.pendingManualPeers.clear();

    // Reject all pending worker promises and terminate Web Worker
    for (const pending of this.workerPending.values()) {
      pending.reject(new Error('PeerManager destroyed'));
    }
    this.workerPending.clear();
    if (this.worker) {
      this.worker.onmessage = null;
      this.worker.onerror = null;
      this.worker.terminate();
      this.worker = null;
    }

    await this.releaseWakeLock();
    this.notify();
  }

  async updateSettings(partial: Partial<RoomSettings>): Promise<void> {
    const prevPin = this.settings.pin;
    const prevExtraEnc = this.settings.extraEncryption;
    this.settings = {
      ...this.settings,
      ...partial,
      customIceServers: partial.customIceServers
        ? partial.customIceServers.map((s) => ({ ...s }))
        : this.settings.customIceServers.map((s) => ({ ...s })),
    };

    if (this.settings.extraEncryption && !isWebCryptoAvailable()) {
      this.settings.extraEncryption = false;
      this.onToast({
        type: 'info',
        title: 'Extra AES-GCM layer requires HTTPS',
        description: 'WebRTC built-in DTLS encryption remains active for this LAN session.',
      });
    }

    if (this.settings.pin !== prevPin) {
      this.authKeyPromise = deriveAuthKey(
        this.roomSecret,
        this.roomId,
        this.settings.pin
      );
      for (const peer of this.peers.values()) {
        if (peer.manualRoomId && peer.manualRoomSecret) {
          peer.authKeyPromise = deriveAuthKey(
            peer.manualRoomSecret,
            peer.manualRoomId,
            this.settings.pin
          );
        }
      }
    }

    if (
      this.settings.pin !== prevPin ||
      this.settings.extraEncryption !== prevExtraEnc
    ) {
      await this.syncWorkerAesKey();
      for (const peer of this.peers.values()) {
        peer.info.telemetry.negotiatedChunkSize = this.getNegotiatedChunkSize(peer);
      }
    }

    this.notify();
  }

  // ==================== Peer Selection & Host Approval ====================

  togglePeerTarget(peerId: string): void {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    peer.info.selectedAsTarget = !peer.info.selectedAsTarget;
    this.notify();
  }

  selectAllPeers(selected: boolean): void {
    for (const peer of this.peers.values()) {
      if (peer.info.authState === 'authenticated') {
        peer.info.selectedAsTarget = selected;
      }
    }
    this.notify();
  }

  approvePeer(peerId: string): void {
    const peer = this.peers.get(peerId);
    if (!peer || peer.info.authState !== 'pending-approval') return;

    peer.awaitingLocalApproval = false;
    this.sendControl(peer, { type: 'AUTH_RESULT', accepted: true });

    if (peer.hmacVerified && peer.remoteAcceptedUs) {
      peer.info.authState = 'authenticated';
      peer.info.selectedAsTarget = true;
      this.onToast({
        type: 'success',
        title: `${peer.info.deviceName} approved`,
        description: 'Peer joined the encrypted transfer mesh.',
      });
      this.emitPeerAuthenticated(peer);
    } else {
      peer.info.authState = 'authenticating';
    }
    this.notify();
  }

  rejectOrKickPeer(peerId: string): void {
    const peer = this.peers.get(peerId);
    if (!peer) return;

    const name = peer.info.deviceName;
    this.sendControl(peer, {
      type: 'AUTH_RESULT',
      accepted: false,
      reason: 'Removed by room host',
    });
    peer.info.authState = 'rejected';
    this.teardownPeer(peerId);
    this.onToast({
      type: 'info',
      title: `Removed ${name}`,
      description: 'Connection closed.',
    });
    this.notify();
  }

  // ==================== Outgoing Transfers ====================

  async sendFiles(entries: LocalFileEntry[], targetPeerIds?: string[]): Promise<void> {
    if (entries.length === 0) return;

    const targets = (
      targetPeerIds && targetPeerIds.length > 0
        ? targetPeerIds
            .map((id) => this.peers.get(id))
            .filter((p): p is PeerRuntime => Boolean(p && p.info.authState === 'authenticated'))
        : Array.from(this.peers.values()).filter(
            (p) => p.info.authState === 'authenticated' && p.info.selectedAsTarget
          )
    );

    if (targets.length === 0) {
      this.onToast({
        type: 'warning',
        title: 'No target peers selected',
        description: 'Connect and select at least one authenticated peer to send files.',
      });
      return;
    }

    const batchId = generateId('batch');
    const totalBytes = entries.reduce((sum, e) => sum + e.size, 0);

    const manifestFiles: FileManifestEntry[] = entries.map((e) => ({
      fileId: e.fileId,
      relativePath: e.relativePath,
      size: e.size,
      lastModified: e.lastModified,
      pieceSize: SWARM_PIECE_SIZE,
    }));

    const fileStates: FileTransferState[] = manifestFiles.map((f) => ({
      ...f,
      bytesTransferred: 0,
      status: 'offering',
      crcVerified: true,
      speedBps: 0,
      etaSeconds: null,
      peerProgress: Object.fromEntries(targets.map((t) => [t.info.peerId, 0])),
    }));

    const batch: TransferBatch = {
      batchId,
      direction: 'send',
      peerIds: targets.map((t) => t.info.peerId),
      senderPeerId: this.localPeerId,
      senderName: this.deviceName,
      totalBytes,
      bytesTransferred: 0,
      status: 'offering',
      createdAt: Date.now(),
      files: fileStates,
      speedBps: 0,
      etaSeconds: null,
    };

    const localFiles = new Map<number, LocalFileEntry>();
    for (const entry of entries) {
      localFiles.set(entry.fileId, entry);
    }

    const sessions = new Map<string, PeerTransferSession>();
    for (const target of targets) {
      const session: PeerTransferSession = {
        batchId,
        peerId: target.info.peerId,
        fileOffsets: new Map<number, bigint>(),
        pausedAll: false,
        pausedFiles: new Set<number>(),
        cancelledFiles: new Set<number>(),
        completedFiles: new Set<number>(),
        cancelledAll: false,
        active: false,
        abortController: new AbortController(),
        resumeWaiters: new Set<() => void>(),
      };
      sessions.set(target.info.peerId, session);

      this.sendControl(target, {
        type: 'MANIFEST_OFFER',
        batchId,
        totalBytes,
        files: manifestFiles,
      });
    }

    this.outgoingBatches.set(batchId, {
      batch,
      localFiles,
      sessions,
      lastBytesSnapshot: 0,
      lastSpeedTs: Date.now(),
    });

    await this.requestWakeLock();
    this.notify();
  }

  // ==================== Incoming Offers ====================

  async acceptOffer(batchId: string, mode?: SaveMode): Promise<void> {
    const offer = this.pendingOffers.get(batchId);
    if (!offer) return;

    const sender = this.peers.get(offer.fromPeerId);
    if (!sender || sender.info.authState !== 'authenticated') {
      this.onToast({
        type: 'error',
        title: 'Sender disconnected',
        description: 'Unable to accept transfer because the sender is offline.',
      });
      this.pendingOffers.delete(batchId);
      this.notify();
      return;
    }

    const saveMode: SaveMode = mode ?? this.capabilities.recommendedMode;
    const writer = new DiskBatchWriter(batchId, saveMode);

    try {
      await writer.initialize(offer.files);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        this.onToast({
          type: 'info',
          title: 'Folder selection cancelled',
          description: 'Offer remains pending so you can pick a folder when ready.',
        });
        return;
      }
      this.onToast({
        type: 'error',
        title: 'Failed to open destination',
        description: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const resumeOffsets = await getBatchCheckpoints(this.roomId, batchId);
    const fileWrittenBytes = new Map<number, bigint>();
    const fileLastCheckpoint = new Map<number, bigint>();

    let initialTotalTransferred = 0;
    const fileStates: FileTransferState[] = offer.files.map((f) => {
      const resumedStr = resumeOffsets[f.fileId];
      const resumed = resumedStr ? BigInt(resumedStr) : 0n;
      const clamped = resumed > BigInt(f.size) ? BigInt(f.size) : resumed;
      fileWrittenBytes.set(f.fileId, clamped);
      fileLastCheckpoint.set(f.fileId, clamped);
      initialTotalTransferred += Number(clamped);

      return {
        ...f,
        bytesTransferred: Number(clamped),
        status: Number(clamped) >= f.size && f.size > 0 ? 'completed' : 'transferring',
        crcVerified: true,
        speedBps: 0,
        etaSeconds: null,
        peerProgress: { [offer.fromPeerId]: Number(clamped) },
      };
    });

    const batch: TransferBatch = {
      batchId,
      direction: 'receive',
      peerIds: [offer.fromPeerId],
      senderPeerId: offer.fromPeerId,
      senderName: offer.senderName,
      totalBytes: offer.totalBytes,
      bytesTransferred: initialTotalTransferred,
      status: 'transferring',
      createdAt: Date.now(),
      files: fileStates,
      speedBps: 0,
      etaSeconds: null,
      saveMode,
    };

    const runtime: IncomingBatchRuntime = {
      batch,
      fromPeerId: offer.fromPeerId,
      writer,
      fileWrittenBytes,
      fileLastCheckpoint,
      fileCompleted: new Set<number>(),
      pendingCompleteFiles: new Set<number>(),
      pausedAll: false,
      pausedFiles: new Set<number>(),
      cancelledAll: false,
      lastBytesSnapshot: initialTotalTransferred,
      lastSpeedTs: Date.now(),
    };

    this.incomingBatches.set(batchId, runtime);
    for (const f of offer.files) {
      this.fileIdToIncomingBatch.set(f.fileId, batchId);
    }

    if (this.settings.swarmEnabled) {
      this.swarm.registerBatch(batchId, offer.files);
    }

    this.pendingOffers.delete(batchId);
    this.sendControl(sender, {
      type: 'MANIFEST_ACCEPT',
      batchId,
      resumeOffsets,
    });

    await this.requestWakeLock();
    this.notify();
  }

  rejectOffer(batchId: string): void {
    const offer = this.pendingOffers.get(batchId);
    if (!offer) return;

    const sender = this.peers.get(offer.fromPeerId);
    if (sender) {
      this.sendControl(sender, { type: 'MANIFEST_REJECT', batchId });
    }
    this.pendingOffers.delete(batchId);
    this.notify();
  }

  // ==================== Transfer Controls ====================

  pauseTransfer(batchId: string, fileId?: number): void {
    const out = this.outgoingBatches.get(batchId);
    if (out) {
      for (const [peerId, session] of out.sessions.entries()) {
        if (fileId === undefined) {
          session.pausedAll = true;
        } else {
          session.pausedFiles.add(fileId);
        }
        const peer = this.peers.get(peerId);
        if (peer) {
          this.sendControl(peer, { type: 'PAUSE_TRANSFER', batchId, fileId });
        }
      }
      if (fileId === undefined) {
        out.batch.status = 'paused';
        for (const f of out.batch.files) {
          if (f.status === 'transferring' || f.status === 'queued') {
            f.status = 'paused';
          }
        }
      } else {
        const f = out.batch.files.find((x) => x.fileId === fileId);
        if (f && f.status === 'transferring') f.status = 'paused';
      }
      this.notify();
      return;
    }

    const inc = this.incomingBatches.get(batchId);
    if (inc) {
      if (fileId === undefined) {
        inc.pausedAll = true;
        inc.batch.status = 'paused';
        for (const f of inc.batch.files) {
          if (f.status === 'transferring') f.status = 'paused';
        }
      } else {
        inc.pausedFiles.add(fileId);
        const f = inc.batch.files.find((x) => x.fileId === fileId);
        if (f && f.status === 'transferring') f.status = 'paused';
      }
      void this.persistIncomingCheckpoints(inc, fileId);
      const sender = this.peers.get(inc.fromPeerId);
      if (sender) {
        this.sendControl(sender, { type: 'PAUSE_TRANSFER', batchId, fileId });
      }
      this.notify();
    }
  }

  resumeTransfer(batchId: string, fileId?: number): void {
    const out = this.outgoingBatches.get(batchId);
    if (out) {
      for (const [peerId, session] of out.sessions.entries()) {
        if (fileId === undefined) {
          session.pausedAll = false;
          session.pausedFiles.clear();
        } else {
          session.pausedFiles.delete(fileId);
        }
        this.wakeSession(session);
        const peer = this.peers.get(peerId);
        if (peer) {
          this.sendControl(peer, { type: 'RESUME_TRANSFER', batchId, fileId });
        }
      }
      out.batch.status = 'transferring';
      for (const f of out.batch.files) {
        if (fileId === undefined || f.fileId === fileId) {
          if (f.status === 'paused') f.status = 'transferring';
        }
      }
      this.notify();
      return;
    }

    const inc = this.incomingBatches.get(batchId);
    if (inc) {
      if (fileId === undefined) {
        inc.pausedAll = false;
        inc.pausedFiles.clear();
        inc.batch.status = 'transferring';
        for (const f of inc.batch.files) {
          if (f.status === 'paused') f.status = 'transferring';
        }
      } else {
        inc.pausedFiles.delete(fileId);
        const f = inc.batch.files.find((x) => x.fileId === fileId);
        if (f && f.status === 'paused') f.status = 'transferring';
      }
      const sender = this.peers.get(inc.fromPeerId);
      if (sender) {
        this.sendControl(sender, { type: 'RESUME_TRANSFER', batchId, fileId });
      }
      this.notify();
    }
  }

  cancelTransfer(batchId: string, fileId?: number): void {
    const out = this.outgoingBatches.get(batchId);
    if (out) {
      for (const [peerId, session] of out.sessions.entries()) {
        if (fileId === undefined) {
          session.cancelledAll = true;
          session.abortController.abort();
          this.wakeSession(session);
        } else {
          session.cancelledFiles.add(fileId);
          this.wakeSession(session);
        }
        const peer = this.peers.get(peerId);
        if (peer) {
          this.sendControl(peer, { type: 'CANCEL_TRANSFER', batchId, fileId });
        }
      }

      if (fileId === undefined) {
        out.batch.status = 'cancelled';
        for (const f of out.batch.files) {
          if (f.status !== 'completed') f.status = 'cancelled';
        }
      } else {
        const f = out.batch.files.find((x) => x.fileId === fileId);
        if (f && f.status !== 'completed') f.status = 'cancelled';
      }
      this.maybeReleaseWakeLock();
      this.notify();
      return;
    }

    const inc = this.incomingBatches.get(batchId);
    if (inc) {
      const sender = this.peers.get(inc.fromPeerId);
      if (sender) {
        this.sendControl(sender, { type: 'CANCEL_TRANSFER', batchId, fileId });
      }

      if (fileId === undefined) {
        inc.cancelledAll = true;
        inc.batch.status = 'cancelled';
        for (const f of inc.batch.files) {
          if (f.status !== 'completed') f.status = 'cancelled';
          this.fileIdToIncomingBatch.delete(f.fileId);
        }
        void inc.writer.closeAll(true);
        void clearBatchCheckpoints(this.roomId, batchId);
        this.swarm.clearBatch(batchId);
      } else {
        const f = inc.batch.files.find((x) => x.fileId === fileId);
        if (f && f.status !== 'completed') f.status = 'cancelled';
        inc.fileCompleted.add(fileId);
        void inc.writer.finalizeFile(fileId);
        void clearFileCheckpoint(this.roomId, batchId, fileId);
      }
      this.maybeReleaseWakeLock();
      this.notify();
    }
  }

  clearCompletedTransfers(): void {
    let removed = false;
    for (const [batchId, out] of this.outgoingBatches.entries()) {
      if (
        out.batch.status === 'completed' ||
        out.batch.status === 'cancelled' ||
        out.batch.status === 'error'
      ) {
        this.outgoingBatches.delete(batchId);
        removed = true;
      }
    }
    for (const [batchId, inc] of this.incomingBatches.entries()) {
      if (
        inc.batch.status === 'completed' ||
        inc.batch.status === 'cancelled' ||
        inc.batch.status === 'error'
      ) {
        for (const f of inc.batch.files) {
          if (this.fileIdToIncomingBatch.get(f.fileId) === batchId) {
            this.fileIdToIncomingBatch.delete(f.fileId);
          }
        }
        this.incomingBatches.delete(batchId);
        removed = true;
      }
    }
    if (removed) {
      this.notify();
    }
  }

  async forceIceRestart(peerId: string): Promise<void> {
    if (this.destroyed) return;
    const runtime = this.peers.get(peerId);
    if (!runtime) return;

    runtime.iceRestartInProgress = true;
    try {
      if (typeof runtime.pc.restartIce === 'function') {
        runtime.pc.restartIce();
      }
      await this.createAndSendOffer(runtime, true);
      this.onToast({
        type: 'info',
        title: `ICE restart sent to ${runtime.info.deviceName}`,
        description: 'Renegotiating optimal network path.',
      });
    } catch (err) {
      this.onToast({
        type: 'error',
        title: `ICE restart failed for ${runtime.info.deviceName}`,
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (runtime.iceRestartTimer !== null) {
        clearTimeout(runtime.iceRestartTimer);
      }
      runtime.iceRestartTimer = setTimeout(() => {
        runtime.iceRestartTimer = null;
        runtime.iceRestartInProgress = false;
      }, 2500);
      this.notify();
    }
  }

  // ==================== Clipboard Sync ====================

  clearClipboardHistory(): void {
    if (this.clipboardHistory.length === 0) return;
    this.clipboardHistory.length = 0;
    this.notify();
  }

  sendClipboardText(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;

    const id = generateId('clip');
    const timestamp = Date.now();
    const item: ClipboardItem = {
      id,
      senderPeerId: this.localPeerId,
      senderName: this.deviceName,
      text: trimmed,
      timestamp,
      isSelf: true,
    };

    this.pushClipboardItem(item);

    for (const peer of this.peers.values()) {
      if (peer.info.authState === 'authenticated') {
        this.sendControl(peer, {
          type: 'CLIPBOARD_MESSAGE',
          id,
          senderName: this.deviceName,
          text: trimmed,
          timestamp,
        });
      }
    }
    this.notify();
  }

  private pushClipboardItem(item: ClipboardItem): void {
    this.clipboardHistory.unshift(item);
    if (this.clipboardHistory.length > MAX_CLIPBOARD_HISTORY) {
      this.clipboardHistory.length = MAX_CLIPBOARD_HISTORY;
    }
  }

  // ==================== Signaling & WebRTC Mesh ====================

  private async handleSignalingMessage(msg: SignalingServerMessage): Promise<void> {
    if (this.destroyed) return;

    switch (msg.type) {
      case 'room-peers': {
        for (const peerMeta of msg.peers) {
          if (peerMeta.peerId !== this.localPeerId) {
            this.ensurePeerConnection(peerMeta);
          }
        }
        this.notify();
        break;
      }

      case 'peer-joined': {
        if (msg.peer.peerId !== this.localPeerId) {
          this.ensurePeerConnection(msg.peer);
          this.notify();
        }
        break;
      }

      case 'peer-left': {
        const existing = this.peers.get(msg.peerId);
        if (existing) {
          const name = existing.info.deviceName;
          this.teardownPeer(msg.peerId);
          const maybeNewHostId = msg.newHostId;
          if (maybeNewHostId) {
            const nextHost = this.peers.get(maybeNewHostId);
            if (nextHost) {
              nextHost.info.isHost = true;
            }
          }
          this.onToast({
            type: 'info',
            title: `${name} left the room`,
          });
          this.notify();
        }
        break;
      }

      case 'offer': {
        const peer = this.ensurePeerConnection({
          peerId: msg.from,
          deviceName: 'Peer',
          isHost: false,
        });
        try {
          const offerCollision = peer.makingOffer || peer.pc.signalingState !== 'stable';
          peer.ignoreOffer = !peer.isPolite && offerCollision;
          if (peer.ignoreOffer) {
            return;
          }

          if (offerCollision) {
            await peer.pc.setLocalDescription({ type: 'rollback' });
          }

          if (this.destroyed || !this.peers.has(msg.from) || this.isPeerClosed(peer)) {
            return;
          }

          await peer.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
          await this.flushPendingIceCandidates(peer);

          if (this.destroyed || !this.peers.has(msg.from) || this.isPeerClosed(peer)) {
            return;
          }

          const answer = await peer.pc.createAnswer();
          await peer.pc.setLocalDescription(answer);
          this.signaling?.send({
            type: 'answer',
            from: this.localPeerId,
            to: msg.from,
            sdp: answer,
          });
        } catch (err) {
          if (!this.destroyed) {
            this.onToast({
              type: 'error',
              title: 'WebRTC negotiation error',
              description: err instanceof Error ? err.message : String(err),
            });
          }
        }
        break;
      }

      case 'answer': {
        const peer = this.peers.get(msg.from);
        if (!peer || peer.pc.signalingState !== 'have-local-offer') return;
        try {
          await peer.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
          await this.flushPendingIceCandidates(peer);
        } catch {
          // Ignore stale answer
        }
        break;
      }

      case 'ice-candidate': {
        const peer = this.peers.get(msg.from);
        if (!peer || !msg.candidate || peer.ignoreOffer) return;
        if (!peer.pc.remoteDescription) {
          if (peer.pendingIceCandidates.length < 256) {
            peer.pendingIceCandidates.push(msg.candidate);
          }
          return;
        }
        try {
          await peer.pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
        } catch {
          // Ignore late or duplicate ICE candidates
        }
        break;
      }

      case 'error': {
        this.onToast({
          type: 'warning',
          title: 'Signaling server notice',
          description: msg.message,
        });
        break;
      }

      case 'pong':
        break;
    }
  }

  private buildIceServers(): RTCIceServer[] {
    const servers: RTCIceServer[] =
      this.fetchedIceServers.length > 0
        ? [...this.fetchedIceServers, ...DEFAULT_STUN_SERVERS]
        : [...DEFAULT_STUN_SERVERS];

    const env = (
      import.meta as unknown as { env?: Record<string, string | undefined> }
    ).env;
    const envTurnUrls = env?.VITE_TURN_URLS?.trim();
    if (envTurnUrls) {
      const parsedUrls = envTurnUrls
        .split(',')
        .map((u) => u.trim())
        .filter((u) => u.length > 0);
      if (parsedUrls.length > 0) {
        const entry: RTCIceServer = {
          urls: parsedUrls.length === 1 ? parsedUrls[0] : parsedUrls,
        };
        if (env?.VITE_TURN_USERNAME?.trim()) {
          entry.username = env.VITE_TURN_USERNAME.trim();
        }
        if (env?.VITE_TURN_CREDENTIAL?.trim()) {
          entry.credential = env.VITE_TURN_CREDENTIAL.trim();
        }
        servers.push(entry);
      }
    }

    for (const custom of this.settings.customIceServers) {
      const url = custom.urls.trim();
      if (!url) continue;
      const entry: RTCIceServer = { urls: url };
      if (custom.username && custom.username.trim().length > 0) {
        entry.username = custom.username.trim();
      }
      if (custom.credential && custom.credential.trim().length > 0) {
        entry.credential = custom.credential.trim();
      }
      servers.push(entry);
    }

    return servers;
  }

  private isPeerHealthy(runtime: PeerRuntime): boolean {
    if (this.isPeerClosed(runtime)) return false;
    const connState = runtime.pc.connectionState;
    const iceState = runtime.pc.iceConnectionState;
    if (connState === 'failed' || connState === 'closed') return false;
    if (iceState === 'failed' || iceState === 'closed') return false;
    if (connState === 'connected' || connState === 'connecting') return true;
    if (connState === 'new' && runtime.info.authState !== 'disconnected') return true;
    return false;
  }

  private ensurePeerConnection(meta: SignalingPeerInfo): PeerRuntime {
    const existing = this.peers.get(meta.peerId);
    if (existing) {
      if (this.isPeerHealthy(existing)) {
        if (meta.deviceName && meta.deviceName !== 'Peer') {
          existing.info.deviceName = meta.deviceName;
        }
        if (meta.isHost) {
          existing.info.isHost = true;
        }
        return existing;
      }
      // Existing RTCPeerConnection is disconnected/failed; tear down before reconnecting
      this.teardownPeer(meta.peerId);
    }

    const pc = new RTCPeerConnection({ iceServers: this.buildIceServers() });
    const pool = new DataChannelPool();
    const isOfferer = this.localPeerId < meta.peerId;

    const runtime: PeerRuntime = {
      info: {
        peerId: meta.peerId,
        deviceName: meta.deviceName || 'Peer',
        browser: 'Unknown',
        supportsDirectDisk: false,
        maxSctpMessageSize: DEFAULT_CHUNK_SIZE,
        isHost: meta.isHost,
        authState: 'connecting',
        connectionState: pc.connectionState,
        iceConnectionState: pc.iceConnectionState,
        selectedAsTarget: true,
        telemetry: createEmptyTelemetry(),
      },
      pc,
      ctrlChannel: null,
      pool,
      isOfferer,
      isPolite: !isOfferer,
      makingOffer: false,
      ignoreOffer: false,
      pendingIceCandidates: [],
      sentNonce: null,
      hmacVerified: false,
      remoteAcceptedUs: false,
      awaitingLocalApproval: false,
      iceRestartInProgress: false,
      iceRestartTimer: null,
      connectWatchdogTimer: null,
      lastStatsBytesSent: 0,
      lastStatsBytesRecv: 0,
      lastStatsTs: Date.now(),
      appBytesSent: 0,
      appBytesRecv: 0,
      lastAppBytesSent: 0,
      lastAppBytesRecv: 0,
    };

    this.peers.set(meta.peerId, runtime);

    pool.onBinaryMessage((buffer) => {
      runtime.appBytesRecv += buffer.byteLength;
      void this.handleBinaryFrame(runtime, buffer);
    });

    pool.onOpenChange((openCount) => {
      runtime.info.telemetry.activeChannels = openCount;
      if (openCount > 0 && runtime.info.authState === 'authenticated') {
        this.sendResumeRequestsForPeer(runtime);
      }
      this.notify();
    });

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.signaling?.send({
          type: 'ice-candidate',
          from: this.localPeerId,
          to: meta.peerId,
          candidate: event.candidate.toJSON(),
        });
      }
    };

    pc.onconnectionstatechange = () => {
      runtime.info.connectionState = pc.connectionState;
      if (pc.connectionState === 'closed') {
        runtime.info.authState = 'disconnected';
      }
      this.notify();
    };

    pc.oniceconnectionstatechange = () => {
      runtime.info.iceConnectionState = pc.iceConnectionState;
      if (
        (pc.iceConnectionState === 'disconnected' || pc.iceConnectionState === 'failed') &&
        !this.destroyed
      ) {
        void this.triggerIceRestart(runtime);
      } else if (
        pc.iceConnectionState === 'connected' ||
        pc.iceConnectionState === 'completed'
      ) {
        runtime.iceRestartInProgress = false;
        if (runtime.iceRestartTimer !== null) {
          clearTimeout(runtime.iceRestartTimer);
          runtime.iceRestartTimer = null;
        }
      }
      this.notify();
    };

    pc.ondatachannel = (event) => {
      const ch = event.channel;
      if (ch.label === 'ctrl') {
        this.attachControlChannel(runtime, ch);
      } else if (ch.label.startsWith('data-')) {
        runtime.pool.addChannel(ch);
      }
    };

    if (isOfferer) {
      const ctrl = pc.createDataChannel('ctrl', { ordered: true });
      this.attachControlChannel(runtime, ctrl);

      const count = this.settings.channelCount;
      for (let i = 0; i < count; i++) {
        const dc = pc.createDataChannel(`data-${i}`, { ordered: true });
        runtime.pool.addChannel(dc);
      }

      void this.createAndSendOffer(runtime, false);
    }

    runtime.connectWatchdogTimer = setTimeout(() => {
      runtime.connectWatchdogTimer = null;
      if (
        !this.destroyed &&
        this.peers.get(meta.peerId) === runtime &&
        !this.isPeerClosed(runtime) &&
        runtime.info.authState !== 'authenticated' &&
        runtime.info.authState !== 'pending-approval' &&
        runtime.info.authState !== 'rejected'
      ) {
        void this.triggerIceRestart(runtime);
      }
    }, 8000);

    return runtime;
  }

  private isPeerClosed(runtime: PeerRuntime): boolean {
    return runtime.pc.signalingState === 'closed' || runtime.pc.connectionState === 'closed';
  }

  private async flushPendingIceCandidates(runtime: PeerRuntime): Promise<void> {
    if (
      this.destroyed ||
      !runtime.pc.remoteDescription ||
      this.isPeerClosed(runtime)
    ) {
      return;
    }
    const queued = runtime.pendingIceCandidates.splice(0, runtime.pendingIceCandidates.length);
    for (const candidate of queued) {
      if (this.destroyed || this.isPeerClosed(runtime)) break;
      try {
        await runtime.pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {
        // Ignore stale or invalid queued candidates
      }
    }
  }

  private async createAndSendOffer(
    runtime: PeerRuntime,
    iceRestart: boolean
  ): Promise<void> {
    if (
      this.destroyed ||
      !this.peers.has(runtime.info.peerId) ||
      this.isPeerClosed(runtime)
    ) {
      return;
    }
    runtime.makingOffer = true;
    try {
      const offer = await runtime.pc.createOffer({ iceRestart });
      if (
        this.destroyed ||
        !this.peers.has(runtime.info.peerId) ||
        this.isPeerClosed(runtime)
      ) {
        return;
      }
      await runtime.pc.setLocalDescription(offer);
      this.signaling?.send({
        type: 'offer',
        from: this.localPeerId,
        to: runtime.info.peerId,
        sdp: offer,
      });
    } catch {
      // Ignore transient signaling errors
    } finally {
      runtime.makingOffer = false;
    }
  }

  async restartPeerIce(peerId: string): Promise<void> {
    const runtime = this.peers.get(peerId);
    if (!runtime || this.destroyed || this.isPeerClosed(runtime)) return;
    runtime.iceRestartInProgress = false;
    await this.triggerIceRestart(runtime);
  }

  private async triggerIceRestart(runtime: PeerRuntime): Promise<void> {
    if (runtime.iceRestartInProgress || this.destroyed) return;
    runtime.iceRestartInProgress = true;

    try {
      if (typeof runtime.pc.restartIce === 'function') {
        runtime.pc.restartIce();
      }
      if (runtime.isOfferer) {
        await this.createAndSendOffer(runtime, true);
      }
    } finally {
      if (runtime.iceRestartTimer !== null) {
        clearTimeout(runtime.iceRestartTimer);
      }
      runtime.iceRestartTimer = setTimeout(() => {
        runtime.iceRestartTimer = null;
        runtime.iceRestartInProgress = false;
      }, 4000);
    }
  }

  private attachControlChannel(runtime: PeerRuntime, channel: RTCDataChannel): void {
    runtime.ctrlChannel = channel;

    channel.onopen = () => {
      runtime.info.authState = 'authenticating';
      const maxSctp =
        runtime.pc.sctp?.maxMessageSize && Number.isFinite(runtime.pc.sctp.maxMessageSize)
          ? Math.floor(runtime.pc.sctp.maxMessageSize)
          : DEFAULT_CHUNK_SIZE;

      this.sendControl(runtime, {
        type: 'HELLO',
        peerId: this.localPeerId,
        deviceName: this.deviceName,
        browser: this.capabilities.browserName,
        supportsDirectDisk: this.capabilities.supportsDirectDisk,
        maxSctpMessageSize: maxSctp,
      });

      const nonce = generateNonce();
      runtime.sentNonce = nonce;
      this.sendControl(runtime, {
        type: 'AUTH_CHALLENGE',
        nonce,
      });
      this.notify();
    };

    channel.onmessage = (event: MessageEvent) => {
      if (typeof event.data !== 'string') return;
      const msg = decodeControlMessage(event.data);
      if (!msg) return;
      void this.handleControlMessage(runtime, msg).catch(() => {
        // Prevent unhandled rejections from malformed or late control frames
      });
    };

    channel.onclose = () => {
      if (runtime.info.authState !== 'rejected') {
        runtime.info.authState = 'disconnected';
      }
      this.notify();
    };
  }

  private sendControl(runtime: PeerRuntime, msg: ControlMessage): void {
    if (runtime.ctrlChannel && runtime.ctrlChannel.readyState === 'open') {
      runtime.ctrlChannel.send(encodeControlMessage(msg));
    }
  }

  private teardownPeer(peerId: string): void {
    const runtime = this.peers.get(peerId);
    if (!runtime) return;

    this.peers.delete(peerId);
    this.swarm.removePeer(peerId);

    // Abort any outgoing sessions targeting this peer
    for (const out of this.outgoingBatches.values()) {
      const session = out.sessions.get(peerId);
      if (session) {
        session.cancelledAll = true;
        session.abortController.abort();
        this.wakeSession(session);
      }
    }

    if (runtime.iceRestartTimer !== null) {
      clearTimeout(runtime.iceRestartTimer);
      runtime.iceRestartTimer = null;
    }
    if (runtime.connectWatchdogTimer !== null) {
      clearTimeout(runtime.connectWatchdogTimer);
      runtime.connectWatchdogTimer = null;
    }
    runtime.pendingIceCandidates.length = 0;

    runtime.pool.closeAll();
    if (runtime.ctrlChannel) {
      runtime.ctrlChannel.onopen = null;
      runtime.ctrlChannel.onmessage = null;
      runtime.ctrlChannel.onclose = null;
      runtime.ctrlChannel.onerror = null;
      try {
        runtime.ctrlChannel.close();
      } catch {
        // Ignore
      }
      runtime.ctrlChannel = null;
    }

    runtime.pc.onicecandidate = null;
    runtime.pc.onconnectionstatechange = null;
    runtime.pc.oniceconnectionstatechange = null;
    runtime.pc.ondatachannel = null;
    try {
      runtime.pc.close();
    } catch {
      // Ignore
    }
  }

  // ==================== Control Protocol Handling ====================

  private async handleControlMessage(
    runtime: PeerRuntime,
    msg: ControlMessage
  ): Promise<void> {
    // Allow only HELLO and AUTH_* messages before authentication completes
    const isAuthPhaseMsg =
      msg.type === 'HELLO' ||
      msg.type === 'AUTH_CHALLENGE' ||
      msg.type === 'AUTH_RESPONSE' ||
      msg.type === 'AUTH_RESULT';

    if (!isAuthPhaseMsg && runtime.info.authState !== 'authenticated') {
      return;
    }

    switch (msg.type) {
      case 'HELLO': {
        runtime.info.deviceName = msg.deviceName || runtime.info.deviceName;
        runtime.info.browser = msg.browser;
        runtime.info.supportsDirectDisk = msg.supportsDirectDisk;
        runtime.info.maxSctpMessageSize = msg.maxSctpMessageSize;
        runtime.info.telemetry.negotiatedChunkSize = this.getNegotiatedChunkSize(runtime);
        this.notify();
        break;
      }

      case 'AUTH_CHALLENGE': {
        const key = await (runtime.authKeyPromise ?? this.authKeyPromise);
        const hmac = await computeHmac(key, msg.nonce);
        this.sendControl(runtime, { type: 'AUTH_RESPONSE', hmac });
        break;
      }

      case 'AUTH_RESPONSE': {
        if (!runtime.sentNonce) return;
        const key = await (runtime.authKeyPromise ?? this.authKeyPromise);
        const valid = await verifyHmac(key, runtime.sentNonce, msg.hmac);
        if (!valid) {
          this.sendControl(runtime, {
            type: 'AUTH_RESULT',
            accepted: false,
            reason: 'HMAC verification failed — check room key or PIN.',
          });
          runtime.info.authState = 'rejected';
          this.onToast({
            type: 'error',
            title: `Auth rejected for ${runtime.info.deviceName}`,
            description: 'Room secret or PIN mismatch.',
          });
          this.teardownPeer(runtime.info.peerId);
          this.notify();
          return;
        }

        runtime.hmacVerified = true;
        if (this.isHost && this.settings.requireApproval) {
          runtime.awaitingLocalApproval = true;
          runtime.info.authState = 'pending-approval';
          this.onToast({
            type: 'info',
            title: `${runtime.info.deviceName} wants to join`,
            description: 'Approve or reject this peer in the Mesh panel.',
          });
        } else {
          this.sendControl(runtime, { type: 'AUTH_RESULT', accepted: true });
          if (runtime.remoteAcceptedUs) {
            const wasAuthed = runtime.info.authState === 'authenticated';
            runtime.info.authState = 'authenticated';
            runtime.info.selectedAsTarget = true;
            this.sendResumeRequestsForPeer(runtime);
            if (!wasAuthed) {
              this.emitPeerAuthenticated(runtime);
            }
          }
        }
        this.notify();
        break;
      }

      case 'AUTH_RESULT': {
        if (!msg.accepted) {
          runtime.info.authState = 'rejected';
          this.onToast({
            type: 'error',
            title: `Connection rejected by ${runtime.info.deviceName}`,
            description: msg.reason ?? 'Authentication failed.',
          });
          this.teardownPeer(runtime.info.peerId);
          this.notify();
          return;
        }

        runtime.remoteAcceptedUs = true;
        if (runtime.hmacVerified && !runtime.awaitingLocalApproval) {
          const wasAuthed = runtime.info.authState === 'authenticated';
          runtime.info.authState = 'authenticated';
          runtime.info.selectedAsTarget = true;
          this.sendResumeRequestsForPeer(runtime);
          if (!wasAuthed) {
            this.emitPeerAuthenticated(runtime);
          }
        }
        this.notify();
        break;
      }

      case 'MANIFEST_OFFER': {
        const offer: PendingOffer = {
          batchId: msg.batchId,
          fromPeerId: runtime.info.peerId,
          senderName: runtime.info.deviceName,
          totalBytes: msg.totalBytes,
          files: msg.files,
          receivedAt: Date.now(),
        };
        this.pendingOffers.set(msg.batchId, offer);
        this.onOfferReceived?.(offer);
        this.onToast({
          type: 'info',
          title: `Incoming transfer from ${runtime.info.deviceName}`,
          description: `${msg.files.length} file${msg.files.length === 1 ? '' : 's'} awaiting approval.`,
        });
        this.notify();
        break;
      }

      case 'MANIFEST_ACCEPT': {
        const out = this.outgoingBatches.get(msg.batchId);
        if (!out) return;
        const session = out.sessions.get(runtime.info.peerId);
        if (!session) return;

        for (const f of out.batch.files) {
          const offsetStr = msg.resumeOffsets[f.fileId];
          session.fileOffsets.set(f.fileId, offsetStr ? BigInt(offsetStr) : 0n);
          if (f.status === 'offering') {
            f.status = 'transferring';
          }
        }
        out.batch.status = 'transferring';
        this.notify();

        if (!session.active) {
          void this.pumpSendSession(out, session, runtime);
        }
        break;
      }

      case 'MANIFEST_REJECT': {
        const out = this.outgoingBatches.get(msg.batchId);
        if (!out) return;
        const session = out.sessions.get(runtime.info.peerId);
        if (session) {
          session.cancelledAll = true;
          session.abortController.abort();
        }
        this.onToast({
          type: 'warning',
          title: `${runtime.info.deviceName} declined transfer`,
        });

        const allCancelled = Array.from(out.sessions.values()).every((s) => s.cancelledAll);
        if (allCancelled) {
          out.batch.status = 'cancelled';
          for (const f of out.batch.files) {
            if (f.status !== 'completed') f.status = 'cancelled';
          }
          this.maybeReleaseWakeLock();
        }
        this.notify();
        break;
      }

      case 'RESUME_REQUEST': {
        const out = this.outgoingBatches.get(msg.batchId);
        if (!out) return;
        const session = out.sessions.get(runtime.info.peerId);
        if (!session || session.cancelledAll) return;

        session.fileOffsets.set(msg.fileId, BigInt(msg.byteOffset));
        session.pausedFiles.delete(msg.fileId);
        session.pausedAll = false;
        this.wakeSession(session);

        if (!session.active) {
          void this.pumpSendSession(out, session, runtime);
        }
        break;
      }

      case 'PAUSE_TRANSFER': {
        const out = this.outgoingBatches.get(msg.batchId);
        if (out) {
          const session = out.sessions.get(runtime.info.peerId);
          if (session) {
            if (msg.fileId === undefined) session.pausedAll = true;
            else session.pausedFiles.add(msg.fileId);
          }
        }
        const inc = this.incomingBatches.get(msg.batchId);
        if (inc) {
          if (msg.fileId === undefined) {
            inc.pausedAll = true;
            inc.batch.status = 'paused';
          } else {
            inc.pausedFiles.add(msg.fileId);
          }
          void this.persistIncomingCheckpoints(inc, msg.fileId);
        }
        this.notify();
        break;
      }

      case 'RESUME_TRANSFER': {
        const out = this.outgoingBatches.get(msg.batchId);
        if (out) {
          const session = out.sessions.get(runtime.info.peerId);
          if (session) {
            if (msg.fileId === undefined) {
              session.pausedAll = false;
              session.pausedFiles.clear();
            } else {
              session.pausedFiles.delete(msg.fileId);
            }
            this.wakeSession(session);
          }
        }
        const inc = this.incomingBatches.get(msg.batchId);
        if (inc) {
          if (msg.fileId === undefined) {
            inc.pausedAll = false;
            inc.pausedFiles.clear();
            inc.batch.status = 'transferring';
          } else {
            inc.pausedFiles.delete(msg.fileId);
          }
        }
        this.notify();
        break;
      }

      case 'CANCEL_TRANSFER': {
        const out = this.outgoingBatches.get(msg.batchId);
        if (out) {
          const session = out.sessions.get(runtime.info.peerId);
          if (session) {
            if (msg.fileId === undefined) {
              session.cancelledAll = true;
              session.abortController.abort();
            } else {
              session.cancelledFiles.add(msg.fileId);
            }
            this.wakeSession(session);
          }
        }
        const inc = this.incomingBatches.get(msg.batchId);
        if (inc) {
          if (msg.fileId === undefined) {
            inc.cancelledAll = true;
            inc.batch.status = 'cancelled';
            for (const f of inc.batch.files) {
              if (f.status !== 'completed') f.status = 'cancelled';
              this.fileIdToIncomingBatch.delete(f.fileId);
            }
            void inc.writer.closeAll(true);
            void clearBatchCheckpoints(this.roomId, msg.batchId);
            this.swarm.clearBatch(msg.batchId);
          } else {
            const f = inc.batch.files.find((x) => x.fileId === msg.fileId);
            if (f && f.status !== 'completed') f.status = 'cancelled';
            inc.fileCompleted.add(msg.fileId);
          }
        }
        this.maybeReleaseWakeLock();
        this.notify();
        break;
      }

      case 'CHUNK_ERROR': {
        await this.retransmitChunk(runtime, msg.fileId, BigInt(msg.byteOffset));
        break;
      }

      case 'FILE_COMPLETE': {
        await this.handleFileComplete(msg.batchId, msg.fileId);
        break;
      }

      case 'SWARM_HAVE': {
        if (!this.settings.swarmEnabled) return;
        this.swarm.markPeerHasPiece(
          runtime.info.peerId,
          msg.batchId,
          msg.fileId,
          msg.pieceIndex
        );
        this.maybeScheduleSwarmPull(msg.batchId, msg.fileId);
        break;
      }

      case 'SWARM_REQUEST': {
        if (!this.settings.swarmEnabled) return;
        void this.serveSwarmPiece(runtime, msg.batchId, msg.fileId, msg.pieceIndex).catch(() => {
          // Ignore swarm piece errors if requester disconnects
        });
        break;
      }

      case 'CLIPBOARD_MESSAGE': {
        this.pushClipboardItem({
          id: msg.id,
          senderPeerId: runtime.info.peerId,
          senderName: msg.senderName || runtime.info.deviceName,
          text: msg.text,
          timestamp: msg.timestamp,
          isSelf: false,
        });
        this.onToast({
          type: 'info',
          title: `Clipboard from ${msg.senderName || runtime.info.deviceName}`,
          description: msg.text.length > 80 ? `${msg.text.slice(0, 80)}…` : msg.text,
        });
        this.notify();
        break;
      }
    }
  }

  // ==================== Independent Sender Streaming Loop ====================

  private wakeSession(session: PeerTransferSession): void {
    for (const resolve of session.resumeWaiters) {
      resolve();
    }
    session.resumeWaiters.clear();
  }

  private waitIfPaused(session: PeerTransferSession, fileId: number): Promise<void> {
    if (
      session.cancelledAll ||
      session.cancelledFiles.has(fileId) ||
      (!session.pausedAll && !session.pausedFiles.has(fileId))
    ) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      session.resumeWaiters.add(resolve);
    });
  }

  private isExtraEncryptionActive(): boolean {
    return this.settings.extraEncryption && isWebCryptoAvailable();
  }

  private getNegotiatedChunkSize(runtime: PeerRuntime): number {
    const localMax =
      runtime.pc.sctp?.maxMessageSize && Number.isFinite(runtime.pc.sctp.maxMessageSize)
        ? Math.floor(runtime.pc.sctp.maxMessageSize)
        : DEFAULT_CHUNK_SIZE;
    // Reserve 16 bytes for AES-GCM auth tag when extra encryption is enabled
    const base = negotiateChunkSize(localMax, runtime.info.maxSctpMessageSize);
    return this.isExtraEncryptionActive() ? Math.max(16384, base - 16) : base;
  }

  private sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0 || signal?.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = (): void => {
        clearTimeout(timer);
        resolve();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async pumpSendSession(
    out: OutgoingBatchRuntime,
    session: PeerTransferSession,
    runtime: PeerRuntime
  ): Promise<void> {
    session.active = true;
    const chunkSize = this.getNegotiatedChunkSize(runtime);
    let paceWindowStart = performance.now();
    let paceWindowBytes = 0;

    try {
      for (const fileState of out.batch.files) {
        if (session.cancelledAll || this.destroyed) break;
        if (session.cancelledFiles.has(fileState.fileId)) continue;

        const localEntry = out.localFiles.get(fileState.fileId);
        if (!localEntry) continue;

        let offset = session.fileOffsets.get(fileState.fileId) ?? 0n;
        const totalBig = BigInt(localEntry.size);

        // Handle 0-byte empty files cleanly
        if (totalBig === 0n) {
          this.sendControl(runtime, {
            type: 'FILE_COMPLETE',
            batchId: out.batch.batchId,
            fileId: fileState.fileId,
            totalBytes: '0',
          });
          session.completedFiles.add(fileState.fileId);
          fileState.peerProgress[runtime.info.peerId] = 0;
          this.recomputeOutgoingBatchProgress(out);
          continue;
        }

        while (offset < totalBig) {
          if (session.cancelledAll || session.cancelledFiles.has(fileState.fileId) || this.destroyed) {
            break;
          }

          while (
            (session.pausedAll || session.pausedFiles.has(fileState.fileId)) &&
            !session.cancelledAll &&
            !session.cancelledFiles.has(fileState.fileId)
          ) {
            await this.waitIfPaused(session, fileState.fileId);
          }

          if (session.cancelledAll || session.cancelledFiles.has(fileState.fileId) || this.destroyed) {
            break;
          }

          const encoded = await this.workerEncodeSlice(
            localEntry.file,
            fileState.fileId,
            offset,
            chunkSize,
            this.isExtraEncryptionActive()
          );

          if (encoded.rawLength === 0) break;

          await runtime.pool.sendFrame(encoded.frame, session.abortController.signal);
          runtime.appBytesSent += encoded.frame.byteLength;

          // Lightweight upload bandwidth limiter (zero RAM accumulation)
          const maxBps = this.settings.maxUploadBytesPerSec;
          if (Number.isFinite(maxBps) && maxBps > 0) {
            const nowMs = performance.now();
            const elapsedMs = nowMs - paceWindowStart;
            if (elapsedMs >= 1000) {
              paceWindowStart = nowMs;
              paceWindowBytes = encoded.frame.byteLength;
            } else {
              paceWindowBytes += encoded.frame.byteLength;
              const expectedMs = (paceWindowBytes / maxBps) * 1000;
              if (expectedMs > elapsedMs + 5) {
                const waitMs = Math.min(expectedMs - elapsedMs, 1000);
                await this.sleepAbortable(waitMs, session.abortController.signal);
              }
            }
          } else if (paceWindowBytes > 0) {
            paceWindowBytes = 0;
            paceWindowStart = performance.now();
          }

          offset += BigInt(encoded.rawLength);
          session.fileOffsets.set(fileState.fileId, offset);
          fileState.peerProgress[runtime.info.peerId] = Number(offset);
          this.recomputeOutgoingBatchProgress(out);
        }

        if (
          offset >= totalBig &&
          !session.cancelledAll &&
          !session.cancelledFiles.has(fileState.fileId)
        ) {
          session.completedFiles.add(fileState.fileId);
          this.sendControl(runtime, {
            type: 'FILE_COMPLETE',
            batchId: out.batch.batchId,
            fileId: fileState.fileId,
            totalBytes: totalBig.toString(),
          });
        }
      }
    } catch (err) {
      if (!this.destroyed && !(err instanceof DOMException && err.name === 'AbortError')) {
        out.batch.status = 'error';
        this.onToast({
          type: 'error',
          title: `Transfer error to ${runtime.info.deviceName}`,
          description: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      session.active = false;
      this.recomputeOutgoingBatchProgress(out);
      this.maybeReleaseWakeLock();
      this.notify();
    }
  }

  private recomputeOutgoingBatchProgress(out: OutgoingBatchRuntime): void {
    const activePeers = Array.from(out.sessions.values()).filter((s) => !s.cancelledAll);
    const peerCount = Math.max(1, activePeers.length);

    let batchBytes = 0;
    let allDone = true;

    for (const f of out.batch.files) {
      if (f.status === 'cancelled') continue;
      let sumForFile = 0;
      let fileDoneForAll = activePeers.length > 0;

      for (const s of activePeers) {
        const prog = f.peerProgress[s.peerId] ?? 0;
        sumForFile += Math.min(f.size, prog);
        const peerFinishedFile =
          s.completedFiles.has(f.fileId) || (f.size > 0 && prog >= f.size);
        if (!peerFinishedFile) {
          fileDoneForAll = false;
        }
      }

      const avgProgress = Math.floor(sumForFile / peerCount);
      f.bytesTransferred = avgProgress;
      batchBytes += avgProgress;

      if (fileDoneForAll) {
        f.status = 'completed';
      } else {
        allDone = false;
      }
    }

    out.batch.bytesTransferred = batchBytes;
    if (allDone && activePeers.length > 0 && out.batch.status !== 'cancelled') {
      const wasCompleted = out.batch.status === 'completed';
      out.batch.status = 'completed';
      out.batch.etaSeconds = 0;
      if (!wasCompleted) {
        this.onTransferComplete?.({
          ...out.batch,
          files: out.batch.files.map((f) => ({ ...f, peerProgress: { ...f.peerProgress } })),
        });
      }
    }
  }

  private async retransmitChunk(
    runtime: PeerRuntime,
    fileId: number,
    byteOffset: bigint
  ): Promise<void> {
    try {
      for (const out of this.outgoingBatches.values()) {
        const localEntry = out.localFiles.get(fileId);
        if (!localEntry) continue;
        const chunkSize = this.getNegotiatedChunkSize(runtime);
        const encoded = await this.workerEncodeSlice(
          localEntry.file,
          fileId,
          byteOffset,
          chunkSize,
          this.isExtraEncryptionActive()
        );
        await runtime.pool.sendFrame(encoded.frame);
        runtime.appBytesSent += encoded.frame.byteLength;
        return;
      }
    } catch {
      // Ignore retransmission errors when peer disconnects mid-retry
    }
  }

  // ==================== Receiver Binary Frame Pipeline ====================

  private async handleBinaryFrame(
    runtime: PeerRuntime,
    buffer: ArrayBuffer
  ): Promise<void> {
    if (this.destroyed) return;

    let decoded: Extract<WorkerOutMessage, { type: 'DECODED_FRAME' }>;
    try {
      decoded = await this.workerDecodeFrame(buffer, this.isExtraEncryptionActive());
    } catch {
      return;
    }

    const batchId = this.fileIdToIncomingBatch.get(decoded.fileId);
    if (!batchId) return;
    const inc = this.incomingBatches.get(batchId);
    if (!inc || inc.cancelledAll) return;

    if (!decoded.crcValid) {
      const fileState = inc.batch.files.find((f) => f.fileId === decoded.fileId);
      if (fileState) fileState.crcVerified = false;
      this.sendControl(runtime, {
        type: 'CHUNK_ERROR',
        fileId: decoded.fileId,
        byteOffset: decoded.byteOffset,
      });
      return;
    }

    const offsetBig = BigInt(decoded.byteOffset);
    const payloadBytes = new Uint8Array(decoded.payload);

    try {
      await inc.writer.writeChunk(decoded.fileId, offsetBig, payloadBytes);
    } catch (err) {
      inc.batch.status = 'error';
      const fileState = inc.batch.files.find((f) => f.fileId === decoded.fileId);
      if (fileState) {
        fileState.status = 'error';
        fileState.error = err instanceof Error ? err.message : String(err);
      }
      this.onToast({
        type: 'error',
        title: 'Disk write failed',
        description: err instanceof Error ? err.message : String(err),
      });
      this.notify();
      return;
    }

    const fileState = inc.batch.files.find((f) => f.fileId === decoded.fileId);
    const prevWritten = inc.fileWrittenBytes.get(decoded.fileId) ?? 0n;
    const rawNextWritten = prevWritten + BigInt(payloadBytes.byteLength);
    const maxFileBytes = fileState ? BigInt(fileState.size) : rawNextWritten;
    const nextWritten = rawNextWritten > maxFileBytes ? maxFileBytes : rawNextWritten;
    inc.fileWrittenBytes.set(decoded.fileId, nextWritten);

    if (fileState) {
      fileState.bytesTransferred = Math.min(fileState.size, Number(nextWritten));
      fileState.crcVerified = true;
      fileState.peerProgress[runtime.info.peerId] =
        (fileState.peerProgress[runtime.info.peerId] ?? 0) + payloadBytes.byteLength;
    }

    inc.batch.bytesTransferred = inc.batch.files.reduce(
      (sum, f) => sum + f.bytesTransferred,
      0
    );

    // Persist IndexedDB resume checkpoint every 16 MiB
    const lastCkpt = inc.fileLastCheckpoint.get(decoded.fileId) ?? 0n;
    if (nextWritten - lastCkpt >= BigInt(CHECKPOINT_INTERVAL_BYTES)) {
      inc.fileLastCheckpoint.set(decoded.fileId, nextWritten);
      if (fileState) {
        void saveCheckpoint({
          roomId: this.roomId,
          batchId,
          fileId: decoded.fileId,
          relativePath: fileState.relativePath,
          bytesWritten: nextWritten.toString(),
          totalSize: fileState.size,
          updatedAt: Date.now(),
        });
      }
    }

    // Swarm Boost Mode: broadcast SWARM_HAVE whenever a 4 MiB piece finishes locally
    if (this.settings.swarmEnabled) {
      const newlyCompletedPieces = this.swarm.markLocalChunkWritten(
        batchId,
        decoded.fileId,
        offsetBig,
        payloadBytes.byteLength
      );
      if (newlyCompletedPieces.length > 0) {
        for (const pieceIndex of newlyCompletedPieces) {
          this.swarm.markPieceComplete(batchId, decoded.fileId, pieceIndex, runtime.info.peerId);
          for (const peer of this.peers.values()) {
            if (
              peer.info.authState === 'authenticated' &&
              peer.info.peerId !== inc.fromPeerId
            ) {
              this.sendControl(peer, {
                type: 'SWARM_HAVE',
                batchId,
                fileId: decoded.fileId,
                pieceIndex,
              });
            }
          }
        }
        this.maybeScheduleSwarmPull(batchId, decoded.fileId);
      }
    }

    // If FILE_COMPLETE arrived early on ctrl channel before final data chunks, finalize now
    if (
      fileState &&
      inc.pendingCompleteFiles.has(decoded.fileId) &&
      nextWritten >= BigInt(fileState.size)
    ) {
      inc.pendingCompleteFiles.delete(decoded.fileId);
      void this.handleFileComplete(batchId, decoded.fileId);
    }
  }

  private async handleFileComplete(batchId: string, fileId: number): Promise<void> {
    const inc = this.incomingBatches.get(batchId);
    if (!inc || inc.cancelledAll) return;
    if (inc.fileCompleted.has(fileId)) return;

    const fileState = inc.batch.files.find((f) => f.fileId === fileId);
    const written = inc.fileWrittenBytes.get(fileId) ?? 0n;
    if (fileState && fileState.size > 0 && written < BigInt(fileState.size)) {
      // Wait for remaining in-flight data-* channel frames before closing the disk writer
      inc.pendingCompleteFiles.add(fileId);
      return;
    }

    inc.pendingCompleteFiles.delete(fileId);
    inc.fileCompleted.add(fileId);
    await inc.writer.finalizeFile(fileId);
    await clearFileCheckpoint(this.roomId, batchId, fileId);

    if (fileState) {
      fileState.bytesTransferred = fileState.size;
      fileState.crcVerified = true;
      fileState.status = 'completed';
      fileState.etaSeconds = 0;
    }

    inc.batch.bytesTransferred = inc.batch.files.reduce(
      (sum, f) => sum + f.bytesTransferred,
      0
    );

    const allDone = inc.batch.files.every((f) => f.status === 'completed');
    if (allDone) {
      await inc.writer.finalizeBatch();
      inc.batch.status = 'completed';
      inc.batch.etaSeconds = 0;
      for (const f of inc.batch.files) {
        this.fileIdToIncomingBatch.delete(f.fileId);
      }
      this.swarm.clearBatch(batchId);
      this.onTransferComplete?.({
        ...inc.batch,
        files: inc.batch.files.map((f) => ({ ...f, peerProgress: { ...f.peerProgress } })),
      });
      this.onToast({
        type: 'success',
        title: `Received ${inc.batch.files.length} file${inc.batch.files.length === 1 ? '' : 's'}`,
        description: `Saved via ${inc.batch.saveMode ?? 'disk'} with CRC32 verified.`,
      });
      this.maybeReleaseWakeLock();
    }

    this.notify();
  }

  private async persistIncomingCheckpoints(
    inc: IncomingBatchRuntime,
    fileId?: number
  ): Promise<void> {
    for (const f of inc.batch.files) {
      if (fileId !== undefined && f.fileId !== fileId) continue;
      if (f.status === 'completed') continue;
      const written = inc.fileWrittenBytes.get(f.fileId) ?? 0n;
      inc.fileLastCheckpoint.set(f.fileId, written);
      await saveCheckpoint({
        roomId: this.roomId,
        batchId: inc.batch.batchId,
        fileId: f.fileId,
        relativePath: f.relativePath,
        bytesWritten: written.toString(),
        totalSize: f.size,
        updatedAt: Date.now(),
      });
    }
  }

  private sendResumeRequestsForPeer(runtime: PeerRuntime): void {
    for (const inc of this.incomingBatches.values()) {
      if (inc.fromPeerId !== runtime.info.peerId || inc.cancelledAll || inc.pausedAll) {
        continue;
      }
      for (const f of inc.batch.files) {
        if (f.status === 'completed' || f.status === 'cancelled' || inc.pausedFiles.has(f.fileId)) {
          continue;
        }
        const written = inc.fileWrittenBytes.get(f.fileId) ?? 0n;
        this.sendControl(runtime, {
          type: 'RESUME_REQUEST',
          batchId: inc.batch.batchId,
          fileId: f.fileId,
          byteOffset: written.toString(),
        });
      }
    }
  }

  // ==================== Swarm Boost Mode (3+ Peers) ====================

  private maybeScheduleSwarmPull(batchId: string, fileId: number): void {
    if (!this.settings.swarmEnabled) return;
    const inc = this.incomingBatches.get(batchId);
    if (!inc || inc.cancelledAll || inc.pausedAll) return;

    const metrics: SwarmPeerMetric[] = [];
    for (const peer of this.peers.values()) {
      if (
        peer.info.authState === 'authenticated' &&
        peer.info.peerId !== inc.fromPeerId &&
        peer.pool.openCount > 0
      ) {
        metrics.push({
          peerId: peer.info.peerId,
          rttMs: peer.info.telemetry.rttMs,
          inFlightCount: Math.floor(peer.pool.totalBufferedBytes / (256 * 1024)),
        });
      }
    }

    const selection = this.swarm.selectNextPieceRequest(batchId, fileId, metrics);
    if (!selection) return;

    const targetPeer = this.peers.get(selection.peerId);
    if (!targetPeer) {
      this.swarm.markPieceFailed(batchId, fileId, selection.pieceIndex, selection.peerId);
      return;
    }

    this.sendControl(targetPeer, {
      type: 'SWARM_REQUEST',
      batchId,
      fileId,
      pieceIndex: selection.pieceIndex,
    });
  }

  private async serveSwarmPiece(
    requester: PeerRuntime,
    batchId: string,
    fileId: number,
    pieceIndex: number
  ): Promise<void> {
    const chunkSize = this.getNegotiatedChunkSize(requester);
    const pieceStart = BigInt(pieceIndex) * BigInt(SWARM_PIECE_SIZE);

    // Case 1: We are the original sender with the local File handle
    const out = this.outgoingBatches.get(batchId);
    const localEntry = out?.localFiles.get(fileId);
    if (localEntry) {
      const end = BigInt(
        Math.min(localEntry.size, (pieceIndex + 1) * SWARM_PIECE_SIZE)
      );
      let cursor = pieceStart;
      while (cursor < end && !this.destroyed) {
        const remaining = Number(end - cursor);
        const encoded = await this.workerEncodeSlice(
          localEntry.file,
          fileId,
          cursor,
          Math.min(chunkSize, remaining),
          this.isExtraEncryptionActive()
        );
        await requester.pool.sendFrame(encoded.frame);
        requester.appBytesSent += encoded.frame.byteLength;
        cursor += BigInt(encoded.rawLength);
      }
      return;
    }

    // Case 2: We are a receiver who has already flushed this 4 MiB piece to disk
    const inc = this.incomingBatches.get(batchId);
    if (!inc || !this.swarm.hasLocalPiece(batchId, fileId, pieceIndex)) return;

    const pieceBytes = await inc.writer.readPiece(fileId, pieceIndex, SWARM_PIECE_SIZE);
    if (!pieceBytes || pieceBytes.byteLength === 0) return;

    let aesKey: CryptoKey | null = null;
    if (this.isExtraEncryptionActive()) {
      const rawKey = await deriveAesGcmRawKey(
        this.roomSecret,
        this.roomId,
        this.settings.pin
      );
      if (rawKey) {
        aesKey = await importAesGcmKey(rawKey);
      }
    }

    let relativeOffset = 0;
    while (relativeOffset < pieceBytes.byteLength && !this.destroyed) {
      const sliceLen = Math.min(chunkSize, pieceBytes.byteLength - relativeOffset);
      const chunkBytes = pieceBytes.subarray(relativeOffset, relativeOffset + sliceLen);
      const exactOffset = pieceStart + BigInt(relativeOffset);
      const payloadBytes =
        aesKey !== null
          ? await encryptPayload(aesKey, fileId, exactOffset, chunkBytes)
          : chunkBytes;
      const frame = encodeBinaryFrame(fileId, exactOffset, payloadBytes);
      await requester.pool.sendFrame(frame);
      requester.appBytesSent += frame.byteLength;
      relativeOffset += sliceLen;
    }
  }

  // ==================== 1,000 ms Telemetry Polling ====================

  private startTelemetryLoop(): void {
    if (this.telemetryTimer !== null) {
      clearInterval(this.telemetryTimer);
    }
    this.telemetryTimer = setInterval(() => {
      void this.pollTelemetry();
    }, TELEMETRY_INTERVAL_MS);
  }

  private async pollTelemetry(): Promise<void> {
    if (this.destroyed) return;

    const now = Date.now();
    let aggregateBps = 0;

    for (const runtime of this.peers.values()) {
      const elapsedSec = Math.max(0.25, (now - runtime.lastStatsTs) / 1000);
      let bytesSent = runtime.appBytesSent;
      let bytesRecv = runtime.appBytesRecv;
      let rttMs = runtime.info.telemetry.rttMs;
      let route: ConnectionRoute = runtime.info.telemetry.route;
      let localType = runtime.info.telemetry.localCandidateType;
      let remoteType = runtime.info.telemetry.remoteCandidateType;

      try {
        const stats = await runtime.pc.getStats();
        const localCandidates = new Map<string, Record<string, unknown>>();
        const remoteCandidates = new Map<string, Record<string, unknown>>();
        let nominatedPair: Record<string, unknown> | null = null;

        stats.forEach((report) => {
          const rec = report as unknown as Record<string, unknown>;
          if (report.type === 'local-candidate') {
            localCandidates.set(report.id, rec);
          } else if (report.type === 'remote-candidate') {
            remoteCandidates.set(report.id, rec);
          } else if (
            report.type === 'candidate-pair' &&
            rec.state === 'succeeded' &&
            (rec.nominated === true || !nominatedPair)
          ) {
            nominatedPair = rec;
          }
        });

        if (nominatedPair) {
          const pair = nominatedPair as Record<string, unknown>;
          if (typeof pair.currentRoundTripTime === 'number') {
            rttMs = Math.round(pair.currentRoundTripTime * 1000);
          }
          if (typeof pair.bytesSent === 'number' && pair.bytesSent > 0) {
            bytesSent = Math.max(bytesSent, pair.bytesSent);
          }
          if (typeof pair.bytesReceived === 'number' && pair.bytesReceived > 0) {
            bytesRecv = Math.max(bytesRecv, pair.bytesReceived);
          }

          const localCand =
            typeof pair.localCandidateId === 'string'
              ? localCandidates.get(pair.localCandidateId)
              : undefined;
          const remoteCand =
            typeof pair.remoteCandidateId === 'string'
              ? remoteCandidates.get(pair.remoteCandidateId)
              : undefined;

          localType =
            typeof localCand?.candidateType === 'string' ? localCand.candidateType : '';
          remoteType =
            typeof remoteCand?.candidateType === 'string' ? remoteCand.candidateType : '';
          const localIp =
            typeof localCand?.address === 'string'
              ? localCand.address
              : typeof localCand?.ip === 'string'
                ? localCand.ip
                : '';
          const remoteIp =
            typeof remoteCand?.address === 'string'
              ? remoteCand.address
              : typeof remoteCand?.ip === 'string'
                ? remoteCand.ip
                : '';

          if (localType === 'relay' || remoteType === 'relay') {
            route = 'turn';
          } else if (
            (localType === 'host' && remoteType === 'host') ||
            (isPrivateIp(localIp) && isPrivateIp(remoteIp))
          ) {
            route = 'lan';
          } else if (
            localType === 'srflx' ||
            localType === 'prflx' ||
            remoteType === 'srflx' ||
            remoteType === 'prflx'
          ) {
            route = 'p2p';
          } else if (localType || remoteType) {
            route = 'p2p';
          }
        }
      } catch {
        // Ignore transient getStats errors on closing peer connections
      }

      const deltaSent = Math.max(0, bytesSent - runtime.lastStatsBytesSent);
      const deltaRecv = Math.max(0, bytesRecv - runtime.lastStatsBytesRecv);
      const appDeltaSent = Math.max(0, runtime.appBytesSent - runtime.lastAppBytesSent);
      const appDeltaRecv = Math.max(0, runtime.appBytesRecv - runtime.lastAppBytesRecv);

      const sendSpeedBps = Math.round(Math.max(deltaSent, appDeltaSent) / elapsedSec);
      const receiveSpeedBps = Math.round(Math.max(deltaRecv, appDeltaRecv) / elapsedSec);

      runtime.lastStatsBytesSent = bytesSent;
      runtime.lastStatsBytesRecv = bytesRecv;
      runtime.lastAppBytesSent = runtime.appBytesSent;
      runtime.lastAppBytesRecv = runtime.appBytesRecv;
      runtime.lastStatsTs = now;

      const peerTotalBps = sendSpeedBps + receiveSpeedBps;
      aggregateBps += peerTotalBps;

      runtime.info.telemetry.bytesSent = bytesSent;
      runtime.info.telemetry.bytesReceived = bytesRecv;
      runtime.info.telemetry.sendSpeedBps = sendSpeedBps;
      runtime.info.telemetry.receiveSpeedBps = receiveSpeedBps;
      runtime.info.telemetry.rttMs = rttMs;
      runtime.info.telemetry.route = route;
      runtime.info.telemetry.localCandidateType = localType;
      runtime.info.telemetry.remoteCandidateType = remoteType;
      runtime.info.telemetry.activeChannels = runtime.pool.openCount;
      runtime.info.telemetry.bufferedBytes = runtime.pool.totalBufferedBytes;
      runtime.info.telemetry.negotiatedChunkSize = this.getNegotiatedChunkSize(runtime);

      runtime.info.telemetry.history.push(peerTotalBps);
      if (runtime.info.telemetry.history.length > HISTORY_LENGTH) {
        runtime.info.telemetry.history.shift();
      }
    }

    this.aggregateSpeedHistory.push(aggregateBps);
    if (this.aggregateSpeedHistory.length > HISTORY_LENGTH) {
      this.aggregateSpeedHistory.shift();
    }

    // Update batch speeds & ETAs
    for (const out of this.outgoingBatches.values()) {
      const dt = Math.max(0.25, (now - out.lastSpeedTs) / 1000);
      const delta = Math.max(0, out.batch.bytesTransferred - out.lastBytesSnapshot);
      out.batch.speedBps = out.batch.status === 'transferring' ? Math.round(delta / dt) : 0;
      const remaining = Math.max(0, out.batch.totalBytes - out.batch.bytesTransferred);
      out.batch.etaSeconds =
        out.batch.speedBps > 0 ? Math.ceil(remaining / out.batch.speedBps) : null;
      out.lastBytesSnapshot = out.batch.bytesTransferred;
      out.lastSpeedTs = now;
    }

    for (const inc of this.incomingBatches.values()) {
      const dt = Math.max(0.25, (now - inc.lastSpeedTs) / 1000);
      const delta = Math.max(0, inc.batch.bytesTransferred - inc.lastBytesSnapshot);
      inc.batch.speedBps = inc.batch.status === 'transferring' ? Math.round(delta / dt) : 0;
      const remaining = Math.max(0, inc.batch.totalBytes - inc.batch.bytesTransferred);
      inc.batch.etaSeconds =
        inc.batch.speedBps > 0 ? Math.ceil(remaining / inc.batch.speedBps) : null;
      inc.lastBytesSnapshot = inc.batch.bytesTransferred;
      inc.lastSpeedTs = now;
    }

    this.notify();
  }

  // ==================== Web Worker Bridge ====================

  private initWorker(): void {
    this.worker = new Worker(
      new URL('../workers/transfer.worker.ts', import.meta.url),
      { type: 'module' }
    );

    this.worker.onmessage = (event: MessageEvent<WorkerOutMessage>) => {
      const msg = event.data;
      if (msg.type === 'AES_KEY_READY') return;

      const pending = this.workerPending.get(msg.requestId);
      if (!pending) return;
      this.workerPending.delete(msg.requestId);

      if (msg.type === 'WORKER_ERROR') {
        pending.reject(new Error(msg.error));
      } else {
        pending.resolve(msg);
      }
    };

    this.worker.onerror = (event: ErrorEvent) => {
      for (const pending of this.workerPending.values()) {
        pending.reject(new Error(event.message || 'Transfer worker error'));
      }
      this.workerPending.clear();
    };
  }

  private async syncWorkerAesKey(): Promise<void> {
    if (!this.worker || this.destroyed) return;
    try {
      if (this.settings.extraEncryption) {
        const rawKey = await deriveAesGcmRawKey(
          this.roomSecret,
          this.roomId,
          this.settings.pin
        );
        if (!this.worker || this.destroyed) return;
        if (!rawKey) {
          this.onToast({
            type: 'info',
            title: 'Extra AES-GCM layer requires HTTPS',
            description: 'WebRTC built-in DTLS encryption remains active for this LAN session.',
          });
          const msg: WorkerInMessage = { type: 'SET_AES_KEY', rawKey: null };
          this.worker.postMessage(msg);
          return;
        }
        const msg: WorkerInMessage = { type: 'SET_AES_KEY', rawKey };
        this.worker.postMessage(msg, [rawKey]);
      } else {
        const msg: WorkerInMessage = { type: 'SET_AES_KEY', rawKey: null };
        this.worker.postMessage(msg);
      }
    } catch {
      // Ignore if WebCrypto unavailable or worker terminated
    }
  }

  private workerEncodeSlice(
    file: File,
    fileId: number,
    byteOffset: bigint,
    chunkSize: number,
    encrypt: boolean
  ): Promise<Extract<WorkerOutMessage, { type: 'ENCODED_FRAME' }>> {
    if (!this.worker) {
      return Promise.reject(new Error('Transfer worker is not initialized'));
    }

    const requestId = this.workerReqCounter++;
    return new Promise((resolve, reject) => {
      this.workerPending.set(requestId, {
        resolve: (msg) => resolve(msg as Extract<WorkerOutMessage, { type: 'ENCODED_FRAME' }>),
        reject,
      });
      const req: WorkerInMessage = {
        type: 'ENCODE_SLICE',
        requestId,
        file,
        fileId,
        byteOffset: byteOffset.toString(),
        chunkSize,
        encrypt,
      };
      this.worker?.postMessage(req);
    });
  }

  private workerDecodeFrame(
    buffer: ArrayBuffer,
    decrypt: boolean
  ): Promise<Extract<WorkerOutMessage, { type: 'DECODED_FRAME' }>> {
    if (!this.worker) {
      return Promise.reject(new Error('Transfer worker is not initialized'));
    }

    const requestId = this.workerReqCounter++;
    return new Promise((resolve, reject) => {
      this.workerPending.set(requestId, {
        resolve: (msg) => resolve(msg as Extract<WorkerOutMessage, { type: 'DECODED_FRAME' }>),
        reject,
      });
      const req: WorkerInMessage = {
        type: 'DECODE_FRAME',
        requestId,
        buffer,
        decrypt,
      };
      this.worker?.postMessage(req, [buffer]);
    });
  }

  // ==================== Wake Lock & Notifications ====================

  private async requestWakeLock(): Promise<void> {
    if (this.wakeLock || !this.capabilities.supportsWakeLock) return;
    try {
      this.wakeLock = await navigator.wakeLock.request('screen');
      this.wakeLock.addEventListener('release', () => {
        this.wakeLock = null;
      });
    } catch {
      // Wake lock is best-effort
    }
  }

  private async releaseWakeLock(): Promise<void> {
    if (!this.wakeLock) return;
    try {
      await this.wakeLock.release();
    } catch {
      // Ignore release errors
    }
    this.wakeLock = null;
  }

  private maybeReleaseWakeLock(): void {
    if (!this.hasActiveTransfers()) {
      void this.releaseWakeLock();
    }
  }

  private emitPeerAuthenticated(runtime: PeerRuntime): void {
    this.onPeerAuthenticated?.({
      ...runtime.info,
      telemetry: {
        ...runtime.info.telemetry,
        history: [...runtime.info.telemetry.history],
      },
    });
  }

  private notify(): void {
    if (!this.destroyed) {
      this.onStateChange();
    }
  }
}
