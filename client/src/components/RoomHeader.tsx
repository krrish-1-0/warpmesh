import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Gauge,
  Globe,
  Link2,
  Lock,
  Plus,
  QrCode,
  RotateCcw,
  Settings,
  Shield,
  Sun,
  User,
  X,
  Zap,
} from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { isWebCryptoAvailable } from '../core/CryptoAuth';
import { getDefaultSignalingUrl, type SignalingState } from '../hooks/useWarpMesh';
import type { ChannelCount, CustomIceServer, RoomSettings } from '../types';

export interface RoomHeaderProps {
  roomId: string;
  roomUrl: string;
  isHost: boolean;
  signalingState: SignalingState;
  settings: RoomSettings;
  deviceName: string;
  signalingUrl: string;
  wakeLockActive: boolean;
  onUpdateSettings: (partial: Partial<RoomSettings>) => Promise<void>;
  onChangeDeviceName: (name: string) => void;
  onChangeSignalingUrl: (url: string) => void;
  onResetSignalingUrlToDefault: () => void;
  onCreateNewRoom: () => void;
  onOpenDiagnostics: () => void;
  onOpenManualPair: () => void;
}

const CHANNEL_OPTIONS: ChannelCount[] = [1, 4, 8];

const UPLOAD_LIMIT_OPTIONS: Array<{ label: string; bytesPerSec: number }> = [
  { label: 'Unlimited', bytesPerSec: 0 },
  { label: '10 MB/s', bytesPerSec: 10 * 1024 * 1024 },
  { label: '25 MB/s', bytesPerSec: 25 * 1024 * 1024 },
  { label: '50 MB/s', bytesPerSec: 50 * 1024 * 1024 },
  { label: '100 MB/s', bytesPerSec: 100 * 1024 * 1024 },
];

