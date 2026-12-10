import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  buildRoomUrl,
  generateRoomId,
  generateRoomSecret,
  isWebCryptoAvailable,
  parseRoomUrl,
} from '../core/CryptoAuth';
import { detectBrowserCapabilities } from '../core/FileSystemEngine';
import { PeerManager } from '../core/PeerManager';
import {
  playCompleteChime,
  playOfferChime,
  playPeerJoinChime,
} from '../core/SoundAlerts';
import type {
  BrowserCapabilities,
  ClipboardItem,
  CustomIceServer,
  LocalFileEntry,
  PeerInfo,
  PendingOffer,
  RoomSettings,
  SaveMode,
  ToastMessage,
  TransferBatch,
} from '../types';

export type SignalingState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

const DEVICE_NAME_STORAGE_KEY = 'warpmesh:deviceName';
const SIGNALING_URL_STORAGE_KEY = 'warpmesh:signalingUrl';
const SETTINGS_PREFS_STORAGE_KEY = 'warpmesh:prefs';
const TOAST_AUTO_DISMISS_MS = 4500;
const ICE_URL_SCHEME_REGEX = /^(stuns?|turns?):(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(?::\d{1,5})?(?:\?transport=(?:udp|tcp))?$/i;

const DEFAULT_SETTINGS: RoomSettings = {
  pin: '',
  requireApproval: false,
  swarmEnabled: true,
  extraEncryption: false,
  channelCount: 4,
  maxUploadBytesPerSec: 0,
  soundAlerts: true,
  customIceServers: [],
};

function loadPersistedSettings(): RoomSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS, customIceServers: [] };
    const parsed = JSON.parse(raw) as Partial<RoomSettings>;
    const customIceServers: CustomIceServer[] = Array.isArray(parsed.customIceServers)
      ? parsed.customIceServers
          .filter(
            (s): s is CustomIceServer =>
              typeof s === 'object' &&
              s !== null &&
              typeof s.urls === 'string' &&
              ICE_URL_SCHEME_REGEX.test(s.urls.trim()),
          )
          .map((s) => ({
            urls: s.urls.trim(),
            ...(typeof s.username === 'string' && s.username.trim()
              ? { username: s.username.trim() }
              : {}),
            ...(typeof s.credential === 'string' && s.credential.trim()
              ? { credential: s.credential.trim() }
              : {}),
          }))
      : [];

    return {
      ...DEFAULT_SETTINGS,
      maxUploadBytesPerSec:
        typeof parsed.maxUploadBytesPerSec === 'number' &&
        Number.isFinite(parsed.maxUploadBytesPerSec) &&
        parsed.maxUploadBytesPerSec >= 0
          ? parsed.maxUploadBytesPerSec
          : 0,
      soundAlerts:
        typeof parsed.soundAlerts === 'boolean' ? parsed.soundAlerts : true,
      customIceServers,
    };
  } catch {
    return { ...DEFAULT_SETTINGS, customIceServers: [] };
  }
}

function savePersistedSettings(settings: RoomSettings): void {
  try {
    localStorage.setItem(
      SETTINGS_PREFS_STORAGE_KEY,
      JSON.stringify({
        maxUploadBytesPerSec: settings.maxUploadBytesPerSec,
        soundAlerts: settings.soundAlerts,
        customIceServers: settings.customIceServers,
      }),
    );
  } catch {
    // ignore storage errors
  }
}

export function getDefaultSignalingUrl(): string {
  const envUrl = (
    import.meta as unknown as { env?: Record<string, string | undefined> }
  ).env?.VITE_SIGNALING_URL;
  if (envUrl && envUrl.trim().length > 0) {
    return envUrl.trim();
  }
  if (typeof window !== 'undefined') {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const host = window.location.host || 'localhost:5173';
    return `${protocol}//${host}/ws`;
  }
  return 'ws://localhost:5173/ws';
}

