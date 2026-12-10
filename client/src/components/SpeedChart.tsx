import React, { useMemo } from 'react';
import { Activity, ChevronRight } from 'lucide-react';
import type { PeerInfo, TransferBatch } from '../types';

export interface SpeedChartProps {
  speedHistory: number[];
  peers: PeerInfo[];
  transfers: TransferBatch[];
}

function safeNonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function formatBytes(bytes: number): string {
  const safe = safeNonNegative(bytes);
  if (safe <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const exp = Math.min(
    Math.floor(Math.log(safe) / Math.log(1024)),
    units.length - 1,
  );
  const val = safe / 1024 ** exp;
  return `${val >= 100 || exp === 0 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[exp]}`;
}

function formatMBps(bps: number): string {
  const mbps = safeNonNegative(bps) / (1024 * 1024);
  if (mbps >= 100) return `${mbps.toFixed(0)} MB/s`;
  if (mbps >= 10) return `${mbps.toFixed(1)} MB/s`;
  return `${mbps.toFixed(2)} MB/s`;
}

function formatMbps(bps: number): string {
  const megabits = (safeNonNegative(bps) * 8) / 1_000_000;
  if (megabits >= 1000) return `${(megabits / 1000).toFixed(2)} Gbps`;
  if (megabits >= 100) return `${megabits.toFixed(0)} Mbps`;
  return `${megabits.toFixed(1)} Mbps`;
}

export const SpeedChart: React.FC<SpeedChartProps> = ({
  speedHistory,
  peers,
  transfers,
}) => {
  const samples = useMemo(() => {
    const padded = new Array<number>(60).fill(0);
    const slice = Array.isArray(speedHistory) ? speedHistory.slice(-60) : [];
    const offset = 60 - slice.length;
    for (let i = 0; i < slice.length; i++) {
      padded[offset + i] = safeNonNegative(slice[i]);
    }
    return padded;
  }, [speedHistory]);

  const currentBps = samples[samples.length - 1] ?? 0;
  const peakBps = useMemo(
    () => samples.reduce((max, v) => (v > max ? v : max), 0),
    [samples],
  );
  const isIdle = currentBps <= 0 && peakBps <= 0;

  const totalTransferredBytes = useMemo(() => {
    const fromPeers = peers.reduce(
      (sum, p) =>
        sum +
        safeNonNegative(p.telemetry.bytesSent) +
        safeNonNegative(p.telemetry.bytesReceived),
      0,
    );
    if (fromPeers > 0) return fromPeers;
    return transfers.reduce(
      (sum, batch) => sum + safeNonNegative(batch.bytesTransferred),
      0,
    );
  }, [peers, transfers]);

  const activeChannels = useMemo(
    () =>
      peers
        .filter((p) => p.authState === 'authenticated')
        .reduce((sum, p) => sum + safeNonNegative(p.telemetry.activeChannels), 0),
    [peers],
  );

  const width = 600;
  const height = 112;
  const padTop = 10;
  const padBottom = 6;
  const usableHeight = height - padTop - padBottom;
  const maxScale = Math.max(peakBps * 1.15, 1024 * 1024); // Floor at 1 MB/s

  const { linePath, areaPath, lastPoint } = useMemo(() => {
    const count = samples.length;
    if (count === 0) {
      const flatY = padTop + usableHeight;
      return {
        linePath: `M0.0,${flatY.toFixed(1)} L${width.toFixed(1)},${flatY.toFixed(1)}`,
        areaPath: `M0.0,${flatY.toFixed(1)} L${width.toFixed(1)},${flatY.toFixed(1)} L${width},${height} L0,${height} Z`,
        lastPoint: { x: width, y: flatY },
      };
    }

    const stepX = count > 1 ? width / (count - 1) : width;
    const coords = samples.map((val, idx) => {
      const x = count > 1 ? idx * stepX : width;
      const rawRatio = maxScale > 0 ? val / maxScale : 0;
      const ratio = Number.isFinite(rawRatio)
        ? Math.min(1, Math.max(0, rawRatio))
        : 0;
      const y = padTop + usableHeight * (1 - ratio);
      return {
        x: Number.isFinite(x) ? x : 0,
        y: Number.isFinite(y) ? y : padTop + usableHeight,
      };
    });

    const line = coords
      .map((pt, idx) => `${idx === 0 ? 'M' : 'L'}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`)
      .join(' ');
    const area = `${line} L${width},${height} L0,${height} Z`;
    return {
      linePath: line,
      areaPath: area,
      lastPoint: coords[coords.length - 1],
    };
  }, [samples, maxScale, usableHeight]);

  return (
    <section className="wm-card rounded-2xl p-4">
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            <span className="inline-flex items-center gap-1.5">
              <Activity className="h-3.5 w-3.5 text-cyan-400" aria-hidden="true" />
              <span>Live Throughput (60s)</span>
            </span>
            {currentBps > 0 && (
              <span className="inline-flex items-center gap-0.5 rounded-full border border-cyan-500/35 bg-cyan-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold tracking-wider text-cyan-300">
                <span>LIVE</span>
                <span
                  className="inline-flex items-center -space-x-1.5 text-cyan-300"
                  aria-hidden="true"
                >
                  <ChevronRight
                    className="wm-packet-chevron h-2.5 w-2.5"
                    style={{ animationDelay: '0ms' }}
                  />
                  <ChevronRight
                    className="wm-packet-chevron h-2.5 w-2.5"
                    style={{ animationDelay: '160ms' }}
                  />
                  <ChevronRight
                    className="wm-packet-chevron h-2.5 w-2.5"
                    style={{ animationDelay: '320ms' }}
                  />
                </span>
              </span>
            )}
          </div>
          <div className="mt-0.5 flex items-baseline gap-2.5">
            <span
              className={`mono-metric text-2xl font-bold tracking-tight ${
                currentBps > 0 ? 'text-cyan-300' : 'text-slate-300'
              }`}
            >
              {formatMBps(currentBps)}
            </span>
            <span className="mono-metric text-xs text-slate-400">
              {formatMbps(currentBps)}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-4 text-xs">
          <div>
            <div className="text-[10px] uppercase tracking-wider text-slate-500">
              Peak (60s)
            </div>
            <div className="mono-metric font-semibold text-slate-200">
              {formatMBps(peakBps)}
            </div>
          </div>

          <div className="h-6 w-px bg-slate-800" />

          <div>
            <div className="text-[10px] uppercase tracking-wider text-slate-500">
              Session Total
            </div>
            <div className="mono-metric font-semibold text-slate-200">
              {formatBytes(totalTransferredBytes)}
            </div>
          </div>

          <div className="h-6 w-px bg-slate-800" />

          <div>
            <div className="text-[10px] uppercase tracking-wider text-slate-500">
              Channels
            </div>
            <div className="mono-metric font-semibold text-emerald-300">
              {activeChannels} SCTP
            </div>
          </div>
        </div>
      </div>

      <div className="relative overflow-hidden rounded-xl border border-slate-800/80 bg-slate-950/90">
        {/* Crisp scale labels */}
        <div className="pointer-events-none absolute inset-y-1.5 left-2.5 z-10 flex flex-col justify-between text-[10px] font-mono text-slate-500">
          <span className="rounded bg-slate-950/80 px-1 py-0.5">
            {isIdle ? '1.00 MB/s' : formatMBps(maxScale)}
          </span>
          <span className="rounded bg-slate-950/80 px-1 py-0.5">0 MB/s</span>
        </div>

        {/* Clean idle indicator */}
        {isIdle && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
            <span className="rounded-full border border-slate-800/90 bg-slate-900/85 px-3 py-1 text-[11px] font-medium text-slate-400 backdrop-blur-sm">
              Idle — throughput streams live during transfers
            </span>
          </div>
        )}

        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="block h-28 w-full"
          preserveAspectRatio="none"
          role="img"
          aria-label="60-second live aggregate transfer throughput chart"
        >
          <defs>
            <linearGradient id="warpmesh-speed-fill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#22d3ee" stopOpacity="0.32" />
              <stop offset="100%" stopColor="#22d3ee" stopOpacity="0.0" />
            </linearGradient>
          </defs>

          {/* Subtle horizontal reference gridlines */}
          {[0, 0.25, 0.5, 0.75, 1].map((fraction) => (
            <line
              key={fraction}
              x1="0"
              y1={padTop + usableHeight * fraction}
              x2={width}
              y2={padTop + usableHeight * fraction}
              stroke="#1e293b"
              strokeWidth="1"
              strokeDasharray={fraction === 1 ? undefined : '3 5'}
            />
          ))}

          {!isIdle && (
            <>
              <path d={areaPath} fill="url(#warpmesh-speed-fill)" />
              <path
                d={linePath}
                fill="none"
                stroke="#22d3ee"
                strokeWidth="2"
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            </>
          )}

          {lastPoint &&
            currentBps > 0 &&
            Number.isFinite(lastPoint.x) &&
            Number.isFinite(lastPoint.y) && (
              <g>
                <circle
                  cx={lastPoint.x}
                  cy={lastPoint.y}
                  r="7"
                  fill="rgba(34, 211, 238, 0.35)"
                  className="wm-svg-halo"
                />
                <circle
                  cx={lastPoint.x}
                  cy={lastPoint.y}
                  r="3.5"
                  fill="#67e8f9"
                  stroke="#090b10"
                  strokeWidth="1.5"
                />
              </g>
            )}
        </svg>
      </div>
    </section>
  );
};
