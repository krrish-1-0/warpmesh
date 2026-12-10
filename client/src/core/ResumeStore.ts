import { del, get, keys, set } from 'idb-keyval';
import type { ResumeCheckpoint } from '../types';

const KEY_PREFIX = 'warpmesh:ckpt:';

function makeKey(roomId: string, batchId: string, fileId: number): string {
  return `${KEY_PREFIX}${roomId}:${batchId}:${fileId}`;
}

function makeBatchPrefix(roomId: string, batchId: string): string {
  return `${KEY_PREFIX}${roomId}:${batchId}:`;
}

export async function saveCheckpoint(ckpt: ResumeCheckpoint): Promise<void> {
  try {
    const key = makeKey(ckpt.roomId, ckpt.batchId, ckpt.fileId);
    await set(key, ckpt);
  } catch {
    // IndexedDB unavailable (e.g., private browsing mode)
  }
}

export async function getCheckpoint(
  roomId: string,
  batchId: string,
  fileId: number
): Promise<ResumeCheckpoint | undefined> {
  try {
    const key = makeKey(roomId, batchId, fileId);
    return await get<ResumeCheckpoint>(key);
  } catch {
    return undefined;
  }
}

export async function getBatchCheckpoints(
  roomId: string,
  batchId: string
): Promise<Record<number, string>> {
  const offsets: Record<number, string> = {};
  try {
    const prefix = makeBatchPrefix(roomId, batchId);
    const allKeys = await keys();

    for (const rawKey of allKeys) {
      if (typeof rawKey === 'string' && rawKey.startsWith(prefix)) {
        const ckpt = await get<ResumeCheckpoint>(rawKey);
        if (ckpt && typeof ckpt.fileId === 'number' && typeof ckpt.bytesWritten === 'string') {
          offsets[ckpt.fileId] = ckpt.bytesWritten;
        }
      }
    }
  } catch {
    // IndexedDB unavailable
  }

  return offsets;
}

export async function clearFileCheckpoint(
  roomId: string,
  batchId: string,
  fileId: number
): Promise<void> {
  try {
    await del(makeKey(roomId, batchId, fileId));
  } catch {
    // Ignore storage cleanup errors
  }
}

export async function clearBatchCheckpoints(
  roomId: string,
  batchId: string
): Promise<void> {
  try {
    const prefix = makeBatchPrefix(roomId, batchId);
    const allKeys = await keys();
    const matching = allKeys.filter(
      (k): k is string => typeof k === 'string' && k.startsWith(prefix)
    );
    await Promise.all(matching.map((k) => del(k)));
  } catch {
    // Ignore storage cleanup errors
  }
}
