import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Clipboard,
  File as FileIcon,
  FilePlus2,
  FolderOpen,
  FolderPlus,
  Loader2,
  Send,
  UploadCloud,
  X,
} from 'lucide-react';
import {
  collectFromDataTransfer,
  collectFromFileList,
  pickDirectory,
  pickFiles,
} from '../core/FileSystemEngine';
import type { LocalFileEntry, PeerInfo } from '../types';

export interface DropZoneProps {
  peers: PeerInfo[];
  onSendFiles: (entries: LocalFileEntry[], targetPeerIds?: string[]) => Promise<void>;
  onSendClipboardText: (text: string) => void;
}

interface TreeNode {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  fileCount: number;
  entryIndex?: number;
  entryKey?: string;
  children: TreeNode[];
}

const IMAGE_EXT_REGEX = /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i;
const MAX_INDENT_DEPTH = 6;

function isPreviewableImage(file: File, relativePath: string): boolean {
  if (file.type.startsWith('image/')) return true;
  return IMAGE_EXT_REGEX.test(relativePath);
}

function entryCacheKey(entry: LocalFileEntry): string {
  return `${entry.fileId}:${entry.relativePath}:${entry.size}:${entry.lastModified}`;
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

function isEditableElement(target: EventTarget | null): boolean {
  if (!target) return false;
  let el: HTMLElement | null = null;
  if (target instanceof HTMLElement) {
    el = target;
  } else if (target instanceof Node) {
    el = target.parentElement;
  }
  if (!el) return false;
  if (
    el.tagName === 'INPUT' ||
    el.tagName === 'TEXTAREA' ||
    el.tagName === 'SELECT' ||
    el.isContentEditable
  ) {
    return true;
  }
  return Boolean(
    el.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]'),
  );
}

function buildFileTree(entries: LocalFileEntry[]): TreeNode[] {
  const rootMap = new Map<string, TreeNode>();

  const getOrCreateChild = (
    siblings: Map<string, TreeNode>,
    mapKey: string,
    name: string,
    path: string,
    isDir: boolean,
  ): TreeNode => {
    let node = siblings.get(mapKey);
    if (!node) {
      node = {
        name,
        path,
        isDir,
        size: 0,
        fileCount: 0,
        children: [],
      };
      siblings.set(mapKey, node);
    }
    return node;
  };

  const childMaps = new WeakMap<TreeNode, Map<string, TreeNode>>();

  entries.forEach((entry, idx) => {
    const normalized = entry.relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
    const parts = normalized.split('/').filter(Boolean);
    if (parts.length === 0) return;

    let currentMap = rootMap;
    let accumPath = '';

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      accumPath = accumPath ? `${accumPath}/${part}` : part;
      const isFile = i === parts.length - 1;
      const mapKey = isFile ? `f:${entry.fileId}:${part}` : `d:${part}`;
      const node = getOrCreateChild(currentMap, mapKey, part, accumPath, !isFile);
      node.size += Number.isFinite(entry.size) && entry.size > 0 ? entry.size : 0;
      node.fileCount += 1;

      if (isFile) {
        node.entryIndex = idx;
        node.entryKey = entryCacheKey(entry);
      } else {
        let nextMap = childMaps.get(node);
        if (!nextMap) {
          nextMap = new Map<string, TreeNode>();
          childMaps.set(node, nextMap);
        }
        currentMap = nextMap;
      }
    }
  });

  const finalize = (map: Map<string, TreeNode>): TreeNode[] => {
    const list = Array.from(map.values());
    list.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const node of list) {
      const sub = childMaps.get(node);
      if (sub) {
        node.children = finalize(sub);
      }
    }
    return list;
  };

  return finalize(rootMap);
}

