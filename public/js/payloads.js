import {
  fillDeterministicBytes,
  generateDeterministicString,
} from "/shared/proof.js";

export function buildPayloadBytes(byteLength, seed) {
  const u8 = new Uint8Array(byteLength);
  fillDeterministicBytes(u8, seed >>> 0);
  return u8;
}

export function buildStringPayload(byteLength, seed, isUtf16 = false) {
  const charLen = isUtf16 ? Math.max(16, Math.floor(byteLength / 2)) : byteLength;
  return generateDeterministicString(charLen, seed >>> 0, isUtf16);
}

/**
 * Build a deterministic nested object tree roughly matching target byte footprint.
 */
export function buildStructuredObjectPayload(targetBytes, seed) {
  const itemCount = Math.max(32, Math.floor(targetBytes / 180));
  const items = new Array(itemCount);
  for (let i = 0; i < itemCount; i++) {
    items[i] = {
      id: i,
      key: `node-${i % 97}`,
      active: (i & 1) === 0,
      weight: ((seed + i) % 1000) / 100,
      tags: ["ipc", i % 2 === 0 ? "copy" : "tree"],
      nested: {
        x: (seed ^ i) & 0xff,
        y: (seed + i * 3) & 0xff,
      },
    };
  }
  return {
    seed: seed >>> 0,
    version: 1,
    items,
  };
}

/**
 * Build a 3,000-node UI state tree for realworld.state-tree-sync.
 */
export function buildStateTree3000(seed) {
  const groups = new Array(30);
  for (let g = 0; g < 30; g++) {
    const children = new Array(99);
    for (let c = 0; c < 99; c++) {
      const idx = g * 99 + c;
      children[c] = {
        id: `n-${idx}`,
        val: (seed + idx) & 0xffff,
        flag: (idx & 3) === 0,
        label: `Item ${idx} / ${seed & 0xff}`,
      };
    }
    groups[g] = { id: `g-${g}`, children };
  }
  return {
    seed: seed >>> 0,
    children: groups,
  };
}

export function buildImageDataFrame(width, height, seed) {
  const totalBytes = width * height * 4;
  const clamped = new Uint8ClampedArray(totalBytes);
  const view = new Uint8Array(clamped.buffer, clamped.byteOffset, clamped.byteLength);
  fillDeterministicBytes(view, seed >>> 0);
  return new ImageData(clamped, width, height);
}

export async function createBenchImageBitmap(width, height, seed) {
  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.fillStyle = `rgb(${seed & 255}, ${(seed >>> 8) & 255}, ${(seed >>> 16) & 255})`;
      ctx.fillRect(0, 0, width, height);
    }
    return createImageBitmap(canvas);
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.fillStyle = `rgb(${seed & 255}, ${(seed >>> 8) & 255}, ${(seed >>> 16) & 255})`;
    ctx.fillRect(0, 0, width, height);
  }
  return createImageBitmap(canvas);
}

export function buildChunkedReadableStream(uint8Array, chunkSize = 65536) {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= uint8Array.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(uint8Array.byteLength, offset + chunkSize);
      controller.enqueue(uint8Array.slice(offset, end));
      offset = end;
    },
  });
}
