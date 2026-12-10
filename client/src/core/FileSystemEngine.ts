import { downloadZip } from 'client-zip';
import type {
  BrowserCapabilities,
  FileManifestEntry,
  LocalFileEntry,
  SaveMode,
} from '../types';

// Minimal ambient File System Access API augmentations for strict TS builds
interface DirectoryPickerOptions {
  id?: string;
  mode?: 'read' | 'readwrite';
  startIn?: 'desktop' | 'documents' | 'downloads' | 'music' | 'pictures' | 'videos';
}

interface WindowWithFS extends Window {
  showDirectoryPicker?: (options?: DirectoryPickerOptions) => Promise<FileSystemDirectoryHandle>;
}

interface FileSystemWritableLike extends FileSystemWritableFileStream {
  seek(position: number): Promise<void>;
}

interface FileSystemFileHandleWithWritable extends FileSystemFileHandle {
  createWritable(options?: { keepExistingData?: boolean }): Promise<FileSystemWritableLike>;
}

interface DirectoryHandleAsyncIterable extends FileSystemDirectoryHandle {
  values?: () => AsyncIterableIterator<FileSystemHandle>;
  entries?: () => AsyncIterableIterator<[string, FileSystemHandle]>;
}

interface WebkitEntry {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  fullPath: string;
}

interface WebkitFileEntry extends WebkitEntry {
  file: (success: (file: File) => void, error?: (err: DOMException) => void) => void;
}

interface WebkitDirectoryReader {
  readEntries: (
    success: (entries: WebkitEntry[]) => void,
    error?: (err: DOMException) => void
  ) => void;
}

interface WebkitDirectoryEntry extends WebkitEntry {
  createReader: () => WebkitDirectoryReader;
}

