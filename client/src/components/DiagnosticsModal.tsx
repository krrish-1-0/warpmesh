import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  WifiOff,
  X,
} from 'lucide-react';
import { isWebCryptoAvailable } from '../core/CryptoAuth';
import type { SignalingState } from '../hooks/useWarpMesh';
import type { ConnectionRoute, PeerInfo, RoomSettings } from '../types';

export interface DiagnosticsModalProps {
  open: boolean;
  peers: PeerInfo[];
  signalingState: SignalingState;
  signalingUrl: string;
  signalingError?: string | null;
  reconnectAttempt?: number;
  settings: RoomSettings;
  onClose: () => void;
  onForceIceRestart: (peerId: string) => Promise<void>;
  onRetrySignaling?: () => void;
  onResetSignalingUrlToDefault?: () => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const exp = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1,
  );
  const val = bytes / 1024 ** exp;
  return `${val >= 100 || exp === 0 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[exp]}`;
}

function routeBadge(route: ConnectionRoute): {
  label: string;
  className: string;
  dotClass: string;
} {
  switch (route) {
    case 'lan':
      return {
        label: 'Direct LAN',
        className: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
        dotClass: 'bg-emerald-400 text-emerald-400 wm-live-dot',
      };
    case 'p2p':
      return {
        label: 'Direct P2P',
        className: 'border-cyan-500/40 bg-cyan-500/15 text-cyan-300',
        dotClass: 'bg-cyan-400 text-cyan-400 wm-live-dot',
      };
    case 'turn':
      return {
        label: 'Relayed TURN',
        className: 'border-amber-500/40 bg-amber-500/15 text-amber-300',
        dotClass: 'bg-amber-400',
      };
    default:
      return {
        label: 'Negotiating',
        className: 'border-slate-700 bg-slate-800 text-slate-400',
        dotClass: 'bg-slate-500',
      };
  }
}

