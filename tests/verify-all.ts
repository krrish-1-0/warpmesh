import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
if (typeof globalThis.crypto === 'undefined') {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto });
}
import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_CHUNK_SIZE,
  HEADER_SIZE,
  MAGIC,
  MAX_CHUNK_SIZE,
  SWARM_PIECE_SIZE,
  crc32,
  decodeBinaryFrame,
  decodeControlMessage,
  encodeBinaryFrame,
  encodeControlMessage,
  negotiateChunkSize,
} from '../client/src/core/Protocol';
import { SwarmCoordinator } from '../client/src/core/SwarmCoordinator';
import { sanitizeRelativePath } from '../client/src/core/FileSystemEngine';
import { DataChannelPool, HIGH_WATER_MARK } from '../client/src/core/DataChannelPool';
import {
  buildAesNonce,
  computeHmac,
  decryptPayload,
  deriveAesGcmRawKey,
  deriveAuthKey,
  encryptPayload,
  generateNonce,
  generateRoomId,
  generateRoomSecret,
  hkdfSha256Fallback,
  hmacSha256Fallback,
  importAesGcmKey,
  parseRoomUrl,
  pbkdf2Sha256Fallback,
  sha256Fallback,
  verifyHmac,
  type DerivedAuthKey,
} from '../client/src/core/CryptoAuth';
import type { ControlMessage } from '../client/src/types';
import {
  decodeManualPairToken,
  encodeManualPairToken,
} from '../client/src/core/PeerManager';
import { isHostedStaticWithoutSignaling } from '../client/src/hooks/useWarpMesh';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

// Load ws from signaling-server/node_modules cleanly even without root node_modules
const signalingRequire = createRequire(
  new URL('../signaling-server/package.json', import.meta.url),
);
const { WebSocket } = signalingRequire('ws') as {
  WebSocket: typeof import('ws').WebSocket;
};

type WsInstance = InstanceType<typeof WebSocket>;

let passed = 0;
let failed = 0;

