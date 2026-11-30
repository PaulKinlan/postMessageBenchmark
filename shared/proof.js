// Deterministic, zero-dependency proof-of-execution primitives shared between
// the browser benchmark runner, IPC receivers, and the Cloudflare Worker verifier.

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const WINDOW_SIZE = 4096;
const FULL_HASH_THRESHOLD = WINDOW_SIZE * 3; // 12,288 bytes/chars

function xorshiftStep(state) {
  let x = state >>> 0;
  if (x === 0) x = 0x9e3779b9;
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  return x >>> 0;
}

function fnvStep(h, byteVal) {
  h ^= byteVal & 0xff;
  return Math.imul(h, FNV_PRIME) >>> 0;
}

function fnvStepU32(h, val) {
  let out = fnvStep(h, val & 0xff);
  out = fnvStep(out, (val >>> 8) & 0xff);
  out = fnvStep(out, (val >>> 16) & 0xff);
  out = fnvStep(out, (val >>> 24) & 0xff);
  return out >>> 0;
}

/**
 * Compute deterministic 32-bit FNV-1a hash over a Uint8Array.
 * For buffers <= 12 KiB, hashes every byte. For larger buffers, hashes the
 * first 4 KiB, middle 4 KiB, last 4 KiB, and exact byteLength so hashing
 * 16 MiB transfers does not distort transport timings while still binding
 * to buffer boundaries and contents.
 */
export function fnv1a32(bytes, seed = FNV_OFFSET) {
  const len = bytes.byteLength >>> 0;
  let h = seed >>> 0;

  if (len <= FULL_HASH_THRESHOLD) {
    for (let i = 0; i < len; i++) {
      h = fnvStep(h, bytes[i]);
    }
    return fnvStepU32(h, len);
  }

  const midStart = (len - WINDOW_SIZE) >>> 1;
  const tailStart = len - WINDOW_SIZE;

  for (let i = 0; i < WINDOW_SIZE; i++) {
    h = fnvStep(h, bytes[i]);
  }
  for (let i = midStart; i < midStart + WINDOW_SIZE; i++) {
    h = fnvStep(h, bytes[i]);
  }
  for (let i = tailStart; i < len; i++) {
    h = fnvStep(h, bytes[i]);
  }
  return fnvStepU32(h, len);
}

/**
 * Compute deterministic 32-bit FNV-1a hash over a string's UTF-16 code units
 * using the same head/mid/tail windowing contract for large strings.
 */
export function hashString32(str, seed = FNV_OFFSET) {
  const len = str.length >>> 0;
  let h = seed >>> 0;

  const mixCodeUnit = (acc, code) => {
    let out = fnvStep(acc, code & 0xff);
    out = fnvStep(out, (code >>> 8) & 0xff);
    return out >>> 0;
  };

  if (len <= FULL_HASH_THRESHOLD) {
    for (let i = 0; i < len; i++) {
      h = mixCodeUnit(h, str.charCodeAt(i));
    }
    return fnvStepU32(h, len);
  }

  const midStart = (len - WINDOW_SIZE) >>> 1;
  const tailStart = len - WINDOW_SIZE;

  for (let i = 0; i < WINDOW_SIZE; i++) {
    h = mixCodeUnit(h, str.charCodeAt(i));
  }
  for (let i = midStart; i < midStart + WINDOW_SIZE; i++) {
    h = mixCodeUnit(h, str.charCodeAt(i));
  }
  for (let i = tailStart; i < len; i++) {
    h = mixCodeUnit(h, str.charCodeAt(i));
  }
  return fnvStepU32(h, len);
}

/**
 * Canonical proof key binding caseId and optional sub-variant name.
 */
export function makeProofKey(caseId, variant = "default") {
  return variant && variant !== "default" ? `${caseId}#${variant}` : String(caseId);
}

/**
 * Derive an unsigned 32-bit iteration seed from workSeed, proofKey, and iteration index.
 */
export function derivePayloadSeed(workSeed, caseId, iteration, variant = "default") {
  const key = makeProofKey(caseId, variant);
  let h = hashString32(String(workSeed), FNV_OFFSET);
  h = hashString32(key, h ^ 0x9e3779b9);
  h = fnvStepU32(h, (iteration >>> 0) + 1);
  return xorshiftStep(h ^ 0xa5a55a5a);
}

function fillWindow(target, start, count, initialState) {
  let s = initialState >>> 0;
  for (let i = 0; i < count; i++) {
    s = xorshiftStep(s);
    target[start + i] = s & 0xff;
  }
}