const ICE_URL_REGEX =
  /^(stuns?|turns?):(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(?::\d{1,5})?(?:\?transport=(?:udp|tcp))?$/i;
const SIGNALING_URL_REGEX = /^wss?:\/\/\S+$/i;

export const RoomHeader: React.FC<RoomHeaderProps> = ({
  roomId,
  roomUrl,
  isHost,
  signalingState,
  settings,
  deviceName,
  signalingUrl,
  wakeLockActive,
  onUpdateSettings,
  onChangeDeviceName,
  onChangeSignalingUrl,
  onResetSignalingUrlToDefault,
  onCreateNewRoom,
  onOpenDiagnostics,
  onOpenManualPair,
}) => {
  const [copied, setCopied] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [iceSectionOpen, setIceSectionOpen] = useState(false);

  const [pinDraft, setPinDraft] = useState(settings.pin);
  const [deviceDraft, setDeviceDraft] = useState(deviceName);
  const [signalingDraft, setSignalingDraft] = useState(signalingUrl);
  const [signalingError, setSignalingError] = useState<string | null>(null);

  const [iceUrlDraft, setIceUrlDraft] = useState('');
  const [iceUserDraft, setIceUserDraft] = useState('');
  const [iceCredDraft, setIceCredDraft] = useState('');
  const [iceUrlError, setIceUrlError] = useState<string | null>(null);

  const settingsRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setPinDraft(settings.pin);
  }, [settings.pin]);

  useEffect(() => {
    setDeviceDraft(deviceName);
  }, [deviceName]);

  useEffect(() => {
    setSignalingDraft(signalingUrl);
    setSignalingError(null);
  }, [signalingUrl]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!settingsOpen) return;
    const handleOutside = (e: MouseEvent): void => {
      if (
        settingsRef.current &&
        !settingsRef.current.contains(e.target as Node)
      ) {
        setSettingsOpen(false);
      }
    };
    const handleEsc = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setSettingsOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEsc);
    };
  }, [settingsOpen]);

  useEffect(() => {
    if (!qrOpen) return;
    const handleEsc = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setQrOpen(false);
    };
    document.addEventListener('keydown', handleEsc);
    return () => document.removeEventListener('keydown', handleEsc);
  }, [qrOpen]);

  const scheduleCopyReset = (): void => {
    setCopied(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopied(false);
    }, 2000);
  };

  const handleCopyRoomLink = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(roomUrl);
      scheduleCopyReset();
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = roomUrl;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
      scheduleCopyReset();
    }
  };

  const handleAddIceServer = (): void => {
    const trimmedUrl = iceUrlDraft.trim();
    if (!trimmedUrl) return;
    if (!ICE_URL_REGEX.test(trimmedUrl)) {
      setIceUrlError(
        'Enter a valid stun:, stuns:, turn:, or turns: URL (e.g. turn:turn.example.com:3478).',
      );
      return;
    }
    const nextServer: CustomIceServer = {
      urls: trimmedUrl,
      ...(iceUserDraft.trim() ? { username: iceUserDraft.trim() } : {}),
      ...(iceCredDraft.trim() ? { credential: iceCredDraft.trim() } : {}),
    };
    const nextList = [...settings.customIceServers, nextServer];
    void onUpdateSettings({ customIceServers: nextList });
    setIceUrlDraft('');
    setIceUserDraft('');
    setIceCredDraft('');
    setIceUrlError(null);
  };

  const handleSaveSignalingUrl = (): void => {
    const trimmed = signalingDraft.trim();
    if (trimmed.length > 0 && !SIGNALING_URL_REGEX.test(trimmed)) {
      setSignalingError(
        'Signaling URL must start with ws:// or wss:// (or leave blank for default).',
      );
      return;
    }
    setSignalingError(null);
    onChangeSignalingUrl(trimmed);
  };

  const handleRemoveIceServer = (index: number): void => {
    const nextList = settings.customIceServers.filter((_, i) => i !== index);
    void onUpdateSettings({ customIceServers: nextList });
  };

  const statusMeta =
    signalingState === 'connected'
      ? {
          dot: 'bg-emerald-400 wm-live-dot text-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.75)]',
          pill: 'border-emerald-500/25 bg-emerald-500/10 text-emerald-300',
          label: 'Online',
        }
      : signalingState === 'reconnecting' || signalingState === 'connecting'
        ? {
            dot: 'bg-amber-400 animate-pulse',
            pill: 'border-amber-500/30 bg-amber-500/10 text-amber-300',
            label:
              signalingState === 'connecting' ? 'Connecting' : 'Reconnecting',
          }
        : {
            dot: 'bg-rose-500',
            pill: 'border-rose-500/30 bg-rose-500/10 text-rose-300',
            label: 'Offline',
          };

  return (
    <header className="sticky top-0 z-30 border-b border-slate-800/80 bg-[#090b10]/85 backdrop-blur-xl">
      <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-2.5 px-4 py-2.5 sm:px-6">
        {/* Brand + Status Pill + Compact Room ID */}
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-cyan-500/30 bg-cyan-500/10 text-cyan-400 shadow-[0_0_16px_rgba(34,211,238,0.16)]">
              <Zap className="h-4 w-4" aria-hidden="true" />
            </div>
            <span className="text-sm font-bold tracking-tight text-slate-100 sm:text-base">
              WarpMesh
            </span>
          </div>

          {/* Concise Status Pill */}
          <div
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${statusMeta.pill}`}
            title={`Signaling status: ${statusMeta.label}`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${statusMeta.dot}`} />
            <span>{statusMeta.label}</span>
          </div>

          <div className="hidden h-5 w-px bg-slate-800 sm:block" />

          {/* Compact Room ID Pill */}
          <div className="flex items-center gap-1.5 rounded-lg border border-slate-800/90 bg-slate-900/80 px-2.5 py-1">
            <span className="text-[10px] font-medium uppercase tracking-wider text-slate-500">
              Room
            </span>
            <span className="mono-metric text-xs font-semibold text-slate-100">
              {roomId}
            </span>
            <span
              className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
                isHost
                  ? 'border border-indigo-500/30 bg-indigo-500/15 text-indigo-300'
                  : 'border border-slate-700 bg-slate-800 text-slate-300'
              }`}
            >
              {isHost ? 'Host' : 'Peer'}
            </span>
            {settings.pin && (
              <span
                className="inline-flex items-center gap-0.5 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-300"
                title="Room protected with PBKDF2 PIN"
              >
                <Lock className="h-2.5 w-2.5" aria-hidden="true" />
                <span>PIN</span>
              </span>
            )}
            {settings.maxUploadBytesPerSec > 0 && (
              <span
                className="mono-metric rounded border border-cyan-500/30 bg-cyan-500/10 px-1.5 py-0.5 text-[10px] font-medium text-cyan-300"
                title="Upload speed throttle active"
              >
                ≤{Math.round(settings.maxUploadBytesPerSec / (1024 * 1024))} MB/s
              </span>
            )}
          </div>

          {/* Wake Lock Pill */}
          {wakeLockActive && (
            <div
              className="hidden items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-300 xl:inline-flex"
              title="Screen Wake Lock is active to prevent sleep during active transfers"
            >
              <Sun className="h-3 w-3" aria-hidden="true" />
              <span>Awake</span>
            </div>
          )}
        </div>

        {/* Action Controls */}
        <div className="flex items-center gap-1.5 sm:gap-2">
          {/* Primary Copy Link CTA */}
          <button
            type="button"
            onClick={() => void handleCopyRoomLink()}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold active:scale-[0.97] ${
              copied
                ? 'border-emerald-500/50 bg-emerald-500/20 text-emerald-200'
                : 'border-cyan-400/40 bg-cyan-400/15 text-cyan-100 hover:bg-cyan-400/25'
            }`}
          >
            {copied ? (
              <>
                <Check className="wm-badge-pop h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
                <span>Copied</span>
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5 text-cyan-300" aria-hidden="true" />
                <span>Copy Link</span>
              </>
            )}
          </button>

          {/* QR Button */}
          <button
            type="button"
            onClick={() => {
              setSettingsOpen(false);
              setQrOpen(true);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900/90 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:border-slate-700 hover:bg-slate-800"
            title="Show Room QR Code"
            aria-label="Show Room QR Code"
          >
            <QrCode className="h-3.5 w-3.5 text-slate-300" aria-hidden="true" />
            <span className="hidden sm:inline">QR</span>
          </button>

          {/* Direct Pair (No Server) Button */}
          <button
            type="button"
            onClick={() => {
              setSettingsOpen(false);
              onOpenManualPair();
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1.5 text-xs font-medium text-emerald-200 hover:border-emerald-400/50 hover:bg-emerald-500/20"
            title="Direct Pair (Zero-Server WebRTC Offer/Answer)"
            aria-label="Direct Pair without signaling server"
          >
            <Link2 className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
            <span className="hidden md:inline">Direct Pair</span>
          </button>

          {/* New Room Icon Button */}
          <button
            type="button"
            onClick={onCreateNewRoom}
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-slate-800 bg-slate-900/90 text-slate-300 hover:border-slate-700 hover:bg-slate-800 hover:text-slate-100"
            title="Create New Encrypted Room"
            aria-label="Create New Encrypted Room"
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
          </button>

          {/* Diagnostics Icon Button */}
          <button
            type="button"
            onClick={() => {
              setSettingsOpen(false);
              onOpenDiagnostics();
            }}
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-slate-800 bg-slate-900/90 text-cyan-400 hover:border-cyan-500/45 hover:bg-slate-800 hover:text-cyan-300"
            title="Live WebRTC Connection Diagnostics"
            aria-label="Open Connection Diagnostics"
          >
            <Activity className="h-4 w-4" aria-hidden="true" />
          </button>

          {/* Settings Icon Button + Popover */}
          <div className="relative" ref={settingsRef}>
            <button
              type="button"
              onClick={() => setSettingsOpen((prev) => !prev)}
              className={`inline-flex h-8 w-8 items-center justify-center rounded-lg border ${
                settingsOpen
                  ? 'border-cyan-500/50 bg-slate-800 text-cyan-300'
                  : 'border-slate-800 bg-slate-900/90 text-slate-300 hover:border-slate-700 hover:bg-slate-800 hover:text-slate-100'
              }`}
              aria-expanded={settingsOpen}
              aria-label="Room & Transport Settings"
              title="Settings"
            >
              <Settings className="h-4 w-4" aria-hidden="true" />
            </button>

            {settingsOpen && (
              <div className="wm-popover-enter fixed inset-x-3 top-14 z-40 max-h-[calc(100vh-4.5rem)] w-auto overflow-y-auto rounded-2xl border border-slate-700/80 bg-[#0f131b] p-4 shadow-2xl shadow-black/80 sm:absolute sm:inset-x-auto sm:right-0 sm:top-auto sm:mt-2 sm:max-h-[84vh] sm:w-[380px] sm:max-w-[calc(100vw-2rem)]">
                <div className="mb-3.5 flex items-center justify-between border-b border-slate-800/90 pb-2.5">
                  <div>
                    <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-100">
                      Settings
                    </h2>
                    <p className="text-[11px] text-slate-400">
                      Identity, transfer tuning, security & ICE servers
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSettingsOpen(false)}
                    className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
                    aria-label="Close settings"
                  >
                    <X className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>

                <div className="space-y-4 text-xs">
                  {/* Section 1: Identity & Server */}
                  <div className="space-y-2.5 rounded-xl border border-slate-800/80 bg-slate-950/60 p-3">
                    <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                      <User className="h-3.5 w-3.5 text-cyan-400" aria-hidden="true" />
                      <span>Identity & Server</span>
                    </div>

                    <div>
                      <label
                        htmlFor="warpmesh-device-input"
                        className="mb-1 block font-medium text-slate-200"
                      >
                        Device Name
                      </label>
                      <div className="flex gap-1.5">
                        <input
                          id="warpmesh-device-input"
                          type="text"
                          value={deviceDraft}
                          onChange={(e) => setDeviceDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && deviceDraft.trim()) {
                              onChangeDeviceName(deviceDraft);
                            }
                          }}
                          className="w-full rounded-lg border border-slate-800 bg-slate-900/90 px-2.5 py-1.5 text-xs text-slate-100 focus:border-cyan-500/70 focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => onChangeDeviceName(deviceDraft)}
                          className="shrink-0 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 font-medium text-slate-200 hover:bg-slate-700"
                        >
                          Save
                        </button>
                      </div>
                    </div>

                    <div>
                      <div className="mb-1 flex items-center justify-between gap-2">
                        <label
                          htmlFor="warpmesh-signaling-input"
                          className="font-medium text-slate-200"
                        >
                          Signaling URL
                        </label>
                        <button
                          type="button"
                          onClick={() => {
                            setSignalingError(null);
                            setSignalingDraft(getDefaultSignalingUrl());
                            onResetSignalingUrlToDefault();
                          }}
                          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium text-cyan-300 hover:bg-cyan-500/15"
                          title="Reset to default /ws signaling proxy"
                        >
                          <RotateCcw className="h-2.5 w-2.5" aria-hidden="true" />
                          <span>Reset to Default</span>
                        </button>
                      </div>
                      <div className="flex gap-1.5">
                        <input
                          id="warpmesh-signaling-input"
                          type="text"
                          value={signalingDraft}
                          onChange={(e) => {
                            setSignalingDraft(e.target.value);
                            if (signalingError) setSignalingError(null);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              handleSaveSignalingUrl();
                            }
                          }}
                          placeholder="ws://localhost:5173/ws or wss://..."
                          className={`w-full rounded-lg border bg-slate-900/90 px-2.5 py-1.5 font-mono text-[11px] text-slate-100 placeholder:text-slate-500 focus:outline-none ${
                            signalingError
                              ? 'border-rose-500/70 focus:border-rose-400'
                              : 'border-slate-800 focus:border-cyan-500/70'
                          }`}
                        />
                        <button
                          type="button"
                          onClick={handleSaveSignalingUrl}
                          className="shrink-0 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 font-medium text-slate-200 hover:bg-slate-700"
                        >
                          Save
                        </button>
                      </div>
                      {signalingError && (
                        <p className="mt-1 text-[10px] text-rose-300">
                          {signalingError}
                        </p>
                      )}
                      <p className="mt-1 text-[10px] text-slate-500">
                        Used only for WebRTC SDP handshake — files never touch this server.
                      </p>
                    </div>
                  </div>

                  {/* Section 2: Transfer Performance */}
                  <div className="space-y-3 rounded-xl border border-slate-800/80 bg-slate-950/60 p-3">
                    <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                      <Gauge className="h-3.5 w-3.5 text-cyan-400" aria-hidden="true" />
                      <span>Transfer Performance</span>
                    </div>

                    <div>
                      <div className="mb-1.5 flex items-center justify-between">
                        <span className="font-medium text-slate-200">
                          Parallel Channels
                        </span>
                        <span className="mono-metric text-[11px] text-cyan-300">
                          {settings.channelCount}x SCTP
                        </span>
                      </div>
                      <div className="grid grid-cols-3 gap-1.5">
                        {CHANNEL_OPTIONS.map((count) => (
                          <button
                            key={count}
                            type="button"
                            onClick={() =>
                              void onUpdateSettings({ channelCount: count })
                            }
                            className={`rounded-lg border py-1.5 font-mono text-xs font-semibold ${
                              settings.channelCount === count
                                ? 'border-cyan-500/60 bg-cyan-500/20 text-cyan-200'
                                : 'border-slate-800 bg-slate-900/80 text-slate-400 hover:border-slate-700 hover:text-slate-200'
                            }`}
                          >
                            {count} {count === 1 ? 'Ch' : 'Chs'}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div>
                      <div className="mb-1 flex items-center justify-between">
                        <label
                          htmlFor="warpmesh-upload-limit"
                          className="font-medium text-slate-200"
                        >
                          Upload Speed Limit
                        </label>
                        <span className="mono-metric text-[11px] text-cyan-300">
                          {settings.maxUploadBytesPerSec > 0
                            ? `${Math.round(settings.maxUploadBytesPerSec / (1024 * 1024))} MB/s`
                            : 'Unlimited'}
                        </span>
                      </div>
                      <select
                        id="warpmesh-upload-limit"
                        value={settings.maxUploadBytesPerSec}
                        onChange={(e) =>
                          void onUpdateSettings({
                            maxUploadBytesPerSec: Number(e.target.value),
                          })
                        }
                        className="w-full rounded-lg border border-slate-800 bg-slate-900/90 px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:border-cyan-500/70 focus:outline-none"
                      >
                        {UPLOAD_LIMIT_OPTIONS.map((opt) => (
                          <option key={opt.label} value={opt.bytesPerSec}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <label className="flex cursor-pointer items-center justify-between gap-3 border-t border-slate-800/80 pt-2.5">
                      <div>
                        <div className="font-medium text-slate-200">
                          Swarm Boost
                        </div>
                        <div className="text-[11px] text-slate-400">
                          Share 4 MB pieces across 3+ peers in a mesh
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        checked={settings.swarmEnabled}
                        onChange={(e) =>
                          void onUpdateSettings({
                            swarmEnabled: e.target.checked,
                          })
                        }
                        className="h-4 w-4 accent-cyan-500"
                      />
                    </label>
                  </div>

                  {/* Section 3: Security & Alerts */}
                  <div className="space-y-2.5 rounded-xl border border-slate-800/80 bg-slate-950/60 p-3">
                    <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                      <Shield className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                      <span>Security & Alerts</span>
                    </div>

                    <div>
                      <label
                        htmlFor="warpmesh-pin-input"
                        className="mb-1 block font-medium text-slate-200"
                      >
                        Room PIN (PBKDF2-SHA256)
                      </label>
                      <div className="flex gap-1.5">
                        <input
                          id="warpmesh-pin-input"
                          type="password"
                          value={pinDraft}
                          onChange={(e) => setPinDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              void onUpdateSettings({ pin: pinDraft.trim() });
                            }
                          }}
                          placeholder="Optional shared PIN"
                          className="w-full rounded-lg border border-slate-800 bg-slate-900/90 px-2.5 py-1.5 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-500/70 focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            void onUpdateSettings({ pin: pinDraft.trim() })
                          }
                          className="shrink-0 rounded-lg border border-cyan-500/40 bg-cyan-500/15 px-2.5 py-1.5 font-medium text-cyan-200 hover:bg-cyan-500/25"
                        >
                          Apply
                        </button>
                      </div>
                    </div>

                    <div className="space-y-2 border-t border-slate-800/80 pt-2.5">
                      <label className="flex cursor-pointer items-center justify-between gap-3">
                        <div>
                          <div className="font-medium text-slate-200">
                            Host Approval Gate
                          </div>
                          <div className="text-[11px] text-slate-400">
                            Approve each device manually before admitting
                          </div>
                        </div>
                        <input
                          type="checkbox"
                          checked={settings.requireApproval}
                          onChange={(e) =>
                            void onUpdateSettings({
                              requireApproval: e.target.checked,
                            })
                          }
                          className="h-4 w-4 accent-cyan-500"
                        />
                      </label>

                      <div className="h-px bg-slate-800/70" />

                      {(() => {
                        const webCryptoAvailable = isWebCryptoAvailable();
                        return (
                          <label
                            className={`flex items-center justify-between gap-3 ${
                              webCryptoAvailable
                                ? 'cursor-pointer'
                                : 'cursor-not-allowed opacity-65'
                            }`}
                          >
                            <div>
                              <div className="font-medium text-slate-200">
                                Extra AES-256-GCM
                              </div>
                              <div className="text-[11px] text-slate-400">
                                {webCryptoAvailable
                                  ? 'App-layer payload encryption on top of DTLS'
                                  : 'Requires HTTPS or localhost (WebRTC DTLS 1.3 remains active)'}
                              </div>
                            </div>
                            <input
                              type="checkbox"
                              disabled={!webCryptoAvailable}
                              checked={webCryptoAvailable && settings.extraEncryption}
                              onChange={(e) =>
                                void onUpdateSettings({
                                  extraEncryption: e.target.checked,
                                })
                              }
                              className="h-4 w-4 accent-cyan-500 disabled:cursor-not-allowed"
                            />
                          </label>
                        );
                      })()}

                      <div className="h-px bg-slate-800/70" />

                      <label className="flex cursor-pointer items-center justify-between gap-3">
                        <div>
                          <div className="font-medium text-slate-200">
                            Sound Alerts
                          </div>
                          <div className="text-[11px] text-slate-400">
                            Subtle chimes on peer join, offers & completion
                          </div>
                        </div>
                        <input
                          type="checkbox"
                          checked={settings.soundAlerts}
                          onChange={(e) =>
                            void onUpdateSettings({
                              soundAlerts: e.target.checked,
                            })
                          }
                          className="h-4 w-4 accent-cyan-500"
                        />
                      </label>
                    </div>
                  </div>

                  {/* Section 4: Network (Collapsible Custom STUN/TURN) */}
                  <div className="rounded-xl border border-slate-800/80 bg-slate-950/60 p-3">
                    <button
                      type="button"
                      onClick={() => setIceSectionOpen((prev) => !prev)}
                      className="flex w-full items-center justify-between gap-2 text-left"
                      aria-expanded={iceSectionOpen}
                    >
                      <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                        <Globe className="h-3.5 w-3.5 text-cyan-400" aria-hidden="true" />
                        <span>Network (Custom STUN/TURN)</span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <span className="mono-metric rounded-full border border-slate-800 bg-slate-900 px-2 py-0.5 text-[10px] text-slate-400">
                          {settings.customIceServers.length}
                        </span>
                        {iceSectionOpen ? (
                          <ChevronDown className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                        )}
                      </div>
                    </button>

                    {iceSectionOpen && (
                      <div className="mt-3 space-y-2 border-t border-slate-800/80 pt-3">
                        {settings.customIceServers.length > 0 && (
                          <div className="space-y-1.5">
                            {settings.customIceServers.map((srv, idx) => (
                              <div
                                key={`${srv.urls}-${idx}`}
                                className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-900/90 px-2.5 py-1.5"
                              >
                                <div className="min-w-0">
                                  <div className="truncate font-mono text-[11px] text-cyan-200">
                                    {srv.urls}
                                  </div>
                                  {srv.username && (
                                    <div className="truncate text-[10px] text-slate-500">
                                      user: {srv.username}
                                    </div>
                                  )}
                                </div>
                                <button
                                  type="button"
                                  onClick={() => handleRemoveIceServer(idx)}
                                  className="shrink-0 rounded p-1 text-slate-400 hover:bg-rose-500/15 hover:text-rose-300"
                                  aria-label={`Remove ${srv.urls}`}
                                >
                                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                                </button>
                              </div>
                            ))}
                          </div>
                        )}

                        <div className="space-y-1.5">
                          <input
                            type="text"
                            value={iceUrlDraft}
                            onChange={(e) => {
                              setIceUrlDraft(e.target.value);
                              if (iceUrlError) setIceUrlError(null);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                handleAddIceServer();
                              }
                            }}
                            placeholder="turn:turn.example.com:3478 or stun:..."
                            className={`w-full rounded-lg border bg-slate-900/90 px-2.5 py-1.5 font-mono text-[11px] text-slate-100 placeholder:text-slate-500 focus:outline-none ${
                              iceUrlError
                                ? 'border-rose-500/70 focus:border-rose-400'
                                : 'border-slate-800 focus:border-cyan-500/70'
                            }`}
                          />
                          {iceUrlError && (
                            <p className="text-[10px] text-rose-300">
                              {iceUrlError}
                            </p>
                          )}
                          <div className="grid grid-cols-2 gap-1.5">
                            <input
                              type="text"
                              value={iceUserDraft}
                              onChange={(e) => setIceUserDraft(e.target.value)}
                              placeholder="Username (opt)"
                              className="w-full rounded-lg border border-slate-800 bg-slate-900/90 px-2.5 py-1.5 text-[11px] text-slate-100 placeholder:text-slate-500 focus:border-cyan-500/70 focus:outline-none"
                            />
                            <input
                              type="password"
                              value={iceCredDraft}
                              onChange={(e) => setIceCredDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  handleAddIceServer();
                                }
                              }}
                              placeholder="Credential (opt)"
                              className="w-full rounded-lg border border-slate-800 bg-slate-900/90 px-2.5 py-1.5 text-[11px] text-slate-100 placeholder:text-slate-500 focus:border-cyan-500/70 focus:outline-none"
                            />
                          </div>
                          <button
                            type="button"
                            disabled={!iceUrlDraft.trim()}
                            onClick={handleAddIceServer}
                            className="w-full rounded-lg border border-cyan-500/40 bg-cyan-500/15 py-1.5 text-[11px] font-medium text-cyan-200 hover:bg-cyan-500/25 disabled:cursor-not-allowed disabled:opacity-45"
                          >
                            + Add ICE Server
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* QR Code Modal */}
      {qrOpen && (
        <div
          className="wm-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
          onClick={() => setQrOpen(false)}
          role="dialog"
          aria-modal="true"
          aria-label="Room QR Code"
        >
          <div
            className="wm-modal-enter max-h-[90vh] w-full max-w-sm overflow-y-auto rounded-2xl border border-slate-700/80 bg-[#0f131b] p-5 shadow-2xl sm:p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-4 flex items-start justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-slate-100">
                  Scan to Join WarpMesh Room
                </h2>
                <p className="mt-0.5 text-xs text-slate-400">
                  Room secret stays in the URL hash (<code className="font-mono text-cyan-300">#k=</code>) and never reaches the server.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setQrOpen(false)}
                className="shrink-0 rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
                aria-label="Close QR modal"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <div className="flex justify-center rounded-xl bg-white p-4 shadow-inner">
              <QRCodeSVG
                value={roomUrl}
                size={216}
                level="M"
                includeMargin={false}
                className="h-auto w-full max-w-[216px]"
              />
            </div>

            <div className="mt-4 break-all rounded-lg border border-slate-800 bg-slate-950 p-2.5 font-mono text-[11px] text-slate-300">
              {roomUrl}
            </div>

            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => void handleCopyRoomLink()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-500/40 bg-cyan-500/15 px-3 py-1.5 text-xs font-semibold text-cyan-200 hover:bg-cyan-500/25 active:scale-[0.97]"
              >
                {copied ? (
                  <>
                    <Check className="wm-badge-pop h-3.5 w-3.5" aria-hidden="true" />
                    <span>Copied!</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Copy Link</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => setQrOpen(false)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}
    </header>
  );
};