export const DiagnosticsModal: React.FC<DiagnosticsModalProps> = ({
  open,
  peers,
  signalingState,
  signalingUrl,
  signalingError,
  reconnectAttempt = 0,
  settings,
  onClose,
  onForceIceRestart,
  onRetrySignaling,
  onResetSignalingUrlToDefault,
}) => {
  const [restartingIds, setRestartingIds] = useState<Set<string>>(() => new Set());
  const restartTimersRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    const timers = restartTimersRef.current;
    return () => {
      timers.forEach((timer) => window.clearTimeout(timer));
      timers.clear();
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const handleEsc = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handleEsc);
    return () => document.removeEventListener('keydown', handleEsc);
  }, [open, onClose]);

  if (!open) return null;

  const handleRestart = async (peerId: string): Promise<void> => {
    setRestartingIds((prev) => new Set(prev).add(peerId));
    try {
      await onForceIceRestart(peerId);
    } finally {
      const existing = restartTimersRef.current.get(peerId);
      if (existing !== undefined) {
        window.clearTimeout(existing);
      }
      const timer = window.setTimeout(() => {
        restartTimersRef.current.delete(peerId);
        setRestartingIds((prev) => {
          const next = new Set(prev);
          next.delete(peerId);
          return next;
        });
      }, 1500);
      restartTimersRef.current.set(peerId, timer);
    }
  };

  const throttleLabel =
    settings.maxUploadBytesPerSec > 0
      ? `${Math.round(settings.maxUploadBytesPerSec / (1024 * 1024))} MB/s`
      : 'Unlimited';

  const isDegraded =
    signalingState === 'reconnecting' || signalingState === 'disconnected';

  return (
    <div
      className="wm-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Live WebRTC Connection Diagnostics"
    >
      <div
        className="wm-modal-enter flex max-h-[86vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-slate-700/80 bg-[#0f131b] shadow-2xl shadow-black/80"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-slate-800/90 px-5 py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <Activity className="h-4 w-4 text-cyan-400" aria-hidden="true" />
              <h2 className="text-sm font-semibold text-slate-100">
                Live WebRTC Connection Diagnostics
              </h2>
              <span className="rounded-full border border-cyan-500/35 bg-cyan-500/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-cyan-300">
                1s Telemetry
              </span>
            </div>
            <p className="mt-0.5 text-xs text-slate-400">
              Real-time ICE candidate routes, SCTP chunk negotiation, DataChannel buffers, and manual ICE restart.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="shrink-0 rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
            aria-label="Close diagnostics"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Summary Strip */}
        <div className="grid grid-cols-2 gap-3 border-b border-slate-800/90 bg-slate-950/75 px-5 py-3.5 text-xs sm:grid-cols-4">
          <div className="min-w-0">
            <div className="text-[10px] uppercase tracking-wider text-slate-500">
              Signaling
            </div>
            <div className="mt-0.5 flex items-center gap-1.5 font-mono text-xs font-semibold capitalize text-slate-200">
              <span
                className={`h-2 w-2 rounded-full ${
                  signalingState === 'connected'
                    ? 'bg-emerald-400 wm-live-dot text-emerald-400'
                    : isDegraded
                      ? 'bg-amber-400 animate-pulse'
                      : 'bg-cyan-400'
                }`}
              />
              <span>{signalingState}</span>
              {reconnectAttempt > 0 && isDegraded && (
                <span className="text-[10px] text-amber-300">
                  (#{reconnectAttempt})
                </span>
              )}
            </div>
            <div
              className="truncate font-mono text-[10px] text-slate-500"
              title={signalingUrl}
            >
              {signalingUrl}
            </div>
          </div>

          <div>
            <div className="text-[10px] uppercase tracking-wider text-slate-500">
              Upload Limit
            </div>
            <div className="mt-0.5 font-mono text-xs font-semibold text-cyan-300">
              {throttleLabel}
            </div>
            <div className="text-[10px] text-slate-500">
              {settings.channelCount}x SCTP channels
            </div>
          </div>

          <div>
            <div className="text-[10px] uppercase tracking-wider text-slate-500">
              Custom ICE Servers
            </div>
            <div className="mt-0.5 font-mono text-xs font-semibold text-slate-200">
              {settings.customIceServers.length} configured
            </div>
            <div className="text-[10px] text-slate-500">+2 default STUN</div>
          </div>

          <div>
            <div className="text-[10px] uppercase tracking-wider text-slate-500">
              Transport Cipher
            </div>
            <div className="mt-0.5 flex items-center gap-1 font-mono text-xs font-semibold text-slate-200">
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
              <span>
                {settings.extraEncryption && isWebCryptoAvailable()
                  ? 'AES-256 + DTLS'
                  : 'DTLS 1.3'}
              </span>
            </div>
            <div className="text-[10px] text-slate-500">
              Swarm: {settings.swarmEnabled ? 'Enabled' : 'Off'}
            </div>
          </div>
        </div>

        {/* Signaling Error Recovery Row inside Diagnostics */}
        {isDegraded && (signalingError || onRetrySignaling) && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/25 bg-amber-950/20 px-5 py-2.5 text-xs">
            <div className="flex min-w-0 items-center gap-2 text-amber-200">
              <WifiOff className="h-3.5 w-3.5 shrink-0 text-amber-400" aria-hidden="true" />
              <span className="truncate">
                {signalingError || 'Unable to reach signaling server.'}
              </span>
            </div>
            <div className="flex items-center gap-2">
              {onRetrySignaling && (
                <button
                  type="button"
                  onClick={onRetrySignaling}
                  className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/15 px-2.5 py-1 text-[11px] font-semibold text-amber-100 hover:bg-amber-500/25"
                >
                  <RefreshCw className="h-3 w-3" aria-hidden="true" />
                  <span>Retry</span>
                </button>
              )}
              {onResetSignalingUrlToDefault && (
                <button
                  type="button"
                  onClick={onResetSignalingUrlToDefault}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-800"
                >
                  <RotateCcw className="h-3 w-3" aria-hidden="true" />
                  <span>Default /ws</span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* Peer Telemetry List */}
        <div className="flex-1 overflow-y-auto p-5">
          {peers.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-800 bg-slate-950/60 px-6 py-10 text-center">
              <p className="text-xs font-medium text-slate-300">
                No peers connected in this room
              </p>
              <p className="mt-1 text-[11px] text-slate-500">
                Share the room link or scan the QR code on another device to inspect live WebRTC SCTP & ICE telemetry.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {peers.map((peer) => {
                const badge = routeBadge(peer.telemetry.route);
                const isRestarting = restartingIds.has(peer.peerId);
                return (
                  <div
                    key={peer.peerId}
                    className="rounded-xl border border-slate-800/90 bg-slate-950/85 p-4"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-semibold text-slate-100">
                          {peer.deviceName}
                        </span>
                        <span className="rounded-md border border-slate-800 bg-slate-900 px-1.5 py-0.5 text-[10px] text-slate-300">
                          {peer.browser}
                        </span>
                        <span
                          className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-medium ${badge.className}`}
                        >
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${badge.dotClass}`}
                            aria-hidden="true"
                          />
                          <span>{badge.label}</span>
                        </span>
                        <span className="rounded-md border border-slate-800 bg-slate-900 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                          ICE: {peer.iceConnectionState}
                        </span>
                        <span className="rounded-md border border-slate-800 bg-slate-900 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                          Auth: {peer.authState}
                        </span>
                      </div>

                      <button
                        type="button"
                        disabled={isRestarting}
                        onClick={() => void handleRestart(peer.peerId)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-2.5 py-1 text-[11px] font-semibold text-amber-200 hover:bg-amber-500/25 disabled:opacity-50"
                      >
                        <RefreshCw
                          className={`h-3 w-3 ${isRestarting ? 'animate-spin' : ''}`}
                          aria-hidden="true"
                        />
                        <span>{isRestarting ? 'Restarting ICE…' : 'Restart ICE'}</span>
                      </button>
                    </div>

                    <div className="mt-3 grid grid-cols-2 gap-2.5 text-xs sm:grid-cols-4">
                      <div className="rounded-lg border border-slate-800/70 bg-slate-900/60 p-2.5">
                        <div className="text-[10px] uppercase tracking-wider text-slate-500">
                          Candidates (Local → Remote)
                        </div>
                        <div className="mono-metric mt-1 font-semibold text-slate-200">
                          {peer.telemetry.localCandidateType || '—'} →{' '}
                          {peer.telemetry.remoteCandidateType || '—'}
                        </div>
                      </div>

                      <div className="rounded-lg border border-slate-800/70 bg-slate-900/60 p-2.5">
                        <div className="text-[10px] uppercase tracking-wider text-slate-500">
                          Round-Trip Time (RTT)
                        </div>
                        <div className="mono-metric mt-1 font-semibold text-cyan-300">
                          {Number.isFinite(peer.telemetry.rttMs) && peer.telemetry.rttMs > 0
                            ? `${Math.round(peer.telemetry.rttMs)} ms`
                            : '—'}
                        </div>
                      </div>

                      <div className="rounded-lg border border-slate-800/70 bg-slate-900/60 p-2.5">
                        <div className="text-[10px] uppercase tracking-wider text-slate-500">
                          SCTP Max / Chunk Size
                        </div>
                        <div className="mono-metric mt-1 font-semibold text-slate-200">
                          {formatBytes(peer.maxSctpMessageSize)} /{' '}
                          <span className="text-emerald-300">
                            {formatBytes(peer.telemetry.negotiatedChunkSize)}
                          </span>
                        </div>
                      </div>

                      <div className="rounded-lg border border-slate-800/70 bg-slate-900/60 p-2.5">
                        <div className="text-[10px] uppercase tracking-wider text-slate-500">
                          Channels / Buffered
                        </div>
                        <div className="mono-metric mt-1 font-semibold text-slate-200">
                          {Number.isFinite(peer.telemetry.activeChannels)
                            ? peer.telemetry.activeChannels
                            : 0}{' '}
                          open • {formatBytes(peer.telemetry.bufferedBytes)}
                        </div>
                      </div>

                      <div className="rounded-lg border border-slate-800/70 bg-slate-900/60 p-2.5">
                        <div className="text-[10px] uppercase tracking-wider text-slate-500">
                          Bytes Sent
                        </div>
                        <div className="mono-metric mt-1 font-semibold text-indigo-300">
                          {formatBytes(peer.telemetry.bytesSent)}
                        </div>
                      </div>

                      <div className="rounded-lg border border-slate-800/70 bg-slate-900/60 p-2.5">
                        <div className="text-[10px] uppercase tracking-wider text-slate-500">
                          Bytes Received
                        </div>
                        <div className="mono-metric mt-1 font-semibold text-emerald-300">
                          {formatBytes(peer.telemetry.bytesReceived)}
                        </div>
                      </div>

                      <div className="rounded-lg border border-slate-800/70 bg-slate-900/60 p-2.5">
                        <div className="text-[10px] uppercase tracking-wider text-slate-500">
                          Live TX / RX Speed
                        </div>
                        <div className="mono-metric mt-1 font-semibold text-cyan-300">
                          {formatBytes(peer.telemetry.sendSpeedBps)}/s ↑ •{' '}
                          {formatBytes(peer.telemetry.receiveSpeedBps)}/s ↓
                        </div>
                      </div>

                      <div className="rounded-lg border border-slate-800/70 bg-slate-900/60 p-2.5">
                        <div className="text-[10px] uppercase tracking-wider text-slate-500">
                          Connection State
                        </div>
                        <div className="mono-metric mt-1 font-semibold capitalize text-slate-200">
                          {peer.connectionState}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/90 bg-slate-950/60 px-5 py-3 text-[11px] text-slate-400">
          <span>
            Tip: If a peer is stuck on TURN relay over Wi-Fi, click Restart ICE to renegotiate a direct LAN path.
          </span>
          <button
            type="button"
            onClick={onClose}
            className="shrink-0 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