/**
 * Fill a Uint8Array deterministically. Touches OS pages at 4 KiB stride first
 * to avoid lazy zero-page fault bias during measurement, then populates the
 * deterministic head/mid/tail sentinel windows used for checksum verification.
 */
export function fillDeterministicBytes(uint8Array, seed) {
  const len = uint8Array.byteLength >>> 0;
  const baseSeed = seed >>> 0;

  if (len <= FULL_HASH_THRESHOLD) {
    fillWindow(uint8Array, 0, len, baseSeed ^ len);
    return uint8Array;
  }

  // Pre-fault OS virtual pages across large allocations before timing starts.
  for (let p = WINDOW_SIZE; p < len; p += WINDOW_SIZE) {
    uint8Array[p] = (baseSeed + p) & 0xff;
  }

  const midStart = (len - WINDOW_SIZE) >>> 1;
  const tailStart = len - WINDOW_SIZE;

  fillWindow(uint8Array, 0, WINDOW_SIZE, baseSeed ^ len ^ 0x11111111);
  fillWindow(uint8Array, midStart, WINDOW_SIZE, baseSeed ^ len ^ 0x22222222);
  fillWindow(uint8Array, tailStart, WINDOW_SIZE, baseSeed ^ len ^ 0x33333333);
  return uint8Array;
}

/**
 * Compute an 8-character hex checksum for a received Uint8Array + seed.
 */
export function computePayloadChecksum(uint8Array, seed) {
  const h = fnv1a32(uint8Array, seed >>> 0);
  return h.toString(16).padStart(8, "0");
}

/**
 * Compute the exact expected checksum on the server using at most 12 KiB of scratch
 * memory, avoiding 16 MiB+ allocations inside Cloudflare Workers.
 */
