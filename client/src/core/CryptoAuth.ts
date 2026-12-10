const textEncoder = new TextEncoder();

export type DerivedAuthKey = CryptoKey | { fallbackRawKey: Uint8Array };

export function isWebCryptoAvailable(): boolean {
  return (
    typeof crypto !== 'undefined' &&
    typeof crypto.subtle !== 'undefined' &&
    typeof crypto.subtle.importKey === 'function' &&
    typeof crypto.subtle.deriveBits === 'function' &&
    typeof crypto.subtle.sign === 'function'
  );
}

function isFallbackAuthKey(key: DerivedAuthKey): key is { fallbackRawKey: Uint8Array } {
  return (
    typeof key === 'object' &&
    key !== null &&
    'fallbackRawKey' in key &&
    key.fallbackRawKey instanceof Uint8Array
  );
}

function getRandomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
    return bytes;
  }
  for (let i = 0; i < length; i++) {
    bytes[i] = Math.floor(Math.random() * 256);
  }
  return bytes;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(b64url: string): Uint8Array {
  const padded = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + '='.repeat(padLen));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

// ============================================================================
// Pure-TypeScript FIPS 180-4 SHA-256 / RFC 2104 HMAC-SHA256 /
// RFC 2898 PBKDF2-SHA256 / RFC 5869 HKDF-SHA256 Fallback
// Used automatically on non-HTTPS LAN origins where crypto.subtle is disabled.
// ============================================================================

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Into(data: Uint8Array, out: Uint8Array, w: Uint32Array): void {
  const len = data.length;
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;

  // Total padded length is a multiple of 64 bytes with 0x80 + 8-byte length trailer
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data, 0);
  padded[len] = 0x80;
  padded[paddedLen - 8] = (bitLenHi >>> 24) & 0xff;
  padded[paddedLen - 7] = (bitLenHi >>> 16) & 0xff;
  padded[paddedLen - 6] = (bitLenHi >>> 8) & 0xff;
  padded[paddedLen - 5] = bitLenHi & 0xff;
  padded[paddedLen - 4] = (bitLenLo >>> 24) & 0xff;
  padded[paddedLen - 3] = (bitLenLo >>> 16) & 0xff;
  padded[paddedLen - 2] = (bitLenLo >>> 8) & 0xff;
  padded[paddedLen - 1] = bitLenLo & 0xff;

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] =
        ((padded[j] << 24) |
          (padded[j + 1] << 16) |
          (padded[j + 2] << 8) |
          padded[j + 3]) >>>
        0;
    }

    for (let i = 16; i < 64; i++) {
      const x = w[i - 15];
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const y = w[i - 2];
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  out[0] = (h0 >>> 24) & 0xff;
  out[1] = (h0 >>> 16) & 0xff;
  out[2] = (h0 >>> 8) & 0xff;
  out[3] = h0 & 0xff;
  out[4] = (h1 >>> 24) & 0xff;
  out[5] = (h1 >>> 16) & 0xff;
  out[6] = (h1 >>> 8) & 0xff;
  out[7] = h1 & 0xff;
  out[8] = (h2 >>> 24) & 0xff;
  out[9] = (h2 >>> 16) & 0xff;
  out[10] = (h2 >>> 8) & 0xff;
  out[11] = h2 & 0xff;
  out[12] = (h3 >>> 24) & 0xff;
  out[13] = (h3 >>> 16) & 0xff;
  out[14] = (h3 >>> 8) & 0xff;
  out[15] = h3 & 0xff;
  out[16] = (h4 >>> 24) & 0xff;
  out[17] = (h4 >>> 16) & 0xff;
  out[18] = (h4 >>> 8) & 0xff;
  out[19] = h4 & 0xff;
  out[20] = (h5 >>> 24) & 0xff;
  out[21] = (h5 >>> 16) & 0xff;
  out[22] = (h5 >>> 8) & 0xff;
  out[23] = h5 & 0xff;
  out[24] = (h6 >>> 24) & 0xff;
  out[25] = (h6 >>> 16) & 0xff;
  out[26] = (h6 >>> 8) & 0xff;
  out[27] = h6 & 0xff;
  out[28] = (h7 >>> 24) & 0xff;
  out[29] = (h7 >>> 16) & 0xff;
  out[30] = (h7 >>> 8) & 0xff;
  out[31] = h7 & 0xff;
}