async function runTest(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  \x1b[31m✗\x1b[0m ${name}`);
    console.error('   ', err instanceof Error ? err.stack ?? err.message : String(err));
  }
}

// ==================== 1. Protocol.ts Tests ====================

async function testProtocol(): Promise<void> {
  console.log('\n[1/6] Protocol.ts — Binary Framing, BigUint64 Offsets, CRC32 & ControlMessages');

  await runTest('Encodes & decodes >2 TB (2.5 TB) and 10 TB BigUint64 byte offsets losslessly', () => {
    const offsets = [
      2_500_000_000_000n, // 2.5 TB (> 2 TB)
      10_995_116_277_760n, // 10 TiB
      10_000_000_000_000n, // 10 TB
    ];
    const payload = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04]);

    for (const offset of offsets) {
      const frame = encodeBinaryFrame(42, offset, payload);
      assert.equal(frame.byteLength, HEADER_SIZE + payload.byteLength);

      const decoded = decodeBinaryFrame(frame);
      assert.equal(decoded.header.magic, MAGIC);
      assert.equal(decoded.header.fileId, 42);
      assert.equal(decoded.header.byteOffset, offset);
      assert.equal(decoded.header.payloadLength, payload.byteLength);
      assert.equal(decoded.header.crc32, crc32(payload));
      assert.equal(decoded.crcValid, true);
      assert.deepEqual(decoded.payload, payload);
    }
  });

  await runTest('Detects single-bit payload corruption via IEEE 802.3 CRC32', () => {
    const payload = new Uint8Array(1024);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff;

    const frame = encodeBinaryFrame(7, 3_000_000_000_000n, payload);
    const validDecoded = decodeBinaryFrame(frame);
    assert.equal(validDecoded.crcValid, true);

    // Flip 1 bit in the payload inside the wire frame
    const bytes = new Uint8Array(frame);
    bytes[HEADER_SIZE + 512] ^= 0x01;

    const corruptedDecoded = decodeBinaryFrame(frame);
    assert.equal(corruptedDecoded.crcValid, false);
  });

  await runTest('Negotiates SCTP chunk size within safe bounds', () => {
    assert.equal(negotiateChunkSize(262144, 262144), 262144 - HEADER_SIZE);
    assert.equal(negotiateChunkSize(65536, 262144), 65536 - HEADER_SIZE);
    assert.equal(negotiateChunkSize(1_048_576, 1_048_576), MAX_CHUNK_SIZE);
    assert.equal(negotiateChunkSize(8192, 8192), 16384); // Floor at 16 KiB
    assert.equal(negotiateChunkSize(undefined, undefined), DEFAULT_CHUNK_SIZE - HEADER_SIZE);
  });

  await runTest('Encodes and decodes ControlMessage union & rejects malformed frames', () => {
    const messages: ControlMessage[] = [
      {
        type: 'HELLO',
        peerId: 'peer_abc',
        deviceName: 'Mac Studio',
        browser: 'Chrome',
        supportsDirectDisk: true,
        maxSctpMessageSize: 262144,
      },
      {
        type: 'MANIFEST_OFFER',
        batchId: 'batch_01',
        totalBytes: 5_000_000_000,
        files: [
          {
            fileId: 1,
            relativePath: 'footage/clip.mov',
            size: 5_000_000_000,
            lastModified: 1700000000000,
            pieceSize: SWARM_PIECE_SIZE,
          },
        ],
      },
      {
        type: 'SWARM_HAVE',
        batchId: 'batch_01',
        fileId: 1,
        pieceIndex: 12,
      },
      {
        type: 'CLIPBOARD_MESSAGE',
        id: 'clip_1',
        senderName: 'Mac Studio',
        text: 'https://warpmesh.local',
        timestamp: Date.now(),
      },
    ];

    for (const msg of messages) {
      const encoded = encodeControlMessage(msg);
      const decoded = decodeControlMessage(encoded);
      assert.deepEqual(decoded, msg);
    }

    assert.equal(decodeControlMessage('not-json'), null);
    assert.equal(decodeControlMessage('{"type":"UNKNOWN_TYPE"}'), null);
    assert.equal(decodeControlMessage('{"type":"HELLO","peerId":123}'), null);
    assert.equal(decodeControlMessage('{"type":"FILE_COMPLETE","batchId":"b","fileId":1,"totalBytes":"not-a-num"}'), null);
    assert.equal(decodeControlMessage('{"type":"RESUME_REQUEST","batchId":"b","fileId":1,"byteOffset":"-5"}'), null);
    assert.equal(decodeControlMessage('{"type":"MANIFEST_ACCEPT","batchId":"b","resumeOffsets":{"1":"bad"}}'), null);
  });
}

// ==================== 2. SwarmCoordinator.ts Tests ====================

async function testSwarmCoordinator(): Promise<void> {
  console.log('\n[2/6] SwarmCoordinator.ts — 4 MB Piece Bitmaps, 0-Byte Files & Peer Recovery');

  await runTest('Tracks 4 MB pieces and completes pieces across partial writes', () => {
    const swarm = new SwarmCoordinator();
    const totalSize = 10 * 1024 * 1024; // 10 MiB => 3 pieces (4 MiB, 4 MiB, 2 MiB)
    swarm.registerBatch('b1', [
      {
        fileId: 1,
        relativePath: 'archive.tar',
        size: totalSize,
        lastModified: Date.now(),
        pieceSize: SWARM_PIECE_SIZE,
      },
    ]);

    assert.equal(swarm.hasLocalPiece('b1', 1, 0), false);

    // Partial write 1: first 2 MiB of piece 0
    const c1 = swarm.markLocalChunkWritten('b1', 1, 0n, 2 * 1024 * 1024);
    assert.deepEqual(c1, []);
    assert.equal(swarm.hasLocalPiece('b1', 1, 0), false);

    // Partial write 2: next 2 MiB completes piece 0
    const c2 = swarm.markLocalChunkWritten('b1', 1, BigInt(2 * 1024 * 1024), 2 * 1024 * 1024);
    assert.deepEqual(c2, [0]);
    assert.equal(swarm.hasLocalPiece('b1', 1, 0), true);

    // Partial write spanning the final 2 MiB tail piece (piece 2)
    const c3 = swarm.markLocalChunkWritten('b1', 1, BigInt(8 * 1024 * 1024), 2 * 1024 * 1024);
    assert.deepEqual(c3, [2]);
    assert.equal(swarm.hasLocalPiece('b1', 1, 2), true);
    assert.equal(swarm.hasLocalPiece('b1', 1, 1), false);
  });

  await runTest('Handles 0-byte files and non-4MB-aligned tail pieces without hanging', () => {
    const swarm = new SwarmCoordinator();
    const oddSize = SWARM_PIECE_SIZE + 137; // 4 MiB + 137 bytes
    swarm.registerBatch('b-edge', [
      {
        fileId: 1,
        relativePath: 'empty.txt',
        size: 0,
        lastModified: Date.now(),
        pieceSize: SWARM_PIECE_SIZE,
      },
      {
        fileId: 2,
        relativePath: 'odd.bin',
        size: oddSize,
        lastModified: Date.now(),
        pieceSize: SWARM_PIECE_SIZE,
      },
    ]);

    // 0-byte file never requests swarm pieces or loops
    swarm.markPeerHasPiece('peer-1', 'b-edge', 1, 0);
    assert.equal(
      swarm.selectNextPieceRequest('b-edge', 1, [{ peerId: 'peer-1', rttMs: 5, inFlightCount: 0 }]),
      null,
    );
    assert.deepEqual(swarm.markLocalChunkWritten('b-edge', 1, 0n, 0), []);
    assert.equal(swarm.hasLocalPiece('b-edge', 1, 0), false);

    // Non-4MB-aligned tail piece (137 bytes) completes cleanly on final write
    const tailDone = swarm.markLocalChunkWritten('b-edge', 2, BigInt(SWARM_PIECE_SIZE), 137);
    assert.deepEqual(tailDone, [1]);
    assert.equal(swarm.hasLocalPiece('b-edge', 2, 1), true);

    // Out-of-bounds offset must terminate immediately (never infinite-loop)
    assert.deepEqual(swarm.markLocalChunkWritten('b-edge', 2, BigInt(oddSize + 100), 64), []);
  });

  await runTest('Selects peer with lowest RTT + lowest in-flight queue depth and recovers on peer drop', () => {
    const swarm = new SwarmCoordinator();
    swarm.registerBatch('b2', [
      {
        fileId: 10,
        relativePath: 'dataset.bin',
        size: 16 * 1024 * 1024, // 4 pieces
        lastModified: Date.now(),
        pieceSize: SWARM_PIECE_SIZE,
      },
    ]);

    swarm.markPeerHasPiece('peer-slow', 'b2', 10, 0);
    swarm.markPeerHasPiece('peer-fast', 'b2', 10, 0);
    swarm.markPeerHasPiece('peer-busy', 'b2', 10, 0);
    swarm.markPeerHasPiece('peer-slow', 'b2', 10, 1);
    swarm.markPeerHasPiece('peer-fast', 'b2', 10, 1);

    // First selection should pick peer-fast (rtt 3ms, inFlight 0)
    const first = swarm.selectNextPieceRequest('b2', 10, [
      { peerId: 'peer-slow', rttMs: 45, inFlightCount: 0 },
      { peerId: 'peer-busy', rttMs: 2, inFlightCount: 3 },
      { peerId: 'peer-fast', rttMs: 3, inFlightCount: 0 },
    ]);
    assert.deepEqual(first, { peerId: 'peer-fast', pieceIndex: 0 });

    // Now peer-fast has internal peerInFlight=1 (score 103), so peer-slow (rtt 45, inFlight 0, score 45) wins piece 1!
    const second = swarm.selectNextPieceRequest('b2', 10, [
      { peerId: 'peer-slow', rttMs: 45, inFlightCount: 0 },
      { peerId: 'peer-busy', rttMs: 2, inFlightCount: 3 },
      { peerId: 'peer-fast', rttMs: 3, inFlightCount: 0 },
    ]);
    assert.deepEqual(second, { peerId: 'peer-slow', pieceIndex: 1 });

    // Dropping peer-fast releases piece 0 back to PIECE_MISSING for peer-slow to pick up
    swarm.removePeer('peer-fast');
    const reassigned = swarm.selectNextPieceRequest('b2', 10, [
      { peerId: 'peer-slow', rttMs: 45, inFlightCount: 0 },
    ]);
    assert.deepEqual(reassigned, { peerId: 'peer-slow', pieceIndex: 0 });

    // Marking piece 1 failed makes it available again
    swarm.markPieceFailed('b2', 10, 1, 'peer-slow');
    const retry = swarm.selectNextPieceRequest('b2', 10, [
      { peerId: 'peer-slow', rttMs: 45, inFlightCount: 0 },
    ]);
    assert.deepEqual(retry, { peerId: 'peer-slow', pieceIndex: 1 });
  });
}

// ==================== 3. FileSystemEngine & DataChannelPool Tests ====================

async function testEngineEdgeCases(): Promise<void> {
  console.log('\n[3/6] FileSystemEngine.ts & DataChannelPool.ts — Path Security & Backpressure Close');

  await runTest('Sanitizes path traversal (..), leading /, backslashes, and null bytes', () => {
    assert.deepEqual(sanitizeRelativePath('../../etc/passwd'), ['etc', 'passwd']);
    assert.deepEqual(sanitizeRelativePath('/leading/slash/file.txt'), ['leading', 'slash', 'file.txt']);
    assert.deepEqual(sanitizeRelativePath('dir\\..\\sub\\file.bin'), ['dir', 'sub', 'file.bin']);
    assert.deepEqual(sanitizeRelativePath('..\u0000/secret\u0000.txt'), ['secret.txt']);
    assert.deepEqual(sanitizeRelativePath('///../..///.'), ['unnamed_file']);
  });

  await runTest('DataChannelPool unblocks and fails over cleanly if a channel closes during backpressure', async () => {
    const createMockChannel = (label: string, initialBuffered: number) => {
      const listeners = new Map<string, Set<() => void>>();
      const sent: ArrayBuffer[] = [];
      const ch = {
        label,
        binaryType: 'arraybuffer',
        bufferedAmountLowThreshold: 0,
        bufferedAmount: initialBuffered,
        readyState: 'open' as RTCDataChannelState,
        onopen: null as (() => void) | null,
        onclose: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onmessage: null as ((ev: MessageEvent) => void) | null,
        addEventListener(type: string, fn: () => void) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type)!.add(fn);
        },
        removeEventListener(type: string, fn: () => void) {
          listeners.get(type)?.delete(fn);
        },
        send(data: ArrayBuffer) {
          if (ch.readyState !== 'open') throw new Error('Channel not open');
          sent.push(data);
        },
        close() {
          ch.readyState = 'closed';
          ch.onclose?.();
          for (const fn of listeners.get('close') ?? []) fn();
        },
        sent,
      };
      return ch;
    };

    const pool = new DataChannelPool();
    const ch0 = createMockChannel('data-0', HIGH_WATER_MARK + 1024);
    pool.addChannel(ch0 as unknown as RTCDataChannel);

    // Start sendFrame while ch0 is above HIGH_WATER_MARK, then close ch0
    const sendPromise = pool.sendFrame(new ArrayBuffer(16));
    setTimeout(() => ch0.close(), 15);
    await assert.rejects(() => sendPromise, /closed during backpressure wait/i);
    pool.closeAll();
  });
}

// ==================== 4. CryptoAuth.ts Tests ====================

async function testCryptoAuth(): Promise<void> {
  console.log('\n[4/6] CryptoAuth.ts — Secrets, URL Parsing, PBKDF2+HMAC, AES-256-GCM');

  await runTest('Generates 256-bit base64url room secret (43 chars) and valid room IDs', () => {
    const secret = generateRoomSecret();
    assert.equal(secret.length, 43);
    assert.match(secret, /^[A-Za-z0-9_-]{43}$/);

    const roomId = generateRoomId();
    assert.equal(roomId.length, 12);
    assert.match(roomId, /^[a-z0-9]{12}$/);
  });

  await runTest('Parses /r/<id>, /room/<id>, and ?room=<id> URLs with #k= fragment', () => {
    const secret = generateRoomSecret();

    const r1 = parseRoomUrl(`https://warpmesh.app/r/alpha123#k=${secret}`);
    assert.deepEqual(r1, { roomId: 'alpha123', roomSecret: secret });

    const r2 = parseRoomUrl(`https://warpmesh.app/room/beta_456#k=${secret}`);
    assert.deepEqual(r2, { roomId: 'beta_456', roomSecret: secret });

    const r3 = parseRoomUrl(`http://192.168.1.42:5173/?room=gamma-789#k=${secret}`);
    assert.deepEqual(r3, { roomId: 'gamma-789', roomSecret: secret });
  });

  await runTest('Verifies PBKDF2 PIN + HMAC-SHA256 handshake and rejects tampered/wrong PIN', async () => {
    const secret = generateRoomSecret();
    const roomId = generateRoomId();
    const nonce = generateNonce();

    const keyGood = await deriveAuthKey(secret, roomId, '9482');
    const keyWrongPin = await deriveAuthKey(secret, roomId, '0000');
    const hmac = await computeHmac(keyGood, nonce);

    assert.equal(await verifyHmac(keyGood, nonce, hmac), true);
    assert.equal(await verifyHmac(keyWrongPin, nonce, hmac), false);
    assert.equal(await verifyHmac(keyGood, `${nonce}x`, hmac), false);

    // Tamper last char of HMAC
    const tampered = hmac.slice(0, -1) + (hmac.endsWith('A') ? 'B' : 'A');
    assert.equal(await verifyHmac(keyGood, nonce, tampered), false);
  });

  await runTest('Encrypts & decrypts payload with AES-256-GCM using [fileId || byteOffset] 12-byte nonce', async () => {
    const secret = generateRoomSecret();
    const roomId = generateRoomId();
    const rawKey = await deriveAesGcmRawKey(secret, roomId, '4242');
    assert.ok(rawKey, 'deriveAesGcmRawKey should return an ArrayBuffer when WebCrypto is available');
    const aesKey = await importAesGcmKey(rawKey);

    const fileId = 99;
    const offset = 3_500_000_000_000n; // 3.5 TB offset
    const nonce = buildAesNonce(fileId, offset);
    assert.equal(nonce.byteLength, 12);

    const plaintext = new TextEncoder().encode('WarpMesh 2TB+ Zero-Server Encrypted Stream Payload');
    const ciphertext = await encryptPayload(aesKey, fileId, offset, plaintext);
    assert.equal(ciphertext.byteLength, plaintext.byteLength + 16); // 16-byte GCM tag

    const decrypted = await decryptPayload(aesKey, fileId, offset, ciphertext);
    assert.deepEqual(decrypted, plaintext);

    // Wrong offset must fail GCM authentication
    await assert.rejects(() => decryptPayload(aesKey, fileId, offset + 1n, ciphertext));
  });

  await runTest('Pure-TS SHA-256, HMAC-SHA256, PBKDF2-SHA256 & HKDF-SHA256 match WebCrypto byte-for-byte', async () => {
    const enc = new TextEncoder();

    // 1) SHA-256 across empty, short, 55B/64B block boundaries, and multi-block inputs
    const shaInputs = [
      new Uint8Array(0),
      enc.encode('abc'),
      new Uint8Array(55).fill(0x61),
      new Uint8Array(64).fill(0x62),
      new Uint8Array(200).map((_, i) => (i * 17 + 3) & 0xff),
    ];
    for (const input of shaInputs) {
      const nativeHash = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
      const fallbackHash = sha256Fallback(input);
      assert.deepEqual(fallbackHash, nativeHash);
    }

    // 2) HMAC-SHA256 with short key (<64B) and long key (>64B)
    const hmacCases = [
      { key: enc.encode('warpmesh-short-key'), msg: enc.encode('hello-warpmesh-peer') },
      { key: new Uint8Array(100).map((_, i) => i & 0xff), msg: enc.encode('long-key-hmac-test-vector') },
    ];
    for (const { key, msg } of hmacCases) {
      const nativeKey = await crypto.subtle.importKey(
        'raw',
        key,
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
      );
      const nativeSig = new Uint8Array(await crypto.subtle.sign('HMAC', nativeKey, msg));
      const fallbackSig = hmacSha256Fallback(key, msg);
      assert.deepEqual(fallbackSig, nativeSig);
    }

    // 3) PBKDF2-SHA256 (32-byte single block & 48-byte multi-block)
    const password = enc.encode('secret-room-key:9482');
    const pbkdf2Salt = enc.encode('warpmesh:room123:auth-hmac-v1');
    const pbkdf2BaseKey = await crypto.subtle.importKey(
      'raw',
      password,
      { name: 'PBKDF2' },
      false,
      ['deriveBits'],
    );
    for (const keyLenBytes of [32, 48]) {
      const nativeBits = new Uint8Array(
        await crypto.subtle.deriveBits(
          { name: 'PBKDF2', hash: 'SHA-256', salt: pbkdf2Salt, iterations: 10_000 },
          pbkdf2BaseKey,
          keyLenBytes * 8,
        ),
      );
      const fallbackBits = pbkdf2Sha256Fallback(password, pbkdf2Salt, 10_000, keyLenBytes);
      assert.deepEqual(fallbackBits, nativeBits);
    }

    // 4) HKDF-SHA256 (non-empty salt, empty salt, and multi-block 64B output)
    const ikm = enc.encode(generateRoomSecret());
    const hkdfInfo = enc.encode('auth-hmac-v1');
    const hkdfBaseKey = await crypto.subtle.importKey('raw', ikm, { name: 'HKDF' }, false, ['deriveBits']);
    for (const [salt, keyLenBytes] of [
      [enc.encode('warpmesh-room:test12345678'), 32] as const,
      [new Uint8Array(0), 64] as const,
    ]) {
      const nativeBits = new Uint8Array(
        await crypto.subtle.deriveBits(
          { name: 'HKDF', hash: 'SHA-256', salt, info: hkdfInfo },
          hkdfBaseKey,
          keyLenBytes * 8,
        ),
      );
      const fallbackBits = hkdfSha256Fallback(ikm, salt, hkdfInfo, keyLenBytes);
      assert.deepEqual(fallbackBits, nativeBits);
    }
  });

  await runTest('Native CryptoKey peer verifies HMAC computed by fallback key (with and without PIN)', async () => {
    const enc = new TextEncoder();
    const secret = generateRoomSecret();
    const roomId = generateRoomId();
    const nonce = generateNonce();

    // Case A: Without PIN (HKDF-SHA256)
    const nativeNoPin = await deriveAuthKey(secret, roomId);
    const fallbackNoPin: DerivedAuthKey = {
      fallbackRawKey: hkdfSha256Fallback(
        enc.encode(secret),
        enc.encode(`warpmesh-room:${roomId}`),
        enc.encode('auth-hmac-v1'),
        32,
      ),
    };
    const hmacFromFallbackNoPin = await computeHmac(fallbackNoPin, nonce);
    const hmacFromNativeNoPin = await computeHmac(nativeNoPin, nonce);
    assert.equal(hmacFromFallbackNoPin, hmacFromNativeNoPin);
    assert.equal(await verifyHmac(nativeNoPin, nonce, hmacFromFallbackNoPin), true);
    assert.equal(await verifyHmac(fallbackNoPin, nonce, hmacFromNativeNoPin), true);

    // Case B: With PIN (PBKDF2-SHA256, 100,000 iterations)
    const pin = '7391';
    const nativeWithPin = await deriveAuthKey(secret, roomId, pin);
    const fallbackWithPin: DerivedAuthKey = {
      fallbackRawKey: pbkdf2Sha256Fallback(
        enc.encode(`${secret}:${pin}`),
        enc.encode(`warpmesh:${roomId}:auth-hmac-v1`),
        100_000,
        32,
      ),
    };
    const hmacFromFallbackPin = await computeHmac(fallbackWithPin, nonce);
    const hmacFromNativePin = await computeHmac(nativeWithPin, nonce);
    assert.equal(hmacFromFallbackPin, hmacFromNativePin);
    assert.equal(await verifyHmac(nativeWithPin, nonce, hmacFromFallbackPin), true);
    assert.equal(await verifyHmac(fallbackWithPin, nonce, hmacFromNativePin), true);

    // Wrong PIN must fail verification
    const nativeWrongPin = await deriveAuthKey(secret, roomId, '0000');
    assert.equal(await verifyHmac(nativeWrongPin, nonce, hmacFromFallbackPin), false);
  });
}

