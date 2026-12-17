/**
 * Pure TypeScript SHA-256 and opaque identifier helpers.
 * Runs identically in React Native Hermes and Node.js with zero dependencies.
 */

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function utf8Encode(input: string): Uint8Array {
  const bytes: number[] = [];

  for (let i = 0; i < input.length; i++) {
    let code = input.charCodeAt(i);

    if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);

      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
      }
    }

    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }

  return new Uint8Array(bytes);
}

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

export function sha256Hex(input: string): string {
  const data = utf8Encode(input);
  const bitLen = data.length * 8;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;

  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }

    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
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
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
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

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((n) => n.toString(16).padStart(8, "0")).join("");
}

export function normalizeDevicePath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/\/+/g, "/").trim();
}

/**
 * Produces a deterministic, path-free local lookup key for a (filePath, page) slot
 * inside Manual's local binding index.
 *
 * Never sent to the server as target.pageKey: page indices on free Supernote notebooks
 * shift on insert/delete/move/reorder, so every server association uses generatePageKey().
 */
export function computePageSlotKey(filePath: string, page: number): string {
  const normalized = normalizeDevicePath(filePath);
  const digest = sha256Hex(`${normalized}#${page}`);

  return `slot_${digest.slice(0, 32)}`;
}

let pageKeyCounter = 0;

function randomEntropyHex(): string {
  // SAFETY: the type only says Web Crypto may be there; every member is checked before it is used.
  const gCrypto = (globalThis as { crypto?: { getRandomValues?: (arr: Uint8Array) => Uint8Array } })
    .crypto;

  if (gCrypto && typeof gCrypto.getRandomValues === "function") {
    const buf = new Uint8Array(16);
    gCrypto.getRandomValues(buf);
    let hex = "";

    buf.forEach((byte) => {
      hex += byte.toString(16).padStart(2, "0");
    });

    return hex;
  }

  const parts: string[] = [];

  for (let i = 0; i < 4; i++) {
    parts.push(
      Math.floor(Math.random() * 0xffffffff)
        .toString(16)
        .padStart(8, "0"),
    );
  }

  return parts.join("");
}

/**
 * Generates a fresh opaque, random, path-free pageKey for a new page/section association.
 * Matches /^[A-Za-z0-9_-]{1,128}$/ and never reuses deterministic path#index keys.
 */
export function generatePageKey(): string {
  pageKeyCounter = (pageKeyCounter + 1) % 1_000_000;
  const seed = `pk:${Date.now()}:${pageKeyCounter}:${randomEntropyHex()}:${Math.random()}`;
  const digest = sha256Hex(seed);

  return `pk_${digest.slice(0, 32)}`;
}

let clientCounter = 0;

/**
 * Generates an idempotent clientId once per explicit user gesture.
 * Matches /^[A-Za-z0-9_-]{8,64}$/.
 */
export function generateClientId(): string {
  clientCounter = (clientCounter + 1) % 100000;
  const ts = Date.now().toString(36);

  const randA = Math.floor(Math.random() * 0xffffffff)
    .toString(36)
    .padStart(6, "0");

  const randB = Math.floor(Math.random() * 0xffffffff)
    .toString(36)
    .padStart(6, "0");

  return `mnl_${ts}_${clientCounter.toString(36)}_${randA}${randB}`.slice(0, 48);
}

/**
 * Computes exact UTF-8 byte length without relying on Node Buffer or TextEncoder.
 */
export function utf8ByteLength(input: string): number {
  return utf8Encode(input).length;
}

/**
 * Sanitizes an identifier into a safe filename token (no spaces or special chars,
 * compatible with Supernote MyStyle/Note filename rules).
 */
export function sanitizeFileToken(value: string, fallback = "item"): string {
  const cleaned = value.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");

  return (cleaned || fallback).slice(0, 48);
}

/**
 * Produces a collision-free, filesystem-safe filename token for IDs up to 64+ chars
 * (including case-insensitive Android external storage and punctuation variants).
 */
export function makeUniqueFileToken(value: string, fallback = "item"): string {
  const digest = sha256Hex(value).slice(0, 12);

  const cleaned = value
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);

  return `${cleaned || fallback}_${digest}`;
}