function isLocalOrLanHostname(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.local')) {
    return true;
  }
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  const match172 = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h);
  if (match172) {
    const second = Number(match172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  if (h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) {
    return true;
  }
  return false;
}

export function isHostedStaticWithoutSignaling(
  signalingUrl: string,
  override?: { hostname?: string; host?: string; viteSignalingUrl?: string }
): boolean {
  const envUrl =
    override?.viteSignalingUrl !== undefined
      ? override.viteSignalingUrl
      : (import.meta as unknown as { env?: Record<string, string | undefined> }).env
          ?.VITE_SIGNALING_URL;

  if (envUrl && envUrl.trim().length > 0) {
    return false;
  }

  const hostname =
    override?.hostname ??
    (typeof window !== 'undefined' ? window.location.hostname : '');
  const host =
    override?.host ??
    (typeof window !== 'undefined' ? window.location.host : '');

  if (!hostname || isLocalOrLanHostname(hostname)) {
    return false;
  }

  if (!signalingUrl || !signalingUrl.trim()) {
    return true;
  }

  try {
    const parsed = new URL(signalingUrl.trim());
    const sameOriginHost =
      (host && parsed.host.toLowerCase() === host.toLowerCase()) ||
      parsed.hostname.toLowerCase() === hostname.toLowerCase();
    const isDefaultWsPath =
      parsed.pathname === '/ws' || parsed.pathname === '/ws/';
    return sameOriginHost && isDefaultWsPath;
  } catch {
    return false;
  }
}

function isStaleLegacyPort8787Url(url: string): boolean {
  if (typeof window === 'undefined') return false;
  if (window.location.port === '8787') return false;
  try {
    const parsed = new URL(url);
    if (parsed.port !== '8787') return false;
    const isLegacyPath = parsed.pathname === '' || parsed.pathname === '/';
    const isSameOrLocalHost =
      parsed.hostname === window.location.hostname ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1';
    return isLegacyPath && isSameOrLocalHost;
  } catch {
    return false;
  }
}

function getInitialSignalingUrl(): string {
  try {
    const saved = localStorage.getItem(SIGNALING_URL_STORAGE_KEY);
    if (saved && /^wss?:\/\/\S+$/i.test(saved.trim())) {
      const trimmed = saved.trim();
      if (isStaleLegacyPort8787Url(trimmed)) {
        localStorage.removeItem(SIGNALING_URL_STORAGE_KEY);
        return getDefaultSignalingUrl();
      }
      return trimmed;
    }
  } catch {
    // localStorage unavailable
  }
  return getDefaultSignalingUrl();
}

function getDefaultDeviceName(browserName: string): string {
  const platform =
    typeof navigator !== 'undefined'
      ? /Mac/i.test(navigator.platform)
        ? 'Mac'
        : /Win/i.test(navigator.platform)
          ? 'Windows'
          : /Linux/i.test(navigator.platform)
            ? 'Linux'
            : /iPhone|iPad/i.test(navigator.userAgent)
              ? 'iOS'
              : /Android/i.test(navigator.userAgent)
                ? 'Android'
                : 'Device'
      : 'Device';
  const suffix = Math.floor(100 + Math.random() * 900);
  return `${platform} (${browserName}) #${suffix}`;
}

function getInitialDeviceName(browserName: string): string {
  try {
    const saved = localStorage.getItem(DEVICE_NAME_STORAGE_KEY);
    if (saved && saved.trim().length > 0) {
      return saved.trim();
    }
  } catch {
    // localStorage unavailable
  }
  const generated = getDefaultDeviceName(browserName);
  try {
    localStorage.setItem(DEVICE_NAME_STORAGE_KEY, generated);
  } catch {
    // ignore
  }
  return generated;
}

interface RoomIdentity {
  roomId: string;
  roomSecret: string;
  isHost: boolean;
}

/**
 * Pure initializer (no window.history side-effects) so React 18 StrictMode
 * double-invocation never flips a newly created room's `isHost` to `false`.
 */
function getInitialRoomIdentity(): RoomIdentity {
  const parsed = parseRoomUrl();
  if (parsed.roomId && parsed.roomSecret) {
    return {
      roomId: parsed.roomId,
      roomSecret: parsed.roomSecret,
      isHost: false,
    };
  }
  return {
    roomId: generateRoomId(),
    roomSecret: generateRoomSecret(),
    isHost: true,
  };
}

interface ManagerSnapshot {
  signalingState: SignalingState;
  signalingError: string | null;
  reconnectAttempt: number;
  peers: PeerInfo[];
  transfers: TransferBatch[];
  pendingOffers: PendingOffer[];
  clipboardHistory: ClipboardItem[];
  speedHistory: number[];
  settings: RoomSettings;
  hasActiveTransfers: boolean;
}

export interface UseWarpMeshReturn {
  roomUrl: string;
  roomId: string;
  isHost: boolean;
  deviceName: string;
  setDeviceName: (name: string) => void;
  signalingUrl: string;
  setSignalingUrl: (url: string) => void;
  resetSignalingUrlToDefault: () => void;
  signalingState: SignalingState;
  signalingError: string | null;
  reconnectAttempt: number;
  retrySignaling: () => void;
  peers: PeerInfo[];
  transfers: TransferBatch[];
  pendingOffers: PendingOffer[];
  clipboardHistory: ClipboardItem[];
  speedHistory: number[];
  settings: RoomSettings;
  capabilities: BrowserCapabilities;
  hasActiveTransfers: boolean;
  toasts: ToastMessage[];
  dismissToast: (id: string) => void;
  createNewRoom: () => void;
  updateSettings: (partial: Partial<RoomSettings>) => Promise<void>;
  togglePeerTarget: (peerId: string) => void;
  selectAllPeers: (selected: boolean) => void;
  approvePeer: (peerId: string) => void;
  rejectOrKickPeer: (peerId: string) => void;
  forceIceRestart: (peerId: string) => Promise<void>;
  sendFiles: (entries: LocalFileEntry[], targetPeerIds?: string[]) => Promise<void>;
  acceptOffer: (batchId: string, mode?: SaveMode) => Promise<void>;
  rejectOffer: (batchId: string) => void;
  pauseTransfer: (batchId: string, fileId?: number) => void;
  resumeTransfer: (batchId: string, fileId?: number) => void;
  cancelTransfer: (batchId: string, fileId?: number) => void;
  clearCompletedTransfers: () => void;
  sendClipboardText: (text: string) => void;
  clearClipboardHistory: () => void;
  createManualOffer: () => Promise<{ peerId: string; code: string }>;
  acceptManualOffer: (code: string) => Promise<{ peerId: string; answerCode: string }>;
  completeManualOffer: (peerId: string, answerCode: string) => Promise<void>;
}

export function useWarpMesh(): UseWarpMeshReturn {
  const capabilities = useMemo<BrowserCapabilities>(
    () => detectBrowserCapabilities(),
    [],
  );

  const initialSettings = useMemo<RoomSettings>(() => loadPersistedSettings(), []);

  const [room, setRoom] = useState<RoomIdentity>(() => getInitialRoomIdentity());
  const [deviceName, setDeviceNameState] = useState<string>(() =>
    getInitialDeviceName(capabilities.browserName),
  );
  const [signalingUrl, setSignalingUrlState] = useState<string>(() =>
    getInitialSignalingUrl(),
  );
  const [snapshot, setSnapshot] = useState<ManagerSnapshot>(() => ({
    signalingState: 'connecting',
    signalingError: null,
    reconnectAttempt: 0,
    peers: [],
    transfers: [],
    pendingOffers: [],
    clipboardHistory: [],
    speedHistory: [],
    settings: initialSettings,
    hasActiveTransfers: false,
  }));
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const managerRef = useRef<PeerManager | null>(null);
  const settingsRef = useRef<RoomSettings>(initialSettings);
  const signalingUrlRef = useRef<string>(signalingUrl);
  signalingUrlRef.current = signalingUrl;
  const toastTimersRef = useRef<Map<string, number>>(new Map());

  // Sync room URL cleanly outside render/state initializers (StrictMode-safe)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const targetUrl = buildRoomUrl(room.roomId, room.roomSecret);
      if (window.location.href !== targetUrl) {
        window.history.replaceState(null, '', targetUrl);
      }
    } catch {
      // ignore history errors in restricted frames
    }
  }, [room.roomId, room.roomSecret]);

  const dismissToast = useCallback((id: string) => {
    const timer = toastTimersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const pushToast = useCallback(
    (toast: Omit<ToastMessage, 'id' | 'timestamp'>) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const entry: ToastMessage = {
        ...toast,
        id,
        timestamp: Date.now(),
      };
      setToasts((prev) => {
        if (prev.length >= 5) {
          const evicted = prev.slice(0, prev.length - 4);
          for (const old of evicted) {
            const oldTimer = toastTimersRef.current.get(old.id);
            if (oldTimer !== undefined) {
              window.clearTimeout(oldTimer);
              toastTimersRef.current.delete(old.id);
            }
          }
          return [...prev.slice(-4), entry];
        }
        return [...prev, entry];
      });
      const timer = window.setTimeout(() => {
        toastTimersRef.current.delete(id);
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, TOAST_AUTO_DISMISS_MS);
      toastTimersRef.current.set(id, timer);
    },
    [],
  );

  useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      if (timers.size > 0) {
        const clearedIds = new Set(timers.keys());
        timers.forEach((timer) => window.clearTimeout(timer));
        timers.clear();
        setToasts((prev) => prev.filter((t) => !clearedIds.has(t.id)));
      }
    };
  }, []);

  const setDeviceName = useCallback((name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    setDeviceNameState(trimmed);
    try {
      localStorage.setItem(DEVICE_NAME_STORAGE_KEY, trimmed);
    } catch {
      // ignore storage errors
    }
  }, []);

  const setSignalingUrl = useCallback((url: string) => {
    const trimmed = url.trim();
    if (trimmed.length > 0 && !/^wss?:\/\/\S+$/i.test(trimmed)) {
      return;
    }
    const resolved = trimmed.length > 0 ? trimmed : getDefaultSignalingUrl();
    try {
      if (trimmed.length > 0) {
        localStorage.setItem(SIGNALING_URL_STORAGE_KEY, resolved);
      } else {
        localStorage.removeItem(SIGNALING_URL_STORAGE_KEY);
      }
    } catch {
      // ignore storage errors
    }
    if (signalingUrlRef.current === resolved) {
      managerRef.current?.retrySignaling();
    } else {
      setSignalingUrlState(resolved);
    }
  }, []);

  const resetSignalingUrlToDefault = useCallback(() => {
    try {
      localStorage.removeItem(SIGNALING_URL_STORAGE_KEY);
    } catch {
      // ignore storage errors
    }
    const defaultUrl = getDefaultSignalingUrl();
    if (signalingUrlRef.current === defaultUrl) {
      managerRef.current?.retrySignaling();
    } else {
      setSignalingUrlState(defaultUrl);
    }
  }, []);

  const retrySignaling = useCallback(() => {
    managerRef.current?.retrySignaling();
  }, []);

  // Connect & manage PeerManager lifecycle
  useEffect(() => {
    let active = true;

    const manager = new PeerManager({
      roomId: room.roomId,
      roomSecret: room.roomSecret,
      isHost: room.isHost,
      deviceName,
      signalingUrl,
      settings: settingsRef.current,
      onStateChange: () => {
        if (!active) return;
        const nextSettings = manager.getSettings();
        settingsRef.current = nextSettings;
        setSnapshot({
          signalingState: manager.getSignalingState(),
          signalingError: manager.getSignalingError(),
          reconnectAttempt: manager.getReconnectAttempt(),
          peers: manager.getPeers(),
          transfers: manager.getTransfers(),
          pendingOffers: manager.getPendingOffers(),
          clipboardHistory: manager.getClipboardHistory(),
          speedHistory: manager.getAggregateSpeedHistory(),
          settings: nextSettings,
          hasActiveTransfers: manager.hasActiveTransfers(),
        });
      },
      onToast: (toast) => {
        if (!active) return;
        pushToast(toast);
      },
      onOfferReceived: () => {
        if (!active) return;
        if (settingsRef.current.soundAlerts) {
          playOfferChime();
        }
      },
      onTransferComplete: () => {
        if (!active) return;
        if (settingsRef.current.soundAlerts) {
          playCompleteChime();
        }
      },
      onPeerAuthenticated: () => {
        if (!active) return;
        if (settingsRef.current.soundAlerts) {
          playPeerJoinChime();
        }
      },
    });

    managerRef.current = manager;
    setSnapshot({
      signalingState: manager.getSignalingState(),
      signalingError: manager.getSignalingError(),
      reconnectAttempt: manager.getReconnectAttempt(),
      peers: manager.getPeers(),
      transfers: manager.getTransfers(),
      pendingOffers: manager.getPendingOffers(),
      clipboardHistory: manager.getClipboardHistory(),
      speedHistory: manager.getAggregateSpeedHistory(),
      settings: manager.getSettings(),
      hasActiveTransfers: manager.hasActiveTransfers(),
    });
    manager.connect();

    return () => {
      active = false;
      if (managerRef.current === manager) {
        managerRef.current = null;
      }
      void manager.destroy();
    };
  }, [room.roomId, room.roomSecret, room.isHost, deviceName, signalingUrl, pushToast]);

  const roomUrl = useMemo(
    () => buildRoomUrl(room.roomId, room.roomSecret),
    [room.roomId, room.roomSecret],
  );

  const createNewRoom = useCallback(() => {
    const newRoomId = generateRoomId();
    const newSecret = generateRoomSecret();
    setRoom({
      roomId: newRoomId,
      roomSecret: newSecret,
      isHost: true,
    });
    pushToast({
      type: 'info',
      title: 'Created new encrypted room',
      description: `Room ${newRoomId} is ready for peers.`,
    });
  }, [pushToast]);

  const updateSettings = useCallback(async (partial: Partial<RoomSettings>) => {
    const sanitizedPartial: Partial<RoomSettings> =
      partial.extraEncryption && !isWebCryptoAvailable()
        ? { ...partial, extraEncryption: false }
        : partial;

    const merged: RoomSettings = {
      ...settingsRef.current,
      ...sanitizedPartial,
      customIceServers: sanitizedPartial.customIceServers
        ? sanitizedPartial.customIceServers.map((s) => ({ ...s }))
        : settingsRef.current.customIceServers.map((s) => ({ ...s })),
    };
    settingsRef.current = merged;
    savePersistedSettings(merged);
    setSnapshot((prev) => ({
      ...prev,
      settings: merged,
    }));
    if (managerRef.current) {
      await managerRef.current.updateSettings(partial);
    }
  }, []);

  const togglePeerTarget = useCallback((peerId: string) => {
    managerRef.current?.togglePeerTarget(peerId);
  }, []);

  const selectAllPeers = useCallback((selected: boolean) => {
    managerRef.current?.selectAllPeers(selected);
  }, []);

  const approvePeer = useCallback((peerId: string) => {
    managerRef.current?.approvePeer(peerId);
  }, []);

  const rejectOrKickPeer = useCallback((peerId: string) => {
    managerRef.current?.rejectOrKickPeer(peerId);
  }, []);

  const forceIceRestart = useCallback(async (peerId: string) => {
    if (!managerRef.current) return;
    await managerRef.current.forceIceRestart(peerId);
  }, []);

  const sendFiles = useCallback(
    async (entries: LocalFileEntry[], targetPeerIds?: string[]) => {
      if (!managerRef.current || entries.length === 0) return;
      await managerRef.current.sendFiles(entries, targetPeerIds);
    },
    [],
  );

  const acceptOffer = useCallback(async (batchId: string, mode?: SaveMode) => {
    if (!managerRef.current) return;
    await managerRef.current.acceptOffer(batchId, mode);
  }, []);

  const rejectOffer = useCallback((batchId: string) => {
    managerRef.current?.rejectOffer(batchId);
  }, []);

  const pauseTransfer = useCallback((batchId: string, fileId?: number) => {
    managerRef.current?.pauseTransfer(batchId, fileId);
  }, []);

  const resumeTransfer = useCallback((batchId: string, fileId?: number) => {
    managerRef.current?.resumeTransfer(batchId, fileId);
  }, []);

  const cancelTransfer = useCallback((batchId: string, fileId?: number) => {
    managerRef.current?.cancelTransfer(batchId, fileId);
  }, []);

  const clearCompletedTransfers = useCallback(() => {
    managerRef.current?.clearCompletedTransfers();
  }, []);

  const sendClipboardText = useCallback((text: string) => {
    const trimmed = text.trim();
    if (!trimmed || !managerRef.current) return;
    managerRef.current.sendClipboardText(trimmed);
  }, []);

  const clearClipboardHistory = useCallback(() => {
    managerRef.current?.clearClipboardHistory();
  }, []);

  const createManualOffer = useCallback(async (): Promise<{ peerId: string; code: string }> => {
    if (!managerRef.current) {
      throw new Error('WarpMesh is still initializing. Please try again.');
    }
    return managerRef.current.createManualOffer();
  }, []);

  const acceptManualOffer = useCallback(
    async (code: string): Promise<{ peerId: string; answerCode: string }> => {
      if (!managerRef.current) {
        throw new Error('WarpMesh is still initializing. Please try again.');
      }
      return managerRef.current.acceptManualOffer(code);
    },
    [],
  );

  const completeManualOffer = useCallback(
    async (peerId: string, answerCode: string): Promise<void> => {
      if (!managerRef.current) {
        throw new Error('WarpMesh is still initializing. Please try again.');
      }
      await managerRef.current.completeManualOffer(peerId, answerCode);
    },
    [],
  );

  return {
    roomUrl,
    roomId: room.roomId,
    isHost: room.isHost,
    deviceName,
    setDeviceName,
    signalingUrl,
    setSignalingUrl,
    resetSignalingUrlToDefault,
    signalingState: snapshot.signalingState,
    signalingError: snapshot.signalingError,
    reconnectAttempt: snapshot.reconnectAttempt,
    retrySignaling,
    peers: snapshot.peers,
    transfers: snapshot.transfers,
    pendingOffers: snapshot.pendingOffers,
    clipboardHistory: snapshot.clipboardHistory,
    speedHistory: snapshot.speedHistory,
    settings: snapshot.settings,
    capabilities,
    hasActiveTransfers: snapshot.hasActiveTransfers,
    toasts,
    dismissToast,
    createNewRoom,
    updateSettings,
    togglePeerTarget,
    selectAllPeers,
    approvePeer,
    rejectOrKickPeer,
    forceIceRestart,
    sendFiles,
    acceptOffer,
    rejectOffer,
    pauseTransfer,
    resumeTransfer,
    cancelTransfer,
    clearCompletedTransfers,
    sendClipboardText,
    clearClipboardHistory,
    createManualOffer,
    acceptManualOffer,
    completeManualOffer,
  };
}
