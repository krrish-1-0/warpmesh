import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Clipboard,
  Copy,
  HardDrive,
  Laptop,
  Link2,
  Lock,
  RefreshCw,
  ShieldCheck,
  Trash2,
  UserCheck,
  Users,
} from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import type { ClipboardItem, ConnectionRoute, PeerInfo } from '../types';

export interface PeerPanelProps {
  peers: PeerInfo[];
  isHost: boolean;
  roomUrl: string;
  roomId: string;
  clipboardHistory: ClipboardItem[];
  onTogglePeerTarget: (peerId: string) => void;
  onSelectAllPeers: (selected: boolean) => void;
  onApprovePeer: (peerId: string) => void;
  onRejectOrKickPeer: (peerId: string) => void;
  onClearClipboard: () => void;
  onOpenManualPair: () => void;
  onRetryPeer?: (peerId: string) => void;
}

function safeNonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function formatMBps(bps: number): string {
  const mb = safeNonNegative(bps) / (1024 * 1024);
  if (mb >= 100) return `${mb.toFixed(0)} MB/s`;
  if (mb >= 10) return `${mb.toFixed(1)} MB/s`;
  return `${mb.toFixed(2)} MB/s`;
}

function formatMbps(bps: number): string {
  const megabits = (safeNonNegative(bps) * 8) / 1_000_000;
  if (megabits >= 1000) return `${(megabits / 1000).toFixed(2)} Gbps`;
  if (megabits >= 100) return `${megabits.toFixed(0)} Mbps`;
  return `${megabits.toFixed(1)} Mbps`;
}

