import type {
  ControlMessage,
  DecodedBinaryFrame,
  FileManifestEntry,
} from '../types';

export const MAGIC = 0x574d5031; // "WMP1"
export const HEADER_SIZE = 24;
export const DEFAULT_CHUNK_SIZE = 65536; // 64 KiB
export const MAX_CHUNK_SIZE = 262144; // 256 KiB
export const SWARM_PIECE_SIZE = 4 * 1024 * 1024; // 4 MiB

// Precomputed IEEE 802.3 CRC32 lookup table (polynomial 0xEDB88320)
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Encodes a 24-byte big-endian binary wire frame:
 *   0..3   magic         Uint32 BE ("WMP1" = 0x574D5031)
 *   4..7   fileId        Uint32 BE
 *   8..15  byteOffset    BigUint64 BE
 *   16..19 payloadLength Uint32 BE
 *   20..23 crc32         Uint32 BE (CRC32 of payload bytes)
 *   24..   payload       raw bytes
 */
export function encodeBinaryFrame(
  fileId: number,
  byteOffset: bigint,
  payload: Uint8Array
): ArrayBuffer {
  const payloadLength = payload.byteLength;
  const buffer = new ArrayBuffer(HEADER_SIZE + payloadLength);
  const view = new DataView(buffer);

  view.setUint32(0, MAGIC, false);
  view.setUint32(4, fileId >>> 0, false);
  view.setBigUint64(8, byteOffset, false);
  view.setUint32(16, payloadLength >>> 0, false);
  view.setUint32(20, crc32(payload), false);

  new Uint8Array(buffer, HEADER_SIZE, payloadLength).set(payload);
  return buffer;
}

export function decodeBinaryFrame(buffer: ArrayBuffer): DecodedBinaryFrame {
  if (buffer.byteLength < HEADER_SIZE) {
    throw new Error(`Binary frame too short: ${buffer.byteLength} bytes`);
  }

  const view = new DataView(buffer);
  const magic = view.getUint32(0, false);
  if (magic !== MAGIC) {
    throw new Error(`Invalid frame magic: 0x${magic.toString(16)}`);
  }

  const fileId = view.getUint32(4, false);
  const byteOffset = view.getBigUint64(8, false);
  const payloadLength = view.getUint32(16, false);
  const expectedCrc = view.getUint32(20, false);

  if (HEADER_SIZE + payloadLength > buffer.byteLength) {
    throw new Error(
      `Truncated binary frame: declared ${payloadLength} payload bytes, buffer has ${buffer.byteLength - HEADER_SIZE}`
    );
  }

  const payload = new Uint8Array(buffer, HEADER_SIZE, payloadLength);
  const actualCrc = crc32(payload);

  return {
    header: {
      magic,
      fileId,
      byteOffset,
      payloadLength,
      crc32: expectedCrc,
    },
    payload,
    crcValid: actualCrc === expectedCrc,
  };
}

export function negotiateChunkSize(localMax?: number, remoteMax?: number): number {
  const localLimit =
    typeof localMax === 'number' && Number.isFinite(localMax) && localMax > 0
      ? localMax
      : DEFAULT_CHUNK_SIZE;
  const remoteLimit =
    typeof remoteMax === 'number' && Number.isFinite(remoteMax) && remoteMax > 0
      ? remoteMax
      : DEFAULT_CHUNK_SIZE;
  const negotiated = Math.min(localLimit, remoteLimit) - HEADER_SIZE;
  return Math.max(16384, Math.min(MAX_CHUNK_SIZE, negotiated));
}