// ==================== 5. Live Signaling Server Tests ====================

function waitForMessage(
  ws: WsInstance,
  predicate: (msg: Record<string, unknown>) => boolean,
  timeoutMs = 5000,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);

    const onMessage = (raw: Buffer | ArrayBuffer | Buffer[]) => {
      const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (predicate(parsed)) {
        cleanup();
        resolve(parsed);
      }
    };

    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMessage);
    };

    ws.on('message', onMessage);
  });
}

function openWs(url: string): Promise<WsInstance> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

async function waitForHealth(port: number, timeoutMs = 8000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) {
        return (await res.json()) as Record<string, unknown>;
      }
    } catch {
      // Server still booting
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Signaling server did not become healthy on port ${port}`);
}

async function testLiveSignalingServer(): Promise<void> {
  console.log('\n[5/6] signaling-server/src/server-node.ts — Live HTTP, WebSocket Relay & Hardening');

  const testPort = 18787 + Math.floor(Math.random() * 500);
  const tsxBin = path.join(
    ROOT_DIR,
    'signaling-server',
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'tsx.cmd' : 'tsx',
  );
  const serverScript = path.join(ROOT_DIR, 'signaling-server', 'src', 'server-node.ts');

  const serverProc: ChildProcess = spawn(tsxBin, [serverScript], {
    cwd: path.join(ROOT_DIR, 'signaling-server'),
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(testPort) },
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: process.platform === 'win32',
    detached: process.platform !== 'win32',
  });

  const openSockets: WsInstance[] = [];

  try {
    await runTest('GET /health responds with ok status and room/peer counts', async () => {
      const health = await waitForHealth(testPort);
      assert.equal(health.status, 'ok');
      assert.equal(health.service, 'warpmesh-signaling');
      assert.equal(typeof health.rooms, 'number');
      assert.equal(typeof health.peers, 'number');
    });

    await runTest('Relays join, room-peers, peer-joined, offer, answer, ice-candidate, and peer-left', async () => {
      const wsUrl = `ws://127.0.0.1:${testPort}`;
      const wsA = await openWs(wsUrl);
      const wsB = await openWs(wsUrl);
      openSockets.push(wsA, wsB);

      // Peer A joins room
      const roomPeersAPromise = waitForMessage(wsA, (m) => m.type === 'room-peers');
      wsA.send(
        JSON.stringify({
          type: 'join',
          roomId: 'testroom01',
          peerId: 'peer_A',
          deviceName: 'Host Machine',
          isHost: true,
        }),
      );
      const roomPeersA = await roomPeersAPromise;
      assert.equal(roomPeersA.roomId, 'testroom01');
      assert.deepEqual(roomPeersA.peers, []);
      assert.equal(roomPeersA.hostId, 'peer_A');

      // Peer B joins same room -> A gets peer-joined, B gets room-peers with A
      const peerJoinedAPromise = waitForMessage(wsA, (m) => m.type === 'peer-joined');
      const roomPeersBPromise = waitForMessage(wsB, (m) => m.type === 'room-peers');
      wsB.send(
        JSON.stringify({
          type: 'join',
          roomId: 'testroom01',
          peerId: 'peer_B',
          deviceName: 'Client Machine',
          isHost: false,
        }),
      );

      const [peerJoinedA, roomPeersB] = await Promise.all([
        peerJoinedAPromise,
        roomPeersBPromise,
      ]);

      assert.deepEqual(peerJoinedA.peer, {
        peerId: 'peer_B',
        deviceName: 'Client Machine',
        isHost: false,
      });
      assert.equal(roomPeersB.hostId, 'peer_A');
      assert.deepEqual(roomPeersB.peers, [
        { peerId: 'peer_A', deviceName: 'Host Machine', isHost: true },
      ]);

      // Offer relay A -> B
      const offerPromise = waitForMessage(wsB, (m) => m.type === 'offer');
      wsA.send(
        JSON.stringify({
          type: 'offer',
          from: 'spoofed_id',
          to: 'peer_B',
          sdp: { type: 'offer', sdp: 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n' },
        }),
      );
      const relayedOffer = await offerPromise;
      assert.equal(relayedOffer.from, 'peer_A'); // Server enforces authenticated sender ID
      assert.equal(relayedOffer.to, 'peer_B');

      // Answer relay B -> A
      const answerPromise = waitForMessage(wsA, (m) => m.type === 'answer');
      wsB.send(
        JSON.stringify({
          type: 'answer',
          from: 'peer_B',
          to: 'peer_A',
          sdp: { type: 'answer', sdp: 'v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n' },
        }),
      );
      const relayedAnswer = await answerPromise;
      assert.equal(relayedAnswer.from, 'peer_B');
      assert.equal(relayedAnswer.to, 'peer_A');

      // ICE candidate relay A -> B
      const icePromise = waitForMessage(wsB, (m) => m.type === 'ice-candidate');
      wsA.send(
        JSON.stringify({
          type: 'ice-candidate',
          from: 'peer_A',
          to: 'peer_B',
          candidate: { candidate: 'candidate:1 1 udp 2122260223 192.168.1.5 54321 typ host' },
        }),
      );
      const relayedIce = await icePromise;
      assert.equal(relayedIce.from, 'peer_A');
      assert.equal(relayedIce.to, 'peer_B');

      // Peer B disconnects -> Peer A receives peer-left
      const peerLeftPromise = waitForMessage(wsA, (m) => m.type === 'peer-left');
      wsB.close();
      const peerLeft = await peerLeftPromise;
      assert.equal(peerLeft.peerId, 'peer_B');
      wsA.close();
    });

    await runTest('Rejects malformed JSON, missing fields, cross-room relay & reassigns host on host disconnect', async () => {
      const wsUrl = `ws://127.0.0.1:${testPort}`;
      const ws1 = await openWs(wsUrl);
      const ws2 = await openWs(wsUrl);
      const wsOtherRoom = await openWs(wsUrl);
      openSockets.push(ws1, ws2, wsOtherRoom);

      // Malformed JSON -> error response, server stays healthy
      const errJsonP = waitForMessage(ws1, (m) => m.type === 'error');
      ws1.send('{not valid json');
      const errJson = await errJsonP;
      assert.match(String(errJson.message), /Malformed JSON/i);

      // Missing roomId/peerId -> error response
      const errJoinP = waitForMessage(ws1, (m) => m.type === 'error');
      ws1.send(JSON.stringify({ type: 'join', roomId: '!!!', peerId: '' }));
      const errJoin = await errJoinP;
      assert.match(String(errJoin.message), /Invalid roomId or peerId/i);

      // Join room_alpha (ws1 host, ws2 guest) and room_beta (wsOtherRoom)
      const p1 = waitForMessage(ws1, (m) => m.type === 'room-peers');
      ws1.send(JSON.stringify({ type: 'join', roomId: 'room_alpha', peerId: 'host_1', deviceName: 'Host', isHost: true }));
      await p1;

      const p2 = waitForMessage(ws2, (m) => m.type === 'room-peers');
      ws2.send(JSON.stringify({ type: 'join', roomId: 'room_alpha', peerId: 'guest_2', deviceName: 'Guest', isHost: false }));
      await p2;

      const p3 = waitForMessage(wsOtherRoom, (m) => m.type === 'room-peers');
      wsOtherRoom.send(JSON.stringify({ type: 'join', roomId: 'room_beta', peerId: 'outsider_3', deviceName: 'Outsider', isHost: true }));
      await p3;

      // Cross-room relay attempt (room_beta -> room_alpha) must NOT be delivered to guest_2
      let leakedCrossRoom = false;
      const leakListener = (raw: Buffer | ArrayBuffer | Buffer[]) => {
        const parsed = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw)) as Record<string, unknown>;
        if (parsed.type === 'offer') leakedCrossRoom = true;
      };
      ws2.on('message', leakListener);
      wsOtherRoom.send(JSON.stringify({ type: 'offer', from: 'outsider_3', to: 'guest_2', sdp: { type: 'offer', sdp: 'v=0' } }));
      await new Promise((r) => setTimeout(r, 100));
      ws2.off('message', leakListener);
      assert.equal(leakedCrossRoom, false);

      // Host disconnects -> guest_2 receives peer-left with newHostId === 'guest_2'
      const hostLeftP = waitForMessage(ws2, (m) => m.type === 'peer-left');
      ws1.close();
      const hostLeft = await hostLeftP;
      assert.equal(hostLeft.peerId, 'host_1');
      assert.equal(hostLeft.newHostId, 'guest_2');

      // New peer joining room_alpha sees guest_2 as the reassigned host
      const ws3 = await openWs(wsUrl);
      openSockets.push(ws3);
      const p4 = waitForMessage(ws3, (m) => m.type === 'room-peers');
      ws3.send(JSON.stringify({ type: 'join', roomId: 'room_alpha', peerId: 'guest_3', deviceName: 'Late Joiner', isHost: false }));
      const roomPeers3 = await p4;
      assert.equal(roomPeers3.hostId, 'guest_2');
      assert.deepEqual(roomPeers3.peers, [
        { peerId: 'guest_2', deviceName: 'Guest', isHost: true },
      ]);
    });

    await runTest('Accepts WebSocket on /ws and handles same-peerId rejoin without spurious peer-left', async () => {
      const wsPathUrl = `ws://127.0.0.1:${testPort}/ws?room=rejoin_room`;
      const wsHost1 = await openWs(wsPathUrl);
      const wsGuest = await openWs(wsPathUrl);
      openSockets.push(wsHost1, wsGuest);

      const pHost1 = waitForMessage(wsHost1, (m) => m.type === 'room-peers');
      wsHost1.send(
        JSON.stringify({
          type: 'join',
          roomId: 'rejoin_room',
          peerId: 'peer_rejoin_host',
          deviceName: 'Host Original',
          isHost: true,
        }),
      );
      await pHost1;

      const pGuestJoin = waitForMessage(wsGuest, (m) => m.type === 'room-peers');
      wsGuest.send(
        JSON.stringify({
          type: 'join',
          roomId: 'rejoin_room',
          peerId: 'peer_rejoin_guest',
          deviceName: 'Guest Peer',
          isHost: false,
        }),
      );
      await pGuestJoin;

      // Monitor guest socket for any spurious peer-left when host rejoins with same peerId
      let spuriousPeerLeft = false;
      const peerLeftWatcher = (raw: Buffer | ArrayBuffer | Buffer[]) => {
        const parsed = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw)) as Record<string, unknown>;
        if (parsed.type === 'peer-left' && parsed.peerId === 'peer_rejoin_host') {
          spuriousPeerLeft = true;
        }
      };
      wsGuest.on('message', peerLeftWatcher);

      // Rejoin with the exact same peerId on a fresh /ws socket
      const wsHost2 = await openWs(wsPathUrl);
      openSockets.push(wsHost2);

      const pHost2RoomPeers = waitForMessage(wsHost2, (m) => m.type === 'room-peers');
      const pGuestPeerJoined = waitForMessage(
        wsGuest,
        (m) => m.type === 'peer-joined' && (m.peer as Record<string, unknown>)?.peerId === 'peer_rejoin_host',
      );
      wsHost2.send(
        JSON.stringify({
          type: 'join',
          roomId: 'rejoin_room',
          peerId: 'peer_rejoin_host',
          deviceName: 'Host Reconnected',
          isHost: true,
        }),
      );

      const [host2RoomPeers, guestPeerJoined] = await Promise.all([
        pHost2RoomPeers,
        pGuestPeerJoined,
      ]);

      assert.equal(host2RoomPeers.hostId, 'peer_rejoin_host');
      assert.deepEqual(host2RoomPeers.peers, [
        { peerId: 'peer_rejoin_guest', deviceName: 'Guest Peer', isHost: false },
      ]);
      assert.deepEqual(guestPeerJoined.peer, {
        peerId: 'peer_rejoin_host',
        deviceName: 'Host Reconnected',
        isHost: true,
      });

      // Allow terminated old socket's close event to settle and confirm zero spurious peer-left
      await new Promise((r) => setTimeout(r, 150));
      wsGuest.off('message', peerLeftWatcher);
      assert.equal(spuriousPeerLeft, false);

      // Verify signaling relay works cleanly on the rejoined socket
      const offerP = waitForMessage(wsGuest, (m) => m.type === 'offer');
      wsHost2.send(
        JSON.stringify({
          type: 'offer',
          from: 'peer_rejoin_host',
          to: 'peer_rejoin_guest',
          sdp: { type: 'offer', sdp: 'v=0\r\no=- 9 2 IN IP4 127.0.0.1\r\n' },
        }),
      );
      const relayed = await offerP;
      assert.equal(relayed.from, 'peer_rejoin_host');
      assert.equal(relayed.to, 'peer_rejoin_guest');

      wsHost2.close();
      wsGuest.close();
    });
  } finally {
    for (const sock of openSockets) {
      sock.terminate();
    }
    await stopChildProcess(serverProc);
  }
}