export const DropZone: React.FC<DropZoneProps> = ({
  peers,
  onSendFiles,
  onSendClipboardText,
}) => {
  const [staged, setStaged] = useState<LocalFileEntry[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [isScanning, setIsScanning] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());
  const [clipInput, setClipInput] = useState('');
  const [thumbUrls, setThumbUrls] = useState<Record<string, string>>({});
  const [autoSendOnConnect, setAutoSendOnConnect] = useState(true);

  const thumbMapRef = useRef<Map<string, string>>(new Map());
  const prevAuthCountRef = useRef(0);

  // Manage object URLs for staged image previews & revoke cleanly on removal/clear/unmount
  useEffect(() => {
    const activeKeys = new Set<string>();
    const map = thumbMapRef.current;
    let changed = false;

    for (const entry of staged) {
      const key = entryCacheKey(entry);
      activeKeys.add(key);
      if (!map.has(key) && isPreviewableImage(entry.file, entry.relativePath)) {
        try {
          if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
            const url = URL.createObjectURL(entry.file);
            map.set(key, url);
            changed = true;
          }
        } catch {
          // Ignore environments without createObjectURL
        }
      }
    }

    for (const [key, url] of Array.from(map.entries())) {
      if (!activeKeys.has(key)) {
        if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
          URL.revokeObjectURL(url);
        }
        map.delete(key);
        changed = true;
      }
    }

    if (changed) {
      setThumbUrls(Object.fromEntries(map.entries()));
    }
  }, [staged]);

  useEffect(() => {
    const map = thumbMapRef.current;
    return () => {
      if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        for (const url of map.values()) {
          URL.revokeObjectURL(url);
        }
      }
      map.clear();
    };
  }, []);

  const authenticatedPeers = useMemo(
    () => peers.filter((p) => p.authState === 'authenticated'),
    [peers],
  );

  const selectedPeers = useMemo(() => {
    const explicit = authenticatedPeers.filter((p) => p.selectedAsTarget);
    return explicit.length > 0 ? explicit : authenticatedPeers;
  }, [authenticatedPeers]);

  const totalSize = useMemo(
    () =>
      staged.reduce(
        (sum, entry) =>
          sum + (Number.isFinite(entry.size) && entry.size > 0 ? entry.size : 0),
        0,
      ),
    [staged],
  );

  const tree = useMemo(() => buildFileTree(staged), [staged]);

  const appendEntries = useCallback((incoming: LocalFileEntry[]) => {
    if (incoming.length === 0) return;
    setStaged((prev) => {
      const existingKeys = new Set(
        prev.map((item) => `${item.relativePath}:${item.size}:${item.lastModified}`),
      );
      const next = [...prev];
      let nextId = prev.reduce((max, e) => Math.max(max, e.fileId), 0) + 1;
      for (const item of incoming) {
        const key = `${item.relativePath}:${item.size}:${item.lastModified}`;
        if (!existingKeys.has(key)) {
          existingKeys.add(key);
          next.push({ ...item, fileId: nextId++ });
        }
      }
      return next;
    });
  }, []);

  // Global Ctrl+V / Cmd+V handler for files/images or text clipboard sharing
  // Never hijack pastes while focused inside any input, textarea, select, or contenteditable.
  useEffect(() => {
    const handlePaste = (event: ClipboardEvent): void => {
      if (
        isEditableElement(event.target) ||
        isEditableElement(typeof document !== 'undefined' ? document.activeElement : null)
      ) {
        return;
      }

      const dt = event.clipboardData;
      if (!dt) return;

      if (dt.files && dt.files.length > 0) {
        event.preventDefault();
        const entries = collectFromFileList(dt.files);
        appendEntries(entries);
        return;
      }

      const text = dt.getData('text/plain');
      if (text && text.trim().length > 0) {
        event.preventDefault();
        onSendClipboardText(text);
      }
    };

    window.addEventListener('paste', handlePaste);
    return () => window.removeEventListener('paste', handlePaste);
  }, [appendEntries, onSendClipboardText]);

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>): void => {
    e.preventDefault();
    e.stopPropagation();
    if (!isDragging) setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>): void => {
    e.preventDefault();
    e.stopPropagation();
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setIsDragging(false);
  };

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>): Promise<void> => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    setIsScanning(true);
    try {
      const collected = await collectFromDataTransfer(e.dataTransfer);
      appendEntries(collected);
    } catch {
      // Ignore unreadable drop payloads
    } finally {
      setIsScanning(false);
    }
  };

  const handlePickFiles = async (): Promise<void> => {
    setIsScanning(true);
    try {
      const picked = await pickFiles();
      appendEntries(picked);
    } catch {
      // User cancelled picker
    } finally {
      setIsScanning(false);
    }
  };

  const handlePickDirectory = async (): Promise<void> => {
    setIsScanning(true);
    try {
      const picked = await pickDirectory();
      appendEntries(picked);
    } catch {
      // User cancelled picker
    } finally {
      setIsScanning(false);
    }
  };

  const handleSendStaged = useCallback(async (): Promise<void> => {
    if (staged.length === 0 || selectedPeers.length === 0 || isSending) return;
    setIsSending(true);
    try {
      const targetIds = selectedPeers.map((p) => p.peerId);
      await onSendFiles(staged, targetIds);
      setStaged([]);
      setExpandedDirs(new Set());
    } finally {
      setIsSending(false);
    }
  }, [isSending, onSendFiles, selectedPeers, staged]);

  useEffect(() => {
    const prevCount = prevAuthCountRef.current;
    const nextCount = authenticatedPeers.length;
    prevAuthCountRef.current = nextCount;

    if (
      prevCount === 0 &&
      nextCount > 0 &&
      autoSendOnConnect &&
      staged.length > 0 &&
      selectedPeers.length > 0 &&
      !isSending
    ) {
      void handleSendStaged();
    }
  }, [
    authenticatedPeers.length,
    autoSendOnConnect,
    handleSendStaged,
    isSending,
    selectedPeers.length,
    staged.length,
  ]);

  const toggleDir = (path: string): void => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const removeStagedFile = (entryIndex: number): void => {
    setStaged((prev) => prev.filter((_, idx) => idx !== entryIndex));
  };

  const handleClipboardSubmit = (e: React.FormEvent): void => {
    e.preventDefault();
    if (!clipInput.trim()) return;
    onSendClipboardText(clipInput);
    setClipInput('');
  };

  const renderTreeNodes = (nodes: TreeNode[], depth = 0): React.ReactNode => {
    const indentPx = Math.min(depth, MAX_INDENT_DEPTH) * 14 + 8;
    return nodes.map((node, idx) => {
      const isExpanded = expandedDirs.has(node.path);
      const previewUrl = node.entryKey ? thumbUrls[node.entryKey] : undefined;
      const reactKey = node.isDir
        ? `dir:${node.path}`
        : `file:${node.entryKey ?? node.path}`;
      return (
        <div key={reactKey}>
          <div
            className="wm-stagger-item group flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs hover:bg-slate-800/60"
            style={{
              paddingLeft: `${indentPx}px`,
              animationDelay: `${Math.min(idx, 10) * 28}ms`,
            }}
          >
            <div className="flex min-w-0 items-center gap-2">
              {node.isDir ? (
                <button
                  type="button"
                  onClick={() => toggleDir(node.path)}
                  className="flex min-w-0 items-center gap-1.5 text-left text-slate-200 hover:text-cyan-300"
                  title={node.path}
                >
                  {isExpanded ? (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
                  )}
                  <FolderOpen className="h-3.5 w-3.5 shrink-0 text-cyan-400" aria-hidden="true" />
                  <span className="truncate font-medium">{node.name}</span>
                  <span className="shrink-0 text-[10px] text-slate-500 tabular-nums">
                    ({node.fileCount} {node.fileCount === 1 ? 'file' : 'files'})
                  </span>
                </button>
              ) : (
                <>
                  {previewUrl ? (
                    <img
                      src={previewUrl}
                      alt={node.name}
                      className="h-9 w-9 shrink-0 rounded-md border border-slate-700/90 bg-slate-900 object-cover shadow-sm"
                    />
                  ) : (
                    <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-slate-800 bg-slate-900/90 text-slate-400">
                      <FileIcon className="h-3.5 w-3.5" aria-hidden="true" />
                    </div>
                  )}
                  <span className="truncate text-slate-200" title={node.path}>
                    {node.name}
                  </span>
                </>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <span className="mono-metric text-[11px] text-slate-400">
                {formatBytes(node.size)}
              </span>
              {!node.isDir && node.entryIndex !== undefined && (
                <button
                  type="button"
                  onClick={() => removeStagedFile(node.entryIndex!)}
                  className="rounded-md p-1 text-slate-500 hover:bg-rose-500/15 hover:text-rose-300"
                  title="Remove from staged batch"
                  aria-label={`Remove ${node.name}`}
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
          {node.isDir && isExpanded && renderTreeNodes(node.children, depth + 1)}
        </div>
      );
    });
  };

  return (
    <section className="wm-card rounded-2xl p-4">
      {/* Tactile Drag & Drop Surface */}
      <div
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={(e) => void handleDrop(e)}
        className={`relative flex flex-col items-center justify-center overflow-hidden rounded-xl border-2 border-dashed px-5 py-7 text-center transition-[transform,border-color,background-color] duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] ${
          isDragging
            ? 'scale-[1.012] wm-drop-beam border-emerald-400/90 bg-gradient-to-b from-cyan-500/15 to-emerald-500/10 shadow-[0_0_32px_rgba(34,211,238,0.22)]'
            : 'border-slate-700/80 bg-slate-950/65 hover:border-cyan-500/40 hover:bg-slate-950/80'
        }`}
      >
        {/* Crisp Drag-Over Overlay */}
        {isDragging && (
          <div className="wm-backdrop-enter pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center bg-slate-950/80 backdrop-blur-[2px]">
            <div className="wm-badge-pop mb-2 flex h-12 w-12 items-center justify-center rounded-2xl border border-emerald-400/50 bg-emerald-500/15 text-emerald-300 shadow-[0_0_24px_rgba(52,211,153,0.3)]">
              <UploadCloud className="h-6 w-6" aria-hidden="true" />
            </div>
            <p className="text-sm font-semibold text-emerald-200">
              Drop files or folders to stage
            </p>
            <p className="mt-0.5 text-xs text-cyan-200/80">
              Folder hierarchies and multi-terabyte files are streamed directly from disk
            </p>
          </div>
        )}

        <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-xl border border-slate-800 bg-slate-900/95 text-cyan-400 shadow-inner">
          {isScanning ? (
            <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
          ) : (
            <UploadCloud className="h-5 w-5" aria-hidden="true" />
          )}
        </div>

        <h2 className="text-sm font-semibold tracking-tight text-slate-100">
          {isScanning
            ? 'Scanning directory hierarchy…'
            : 'Drop files or nested folders to stream'}
        </h2>
        <p className="mt-1 max-w-md text-xs text-slate-400">
          Zero-RAM disk streaming for multi-terabyte archives and folders. Press{' '}
          <kbd className="rounded border border-slate-700/90 bg-slate-900 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
            Ctrl+V
          </kbd>{' '}
          anywhere to paste files, screenshots, or text.
        </p>

        <div className="mt-4 flex flex-wrap items-center justify-center gap-2.5">
          <button
            type="button"
            onClick={() => void handlePickFiles()}
            disabled={isScanning}
            className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-500/40 bg-cyan-500/15 px-3.5 py-2 text-xs font-semibold text-cyan-100 hover:bg-cyan-500/25 active:scale-[0.98] disabled:opacity-50"
          >
            <FilePlus2 className="h-3.5 w-3.5 text-cyan-300" aria-hidden="true" />
            <span>Add Files</span>
          </button>

          <button
            type="button"
            onClick={() => void handlePickDirectory()}
            disabled={isScanning}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/90 bg-slate-900 px-3.5 py-2 text-xs font-semibold text-slate-100 hover:border-cyan-500/45 hover:bg-slate-800 active:scale-[0.98] disabled:opacity-50"
          >
            <FolderPlus className="h-3.5 w-3.5 text-cyan-400" aria-hidden="true" />
            <span>Add Folder</span>
          </button>
        </div>
      </div>

      {/* Staged Batch Hierarchy Preview */}
      {staged.length > 0 && (
        <div className="wm-modal-enter mt-3.5 rounded-xl border border-slate-800/90 bg-slate-950/90 p-3">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-2.5">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-semibold text-slate-100">
                Staged to Send
              </span>
              <span className="mono-metric rounded-full border border-cyan-500/30 bg-cyan-500/10 px-2 py-0.5 text-[11px] font-medium text-cyan-300">
                {staged.length} {staged.length === 1 ? 'file' : 'files'}
              </span>
              <span className="mono-metric text-slate-300">
                {formatBytes(totalSize)}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {authenticatedPeers.length === 0 && (
                <button
                  type="button"
                  onClick={() => setAutoSendOnConnect((v) => !v)}
                  className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-medium ${
                    autoSendOnConnect
                      ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200'
                      : 'border-slate-800 bg-slate-900 text-slate-400 hover:text-slate-200'
                  }`}
                  title="Automatically start sending as soon as a device connects"
                >
                  {autoSendOnConnect ? 'Auto-send on pair: ON' : 'Auto-send on pair: OFF'}
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setStaged([]);
                  setExpandedDirs(new Set());
                }}
                className="rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-300 hover:border-slate-700 hover:bg-slate-800 hover:text-slate-100"
              >
                Clear
              </button>
              <button
                type="button"
                onClick={() => void handleSendStaged()}
                disabled={selectedPeers.length === 0 || isSending}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold ${
                  selectedPeers.length === 0
                    ? 'cursor-not-allowed border border-amber-500/30 bg-amber-500/10 text-amber-200/90'
                    : 'bg-cyan-400 text-slate-950 hover:bg-cyan-300 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-60'
                }`}
              >
                {isSending ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    <span>Sending…</span>
                  </>
                ) : selectedPeers.length === 0 ? (
                  <span>Waiting for a device to connect…</span>
                ) : (
                  <>
                    <Send className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>
                      Send to {selectedPeers.length}{' '}
                      {selectedPeers.length === 1 ? 'Device' : 'Devices'}
                    </span>
                  </>
                )}
              </button>
            </div>
          </div>

          {authenticatedPeers.length === 0 && (
            <div className="mb-2.5 flex items-center justify-between gap-2 rounded-lg border border-amber-500/20 bg-amber-500/5 px-2.5 py-1.5 text-[11px] text-amber-200/90">
              <span>
                <strong className="mono-metric font-semibold text-amber-100">
                  {staged.length} {staged.length === 1 ? 'file' : 'files'} ({formatBytes(totalSize)})
                </strong>{' '}
                queued and ready — scan the QR code or share the room link to send as soon as a device pairs.
              </span>
            </div>
          )}

          <div className="max-h-52 overflow-y-auto pr-1">
            {renderTreeNodes(tree)}
          </div>
        </div>
      )}

      {/* Sleek Inline Room Clipboard Quick-Send Bar */}
      <form
        onSubmit={handleClipboardSubmit}
        className="mt-3.5 flex items-center gap-2 rounded-xl border border-slate-800/90 bg-slate-950/85 p-1.5 focus-within:border-cyan-500/50"
      >
        <div className="hidden items-center gap-1.5 pl-2 text-[11px] font-medium text-slate-400 sm:flex">
          <Clipboard className="h-3.5 w-3.5 text-cyan-400" aria-hidden="true" />
          <span>Room Clipboard</span>
        </div>
        <input
          type="text"
          value={clipInput}
          onChange={(e) => setClipInput(e.target.value)}
          placeholder="Paste a link or note to send instantly to connected devices…"
          className="min-w-0 flex-1 bg-transparent px-2 py-1 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none"
        />
        <kbd className="hidden rounded border border-slate-800 bg-slate-900 px-1.5 py-0.5 font-mono text-[10px] text-slate-400 md:inline-block">
          Ctrl+V
        </kbd>
        <button
          type="submit"
          disabled={!clipInput.trim() || authenticatedPeers.length === 0}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-slate-700/90 bg-slate-800/90 px-3 py-1.5 text-xs font-medium text-slate-100 hover:border-cyan-500/50 hover:bg-slate-700 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-45"
        >
          <Send className="h-3 w-3" aria-hidden="true" />
          <span>Send</span>
        </button>
      </form>
    </section>
  );
};