export function detectBrowserCapabilities(): BrowserCapabilities {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  let browserName = 'Unknown Browser';
  if (/Edg\//.test(ua)) browserName = 'Microsoft Edge';
  else if (/OPR\/|Opera/.test(ua)) browserName = 'Opera';
  else if (/Chrome\//.test(ua) && !/Edg\//.test(ua)) browserName = 'Chrome / Chromium';
  else if (/Firefox\//.test(ua)) browserName = 'Firefox';
  else if (/Safari\//.test(ua) && !/Chrome\//.test(ua)) browserName = 'Safari';

  const win = typeof window !== 'undefined' ? (window as WindowWithFS) : undefined;
  const supportsDirectDisk = typeof win?.showDirectoryPicker === 'function';
  const supportsOPFS =
    typeof navigator !== 'undefined' &&
    typeof navigator.storage?.getDirectory === 'function';
  const supportsWakeLock =
    typeof navigator !== 'undefined' && 'wakeLock' in navigator;
  const supportsWebCrypto =
    typeof crypto !== 'undefined' && typeof crypto.subtle !== 'undefined';

  let recommendedMode: SaveMode = 'zip-stream';
  let notice: string | undefined;

  if (supportsDirectDisk) {
    recommendedMode = 'direct-disk';
  } else if (supportsOPFS) {
    recommendedMode = 'opfs';
    notice = `Incoming files will download automatically to your device's Downloads folder.`;
  } else {
    recommendedMode = 'zip-stream';
    notice = `Incoming files will download straight to your device's Downloads folder.`;
  }

  return {
    browserName,
    supportsDirectDisk,
    supportsOPFS,
    supportsWakeLock,
    supportsWebCrypto,
    recommendedMode,
    notice,
  };
}

export function sanitizeRelativePath(rawPath: string): string[] {
  if (typeof rawPath !== 'string') {
    return ['unnamed_file'];
  }
  // Remove null bytes first so crafted segments like "..\0" are properly blocked
  const normalized = rawPath
    .replace(/\u0000/g, '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  const rawSegments = normalized.split('/');
  const safe: string[] = [];

  for (const segment of rawSegments) {
    const trimmed = segment.trim();
    if (!trimmed || trimmed === '.' || trimmed === '..') {
      continue;
    }
    // Strip control chars (including DEL) and illegal filename characters
    const cleaned = trimmed.replace(/[<>:"|?*\u0001-\u001f\u007f]/g, '_').trim();
    if (cleaned.length > 0 && cleaned !== '.' && cleaned !== '..') {
      safe.push(cleaned);
    }
  }

  return safe.length > 0 ? safe : ['unnamed_file'];
}

let nextLocalFileId = 1;

function allocFileId(): number {
  const id = nextLocalFileId;
  nextLocalFileId = (nextLocalFileId % 0x7fffffff) + 1;
  return id;
}

function readAllDirectoryEntries(reader: WebkitDirectoryReader): Promise<WebkitEntry[]> {
  return new Promise((resolve, reject) => {
    const all: WebkitEntry[] = [];
    const readBatch = () => {
      reader.readEntries(
        (batch) => {
          if (batch.length === 0) {
            resolve(all);
          } else {
            all.push(...batch);
            readBatch();
          }
        },
        (err) => reject(err)
      );
    };
    readBatch();
  });
}

async function traverseWebkitEntry(
  entry: WebkitEntry,
  prefix: string,
  out: LocalFileEntry[]
): Promise<void> {
  if (entry.isFile) {
    const fileEntry = entry as WebkitFileEntry;
    const file = await new Promise<File>((resolve, reject) => {
      fileEntry.file(resolve, reject);
    });
    const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    out.push({
      fileId: allocFileId(),
      file,
      relativePath: relPath,
      size: file.size,
      lastModified: file.lastModified,
    });
    return;
  }

  if (entry.isDirectory) {
    const dirEntry = entry as WebkitDirectoryEntry;
    const reader = dirEntry.createReader();
    const children = await readAllDirectoryEntries(reader);
    const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
    for (const child of children) {
      await traverseWebkitEntry(child, nextPrefix, out);
    }
  }
}

export async function collectFromDataTransfer(
  dataTransfer: DataTransfer
): Promise<LocalFileEntry[]> {
  const items = Array.from(dataTransfer.items ?? []);
  const entries: WebkitEntry[] = [];

  for (const item of items) {
    const maybeGetEntry = (
      item as DataTransferItem & { webkitGetAsEntry?: () => WebkitEntry | null }
    ).webkitGetAsEntry;
    if (typeof maybeGetEntry === 'function') {
      const entry = maybeGetEntry.call(item);
      if (entry) {
        entries.push(entry);
      }
    }
  }

  if (entries.length > 0) {
    const collected: LocalFileEntry[] = [];
    for (const entry of entries) {
      await traverseWebkitEntry(entry, '', collected);
    }
    return collected;
  }

  return collectFromFileList(dataTransfer.files);
}

export function collectFromFileList(files: FileList | File[]): LocalFileEntry[] {
  const list = Array.from(files);
  return list.map((file) => {
    const rel =
      (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    return {
      fileId: allocFileId(),
      file,
      relativePath: rel,
      size: file.size,
      lastModified: file.lastModified,
    };
  });
}

async function traverseDirectoryHandle(
  dirHandle: FileSystemDirectoryHandle,
  prefix: string,
  out: LocalFileEntry[]
): Promise<void> {
  const iterable = dirHandle as DirectoryHandleAsyncIterable;
  if (typeof iterable.values !== 'function') return;

  for await (const handle of iterable.values()) {
    const relPath = prefix ? `${prefix}/${handle.name}` : handle.name;
    if (handle.kind === 'file') {
      const file = await (handle as FileSystemFileHandle).getFile();
      out.push({
        fileId: allocFileId(),
        file,
        relativePath: relPath,
        size: file.size,
        lastModified: file.lastModified,
      });
    } else if (handle.kind === 'directory') {
      await traverseDirectoryHandle(handle as FileSystemDirectoryHandle, relPath, out);
    }
  }
}

export function pickFiles(): Promise<LocalFileEntry[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.style.display = 'none';

    const cleanup = () => {
      input.remove();
    };

    input.onchange = () => {
      const files = input.files ? collectFromFileList(input.files) : [];
      cleanup();
      resolve(files);
    };

    input.oncancel = () => {
      cleanup();
      resolve([]);
    };

    document.body.appendChild(input);
    input.click();
  });
}

export async function pickDirectory(): Promise<LocalFileEntry[]> {
  const win = window as WindowWithFS;
  if (typeof win.showDirectoryPicker === 'function') {
    try {
      const dirHandle = await win.showDirectoryPicker({ mode: 'read' });
      const collected: LocalFileEntry[] = [];
      await traverseDirectoryHandle(dirHandle, dirHandle.name, collected);
      return collected;
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return [];
      }
      // Fall through to input[webkitdirectory]
    }
  }

  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    (input as HTMLInputElement & { webkitdirectory?: boolean }).webkitdirectory = true;
    input.style.display = 'none';

    const cleanup = () => {
      input.remove();
    };

    input.onchange = () => {
      const files = input.files ? collectFromFileList(input.files) : [];
      cleanup();
      resolve(files);
    };

    input.oncancel = () => {
      cleanup();
      resolve([]);
    };

    document.body.appendChild(input);
    input.click();
  });
}

interface ManagedFileTarget {
  entry: FileManifestEntry;
  fileHandle: FileSystemFileHandleWithWritable | null;
  writable: FileSystemWritableLike | null;
  writeChain: Promise<void>;
  closed: boolean;
  // Fallback memory chunks used ONLY in zip-stream mode when OPFS is unavailable
  memoryChunks?: Array<{ offset: number; data: Uint8Array }>;
}

/**
 * Zero-RAM Direct-to-Disk Receiver Writer.
 * - `direct-disk`: streams chunks directly to user-selected OS directory via File System Access API.
 * - `opfs`: streams chunks to Origin Private File System, then triggers browser download on completion.
 * - `zip-stream`: streams received files into an uncompressed ZIP download via `client-zip`.
 */
let cachedSaveParentHandle: FileSystemDirectoryHandle | null = null;

export function hasCachedSaveFolder(): boolean {
  return cachedSaveParentHandle !== null;
}

export async function requestSaveFolderAccess(): Promise<boolean> {
  const win = typeof window !== 'undefined' ? (window as WindowWithFS) : undefined;
  if (typeof win?.showDirectoryPicker !== 'function') {
    return false;
  }
  try {
    cachedSaveParentHandle = await win.showDirectoryPicker({
      id: 'warpmesh-downloads',
      startIn: 'downloads',
      mode: 'readwrite',
    });
    return true;
  } catch {
    return false;
  }
}

function buildAutoSubfolderName(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `Transfer_${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
}

export class DiskBatchWriter {
  public readonly mode: SaveMode;
  private readonly batchId: string;
  private rootDirHandle: FileSystemDirectoryHandle | null = null;
  private opfsBatchDir: FileSystemDirectoryHandle | null = null;
  private readonly targets = new Map<number, ManagedFileTarget>();
  private aborted = false;

  constructor(batchId: string, mode: SaveMode) {
    this.batchId = batchId;
    this.mode = mode;
  }

  async initialize(files: FileManifestEntry[]): Promise<void> {
    if (this.mode === 'direct-disk') {
      const win = window as WindowWithFS;
      if (typeof win.showDirectoryPicker !== 'function') {
        throw new Error('File System Access API (showDirectoryPicker) is not supported in this browser.');
      }

      let parentHandle = cachedSaveParentHandle;
      if (parentHandle) {
        try {
          const warpmeshRoot = await parentHandle.getDirectoryHandle('WarpMesh', { create: true });
          this.rootDirHandle = await warpmeshRoot.getDirectoryHandle(buildAutoSubfolderName(), {
            create: true,
          });
        } catch {
          parentHandle = null;
          cachedSaveParentHandle = null;
        }
      }

      if (!this.rootDirHandle) {
        parentHandle = await win.showDirectoryPicker({
          id: 'warpmesh-downloads',
          startIn: 'downloads',
          mode: 'readwrite',
        });
        cachedSaveParentHandle = parentHandle;
        const warpmeshRoot = await parentHandle.getDirectoryHandle('WarpMesh', { create: true });
        this.rootDirHandle = await warpmeshRoot.getDirectoryHandle(buildAutoSubfolderName(), {
          create: true,
        });
      }
    } else if (this.mode === 'opfs' || this.mode === 'zip-stream') {
      if (typeof navigator !== 'undefined' && typeof navigator.storage?.getDirectory === 'function') {
        const opfsRoot = await navigator.storage.getDirectory();
        this.opfsBatchDir = await opfsRoot.getDirectoryHandle(`warpmesh_${this.batchId}`, {
          create: true,
        });
      }
    }

    for (const entry of files) {
      this.targets.set(entry.fileId, {
        entry,
        fileHandle: null,
        writable: null,
        writeChain: Promise.resolve(),
        closed: false,
        memoryChunks: this.mode === 'zip-stream' && !this.opfsBatchDir ? [] : undefined,
      });
    }
  }

  private async ensureWritable(target: ManagedFileTarget): Promise<FileSystemWritableLike | null> {
    if (target.writable) return target.writable;

    const baseDir = this.mode === 'direct-disk' ? this.rootDirHandle : this.opfsBatchDir;
    if (!baseDir) return null;

    const segments = sanitizeRelativePath(target.entry.relativePath);
    let currentDir = baseDir;
    for (let i = 0; i < segments.length - 1; i++) {
      currentDir = await currentDir.getDirectoryHandle(segments[i], { create: true });
    }

    const fileName = segments[segments.length - 1];
    const fileHandle = (await currentDir.getFileHandle(fileName, {
      create: true,
    })) as FileSystemFileHandleWithWritable;

    target.fileHandle = fileHandle;
    target.writable = await fileHandle.createWritable({ keepExistingData: true });
    return target.writable;
  }

  private async closeTargetWritable(target: ManagedFileTarget, abort: boolean): Promise<void> {
    if (!target.writable) return;
    const stream = target.writable;
    target.writable = null;
    try {
      if (abort) {
        await stream.abort();
      } else {
        await stream.close();
      }
    } catch {
      // Ignore already-closed/aborted stream errors
    }
  }

  /**
   * Serializes seek + write per file so concurrent chunks from parallel DataChannels never race.
   */
  writeChunk(fileId: number, byteOffset: bigint, payload: Uint8Array): Promise<void> {
    const target = this.targets.get(fileId);
    if (!target || target.closed || this.aborted) {
      return Promise.resolve();
    }

    // Clone payload slice so caller's buffer can be detached/reused safely
    const chunkCopy = new Uint8Array(payload.byteLength);
    chunkCopy.set(payload);

    const task = target.writeChain.then(async () => {
      if (target.closed || this.aborted) return;

      try {
        const writable = await this.ensureWritable(target);
        if (writable) {
          const offsetNum = Number(byteOffset);
          await writable.seek(offsetNum);
          await writable.write(chunkCopy);
        } else if (target.memoryChunks) {
          target.memoryChunks.push({ offset: Number(byteOffset), data: chunkCopy });
        }
      } catch (err) {
        // Close/abort writable stream cleanly on disk error so handles are never leaked
        target.closed = true;
        await this.closeTargetWritable(target, true);
        throw err;
      }
    });

    target.writeChain = task.catch(() => {
      // Keep queue chain alive for subsequent cleanup/finalization
    });
    return task;
  }

  /**
   * Reads a completed 4 MB piece straight from disk so Swarm receivers can seed without RAM buffering.
   */
  async readPiece(
    fileId: number,
    pieceIndex: number,
    pieceSize: number
  ): Promise<Uint8Array | null> {
    const target = this.targets.get(fileId);
    if (!target) return null;

    // Wait for pending writes on this file to settle first
    await target.writeChain;

    if (target.fileHandle) {
      const file = await target.fileHandle.getFile();
      const start = pieceIndex * pieceSize;
      if (start >= file.size) return null;
      const end = Math.min(file.size, start + pieceSize);
      const buf = await file.slice(start, end).arrayBuffer();
      return new Uint8Array(buf);
    }

    return null;
  }

  async finalizeFile(fileId: number): Promise<void> {
    const target = this.targets.get(fileId);
    if (!target || target.closed) return;

    await target.writeChain;

    // Ensure 0-byte files are physically created on disk/OPFS before closing
    if (!this.aborted && !target.fileHandle && !target.writable && target.entry.size === 0) {
      try {
        await this.ensureWritable(target);
      } catch {
        // Best-effort creation for empty files
      }
    }

    target.closed = true;
    await this.closeTargetWritable(target, this.aborted);

    // In OPFS mode (single-file or per-file), trigger browser download immediately
    if (!this.aborted && this.mode === 'opfs' && target.fileHandle) {
      const file = await target.fileHandle.getFile();
      const url = URL.createObjectURL(file);
      const a = document.createElement('a');
      a.href = url;
      const segments = sanitizeRelativePath(target.entry.relativePath);
      a.download = segments[segments.length - 1];
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }
  }

  async finalizeBatch(): Promise<void> {
    for (const fileId of this.targets.keys()) {
      await this.finalizeFile(fileId);
    }

    if (this.mode === 'zip-stream' && !this.aborted) {
      const zipInputs: Array<{ name: string; lastModified: Date; input: Blob | Uint8Array }> = [];

      for (const target of this.targets.values()) {
        const cleanName = sanitizeRelativePath(target.entry.relativePath).join('/');
        if (target.fileHandle) {
          const file = await target.fileHandle.getFile();
          zipInputs.push({
            name: cleanName,
            lastModified: new Date(target.entry.lastModified || Date.now()),
            input: file,
          });
        } else if (target.memoryChunks) {
          target.memoryChunks.sort((a, b) => a.offset - b.offset);
          const totalLen = target.memoryChunks.reduce((acc, c) => acc + c.data.byteLength, 0);
          const merged = new Uint8Array(totalLen);
          let cursor = 0;
          for (const c of target.memoryChunks) {
            merged.set(c.data, cursor);
            cursor += c.data.byteLength;
          }
          zipInputs.push({
            name: cleanName,
            lastModified: new Date(target.entry.lastModified || Date.now()),
            input: merged,
          });
          target.memoryChunks = [];
        }
      }

      if (zipInputs.length > 0) {
        const response = downloadZip(zipInputs);
        const blob = await response.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `warpmesh-${this.batchId.slice(0, 8)}.zip`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }
    }

    await this.cleanupOpfsDir();
  }

  async closeAll(abort = false): Promise<void> {
    this.aborted = abort;
    for (const target of this.targets.values()) {
      target.closed = true;
      await target.writeChain.catch(() => {});
      await this.closeTargetWritable(target, abort);
      target.memoryChunks = undefined;
    }
    this.targets.clear();
    if (abort) {
      await this.cleanupOpfsDir();
    }
  }

  private async cleanupOpfsDir(): Promise<void> {
    if (!this.opfsBatchDir) return;
    try {
      const opfsRoot = await navigator.storage.getDirectory();
      await opfsRoot.removeEntry(`warpmesh_${this.batchId}`, { recursive: true });
    } catch {
      // Ignore cleanup errors
    }
    this.opfsBatchDir = null;
  }
}
