import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownLeft,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FolderDown,
  FolderOpen,
  HardDrive,
  Pause,
  Play,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  hasCachedSaveFolder,
  requestSaveFolderAccess,
} from '../core/FileSystemEngine';
import type {
  BrowserCapabilities,
  FileTransferState,
  PendingOffer,
  SaveMode,
  TransferBatch,
  TransferStatus,
} from '../types';

export interface TransferQueueProps {
  pendingOffers: PendingOffer[];
  transfers: TransferBatch[];
  capabilities: BrowserCapabilities;
  onAcceptOffer: (batchId: string, mode?: SaveMode) => Promise<void>;
  onRejectOffer: (batchId: string) => void;
  onPauseTransfer: (batchId: string, fileId?: number) => void;
  onResumeTransfer: (batchId: string, fileId?: number) => void;
  onCancelTransfer: (batchId: string, fileId?: number) => void;
  onClearCompleted: () => void;
}

type QueueFilter = 'all' | 'active' | 'completed';

interface TransferTreeNode {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  bytesTransferred: number;
  fileCount: number;
  completedCount: number;
  file?: FileTransferState;
  children: TransferTreeNode[];
}

const MAX_INDENT_DEPTH = 6;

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

function formatSpeed(bps: number): string {
  const safe = safeNonNegative(bps);
  if (safe <= 0) return '0 MB/s';
  const mb = safe / (1024 * 1024);
  if (mb >= 100) return `${mb.toFixed(0)} MB/s`;
  if (mb >= 10) return `${mb.toFixed(1)} MB/s`;
  if (mb >= 0.1) return `${mb.toFixed(2)} MB/s`;
  const kb = safe / 1024;
  return `${kb.toFixed(0)} KB/s`;
}

function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return '—';
  const rounded = Math.ceil(seconds);
  if (rounded < 60) return `${rounded}s`;
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  if (mins < 60) return `${mins}m ${secs.toString().padStart(2, '0')}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins.toString().padStart(2, '0')}m`;
}

function statusPillStyle(status: TransferStatus): string {
  switch (status) {
    case 'transferring':
      return 'border-cyan-500/40 bg-cyan-500/15 text-cyan-300';
    case 'completed':
      return 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300';
    case 'paused':
      return 'border-amber-500/40 bg-amber-500/15 text-amber-300';
    case 'offering':
    case 'queued':
      return 'border-indigo-500/40 bg-indigo-500/15 text-indigo-300';
    case 'cancelled':
      return 'border-slate-700 bg-slate-800 text-slate-400';
    case 'error':
      return 'border-rose-500/40 bg-rose-500/15 text-rose-300';
  }
}

function isBatchActive(status: TransferStatus): boolean {
  return (
    status === 'queued' ||
    status === 'offering' ||
    status === 'transferring' ||
    status === 'paused'
  );
}

function isBatchTerminal(status: TransferStatus): boolean {
  return status === 'completed' || status === 'cancelled' || status === 'error';
}

function buildTransferTree(files: FileTransferState[]): TransferTreeNode[] {
  const rootMap = new Map<string, TransferTreeNode>();
  const childMaps = new WeakMap<TransferTreeNode, Map<string, TransferTreeNode>>();

  for (const file of files) {
    const normalized = file.relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
    const parts = normalized.split('/').filter(Boolean);
    if (parts.length === 0) continue;

    const safeSize = safeNonNegative(file.size);
    const safeTransferred = Math.min(safeSize, safeNonNegative(file.bytesTransferred));
    const isCompleted = file.status === 'completed';

    let currentMap = rootMap;
    let accumPath = '';

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      accumPath = accumPath ? `${accumPath}/${part}` : part;
      const isFile = i === parts.length - 1;
      const mapKey = isFile ? `f:${file.fileId}:${part}` : `d:${part}`;

      let node = currentMap.get(mapKey);
      if (!node) {
        node = {
          name: part,
          path: accumPath,
          isDir: !isFile,
          size: 0,
          bytesTransferred: 0,
          fileCount: 0,
          completedCount: 0,
          children: [],
        };
        currentMap.set(mapKey, node);
      }

      node.size += safeSize;
      node.bytesTransferred += safeTransferred;
      node.fileCount += 1;
      if (isCompleted) node.completedCount += 1;

      if (isFile) {
        node.file = file;
      } else {
        let nextMap = childMaps.get(node);
        if (!nextMap) {
          nextMap = new Map<string, TransferTreeNode>();
          childMaps.set(node, nextMap);
        }
        currentMap = nextMap;
      }
    }
  }

  const finalize = (map: Map<string, TransferTreeNode>): TransferTreeNode[] => {
    const list = Array.from(map.values());
    list.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const node of list) {
      const sub = childMaps.get(node);
      if (sub) node.children = finalize(sub);
    }
    return list;
  };

  return finalize(rootMap);
}