// ==================== 6. Live E2E Vite /ws Proxy + Signaling Server Test ====================

async function waitForHttpReady(url: string, timeoutMs = 12000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        return;
      }
    } catch {
      // Still booting
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Endpoint did not become ready: ${url}`);
}

async function stopChildProcess(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null) return;
  const exitPromise = new Promise<void>((resolve) => {
    if (proc.exitCode !== null) {
      resolve();
      return;
    }
    proc.once('exit', () => resolve());
  });

  try {
    if (process.platform !== 'win32' && proc.pid) {
      try {
        process.kill(-proc.pid, 'SIGTERM');
      } catch {
        proc.kill('SIGTERM');
      }
    } else {
      proc.kill('SIGTERM');
    }
  } catch {
    // Ignore already exited
  }

  await Promise.race([
    exitPromise,
    new Promise<void>((resolve) => setTimeout(resolve, 3000)),
  ]);

  if (proc.exitCode === null) {
    try {
      if (process.platform !== 'win32' && proc.pid) {
        try {
          process.kill(-proc.pid, 'SIGKILL');
        } catch {
          proc.kill('SIGKILL');
        }
      } else {
        proc.kill('SIGKILL');
      }
    } catch {
      // Ignore
    }
    await Promise.race([
      exitPromise,
      new Promise<void>((resolve) => setTimeout(resolve, 1000)),
    ]);
  }
}

async function testViteWsProxyE2E(): Promise<void> {
  console.log('\n[6/6] Live E2E — Vite /ws Proxy + Signaling Server Smoke Test');

  const signalPort = 8798;
  const vitePort = 5198;

  const tsxBin = path.join(
    ROOT_DIR,
    'signaling-server',
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'tsx.cmd' : 'tsx',
  );
  const serverScript = path.join(ROOT_DIR, 'signaling-server', 'src', 'server-node.ts');
  const viteBin = path.join(
    ROOT_DIR,
    'client',
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'vite.cmd' : 'vite',
  );

  let signalProc: ChildProcess | null = null;
  let viteProc: ChildProcess | null = null;
  const openSockets: WsInstance[] = [];

  try {
    await runTest('Boots Signaling Server + Vite /ws proxy, joins two WS peers, and relays an offer end-to-end', async () => {
      signalProc = spawn(tsxBin, [serverScript], {
        cwd: path.join(ROOT_DIR, 'signaling-server'),
        env: { ...process.env, HOST: '127.0.0.1', PORT: String(signalPort) },
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: process.platform === 'win32',
        detached: process.platform !== 'win32',
      });

      const signalHealth = await waitForHealth(signalPort, 10_000);
      assert.equal(signalHealth.status, 'ok');

      viteProc = spawn(
        viteBin,
        ['--host', '127.0.0.1', '--port', String(vitePort), '--strictPort'],
        {
          cwd: path.join(ROOT_DIR, 'client'),
          env: {
            ...process.env,
            VITE_SIGNALING_PROXY_TARGET: `ws://127.0.0.1:${signalPort}`,
            VITE_SIGNALING_HTTP_TARGET: `http://127.0.0.1:${signalPort}`,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
          shell: process.platform === 'win32',
          detached: process.platform !== 'win32',
        },
      );

      // Verify both Vite HTTP server and its proxied /health endpoint are ready
      await waitForHttpReady(`http://127.0.0.1:${vitePort}/health`, 15_000);

      // Connect two WebSocket clients through Vite's /ws proxy
      const proxyWsUrl = `ws://127.0.0.1:${vitePort}/ws?room=vite_e2e_room`;
      const ws1 = await openWs(proxyWsUrl);
      const ws2 = await openWs(proxyWsUrl);
      openSockets.push(ws1, ws2);

      const p1RoomPeers = waitForMessage(ws1, (m) => m.type === 'room-peers');
      ws1.send(
        JSON.stringify({
          type: 'join',
          roomId: 'vite_e2e_room',
          peerId: 'proxy_peer_1',
          deviceName: 'Proxy Host',
          isHost: true,
        }),
      );
      const roomPeers1 = await p1RoomPeers;
      assert.equal(roomPeers1.roomId, 'vite_e2e_room');
      assert.equal(roomPeers1.hostId, 'proxy_peer_1');

      const p1PeerJoined = waitForMessage(ws1, (m) => m.type === 'peer-joined');
      const p2RoomPeers = waitForMessage(ws2, (m) => m.type === 'room-peers');
      ws2.send(
        JSON.stringify({
          type: 'join',
          roomId: 'vite_e2e_room',
          peerId: 'proxy_peer_2',
          deviceName: 'Proxy Client',
          isHost: false,
        }),
      );
      const [peerJoined1, roomPeers2] = await Promise.all([p1PeerJoined, p2RoomPeers]);
      assert.deepEqual(peerJoined1.peer, {
        peerId: 'proxy_peer_2',
        deviceName: 'Proxy Client',
        isHost: false,
      });
      assert.deepEqual(roomPeers2.peers, [
        { peerId: 'proxy_peer_1', deviceName: 'Proxy Host', isHost: true },
      ]);

      // Relay an offer cleanly from ws1 -> ws2 through Vite's /ws proxy
      const offerPayload = { type: 'offer', sdp: 'v=0\r\no=- 42 2 IN IP4 127.0.0.1\r\n' };
      const offerReceivedP = waitForMessage(ws2, (m) => m.type === 'offer');
      ws1.send(
        JSON.stringify({
          type: 'offer',
          from: 'proxy_peer_1',
          to: 'proxy_peer_2',
          sdp: offerPayload,
        }),
      );
      const relayedOffer = await offerReceivedP;
      assert.equal(relayedOffer.from, 'proxy_peer_1');
      assert.equal(relayedOffer.to, 'proxy_peer_2');
      assert.deepEqual(relayedOffer.sdp, offerPayload);

      ws1.close();
      ws2.close();
    });
  } finally {
    for (const sock of openSockets) {
      sock.terminate();
    }
    await Promise.all([stopChildProcess(viteProc), stopChildProcess(signalProc)]);
  }
}