function formatTimestamp(ts: number): string {
  return new Date(ts).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function routeBadgeMeta(route: ConnectionRoute): {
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

export const PeerPanel: React.FC<PeerPanelProps> = ({
  peers,
  isHost,
  roomUrl,
  roomId,
  clipboardHistory,
  onTogglePeerTarget,
  onSelectAllPeers,
  onApprovePeer,
  onRejectOrKickPeer,
  onClearClipboard,
  onOpenManualPair,
  onRetryPeer,
}) => {
  const [copiedClipId, setCopiedClipId] = useState<string | null>(null);
  const [copiedInvite, setCopiedInvite] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const inviteTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      if (inviteTimerRef.current !== null) {
        window.clearTimeout(inviteTimerRef.current);
      }
    };
  }, []);

  const pendingPeers = useMemo(
    () => peers.filter((p) => p.authState === 'pending-approval'),
    [peers],
  );

  const activePeers = useMemo(
    () =>
      peers.filter(
        (p) =>
          p.authState !== 'pending-approval' &&
          p.authState !== 'rejected' &&
          p.authState !== 'disconnected',
      ),
    [peers],
  );

  const authenticatedPeers = useMemo(
    () => activePeers.filter((p) => p.authState === 'authenticated'),
    [activePeers],
  );

  const selectedCount = useMemo(
    () => authenticatedPeers.filter((p) => p.selectedAsTarget).length,
    [authenticatedPeers],
  );

  const allSelected =
    authenticatedPeers.length > 0 &&
    selectedCount === authenticatedPeers.length;

  const markCopied = (id: string): void => {
    setCopiedClipId(id);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedClipId((curr) => (curr === id ? null : curr));
    }, 1800);
  };

  const handleCopyInviteLink = async (): Promise<void> => {
    const schedule = (): void => {
      setCopiedInvite(true);
      if (inviteTimerRef.current !== null) {
        window.clearTimeout(inviteTimerRef.current);
      }
      inviteTimerRef.current = window.setTimeout(() => {
        inviteTimerRef.current = null;
        setCopiedInvite(false);
      }, 2000);
    };

    try {
      await navigator.clipboard.writeText(roomUrl);
      schedule();
    } catch {
      const ta = document.createElement('textarea');
      ta.value = roomUrl;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      schedule();
    }
  };

  const handleCopyClip = async (item: ClipboardItem): Promise<void> => {
    try {
      await navigator.clipboard.writeText(item.text);
      markCopied(item.id);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = item.text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      markCopied(item.id);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {/* Pending Approval Queue */}
      {pendingPeers.length > 0 && (
        <section className="wm-offer-enter rounded-2xl border border-amber-500/40 bg-amber-950/20 p-4 shadow-lg shadow-black/30">
          <div className="mb-2.5 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <UserCheck className="h-4 w-4 text-amber-400" aria-hidden="true" />
              <h2 className="text-xs font-semibold uppercase tracking-wider text-amber-200">
                Pending Approval ({pendingPeers.length})
              </h2>
            </div>
          </div>
          <div className="space-y-2">
            {pendingPeers.map((peer) => (
              <div
                key={peer.peerId}
                className="flex items-center justify-between gap-2 rounded-xl border border-amber-500/25 bg-slate-950/85 p-2.5"
              >
                <div className="min-w-0">
                  <div className="truncate text-xs font-semibold text-slate-100">
                    {peer.deviceName}
                  </div>
                  <div className="text-[11px] text-slate-400">
                    {peer.browser} • Waiting for admission
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onApprovePeer(peer.peerId)}
                    className="rounded-lg border border-emerald-500/40 bg-emerald-500/20 px-2.5 py-1 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-500/30"
                  >
                    Accept
                  </button>
                  <button
                    type="button"
                    onClick={() => onRejectOrKickPeer(peer.peerId)}
                    className="rounded-lg border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 text-[11px] font-semibold text-rose-200 hover:bg-rose-500/25"
                  >
                    Block
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Connected Peers / First-Time Pairing Card */}
      <section className="wm-card rounded-2xl p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Users className="h-4 w-4 text-cyan-400" aria-hidden="true" />
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-200">
              {activePeers.length === 0 ? 'Pair Another Device' : 'Connected Devices'}
            </h2>
            {activePeers.length > 0 && (
              <span className="mono-metric rounded-full border border-slate-700 bg-slate-950 px-2 py-0.5 text-[11px] font-semibold text-cyan-300">
                {authenticatedPeers.length}
              </span>
            )}
          </div>

          {authenticatedPeers.length > 0 && (
            <div className="flex items-center gap-0.5 rounded-lg border border-slate-800 bg-slate-950 p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => onSelectAllPeers(true)}
                className={`rounded-md px-2 py-0.5 font-medium ${
                  allSelected
                    ? 'bg-cyan-500/20 text-cyan-200'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                All
              </button>
              <button
                type="button"
                onClick={() => onSelectAllPeers(false)}
                className={`rounded-md px-2 py-0.5 font-medium ${
                  !allSelected
                    ? 'bg-slate-800 text-slate-200'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Selected ({selectedCount})
              </button>
            </div>
          )}
        </div>

        {activePeers.length === 0 ? (
          /* Zero-Confusion First-Time Pairing Onboarding Card */
          <div className="space-y-4">
            <div className="relative flex flex-col items-center overflow-hidden rounded-xl border border-slate-800/90 bg-slate-950/75 p-4 text-center">
              {/* Inline Scannable QR Code with concentric radar rings */}
              <div className="relative flex items-center justify-center py-2">
                <span
                  className="wm-radar-ring h-48 w-48"
                  aria-hidden="true"
                />
                <span
                  className="wm-radar-ring wm-radar-ring-delay h-48 w-48"
                  aria-hidden="true"
                />
                <div className="relative z-10 rounded-xl bg-white p-3 shadow-lg shadow-black/40 ring-1 ring-white/10">
                  <QRCodeSVG
                    value={roomUrl}
                    size={168}
                    level="M"
                    includeMargin={false}
                    className="block h-[168px] w-[168px]"
                  />
                </div>
              </div>

              <div className="mt-3 text-[11px] text-slate-400">
                Room <span className="mono-metric font-semibold text-slate-200">{roomId}</span>
              </div>

              <button
                type="button"
                onClick={() => void handleCopyInviteLink()}
                className={`mt-2.5 inline-flex w-full items-center justify-center gap-1.5 rounded-lg border px-3.5 py-2 text-xs font-semibold ${
                  copiedInvite
                    ? 'border-emerald-500/50 bg-emerald-500/20 text-emerald-200'
                    : 'border-cyan-400/40 bg-cyan-400/15 text-cyan-100 hover:bg-cyan-400/25'
                }`}
              >
                {copiedInvite ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
                    <span>Invite Link Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5 text-cyan-300" aria-hidden="true" />
                    <span>Copy Invite Link</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={onOpenManualPair}
                className="mt-2 inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900/80 px-3 py-1.5 text-[11px] font-medium text-slate-300 hover:border-emerald-500/40 hover:bg-emerald-500/10 hover:text-emerald-200"
              >
                <Link2 className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                <span>No signaling server? Direct Pair</span>
              </button>
            </div>

            {/* 3-Step Micro-Guide */}
            <ol className="space-y-2 text-xs text-slate-300">
              <li className="flex items-start gap-2.5">
                <span className="mono-metric mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-cyan-500/35 bg-cyan-500/15 text-[10px] font-bold text-cyan-300">
                  1
                </span>
                <span>Open link or scan QR on another device</span>
              </li>
              <li className="flex items-start gap-2.5">
                <span className="mono-metric mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-cyan-500/35 bg-cyan-500/15 text-[10px] font-bold text-cyan-300">
                  2
                </span>
                <span>Devices pair P2P automatically</span>
              </li>
              <li className="flex items-start gap-2.5">
                <span className="mono-metric mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-cyan-500/35 bg-cyan-500/15 text-[10px] font-bold text-cyan-300">
                  3
                </span>
                <span>
                  Drop files, folders, or{' '}
                  <kbd className="rounded border border-slate-700 bg-slate-900 px-1 py-0.5 font-mono text-[10px] text-slate-300">
                    Ctrl+V
                  </kbd>{' '}
                  to stream
                </span>
              </li>
            </ol>

            {/* Zero-Cloud Reassurance Pill */}
            <div className="flex items-center justify-center gap-1.5 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-3 py-1.5 text-[11px] font-medium text-emerald-300">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-400" aria-hidden="true" />
              <span>Files stream directly peer-to-peer — zero cloud storage</span>
            </div>
          </div>
        ) : (
          <div className="space-y-2.5">
            {activePeers.map((peer) => {
              const routeMeta = routeBadgeMeta(peer.telemetry.route);
              const isAuthed = peer.authState === 'authenticated';
              const combinedSpeed =
                safeNonNegative(peer.telemetry.sendSpeedBps) +
                safeNonNegative(peer.telemetry.receiveSpeedBps);

              return (
                <div
                  key={peer.peerId}
                  className={`rounded-xl border p-3 ${
                    peer.selectedAsTarget && isAuthed
                      ? 'border-cyan-500/40 bg-slate-950/90 shadow-[0_0_20px_rgba(34,211,238,0.06)]'
                      : 'border-slate-800/90 bg-slate-950/60'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 items-start gap-2.5">
                      <input
                        type="checkbox"
                        checked={peer.selectedAsTarget}
                        disabled={!isAuthed}
                        onChange={() => onTogglePeerTarget(peer.peerId)}
                        aria-label={`Select ${peer.deviceName} as transfer target`}
                        className="mt-1 h-4 w-4 shrink-0 cursor-pointer accent-cyan-500 disabled:cursor-not-allowed disabled:opacity-40"
                      />
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Laptop className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
                          <span className="truncate text-xs font-semibold text-slate-100">
                            {peer.deviceName}
                          </span>
                          {peer.isHost && (
                            <span className="rounded border border-indigo-500/35 bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-indigo-300">
                              Host
                            </span>
                          )}
                          {!isAuthed && (
                            <>
                              <span className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-300">
                                {peer.authState === 'authenticating'
                                  ? 'Authenticating…'
                                  : 'Connecting…'}
                              </span>
                              {onRetryPeer && (
                                <button
                                  type="button"
                                  onClick={() => onRetryPeer(peer.peerId)}
                                  className="inline-flex items-center gap-1 rounded border border-cyan-500/35 bg-cyan-500/10 px-1.5 py-0.5 text-[10px] font-medium text-cyan-200 hover:bg-cyan-500/20"
                                  title="Restart ICE / retry peer connection"
                                >
                                  <RefreshCw className="h-2.5 w-2.5" aria-hidden="true" />
                                  <span>Retry</span>
                                </button>
                              )}
                            </>
                          )}
                        </div>

                        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10px]">
                          <span
                            className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 font-medium ${routeMeta.className}`}
                          >
                            <span
                              className={`h-1.5 w-1.5 rounded-full ${routeMeta.dotClass}`}
                              aria-hidden="true"
                            />
                            <span>{routeMeta.label}</span>
                          </span>
                          <span className="rounded-md border border-slate-800 bg-slate-900 px-1.5 py-0.5 text-slate-300">
                            {peer.browser || 'Browser'}
                          </span>
                          {peer.supportsDirectDisk && (
                            <span className="inline-flex items-center gap-1 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 text-emerald-300">
                              <HardDrive className="h-2.5 w-2.5" aria-hidden="true" />
                              <span>Direct-Disk</span>
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    {isHost && (
                      <button
                        type="button"
                        onClick={() => onRejectOrKickPeer(peer.peerId)}
                        className="shrink-0 rounded-md border border-slate-800 px-2 py-0.5 text-[10px] font-medium text-slate-400 hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-300"
                        title={`Kick ${peer.deviceName}`}
                      >
                        Kick
                      </button>
                    )}
                  </div>

                  {/* Telemetry Strip */}
                  <div className="mt-2.5 grid grid-cols-3 gap-2 rounded-lg border border-slate-800/80 bg-slate-900/65 px-2.5 py-1.5 text-[11px]">
                    <div>
                      <div className="text-[9px] uppercase tracking-wider text-slate-500">
                        Speed
                      </div>
                      <div className="mono-metric font-semibold text-cyan-300">
                        {formatMBps(combinedSpeed)}
                      </div>
                      <div className="mono-metric text-[10px] text-slate-400">
                        {formatMbps(combinedSpeed)}
                      </div>
                    </div>

                    <div>
                      <div className="text-[9px] uppercase tracking-wider text-slate-500">
                        RTT
                      </div>
                      <div className="mono-metric font-semibold text-slate-200">
                        {Number.isFinite(peer.telemetry.rttMs) && peer.telemetry.rttMs > 0
                          ? `${Math.round(peer.telemetry.rttMs)} ms`
                          : '—'}
                      </div>
                      <div className="text-[10px] text-slate-500">
                        {peer.telemetry.localCandidateType || 'ice'}
                      </div>
                    </div>

                    <div>
                      <div className="text-[9px] uppercase tracking-wider text-slate-500">
                        Channels
                      </div>
                      <div className="mono-metric font-semibold text-emerald-300">
                        {safeNonNegative(peer.telemetry.activeChannels)} open
                      </div>
                      <div className="text-[10px] text-slate-500">
                        {peer.connectionState}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Live Clipboard Feed */}
      <section className="wm-card rounded-2xl p-4">
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Clipboard className="h-4 w-4 text-cyan-400" aria-hidden="true" />
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-200">
              Live Clipboard
            </h2>
            <span className="mono-metric rounded-full border border-slate-800 bg-slate-950 px-2 py-0.5 text-[11px] text-slate-300">
              {clipboardHistory.length}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {clipboardHistory.length > 0 && (
              <button
                type="button"
                onClick={onClearClipboard}
                className="inline-flex items-center gap-1 rounded-md border border-slate-800 bg-slate-950 px-2 py-0.5 text-[10px] font-medium text-slate-300 hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-200"
              >
                <Trash2 className="h-2.5 w-2.5" aria-hidden="true" />
                <span>Clear</span>
              </button>
            )}
            <span className="inline-flex items-center gap-1 text-[10px] text-slate-500">
              <Lock className="h-2.5 w-2.5" aria-hidden="true" />
              <span>E2E</span>
            </span>
          </div>
        </div>

        {clipboardHistory.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-800 bg-slate-950/60 px-4 py-5 text-center text-xs text-slate-500">
            Press{' '}
            <kbd className="rounded border border-slate-700 bg-slate-900 px-1 py-0.5 font-mono text-[10px] text-slate-300">
              Ctrl+V
            </kbd>{' '}
            or use the clipboard bar to share links and snippets across paired devices.
          </div>
        ) : (
          <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
            {clipboardHistory.map((item) => {
              const isCopied = copiedClipId === item.id;
              return (
                <div
                  key={item.id}
                  className="rounded-xl border border-slate-800/90 bg-slate-950/80 p-2.5"
                >
                  <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px]">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span
                        className={`truncate font-semibold ${
                          item.isSelf ? 'text-cyan-300' : 'text-indigo-300'
                        }`}
                      >
                        {item.isSelf ? `${item.senderName} (You)` : item.senderName}
                      </span>
                      <span className="mono-metric shrink-0 text-[10px] text-slate-500">
                        {formatTimestamp(item.timestamp)}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleCopyClip(item)}
                      className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-[10px] font-medium ${
                        isCopied
                          ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
                          : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-cyan-500/50 hover:text-cyan-200'
                      }`}
                    >
                      {isCopied ? (
                        <>
                          <Check className="h-2.5 w-2.5" aria-hidden="true" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-2.5 w-2.5" aria-hidden="true" />
                          <span>Copy</span>
                        </>
                      )}
                    </button>
                  </div>
                  <p className="whitespace-pre-wrap break-words font-mono text-xs text-slate-200">
                    {item.text}
                  </p>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
};