export function encodeControlMessage(msg: ControlMessage): string {
  return JSON.stringify(msg);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeIntString(value: unknown): value is string {
  return typeof value === 'string' && /^\d+$/.test(value);
}

function isFileManifestEntry(value: unknown): value is FileManifestEntry {
  if (!isRecord(value)) return false;
  return (
    typeof value.fileId === 'number' &&
    Number.isFinite(value.fileId) &&
    typeof value.relativePath === 'string' &&
    typeof value.size === 'number' &&
    Number.isFinite(value.size) &&
    value.size >= 0 &&
    typeof value.lastModified === 'number' &&
    Number.isFinite(value.lastModified) &&
    typeof value.pieceSize === 'number' &&
    Number.isFinite(value.pieceSize) &&
    value.pieceSize >= 0
  );
}

export function decodeControlMessage(raw: string): ControlMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!isRecord(parsed) || typeof parsed.type !== 'string') {
    return null;
  }

  switch (parsed.type) {
    case 'HELLO':
      if (
        typeof parsed.peerId === 'string' &&
        typeof parsed.deviceName === 'string' &&
        typeof parsed.browser === 'string' &&
        typeof parsed.supportsDirectDisk === 'boolean' &&
        typeof parsed.maxSctpMessageSize === 'number' &&
        Number.isFinite(parsed.maxSctpMessageSize)
      ) {
        return parsed as ControlMessage;
      }
      return null;

    case 'AUTH_CHALLENGE':
      return typeof parsed.nonce === 'string' ? (parsed as ControlMessage) : null;

    case 'AUTH_RESPONSE':
      return typeof parsed.hmac === 'string' ? (parsed as ControlMessage) : null;

    case 'AUTH_RESULT':
      if (
        typeof parsed.accepted === 'boolean' &&
        (parsed.reason === undefined || typeof parsed.reason === 'string')
      ) {
        return parsed as ControlMessage;
      }
      return null;

    case 'MANIFEST_OFFER':
      if (
        typeof parsed.batchId === 'string' &&
        typeof parsed.totalBytes === 'number' &&
        Number.isFinite(parsed.totalBytes) &&
        parsed.totalBytes >= 0 &&
        Array.isArray(parsed.files) &&
        parsed.files.every(isFileManifestEntry)
      ) {
        return parsed as ControlMessage;
      }
      return null;

    case 'MANIFEST_ACCEPT':
      if (
        typeof parsed.batchId === 'string' &&
        isRecord(parsed.resumeOffsets) &&
        Object.values(parsed.resumeOffsets).every(isNonNegativeIntString)
      ) {
        return parsed as ControlMessage;
      }
      return null;

    case 'MANIFEST_REJECT':
      return typeof parsed.batchId === 'string' ? (parsed as ControlMessage) : null;

    case 'RESUME_REQUEST':
      if (
        typeof parsed.batchId === 'string' &&
        typeof parsed.fileId === 'number' &&
        isNonNegativeIntString(parsed.byteOffset)
      ) {
        return parsed as ControlMessage;
      }
      return null;

    case 'PAUSE_TRANSFER':
    case 'RESUME_TRANSFER':
    case 'CANCEL_TRANSFER':
      if (
        typeof parsed.batchId === 'string' &&
        (parsed.fileId === undefined || typeof parsed.fileId === 'number')
      ) {
        return parsed as ControlMessage;
      }
      return null;

    case 'CHUNK_ERROR':
      if (typeof parsed.fileId === 'number' && isNonNegativeIntString(parsed.byteOffset)) {
        return parsed as ControlMessage;
      }
      return null;

    case 'FILE_COMPLETE':
      if (
        typeof parsed.batchId === 'string' &&
        typeof parsed.fileId === 'number' &&
        isNonNegativeIntString(parsed.totalBytes)
      ) {
        return parsed as ControlMessage;
      }
      return null;

    case 'SWARM_HAVE':
    case 'SWARM_REQUEST':
      if (
        typeof parsed.batchId === 'string' &&
        typeof parsed.fileId === 'number' &&
        typeof parsed.pieceIndex === 'number' &&
        Number.isInteger(parsed.pieceIndex) &&
        parsed.pieceIndex >= 0
      ) {
        return parsed as ControlMessage;
      }
      return null;

    case 'CLIPBOARD_MESSAGE':
      if (
        typeof parsed.id === 'string' &&
        typeof parsed.senderName === 'string' &&
        typeof parsed.text === 'string' &&
        typeof parsed.timestamp === 'number'
      ) {
        return parsed as ControlMessage;
      }
      return null;

    default:
      return null;
  }
}