// ==================== 7. Deployment Configs, Static-Host Detection & Manual Pairing ====================

async function testDeploymentAndManualPairing(): Promise<void> {
  console.log('\n[7/7] Deployment Configs, Static-Host Detection & Direct Serverless Pairing');

  await runTest('client/vercel.json has valid SPA rewrite rule for /r/<roomId>', () => {
    const raw = fs.readFileSync(path.join(ROOT_DIR, 'client/vercel.json'), 'utf8');
    const parsed = JSON.parse(raw) as { rewrites?: Array<{ source: string; destination: string }> };
    assert.ok(Array.isArray(parsed.rewrites) && parsed.rewrites.length >= 1);
    assert.equal(parsed.rewrites[0].source, '/(.*)');
    assert.equal(parsed.rewrites[0].destination, '/index.html');
  });

  await runTest('signaling-server/Dockerfile and root render.yaml exist with valid config', () => {
    const dockerfile = fs.readFileSync(path.join(ROOT_DIR, 'signaling-server/Dockerfile'), 'utf8');
    assert.ok(dockerfile.includes('node:20-alpine'));
    assert.ok(dockerfile.includes('server-node.ts'));
    assert.ok(dockerfile.includes('PORT'));

    const renderYaml = fs.readFileSync(path.join(ROOT_DIR, 'render.yaml'), 'utf8');
    assert.ok(renderYaml.includes('signaling-server'));
    assert.ok(renderYaml.includes('/health'));
  });

  await runTest('isHostedStaticWithoutSignaling detects Vercel static host without VITE_SIGNALING_URL', () => {
    assert.equal(
      isHostedStaticWithoutSignaling('wss://client-zeta-blush.vercel.app/ws', {
        hostname: 'client-zeta-blush.vercel.app',
        host: 'client-zeta-blush.vercel.app',
        viteSignalingUrl: '',
      }),
      true,
    );

    // Custom deployed worker URL -> false
    assert.equal(
      isHostedStaticWithoutSignaling('wss://warpmesh-signaling.example.workers.dev', {
        hostname: 'client-zeta-blush.vercel.app',
        host: 'client-zeta-blush.vercel.app',
        viteSignalingUrl: '',
      }),
      false,
    );

    // Build-time VITE_SIGNALING_URL configured -> false
    assert.equal(
      isHostedStaticWithoutSignaling('wss://client-zeta-blush.vercel.app/ws', {
        hostname: 'client-zeta-blush.vercel.app',
        host: 'client-zeta-blush.vercel.app',
        viteSignalingUrl: 'wss://warpmesh-signaling.example.workers.dev',
      }),
      false,
    );

    // Localhost & LAN IPs -> false
    assert.equal(
      isHostedStaticWithoutSignaling('ws://localhost:5173/ws', {
        hostname: 'localhost',
        host: 'localhost:5173',
        viteSignalingUrl: '',
      }),
      false,
    );
    assert.equal(
      isHostedStaticWithoutSignaling('ws://192.168.1.42:5173/ws', {
        hostname: '192.168.1.42',
        host: '192.168.1.42:5173',
        viteSignalingUrl: '',
      }),
      false,
    );
  });

  await runTest('Manual SDP pairing tokens (WM1:) round-trip offer & answer and reject malformed input', () => {
    const sampleSdp = 'v=0\r\no=- 123456 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n';
    const offerCode = encodeManualPairToken({
      v: 1,
      kind: 'offer',
      peerId: 'peer_host_123',
      deviceName: 'Mac (Chrome) #101',
      roomId: 'room-abc',
      roomSecret: 'secret-xyz-256bit',
      sdp: sampleSdp,
    });
    assert.ok(offerCode.startsWith('WM1:'));

    const decodedOffer = decodeManualPairToken(`  ${offerCode}\n  `);
    assert.equal(decodedOffer.kind, 'offer');
    assert.equal(decodedOffer.peerId, 'peer_host_123');
    assert.equal(decodedOffer.roomId, 'room-abc');
    if (decodedOffer.kind === 'offer') {
      assert.equal(decodedOffer.roomSecret, 'secret-xyz-256bit');
    }
    assert.equal(decodedOffer.sdp, sampleSdp);

    const answerCode = encodeManualPairToken({
      v: 1,
      kind: 'answer',
      peerId: 'peer_join_456',
      deviceName: 'Windows (Edge) #202',
      roomId: 'room-abc',
      sdp: sampleSdp,
    });
    const decodedAnswer = decodeManualPairToken(answerCode);
    assert.equal(decodedAnswer.kind, 'answer');
    assert.equal(decodedAnswer.peerId, 'peer_join_456');

    assert.throws(() => decodeManualPairToken('not-a-valid-token'), /WM1:/);
    assert.throws(() => decodeManualPairToken('WM1:!!!corrupted!!!'), /corrupted|malformed/i);
  });
}

async function main(): Promise<void> {
  console.log('\x1b[1m\x1b[36m=== WarpMesh Automated Verification Suite ===\x1b[0m');
  await testProtocol();
  await testSwarmCoordinator();
  await testEngineEdgeCases();
  await testCryptoAuth();
  await testLiveSignalingServer();
  await testViteWsProxyE2E();
  await testDeploymentAndManualPairing();

  console.log('\n---------------------------------------------');
  console.log(`Passed: \x1b[32m${passed}\x1b[0m | Failed: \x1b[${failed > 0 ? '31' : '32'}m${failed}\x1b[0m`);
  if (failed > 0) {
    process.exit(1);
  }
}

void main();
