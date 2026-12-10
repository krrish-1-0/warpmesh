import React, { useState } from 'react';
import {
  AlertTriangle,
  HardDrive,
  Link2,
  Plug,
  Radio,
  RefreshCw,
  RotateCcw,
  Terminal,
  WifiOff,
  X,
} from 'lucide-react';
import {
  getDefaultSignalingUrl,
  isHostedStaticWithoutSignaling,
  type SignalingState,
} from '../hooks/useWarpMesh';
import type { BrowserCapabilities, PeerInfo } from '../types';

export interface BrowserBannerProps {
  capabilities: BrowserCapabilities;
  peers: PeerInfo[];
  signalingState: SignalingState;
  signalingUrl: string;
  signalingError: string | null;
  reconnectAttempt: number;
  onRetrySignaling: () => void;
  onChangeSignalingUrl: (url: string) => void;
  onResetSignalingUrlToDefault: () => void;
  onOpenManualPair: () => void;
}

const SIGNALING_URL_REGEX = /^wss?:\/\/\S+$/i;

export const BrowserBanner: React.FC<BrowserBannerProps> = ({
  capabilities,
  peers,
  signalingState,
  signalingUrl,
  signalingError,
  reconnectAttempt,
  onRetrySignaling,
  onChangeSignalingUrl,
  onResetSignalingUrlToDefault,
  onOpenManualPair,
}) => {
  const [healthyDismissed, setHealthyDismissed] = useState(false);
  const [inlineUrl, setInlineUrl] = useState('');
  const [inlineUrlError, setInlineUrlError] = useState<string | null>(null);

  const relayedPeers = peers.filter(
    (p) => p.authState === 'authenticated' && p.telemetry.route === 'turn',
  );

  const isSignalingDegraded =
    signalingState === 'reconnecting' || signalingState === 'disconnected';

  const isStaticHostMissingSignaling =
    isHostedStaticWithoutSignaling(signalingUrl);

  const isHealthyDirectDisk =
    capabilities.supportsDirectDisk && relayedPeers.length === 0;

  const defaultSignalingUrl = getDefaultSignalingUrl();
  const isCustomSignalingUrl = Boolean(
    signalingUrl && signalingUrl !== defaultSignalingUrl,
  );

  const showCapabilityBar = !isHealthyDirectDisk || !healthyDismissed;

  const handleInlineConnect = (e: React.FormEvent): void => {
    e.preventDefault();
    const trimmed = inlineUrl.trim();
    if (!SIGNALING_URL_REGEX.test(trimmed)) {
      setInlineUrlError('Enter a valid WebSocket URL starting with wss:// or ws://');
      return;
    }
    setInlineUrlError(null);
    onChangeSignalingUrl(trimmed);
  };

  if (!isSignalingDegraded && !showCapabilityBar) {
    return null;
  }

  return (
    <div className="space-y-2.5">
      {/* Actionable Signaling Status Banner when Reconnecting or Disconnected */}
      {isSignalingDegraded && (
        <div
          role="status"
          aria-live="polite"
          className="animate-slide-up rounded-xl border border-amber-500/35 bg-amber-950/25 px-4 py-3 text-xs shadow-lg shadow-black/25"
        >
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="flex min-w-0 flex-1 items-start gap-3">
              <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-amber-500/35 bg-amber-500/15 text-amber-300">
                <WifiOff className="h-4 w-4" aria-hidden="true" />
              </div>

              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-amber-100">
                    {isStaticHostMissingSignaling
                      ? 'No Signaling Server Configured for Static Host'
                      : signalingState === 'reconnecting'
                        ? 'Reconnecting to signaling server…'
                        : 'Signaling server disconnected'}
                  </span>
                  {!isStaticHostMissingSignaling && reconnectAttempt > 0 && (
                    <span className="mono-metric rounded-full border border-amber-500/35 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-200">
                      Attempt #{reconnectAttempt}
                    </span>
                  )}
                </div>

                {isStaticHostMissingSignaling ? (
                  <>
                    <p className="leading-relaxed text-[11px] text-slate-200">
                      This static host (e.g., Vercel) doesn&apos;t run a WebSocket signaling server. Paste your deployed signaling server URL (
                      <code className="rounded bg-slate-950/80 px-1 py-0.5 font-mono text-[10px] text-cyan-200">
                        wss://...
                      </code>{' '}
                      from Cloudflare Workers or Render) below, or click{' '}
                      <strong className="font-semibold text-amber-100">
                        Direct Pair (No Server)
                      </strong>{' '}
                      to connect two devices immediately without any server.
                    </p>

                    <form
                      onSubmit={handleInlineConnect}
                      className="flex flex-col gap-2 pt-1 sm:flex-row sm:items-center"
                    >
                      <div className="relative flex-1">
                        <input
                          type="url"
                          value={inlineUrl}
                          onChange={(e) => {
                            setInlineUrl(e.target.value);
                            if (inlineUrlError) setInlineUrlError(null);
                          }}
                          placeholder="wss://warpmesh-signaling.your-subdomain.workers.dev"
                          aria-label="Deployed signaling server WebSocket URL"
                          className="w-full rounded-lg border border-amber-500/35 bg-slate-950/90 px-3 py-1.5 font-mono text-[11px] text-slate-100 placeholder:text-slate-500 focus:border-cyan-400 focus:outline-none"
                        />
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center gap-2">
                        <button
                          type="submit"
                          className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-400/45 bg-cyan-400/20 px-3 py-1.5 text-xs font-semibold text-cyan-100 hover:bg-cyan-400/30"
                        >
                          <Plug className="h-3.5 w-3.5 text-cyan-300" aria-hidden="true" />
                          <span>Connect</span>
                        </button>
                        <button
                          type="button"
                          onClick={onOpenManualPair}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-400/45 bg-emerald-500/20 px-3 py-1.5 text-xs font-semibold text-emerald-100 hover:bg-emerald-500/30"
                        >
                          <Link2 className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
                          <span>Direct Pair (No Server)</span>
                        </button>
                      </div>
                    </form>

                    {inlineUrlError && (
                      <p className="text-[11px] text-rose-300">{inlineUrlError}</p>
                    )}
                  </>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-300">
                      <span className="text-slate-400">Endpoint:</span>
                      <code className="break-all rounded bg-slate-950/80 px-1.5 py-0.5 font-mono text-[11px] text-amber-200">
                        {signalingUrl || 'Default /ws proxy'}
                      </code>
                    </div>

                    {signalingError && (
                      <p className="text-[11px] text-rose-300/95">
                        {signalingError}
                      </p>
                    )}

                    <p className="flex flex-wrap items-center gap-1.5 pt-0.5 text-[11px] text-slate-400">
                      <Terminal className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
                      <span>
                        Make sure the signaling server is running (
                        <code className="rounded bg-slate-900/90 px-1 py-0.5 font-mono text-[10px] text-slate-200">
                          ./start.sh
                        </code>{' '}
                        or{' '}
                        <code className="rounded bg-slate-900/90 px-1 py-0.5 font-mono text-[10px] text-slate-200">
                          npm run start:all
                        </code>
                        ).
                      </span>
                    </p>
                  </>
                )}
              </div>
            </div>

            {!isStaticHostMissingSignaling && (
              <div className="flex shrink-0 flex-wrap items-center gap-2 sm:pl-2">
                <button
                  type="button"
                  onClick={onOpenManualPair}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-400/45 bg-emerald-500/20 px-3 py-1.5 text-xs font-semibold text-emerald-100 hover:bg-emerald-500/30"
                >
                  <Link2 className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
                  <span>Direct Pair (No Server)</span>
                </button>

                <button
                  type="button"
                  onClick={onRetrySignaling}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber-400/45 bg-amber-400/15 px-3 py-1.5 text-xs font-semibold text-amber-100 hover:bg-amber-400/25"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${
                      signalingState === 'reconnecting' ? 'animate-spin' : ''
                    }`}
                    aria-hidden="true"
                  />
                  <span>Retry Now</span>
                </button>

                {isCustomSignalingUrl && (
                  <button
                    type="button"
                    onClick={onResetSignalingUrlToDefault}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900/90 px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-cyan-500/45 hover:bg-slate-800 hover:text-cyan-100"
                  >
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Use Default /ws Proxy</span>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Compact Capability / Fallback / TURN Notice Bar */}
      {showCapabilityBar && (
        <div
          className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2 text-xs ${
            !capabilities.supportsDirectDisk
              ? 'border-amber-500/30 bg-amber-950/20'
              : relayedPeers.length > 0
                ? 'border-amber-500/25 bg-slate-900/75'
                : 'border-slate-800/80 bg-slate-900/55'
          }`}
        >
          {capabilities.supportsDirectDisk ? (
            <div className="flex min-w-0 items-center gap-2 text-emerald-300">
              <HardDrive
                className="h-3.5 w-3.5 shrink-0 text-emerald-400"
                aria-hidden="true"
              />
              <span className="font-medium text-emerald-200">
                Direct-to-Disk Ready
              </span>
              <span className="hidden truncate text-slate-400 sm:inline">
                • {capabilities.browserName} File System Access API active (zero-RAM streaming up to 2 TB+)
              </span>
            </div>
          ) : (
            <div className="flex min-w-0 items-start gap-2 text-amber-200">
              <AlertTriangle
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400"
                aria-hidden="true"
              />
              <span className="leading-relaxed">
                <strong className="font-semibold text-amber-300">
                  {capabilities.browserName} Fallback Mode:
                </strong>{' '}
                {capabilities.notice ??
                  'Direct-to-Disk File System Access is unavailable. Using OPFS / streaming fallback—for 100 GB+ or 2 TB transfers, desktop Chrome, Edge, or Brave is recommended.'}
              </span>
            </div>
          )}

          <div className="flex shrink-0 items-center gap-2">
            {relayedPeers.length > 0 && (
              <div
                className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/10 px-2.5 py-0.5 text-[11px] font-medium text-amber-300"
                title="Traffic is being relayed through a TURN server because direct P2P hole-punching was blocked by NAT or firewall."
              >
                <Radio
                  className="h-3 w-3 animate-pulse-subtle text-amber-400"
                  aria-hidden="true"
                />
                <span>
                  Relayed TURN ({relayedPeers.length}{' '}
                  {relayedPeers.length === 1 ? 'peer' : 'peers'})
                </span>
              </div>
            )}

            {isHealthyDirectDisk && (
              <button
                type="button"
                onClick={() => setHealthyDismissed(true)}
                className="rounded-md p-1 text-slate-500 hover:bg-slate-800/80 hover:text-slate-200"
                aria-label="Dismiss direct-to-disk status notice"
                title="Dismiss"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