/**
 * Pure-TypeScript FIPS 180-4 SHA-256 digest.
 */
export function sha256Fallback(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(32);
  const w = new Uint32Array(64);
  sha256Into(data, out, w);
  return out;
}

function buildHmacPads(key: Uint8Array): { ipad: Uint8Array; opad: Uint8Array } {
  const blockKey = key.length > 64 ? sha256Fallback(key) : key;
  const ipad = new Uint8Array(64);
  const opad = new Uint8Array(64);
  ipad.fill(0x36);
  opad.fill(0x5c);
  for (let i = 0; i < blockKey.length; i++) {
    ipad[i] ^= blockKey[i];
    opad[i] ^= blockKey[i];
  }
  return { ipad, opad };
}

/**
 * Pure-TypeScript RFC 2104 HMAC-SHA256.
 */
export function hmacSha256Fallback(key: Uint8Array, data: Uint8Array): Uint8Array {
  const { ipad, opad } = buildHmacPads(key);
  const w = new Uint32Array(64);

  const innerInput = new Uint8Array(64 + data.length);
  innerInput.set(ipad, 0);
  innerInput.set(data, 64);

  const innerHash = new Uint8Array(32);
  sha256Into(innerInput, innerHash, w);

  const outerInput = new Uint8Array(96);
  outerInput.set(opad, 0);
  outerInput.set(innerHash, 64);

  const out = new Uint8Array(32);
  sha256Into(outerInput, out, w);
  return out;
}

/**
 * Pure-TypeScript RFC 2898 PBKDF2-HMAC-SHA256.
 * Uses precomputed HMAC pads and reusable buffers to stay fast at 100,000 iterations.
 */