export function expectedPayloadChecksum(byteLength, seed) {
  const len = byteLength >>> 0;
  const baseSeed = seed >>> 0;

  if (len <= FULL_HASH_THRESHOLD) {
    const scratch = new Uint8Array(len);
    fillWindow(scratch, 0, len, baseSeed ^ len);
    return computePayloadChecksum(scratch, baseSeed);
  }

  const win = new Uint8Array(WINDOW_SIZE);
  let h = baseSeed >>> 0;

  fillWindow(win, 0, WINDOW_SIZE, baseSeed ^ len ^ 0x11111111);
  for (let i = 0; i < WINDOW_SIZE; i++) h = fnvStep(h, win[i]);

  fillWindow(win, 0, WINDOW_SIZE, baseSeed ^ len ^ 0x22222222);
  for (let i = 0; i < WINDOW_SIZE; i++) h = fnvStep(h, win[i]);

  fillWindow(win, 0, WINDOW_SIZE, baseSeed ^ len ^ 0x33333333);
  for (let i = 0; i < WINDOW_SIZE; i++) h = fnvStep(h, win[i]);

  h = fnvStepU32(h, len);
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * Deterministic string generator matching expectedStringChecksum() below.
 */
const ASCII_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const UTF16_ALPHABET = [
  "A", "b", "0", "é", "Ω", "中", "🚀", "🧪",
  "λ", "⚡", "α", "β", "Ж", "あ", "✨", "🌊",
];

function fillStringWindow(length, initialState, isUtf16) {
  let s = initialState >>> 0;
  let out = "";
  const alpha = isUtf16 ? UTF16_ALPHABET : ASCII_ALPHABET;
  const mod = alpha.length;
  while (out.length < length) {
    s = xorshiftStep(s);
    const token = alpha[s % mod];
    if (out.length + token.length <= length) {
      out += token;
    } else {
      out += "x";
    }
  }
  return out;
}

export function generateDeterministicString(charLength, seed, isUtf16 = false) {
  const len = Math.max(0, charLength | 0);
  const baseSeed = seed >>> 0;
  if (len <= FULL_HASH_THRESHOLD) {
    return fillStringWindow(len, baseSeed ^ len ^ (isUtf16 ? 0x55 : 0x11), isUtf16);
  }

  const head = fillStringWindow(WINDOW_SIZE, baseSeed ^ len ^ 0x11111111 ^ (isUtf16 ? 0x55 : 0), isUtf16);
  const mid = fillStringWindow(WINDOW_SIZE, baseSeed ^ len ^ 0x22222222 ^ (isUtf16 ? 0x55 : 0), isUtf16);
  const tail = fillStringWindow(WINDOW_SIZE, baseSeed ^ len ^ 0x33333333 ^ (isUtf16 ? 0x55 : 0), isUtf16);
  const midStart = (len - WINDOW_SIZE) >>> 1;
  const gap1 = "a".repeat(midStart - WINDOW_SIZE);
  const gap2 = "b".repeat(len - WINDOW_SIZE - (midStart + WINDOW_SIZE));
  return head + gap1 + mid + gap2 + tail;
}

export function expectedStringChecksum(charLength, seed, isUtf16 = false) {
  const len = Math.max(0, charLength | 0);
  const baseSeed = seed >>> 0;

  if (len <= FULL_HASH_THRESHOLD) {
    const str = fillStringWindow(len, baseSeed ^ len ^ (isUtf16 ? 0x55 : 0x11), isUtf16);
    return hashString32(str, baseSeed).toString(16).padStart(8, "0");
  }

  const head = fillStringWindow(WINDOW_SIZE, baseSeed ^ len ^ 0x11111111 ^ (isUtf16 ? 0x55 : 0), isUtf16);
  const mid = fillStringWindow(WINDOW_SIZE, baseSeed ^ len ^ 0x22222222 ^ (isUtf16 ? 0x55 : 0), isUtf16);
  const tail = fillStringWindow(WINDOW_SIZE, baseSeed ^ len ^ 0x33333333 ^ (isUtf16 ? 0x55 : 0), isUtf16);

  let h = baseSeed >>> 0;
  const mixStr = (s) => {
    for (let i = 0; i < s.length; i++) {
      const code = s.charCodeAt(i);
      h = fnvStep(h, code & 0xff);
      h = fnvStep(h, (code >>> 8) & 0xff);
    }
  };
  mixStr(head);
  mixStr(mid);
  mixStr(tail);
  h = fnvStepU32(h, len);
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * Compute deterministic echo-tag checksum for structured/control/RPC cases.
 */
export function computeEchoTagChecksum(seed, tag) {
  let h = fnvStepU32(FNV_OFFSET, seed >>> 0);
  h = hashString32(String(tag), h);
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * Chain per-iteration 8-hex checksums into a 16-hex case proof digest.
 */
export function computeCaseProof(workSeed, caseId, payloadBytes, iterations, sampleChecksums, variant = "default") {
  const key = makeProofKey(caseId, variant);
  let h1 = hashString32(String(workSeed), FNV_OFFSET);
  h1 = hashString32(key, h1);
  h1 = fnvStepU32(h1, payloadBytes >>> 0);
  h1 = fnvStepU32(h1, iterations >>> 0);

  let h2 = hashString32(key, 0x84222325);
  h2 = fnvStepU32(h2, iterations >>> 0);

  for (let i = 0; i < sampleChecksums.length; i++) {
    const token = String(sampleChecksums[i]);
    h1 = hashString32(token, h1 ^ (i + 1));
    h2 = hashString32(token, Math.imul(h2 ^ 0x9e3779b9, 0x85ebca6b) >>> 0);
  }

  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

/**
 * Recompute expected deterministic proof digest for a case on the Worker.
 * Supported proofModes:
 *  - "bytes": uint8 payload checksum over payloadBytes
 *  - "string-ascii": deterministic ASCII string of charLen = payloadBytes
 *  - "string-utf16": deterministic UTF-16 string of charLen = Math.max(16, Math.floor(payloadBytes / 2))
 *  - "echo:<tag>": deterministic echo tag checksum
 */
export function expectedDeterministicCaseProof(
  workSeed,
  caseId,
  payloadBytes,
  iterations,
  proofMode = "bytes",
  variant = "default",
) {
  const checksums = new Array(iterations);
  for (let i = 0; i < iterations; i++) {
    const iterSeed = derivePayloadSeed(workSeed, caseId, i, variant);
    if (proofMode === "bytes") {
      checksums[i] = expectedPayloadChecksum(payloadBytes, iterSeed);
    } else if (proofMode === "string-ascii") {
      checksums[i] = expectedStringChecksum(payloadBytes, iterSeed, false);
    } else if (proofMode === "string-utf16") {
      const charLen = Math.max(16, Math.floor(payloadBytes / 2));
      checksums[i] = expectedStringChecksum(charLen, iterSeed, true);
    } else if (proofMode.startsWith("echo:")) {
      const tag = proofMode.slice("echo:".length);
      checksums[i] = computeEchoTagChecksum(iterSeed, tag);
    } else {
      checksums[i] = computeEchoTagChecksum(iterSeed, proofMode);
    }
  }
  return computeCaseProof(workSeed, caseId, payloadBytes, iterations, checksums, variant);
}