interface BatchCardProps {
  batch: TransferBatch;
  searchQuery: string;
  onPause: (batchId: string, fileId?: number) => void;
  onResume: (batchId: string, fileId?: number) => void;
  onCancel: (batchId: string, fileId?: number) => void;
}

const BatchCard: React.FC<BatchCardProps> = ({
  batch,
  searchQuery,
  onPause,
  onResume,
  onCancel,
}) => {
  const [expanded, setExpanded] = useState(true);
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() => new Set());

  const visibleFiles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return batch.files;
    return batch.files.filter((f) => f.relativePath.toLowerCase().includes(q));
  }, [batch.files, searchQuery]);

  const tree = useMemo(() => buildTransferTree(visibleFiles), [visibleFiles]);

  const safeTotalBytes = safeNonNegative(batch.totalBytes);
  const safeTransferredBytes = safeNonNegative(batch.bytesTransferred);
  const percent =
    safeTotalBytes > 0
      ? Math.min(100, (safeTransferredBytes / safeTotalBytes) * 100)
      : batch.status === 'completed'
        ? 100
        : batch.files.length > 0
          ? (batch.files.filter((f) => f.status === 'completed').length /
              batch.files.length) *
            100
          : 0;

  const isTerminal = isBatchTerminal(batch.status);
  const isSend = batch.direction === 'send';

  const toggleDir = (path: string): void => {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const renderTree = (nodes: TransferTreeNode[], depth = 0): React.ReactNode => {
    const clampedDepth = Math.min(depth, MAX_INDENT_DEPTH);
    return nodes.map((node) => {
      if (node.isDir) {
        const isCollapsed = collapsedDirs.has(node.path);
        const dirPct =
          node.size > 0
            ? Math.min(100, (node.bytesTransferred / node.size) * 100)
            : node.fileCount > 0
              ? (node.completedCount / node.fileCount) * 100
              : 0;
        return (
          <div key={`dir:${node.path}`}>
            <button
              type="button"
              onClick={() => toggleDir(node.path)}
              className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs hover:bg-slate-900"
              style={{ paddingLeft: `${clampedDepth * 12 + 8}px` }}
              title={node.path}
            >
              <div className="flex min-w-0 items-center gap-1.5">
                {isCollapsed ? (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
                )}
                <FolderOpen className="h-3.5 w-3.5 shrink-0 text-cyan-400" aria-hidden="true" />
                <span className="truncate font-medium text-slate-200">
                  {node.name}
                </span>
              </div>
              <span className="mono-metric shrink-0 text-[11px] text-slate-400">
                {formatBytes(node.bytesTransferred)} / {formatBytes(node.size)} ({dirPct.toFixed(0)}%)
              </span>
            </button>
            {!isCollapsed && renderTree(node.children, depth + 1)}
          </div>
        );
      }

      const file = node.file!;
      const safeFileSize = safeNonNegative(file.size);
      const safeFileTransferred = safeNonNegative(file.bytesTransferred);
      const filePct =
        safeFileSize > 0
          ? Math.min(100, (safeFileTransferred / safeFileSize) * 100)
          : file.status === 'completed'
            ? 100
            : 0;
      const fileTerminal =
        file.status === 'completed' ||
        file.status === 'cancelled' ||
        file.status === 'error';

      return (
        <div
          key={`file:${batch.batchId}-${file.fileId}`}
          className="rounded-lg border border-slate-800/75 bg-slate-950/75 px-3 py-2"
          style={{ marginLeft: `${clampedDepth * 12}px` }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate font-medium text-slate-200" title={file.relativePath}>
                {node.name}
              </span>
              {file.status === 'completed' && file.crcVerified && (
                <span className="wm-badge-pop inline-flex shrink-0 items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                  <CheckCircle2 className="h-2.5 w-2.5" aria-hidden="true" />
                  <span>CRC32 ✓</span>
                </span>
              )}
              {file.status === 'paused' && (
                <span className="rounded-full border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-300">
                  Paused
                </span>
              )}
              {file.status === 'cancelled' && (
                <span className="rounded-full border border-slate-700 bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">
                  Cancelled
                </span>
              )}
              {file.status === 'error' && (
                <span
                  className="rounded-full border border-rose-500/40 bg-rose-500/15 px-1.5 py-0.5 text-[10px] text-rose-300"
                  title={file.error}
                >
                  Error
                </span>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-2 text-[11px]">
              <span className="mono-metric text-slate-300">
                {formatBytes(safeFileTransferred)} / {formatBytes(safeFileSize)}
              </span>
              <span className="mono-metric font-medium text-cyan-300">
                {filePct.toFixed(1)}%
              </span>
              {file.status === 'transferring' && (
                <>
                  <span className="mono-metric hidden text-slate-400 sm:inline">
                    {formatSpeed(file.speedBps)}
                  </span>
                  <span className="mono-metric hidden text-slate-500 md:inline">
                    ETA {formatEta(file.etaSeconds)}
                  </span>
                </>
              )}

              {!fileTerminal && (
                <div className="flex items-center gap-1">
                  {file.status === 'paused' ? (
                    <button
                      type="button"
                      onClick={() => onResume(batch.batchId, file.fileId)}
                      className="inline-flex items-center gap-0.5 rounded-md border border-cyan-500/40 bg-cyan-500/15 px-1.5 py-0.5 text-[10px] font-medium text-cyan-200 hover:bg-cyan-500/25"
                    >
                      <Play className="h-2.5 w-2.5" aria-hidden="true" />
                      <span>Resume</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onPause(batch.batchId, file.fileId)}
                      className="inline-flex items-center gap-0.5 rounded-md border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-[10px] font-medium text-slate-300 hover:bg-slate-800"
                    >
                      <Pause className="h-2.5 w-2.5" aria-hidden="true" />
                      <span>Pause</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onCancel(batch.batchId, file.fileId)}
                    className="rounded-md border border-slate-800 bg-slate-900 px-1.5 py-0.5 text-[10px] font-medium text-slate-400 hover:border-rose-500/40 hover:text-rose-300"
                  >
                    Cancel
                  </button>
                </div>
              )}
            </div>
          </div>

          <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-800/90">
            <div
              className={`h-full w-full rounded-full transition-transform duration-200 ease-out will-change-transform ${
                file.status === 'transferring' ? 'wm-progress-shimmer ' : ''
              }${
                file.status === 'completed'
                  ? 'bg-emerald-400'
                  : file.status === 'error'
                    ? 'bg-rose-500'
                    : file.status === 'paused'
                      ? 'bg-amber-400'
                      : 'bg-cyan-400'
              }`}
              style={{ transform: `translate3d(${filePct - 100}%, 0, 0)` }}
            />
          </div>

          {file.error && (
            <p className="mt-1 text-[11px] text-rose-300">{file.error}</p>
          )}
        </div>
      );
    });
  };

  return (
    <div className="rounded-xl border border-slate-800/90 bg-slate-950/80 p-3.5">
      {/* Batch Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="rounded-md p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
            aria-label={expanded ? 'Collapse transfer files' : 'Expand transfer files'}
          >
            {expanded ? (
              <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </button>

          <span
            className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
              isSend
                ? 'border-indigo-500/40 bg-indigo-500/15 text-indigo-300'
                : 'border-cyan-500/40 bg-cyan-500/15 text-cyan-300'
            }`}
          >
            {isSend ? (
              <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
            ) : (
              <ArrowDownLeft className="h-3 w-3" aria-hidden="true" />
            )}
            <span>{isSend ? 'Upload' : 'Download'}</span>
          </span>

          <span className="truncate text-xs font-semibold text-slate-100">
            {isSend
              ? `${batch.files.length} ${batch.files.length === 1 ? 'file' : 'files'} → ${batch.peerIds.length} ${batch.peerIds.length === 1 ? 'device' : 'devices'}`
              : `From ${batch.senderName} (${batch.files.length} ${batch.files.length === 1 ? 'file' : 'files'})`}
          </span>

          <span
            className={`rounded-full border px-2 py-0.5 text-[10px] font-medium capitalize ${statusPillStyle(
              batch.status,
            )}`}
          >
            {batch.status}
          </span>

          {batch.saveMode && (
            <span className="hidden rounded-md border border-slate-800 bg-slate-900 px-1.5 py-0.5 font-mono text-[10px] text-slate-400 sm:inline">
              {batch.saveMode}
            </span>
          )}
        </div>

        {/* Batch Controls */}
        <div className="flex items-center gap-1.5">
          {!isTerminal && (
            <>
              {batch.status === 'paused' ? (
                <button
                  type="button"
                  onClick={() => onResume(batch.batchId)}
                  className="inline-flex items-center gap-1 rounded-lg border border-cyan-500/40 bg-cyan-500/15 px-2.5 py-1 text-[11px] font-medium text-cyan-200 hover:bg-cyan-500/25"
                >
                  <Play className="h-3 w-3" aria-hidden="true" />
                  <span>Resume</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => onPause(batch.batchId)}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-800"
                >
                  <Pause className="h-3 w-3" aria-hidden="true" />
                  <span>Pause</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => onCancel(batch.batchId)}
                className="rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-slate-400 hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-300"
              >
                Cancel
              </button>
            </>
          )}
        </div>
      </div>

      {/* Batch Progress Metrics */}
      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="mono-metric text-slate-300">
          {formatBytes(safeTransferredBytes)}{' '}
          <span className="text-slate-500">/ {formatBytes(safeTotalBytes)}</span>
        </div>
        <div className="flex items-center gap-3 text-[11px]">
          <span className="mono-metric font-semibold text-cyan-300">
            {percent.toFixed(1)}%
          </span>
          {batch.status === 'transferring' && (
            <>
              <span className="mono-metric inline-flex items-center gap-1 text-slate-300">
                {safeNonNegative(batch.speedBps) > 0 && (
                  <span
                    className="inline-flex items-center -space-x-1.5 text-cyan-400"
                    aria-hidden="true"
                  >
                    <ChevronRight
                      className="wm-packet-chevron h-3 w-3"
                      style={{ animationDelay: '0ms' }}
                    />
                    <ChevronRight
                      className="wm-packet-chevron h-3 w-3"
                      style={{ animationDelay: '160ms' }}
                    />
                    <ChevronRight
                      className="wm-packet-chevron h-3 w-3"
                      style={{ animationDelay: '320ms' }}
                    />
                  </span>
                )}
                <span>{formatSpeed(batch.speedBps)}</span>
              </span>
              <span className="mono-metric text-slate-400">
                ETA {formatEta(batch.etaSeconds)}
              </span>
            </>
          )}
        </div>
      </div>

      <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-slate-800/90">
        <div
          className={`h-full w-full rounded-full transition-transform duration-200 ease-out will-change-transform ${
            batch.status === 'transferring' ? 'wm-progress-shimmer ' : ''
          }${
            batch.status === 'completed'
              ? 'bg-emerald-400'
              : batch.status === 'error'
                ? 'bg-rose-500'
                : batch.status === 'paused'
                  ? 'bg-amber-400'
                  : 'bg-gradient-to-r from-cyan-500 to-emerald-400'
          }`}
          style={{ transform: `translate3d(${percent - 100}%, 0, 0)` }}
        />
      </div>

      {/* Nested File Tree */}
      {expanded && (
        <div className="mt-3 max-h-72 space-y-1.5 overflow-y-auto pr-1">
          {renderTree(tree)}
        </div>
      )}
    </div>
  );
};

export const TransferQueue: React.FC<TransferQueueProps> = ({
  pendingOffers,
  transfers,
  capabilities,
  onAcceptOffer,
  onRejectOffer,
  onPauseTransfer,
  onResumeTransfer,
  onCancelTransfer,
  onClearCompleted,
}) => {
  const [acceptingId, setAcceptingId] = useState<string | null>(null);
  const [filter, setFilter] = useState<QueueFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [autoAccept, setAutoAccept] = useState(false);
  const [folderReady, setFolderReady] = useState(() => hasCachedSaveFolder());
  const autoAcceptedRef = useRef<Set<string>>(new Set());

  const activeCount = useMemo(
    () => transfers.filter((b) => isBatchActive(b.status)).length,
    [transfers],
  );

  const completedCount = useMemo(
    () => transfers.filter((b) => isBatchTerminal(b.status)).length,
    [transfers],
  );

  const hasMultiFileBatch = useMemo(
    () =>
      transfers.some((b) => b.files.length > 1) ||
      transfers.reduce((sum, b) => sum + b.files.length, 0) > 1,
    [transfers],
  );

  const filteredTransfers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return transfers.filter((batch) => {
      if (filter === 'active' && !isBatchActive(batch.status)) return false;
      if (filter === 'completed' && !isBatchTerminal(batch.status)) return false;
      if (q) {
        return batch.files.some((f) => f.relativePath.toLowerCase().includes(q));
      }
      return true;
    });
  }, [transfers, filter, searchQuery]);

  const handleAccept = useCallback(
    async (batchId: string, mode?: SaveMode): Promise<void> => {
      setAcceptingId(batchId);
      try {
        await onAcceptOffer(batchId, mode);
        setFolderReady(hasCachedSaveFolder());
      } finally {
        setAcceptingId((curr) => (curr === batchId ? null : curr));
      }
    },
    [onAcceptOffer],
  );

  const handleToggleAutoAccept = async (): Promise<void> => {
    if (autoAccept) {
      setAutoAccept(false);
      return;
    }
    if (capabilities.supportsDirectDisk && !hasCachedSaveFolder()) {
      const granted = await requestSaveFolderAccess();
      setFolderReady(granted);
      if (!granted) return;
    }
    setAutoAccept(true);
  };

  useEffect(() => {
    if (!autoAccept || acceptingId !== null || pendingOffers.length === 0) return;
    if (capabilities.supportsDirectDisk && !hasCachedSaveFolder()) return;

    const nextOffer = pendingOffers.find((o) => !autoAcceptedRef.current.has(o.batchId));
    if (!nextOffer) return;

    autoAcceptedRef.current.add(nextOffer.batchId);
    void handleAccept(nextOffer.batchId, capabilities.recommendedMode);
  }, [
    acceptingId,
    autoAccept,
    capabilities.recommendedMode,
    capabilities.supportsDirectDisk,
    handleAccept,
    pendingOffers,
  ]);

  return (
    <section className="wm-card rounded-2xl p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-200">
            Transfers
          </h2>
          <span className="mono-metric rounded-full border border-slate-800 bg-slate-950 px-2 py-0.5 text-[11px] text-slate-300">
            {transfers.length}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void handleToggleAutoAccept()}
            className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium ${
              autoAccept
                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200'
                : 'border-slate-800 bg-slate-950 text-slate-300 hover:border-cyan-500/40 hover:text-cyan-200'
            }`}
            title={
              capabilities.supportsDirectDisk
                ? 'Grant Downloads folder access once and automatically save all incoming files into new WarpMesh subfolders'
                : 'Automatically download incoming files to your Downloads folder'
            }
          >
            {autoAccept
              ? 'Auto-Save Incoming: ON'
              : folderReady
                ? 'Auto-Save Incoming: OFF'
                : 'Enable Auto-Save to Downloads'}
          </button>
          {transfers.length > 0 && (
            <div className="flex items-center gap-0.5 rounded-lg border border-slate-800 bg-slate-950 p-0.5 text-[11px]">
              {(
                [
                  { id: 'all', label: `All (${transfers.length})` },
                  { id: 'active', label: `Active (${activeCount})` },
                  { id: 'completed', label: `Done (${completedCount})` },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setFilter(tab.id)}
                  className={`rounded-md px-2 py-0.5 font-medium ${
                    filter === tab.id
                      ? 'bg-cyan-500/20 text-cyan-200'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          )}

          {completedCount > 0 && (
            <button
              type="button"
              onClick={onClearCompleted}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1 text-[11px] font-medium text-slate-300 hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-200"
            >
              <Trash2 className="h-3 w-3" aria-hidden="true" />
              <span>Clear Done</span>
            </button>
          )}
        </div>
      </div>

      {/* Filename Search Bar when batches have multiple files or a query is active */}
      {(hasMultiFileBatch || searchQuery.length > 0) && (
        <div className="mb-3 flex items-center gap-2">
          <div className="relative flex-1">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500"
              aria-hidden="true"
            />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter files by name or folder path…"
              className="w-full rounded-lg border border-slate-800 bg-slate-950/90 py-1.5 pl-8 pr-8 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-500/60 focus:outline-none"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:text-slate-200"
                aria-label="Clear filename search"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Prominent Incoming Pending Offers Banner */}
      {pendingOffers.length > 0 && (
        <div className="mb-4 space-y-2.5">
          {pendingOffers.map((offer) => {
            const busy = acceptingId === offer.batchId;
            return (
              <div
                key={offer.batchId}
                className="wm-offer-enter rounded-xl border border-cyan-400/45 bg-gradient-to-br from-cyan-500/15 via-slate-900/90 to-emerald-500/10 p-4 shadow-[0_0_28px_rgba(34,211,238,0.12)]"
              >
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex items-center gap-2">
                      <span className="wm-live-dot inline-flex h-2 w-2 rounded-full bg-cyan-400 text-cyan-400" />
                      <h3 className="text-xs font-semibold text-cyan-100">
                        Incoming Files from {offer.senderName}
                      </h3>
                    </div>

                    <p className="text-xs text-slate-200">
                      <span className="mono-metric font-semibold text-white">
                        {offer.files.length}{' '}
                        {offer.files.length === 1 ? 'file' : 'files'}
                      </span>{' '}
                      •{' '}
                      <span className="mono-metric font-semibold text-cyan-300">
                        {formatBytes(offer.totalBytes)}
                      </span>
                    </p>

                    <div className="flex flex-wrap gap-1">
                      {offer.files.slice(0, 4).map((f) => (
                        <span
                          key={f.fileId}
                          className="max-w-[220px] truncate rounded-md border border-slate-700/80 bg-slate-950/85 px-2 py-0.5 font-mono text-[10px] text-slate-300"
                          title={f.relativePath}
                        >
                          {f.relativePath}
                        </span>
                      ))}
                      {offer.files.length > 4 && (
                        <span className="rounded-md border border-slate-700/80 bg-slate-950/85 px-2 py-0.5 font-mono text-[10px] text-slate-400">
                          +{offer.files.length - 4} more
                        </span>
                      )}
                    </div>

                    <p className="flex items-center gap-1.5 pt-0.5 text-[11px] text-slate-400">
                      <HardDrive className="h-3.5 w-3.5 shrink-0 text-emerald-400" aria-hidden="true" />
                      {capabilities.supportsDirectDisk ? (
                        <span>
                          <strong className="font-medium text-emerald-300">Auto-Folder Save:</strong>{' '}
                          automatically creates a new <code className="text-slate-300">WarpMesh</code> folder inside your Downloads folder.
                        </span>
                      ) : (
                        <span>
                          <strong className="font-medium text-emerald-300">Direct Download:</strong>{' '}
                          saves straight into your device&apos;s Downloads folder.
                        </span>
                      )}
                    </p>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    {capabilities.supportsDirectDisk ? (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void handleAccept(offer.batchId, 'direct-disk')
                          }
                          className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-400 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-cyan-300 disabled:opacity-50"
                        >
                          <FolderDown className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>
                            {busy
                              ? 'Saving…'
                              : folderReady
                                ? 'Auto-Save to Downloads'
                                : 'Save to Downloads (Auto Folder)'}
                          </span>
                        </button>
                        {capabilities.supportsOPFS && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleAccept(offer.batchId, 'opfs')}
                            className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50"
                            title="Stream into browser Origin Private File System fallback"
                          >
                            OPFS Fallback
                          </button>
                        )}
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void handleAccept(
                              offer.batchId,
                              capabilities.recommendedMode,
                            )
                          }
                          className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-400 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-cyan-300 disabled:opacity-50"
                        >
                          <FolderDown className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>
                            {busy
                              ? 'Downloading…'
                              : 'Download to Device'}
                          </span>
                        </button>
                        {capabilities.recommendedMode !== 'zip-stream' && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void handleAccept(offer.batchId, 'zip-stream')
                            }
                            className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50"
                          >
                            ZIP Stream
                          </button>
                        )}
                      </>
                    )}

                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onRejectOffer(offer.batchId)}
                      className="rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-2 text-xs font-medium text-rose-200 hover:bg-rose-500/25 disabled:opacity-50"
                    >
                      Reject
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Active & Completed Batches */}
      {transfers.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-800 bg-slate-950/60 px-4 py-8 text-center text-xs text-slate-500">
          No transfers yet. Drop files above or accept an incoming transfer to begin streaming.
        </div>
      ) : filteredTransfers.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-800 bg-slate-950/60 px-4 py-7 text-center text-xs text-slate-500">
          <p>
            No transfers match the current filter{searchQuery.trim() ? ` "${searchQuery.trim()}"` : ''}.
          </p>
          {(filter !== 'all' || searchQuery.trim().length > 0) && (
            <button
              type="button"
              onClick={() => {
                setFilter('all');
                setSearchQuery('');
              }}
              className="mt-2.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1 text-[11px] font-medium text-cyan-200 hover:border-cyan-500/50 hover:bg-slate-800"
            >
              Reset Filter & Search
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {filteredTransfers.map((batch) => (
            <BatchCard
              key={batch.batchId}
              batch={batch}
              searchQuery={searchQuery}
              onPause={onPauseTransfer}
              onResume={onResumeTransfer}
              onCancel={onCancelTransfer}
            />
          ))}
        </div>
      )}
    </section>
  );
};