export function pbkdf2Sha256Fallback(
  password: Uint8Array,
  salt: Uint8Array,
  iterations: number,
  keyLengthBytes: number
): Uint8Array {
  if (iterations < 1 || keyLengthBytes < 0) {
    throw new RangeError('Invalid PBKDF2 parameters');
  }
  if (keyLengthBytes === 0) {
    return new Uint8Array(0);
  }

  const { ipad, opad } = buildHmacPads(password);
  const w = new Uint32Array(64);

  // Fast 2-block SHA-256 helper for 96-byte inputs (64B pad + 32B digest)
  const innerFixed = new Uint8Array(128);
  innerFixed.set(ipad, 0);
  innerFixed[96] = 0x80;
  // 96 bytes = 768 bits = 0x300
  innerFixed[126] = 0x03;
  innerFixed[127] = 0x00;

  const outerFixed = new Uint8Array(128);
  outerFixed.set(opad, 0);
  outerFixed[96] = 0x80;
  outerFixed[126] = 0x03;
  outerFixed[127] = 0x00;

  const compressTwoBlocks = (buf128: Uint8Array, out32: Uint8Array): void => {
    let h0 = 0x6a09e667;
    let h1 = 0xbb67ae85;
    let h2 = 0x3c6ef372;
    let h3 = 0xa54ff53a;
    let h4 = 0x510e527f;
    let h5 = 0x9b05688c;
    let h6 = 0x1f83d9ab;
    let h7 = 0x5be0cd19;

    for (let offset = 0; offset < 128; offset += 64) {
      for (let i = 0; i < 16; i++) {
        const j = offset + i * 4;
        w[i] =
          ((buf128[j] << 24) |
            (buf128[j + 1] << 16) |
            (buf128[j + 2] << 8) |
            buf128[j + 3]) >>>
          0;
      }
      for (let i = 16; i < 64; i++) {
        const x = w[i - 15];
        const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
        const y = w[i - 2];
        const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }

      let a = h0;
      let b = h1;
      let c = h2;
      let d = h3;
      let e = h4;
      let f = h5;
      let g = h6;
      let h = h7;

      for (let i = 0; i < 64; i++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ (~e & g);
        const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const temp2 = (S0 + maj) >>> 0;

        h = g;
        g = f;
        f = e;
        e = (d + temp1) >>> 0;
        d = c;
        c = b;
        b = a;
        a = (temp1 + temp2) >>> 0;
      }

      h0 = (h0 + a) >>> 0;
      h1 = (h1 + b) >>> 0;
      h2 = (h2 + c) >>> 0;
      h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0;
      h5 = (h5 + f) >>> 0;
      h6 = (h6 + g) >>> 0;
      h7 = (h7 + h) >>> 0;
    }

    out32[0] = (h0 >>> 24) & 0xff;
    out32[1] = (h0 >>> 16) & 0xff;
    out32[2] = (h0 >>> 8) & 0xff;
    out32[3] = h0 & 0xff;
    out32[4] = (h1 >>> 24) & 0xff;
    out32[5] = (h1 >>> 16) & 0xff;
    out32[6] = (h1 >>> 8) & 0xff;
    out32[7] = h1 & 0xff;
    out32[8] = (h2 >>> 24) & 0xff;
    out32[9] = (h2 >>> 16) & 0xff;
    out32[10] = (h2 >>> 8) & 0xff;
    out32[11] = h2 & 0xff;
    out32[12] = (h3 >>> 24) & 0xff;
    out32[13] = (h3 >>> 16) & 0xff;
    out32[14] = (h3 >>> 8) & 0xff;
    out32[15] = h3 & 0xff;
    out32[16] = (h4 >>> 24) & 0xff;
    out32[17] = (h4 >>> 16) & 0xff;
    out32[18] = (h4 >>> 8) & 0xff;
    out32[19] = h4 & 0xff;
    out32[20] = (h5 >>> 24) & 0xff;
    out32[21] = (h5 >>> 16) & 0xff;
    out32[22] = (h5 >>> 8) & 0xff;
    out32[23] = h5 & 0xff;
    out32[24] = (h6 >>> 24) & 0xff;
    out32[25] = (h6 >>> 16) & 0xff;
    out32[26] = (h6 >>> 8) & 0xff;
    out32[27] = h6 & 0xff;
    out32[28] = (h7 >>> 24) & 0xff;
    out32[29] = (h7 >>> 16) & 0xff;
    out32[30] = (h7 >>> 8) & 0xff;
    out32[31] = h7 & 0xff;
  };

  const dk = new Uint8Array(keyLengthBytes);
  const blockCount = Math.ceil(keyLengthBytes / 32);
  const saltBlockInput = new Uint8Array(64 + salt.length + 4);
  saltBlockInput.set(ipad, 0);
  saltBlockInput.set(salt, 64);

  const innerHash = new Uint8Array(32);
  const u = new Uint8Array(32);
  const t = new Uint8Array(32);

  for (let blockIdx = 1; blockIdx <= blockCount; blockIdx++) {
    const idxOffset = 64 + salt.length;
    saltBlockInput[idxOffset] = (blockIdx >>> 24) & 0xff;
    saltBlockInput[idxOffset + 1] = (blockIdx >>> 16) & 0xff;
    saltBlockInput[idxOffset + 2] = (blockIdx >>> 8) & 0xff;
    saltBlockInput[idxOffset + 3] = blockIdx & 0xff;

    sha256Into(saltBlockInput, innerHash, w);
    outerFixed.set(innerHash, 64);
    compressTwoBlocks(outerFixed, u);
    t.set(u);

    for (let iter = 1; iter < iterations; iter++) {
      innerFixed.set(u, 64);
      compressTwoBlocks(innerFixed, innerHash);
      outerFixed.set(innerHash, 64);
      compressTwoBlocks(outerFixed, u);
      for (let k = 0; k < 32; k++) {
        t[k] ^= u[k];
      }
    }

    const destOffset = (blockIdx - 1) * 32;
    const copyLen = Math.min(32, keyLengthBytes - destOffset);
    dk.set(t.subarray(0, copyLen), destOffset);
  }

  return dk;
}

/**
 * Pure-TypeScript RFC 5869 HKDF-SHA256 (matches WebCrypto HKDF-SHA256 byte-for-byte).
 */
export function hkdfSha256Fallback(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  keyLengthBytes: number
): Uint8Array {
  const effectiveSalt = salt.length > 0 ? salt : new Uint8Array(32);
  const prk = hmacSha256Fallback(effectiveSalt, ikm);

  const n = Math.ceil(keyLengthBytes / 32);
  if (n > 255) {
    throw new RangeError('HKDF output length exceeds maximum');
  }

  const okm = new Uint8Array(keyLengthBytes);
  let prev: Uint8Array = new Uint8Array(0);

  for (let i = 1; i <= n; i++) {
    const input = new Uint8Array(prev.length + info.length + 1);
    input.set(prev, 0);
    input.set(info, prev.length);
    input[prev.length + info.length] = i;
    prev = hmacSha256Fallback(prk, input);

    const destOffset = (i - 1) * 32;
    const copyLen = Math.min(32, keyLengthBytes - destOffset);
    okm.set(prev.subarray(0, copyLen), destOffset);
  }

  return okm;
}

// ============================================================================
// Room Identity & URL Helpers
// ============================================================================

export function generateRoomSecret(): string {
  const bytes = getRandomBytes(32);
  return toBase64Url(bytes); // 43 chars
}

export function generateRoomId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = getRandomBytes(12);
  let id = '';
  for (let i = 0; i < bytes.length; i++) {
    id += alphabet[bytes[i] % alphabet.length];
  }
  return id;
}

export function parseRoomUrl(href?: string): {
  roomId: string | null;
  roomSecret: string | null;
} {
  const target = href ?? (typeof window !== 'undefined' ? window.location.href : '');
  if (!target) {
    return { roomId: null, roomSecret: null };
  }

  try {
    const url = new URL(target);
    let roomId = url.searchParams.get('room');
    if (!roomId) {
      const match = url.pathname.match(/\/(?:room|r)\/([a-zA-Z0-9_-]+)/);
      if (match) {
        roomId = match[1];
      }
    }

    const hash = url.hash.startsWith('#') ? url.hash.slice(1) : url.hash;
    const hashParams = new URLSearchParams(hash);
    const roomSecret = hashParams.get('k');

    return {
      roomId: roomId && roomId.trim().length > 0 ? roomId.trim() : null,
      roomSecret: roomSecret && roomSecret.trim().length > 0 ? roomSecret.trim() : null,
    };
  } catch {
    return { roomId: null, roomSecret: null };
  }
}

export function buildRoomUrl(roomId: string, secret: string): string {
  const origin =
    typeof window !== 'undefined' ? `${window.location.origin}${window.location.pathname}` : '';
  const cleanBase = origin.replace(/\/(?:room|r)\/[a-zA-Z0-9_-]+$/, '').replace(/\/$/, '');
  return `${cleanBase}/?room=${encodeURIComponent(roomId)}#k=${encodeURIComponent(secret)}`;
}

// ============================================================================
// Unified Key Derivation & Mutual HMAC-SHA256 Authentication
// ============================================================================

function deriveKeyMaterialFallback(
  roomSecret: string,
  roomId: string,
  pin: string | undefined,
  infoLabel: string
): Uint8Array {
  const trimmedPin = (pin ?? '').trim();
  const saltBytes = textEncoder.encode(`warpmesh:${roomId}:${infoLabel}`);

  if (trimmedPin.length > 0) {
    return pbkdf2Sha256Fallback(
      textEncoder.encode(`${roomSecret}:${trimmedPin}`),
      saltBytes,
      100_000,
      32
    );
  }

  return hkdfSha256Fallback(
    textEncoder.encode(roomSecret),
    textEncoder.encode(`warpmesh-room:${roomId}`),
    textEncoder.encode(infoLabel),
    32
  );
}

async function deriveKeyMaterial(
  roomSecret: string,
  roomId: string,
  pin: string | undefined,
  infoLabel: string
): Promise<ArrayBuffer> {
  if (!isWebCryptoAvailable()) {
    return toArrayBuffer(deriveKeyMaterialFallback(roomSecret, roomId, pin, infoLabel));
  }

  const trimmedPin = (pin ?? '').trim();
  const saltBytes = textEncoder.encode(`warpmesh:${roomId}:${infoLabel}`);

  if (trimmedPin.length > 0) {
    const baseKey = await crypto.subtle.importKey(
      'raw',
      textEncoder.encode(`${roomSecret}:${trimmedPin}`),
      { name: 'PBKDF2' },
      false,
      ['deriveBits']
    );
    return crypto.subtle.deriveBits(
      {
        name: 'PBKDF2',
        hash: 'SHA-256',
        salt: saltBytes,
        iterations: 100_000,
      },
      baseKey,
      256
    );
  }

  const hkdfKey = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(roomSecret),
    { name: 'HKDF' },
    false,
    ['deriveBits']
  );

  return crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: textEncoder.encode(`warpmesh-room:${roomId}`),
      info: textEncoder.encode(infoLabel),
    },
    hkdfKey,
    256
  );
}

export async function deriveAuthKey(
  roomSecret: string,
  roomId: string,
  pin?: string
): Promise<DerivedAuthKey> {
  if (!isWebCryptoAvailable()) {
    const fallbackRawKey = deriveKeyMaterialFallback(roomSecret, roomId, pin, 'auth-hmac-v1');
    return { fallbackRawKey };
  }

  const bits = await deriveKeyMaterial(roomSecret, roomId, pin, 'auth-hmac-v1');
  return crypto.subtle.importKey(
    'raw',
    bits,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

export function generateNonce(): string {
  const bytes = getRandomBytes(32);
  return toBase64Url(bytes);
}

export async function computeHmac(key: DerivedAuthKey, nonce: string): Promise<string> {
  const data = textEncoder.encode(nonce);
  if (isFallbackAuthKey(key)) {
    return toBase64Url(hmacSha256Fallback(key.fallbackRawKey, data));
  }
  const sig = await crypto.subtle.sign('HMAC', key, data);
  return toBase64Url(new Uint8Array(sig));
}

export async function verifyHmac(
  key: DerivedAuthKey,
  nonce: string,
  hmacB64: string
): Promise<boolean> {
  let provided: Uint8Array;
  try {
    provided = fromBase64Url(hmacB64);
  } catch {
    return false;
  }

  const data = textEncoder.encode(nonce);
  const expected = isFallbackAuthKey(key)
    ? hmacSha256Fallback(key.fallbackRawKey, data)
    : new Uint8Array(await crypto.subtle.sign('HMAC', key, data));

  if (provided.length !== expected.length) {
    return false;
  }

  // Constant-time comparison
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected[i] ^ provided[i];
  }
  return diff === 0;
}

// ============================================================================
// Optional Extra AES-256-GCM Layer (requires WebCrypto / HTTPS)
// ============================================================================

export async function deriveAesGcmRawKey(
  roomSecret: string,
  roomId: string,
  pin?: string
): Promise<ArrayBuffer | null> {
  if (!isWebCryptoAvailable()) {
    console.info(
      '[WarpMesh] WebCrypto crypto.subtle is unavailable on plain HTTP; WebRTC built-in DTLS encryption remains active, while extra AES-256-GCM requires HTTPS.'
    );
    return null;
  }
  return deriveKeyMaterial(roomSecret, roomId, pin, 'aes-256-gcm-payload-v1');
}

export async function importAesGcmKey(rawKey: ArrayBuffer): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
}

/**
 * Exact 12-byte (96-bit) AES-GCM nonce: [fileId (4B BE) || byteOffset (8B BE)]
 */
export function buildAesNonce(fileId: number, byteOffset: bigint): Uint8Array {
  const buf = new ArrayBuffer(12);
  const view = new DataView(buf);
  view.setUint32(0, fileId >>> 0, false);
  view.setBigUint64(4, byteOffset, false);
  return new Uint8Array(buf);
}

export async function encryptPayload(
  aesKey: CryptoKey,
  fileId: number,
  byteOffset: bigint,
  plaintext: Uint8Array
): Promise<Uint8Array> {
  const iv = buildAesNonce(fileId, byteOffset);
  const cipherBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    aesKey,
    toArrayBuffer(plaintext)
  );
  return new Uint8Array(cipherBuf);
}

export async function decryptPayload(
  aesKey: CryptoKey,
  fileId: number,
  byteOffset: bigint,
  ciphertext: Uint8Array
): Promise<Uint8Array> {
  const iv = buildAesNonce(fileId, byteOffset);
  const plainBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    aesKey,
    toArrayBuffer(ciphertext)
  );
  return new Uint8Array(plainBuf);
}
