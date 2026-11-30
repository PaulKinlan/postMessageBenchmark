import {
  computeEchoTagChecksum,
  computePayloadChecksum,
  fillDeterministicBytes,
  fnv1a32,
  hashString32,
} from "/shared/proof.js";

const broadcastCleanups = [];
let stateStore = null;
let idbPromise = null;
let residentBuf = null;
let attachedOffscreenCtx = null;
let scratchCanvasCtx = null;
let scratchCanvas = null;

function spinWorkMs(u8, workMs) {
  let acc = 0;
  if (u8 && u8.byteLength > 0) {
    for (let i = 0; i < u8.byteLength; i += 256) {
      acc = (acc + u8[i]) | 0;
    }
  }
  if (workMs > 0) {
    const target = performance.now() + workMs;
    while (performance.now() < target) {
      acc = (acc * 1664525 + 1013904223) | 0;
    }
  }
  return acc >>> 0;
}

function drawBenchScene(ctx, width, height, seed, frameIdx) {
  ctx.fillStyle = `rgb(${(seed + frameIdx * 7) & 63}, ${(seed >>> 8) & 63}, 40)`;
  ctx.fillRect(0, 0, width, height);
  for (let i = 0; i < 16; i++) {
    const x = ((seed + i * 37 + frameIdx * 19) % Math.max(1, width - 80));
    const y = ((seed + i * 53 + frameIdx * 13) % Math.max(1, height - 60));
    ctx.fillStyle = `rgb(${(seed + i * 29) & 255}, ${(seed + i * 71) & 255}, 210)`;
    ctx.fillRect(x, y, 64, 42);
  }
}

function openBenchIdb() {
  if (!idbPromise) {
    idbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open("postbench-idb", 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains("payloads")) {
          req.result.createObjectStore("payloads");
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return idbPromise;
}

function asUint8Array(val) {
  if (val instanceof Uint8Array) return val;
  if (val instanceof ArrayBuffer) return new Uint8Array(val);
  if (ArrayBuffer.isView(val)) {
    return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
  }
  return null;
}

function countTreeNodesAndVerify(node, expectedSeed) {
  if (!node || typeof node !== "object") return 0;
  if (node.seed !== undefined && node.seed !== expectedSeed) {
    throw new Error("State tree seed mismatch");
  }
  let count = 1;
  if (Array.isArray(node.children)) {
    for (let i = 0; i < node.children.length; i++) {
      count += countTreeNodesAndVerify(node.children[i], undefined);
    }
  }
  return count;
}

function runSabPingPongLoop(controlSab, dataSab, reply) {
  const control = new Int32Array(controlSab);
  const data = new Uint8Array(dataSab);
  let lastSeq = Atomics.load(control, 0);
  reply({ type: "sab-ready" });

  while (true) {
    const waitRes = Atomics.wait(control, 0, lastSeq);
    if (waitRes === "not-equal" || waitRes === "ok") {
      const seq = Atomics.load(control, 0);
      if (seq === -1) {
        reply({ type: "sab-stopped" });
        return;
      }
      if (seq === lastSeq) continue;
      lastSeq = seq;
      const len = Atomics.load(control, 2) >>> 0;
      const seed = Atomics.load(control, 3) >>> 0;
      const h = fnv1a32(data.subarray(0, len), seed);
      Atomics.store(control, 4, h | 0);
      Atomics.store(control, 1, seq);
      Atomics.notify(control, 1, 1);
    }
  }
}

function runSabRingConsumer(ringSab, reply) {
  const header = new Int32Array(ringSab, 0, 16);
  const data = new Uint8Array(ringSab, 64);
  const capacity = data.byteLength;
  let readCursor = Atomics.load(header, 1);
  let ackSeq = 0;

  reply({ type: "sab-ring-ready" });

  while (true) {
    if (Atomics.load(header, 2) === 1) {
      reply({ type: "sab-ring-stopped" });
      return;
    }
    const writeCursor = Atomics.load(header, 0);
    if (writeCursor === readCursor) {
      Atomics.wait(header, 0, writeCursor, 100);
      continue;
    }
    const payloadLen = Atomics.load(header, 5) >>> 0;
    const seed = Atomics.load(header, 6) >>> 0;
    const offset = readCursor % capacity;
    let slice;
    if (offset + payloadLen <= capacity) {
      slice = data.subarray(offset, offset + payloadLen);
    } else {
      slice = new Uint8Array(payloadLen);
      const firstPart = capacity - offset;
      slice.set(data.subarray(offset, capacity), 0);
      slice.set(data.subarray(0, payloadLen - firstPart), firstPart);
    }
    const h = fnv1a32(slice, seed);
    readCursor += payloadLen;
    Atomics.store(header, 1, readCursor);
    Atomics.store(header, 4, h | 0);
    ackSeq++;
    Atomics.store(header, 3, ackSeq);
    Atomics.notify(header, 3, 1);
  }
}

async function handleMessage(msg, reply) {
  if (!msg || typeof msg !== "object") return;

  switch (msg.type) {
    case "attach-port": {
      const port = msg.port;
      port.onmessage = (ev) => {
        void handleMessage(ev.data, (res, xfer) => port.postMessage(res, xfer ?? []));
      };
      port.postMessage({ type: "port-attached" });
      return;
    }

    case "ping": {
      const u8 = asUint8Array(msg.buf);
      if (u8) {
        const checksum = computePayloadChecksum(u8, msg.seed >>> 0);
        if (msg.transferBack) {
          reply({ type: "pong", seq: msg.seq, checksum, buf: u8.buffer }, [u8.buffer]);
        } else {
          reply({ type: "pong", seq: msg.seq, checksum, byteLength: u8.byteLength });
        }
        return;
      }
      const checksum = computeEchoTagChecksum(msg.seed >>> 0, msg.tag || "ping");
      reply({ type: "pong", seq: msg.seq, checksum });
      return;
    }

    case "object-clone": {
      const data = msg.data;
      if (!data || data.seed !== msg.seed) {
        reply({ type: "error", seq: msg.seq, error: "Object clone seed mismatch" });
        return;
      }
      const checksum = computeEchoTagChecksum(msg.seed >>> 0, msg.tag || "obj-clone");
      reply({ type: "pong", seq: msg.seq, checksum, count: data.items?.length ?? 0 });
      return;
    }

    case "object-json": {
      const data = JSON.parse(msg.json);
      if (!data || data.seed !== msg.seed) {
        reply({ type: "error", seq: msg.seq, error: "JSON seed mismatch" });
        return;
      }
      const checksum = computeEchoTagChecksum(msg.seed >>> 0, msg.tag || "obj-json");
      reply({ type: "pong", seq: msg.seq, checksum, count: data.items?.length ?? 0 });
      return;
    }

    case "string-echo": {
      const checksum = hashString32(msg.text, msg.seed >>> 0).toString(16).padStart(8, "0");
      reply({ type: "pong", seq: msg.seq, checksum, length: msg.text.length });
      return;
    }

    case "blob-echo": {
      const ab = await msg.blob.arrayBuffer();
      const checksum = computePayloadChecksum(new Uint8Array(ab), msg.seed >>> 0);
      reply({ type: "pong", seq: msg.seq, checksum, byteLength: ab.byteLength });
      return;
    }

    case "imagebitmap-echo": {
      const bmp = msg.bitmap;
      const valid = bmp && bmp.width === msg.width && bmp.height === msg.height;
      if (bmp && typeof bmp.close === "function") {
        bmp.close();
      }
      if (!valid) {
        reply({ type: "error", seq: msg.seq, error: "Invalid ImageBitmap dimensions" });
        return;
      }
      const checksum = computeEchoTagChecksum(msg.seed >>> 0, "imagebitmap");
      reply({ type: "pong", seq: msg.seq, checksum });
      return;
    }

    case "imagedata-echo": {
      const data = msg.imageData?.data;
      if (!data) {
        reply({ type: "error", seq: msg.seq, error: "Missing ImageData" });
        return;
      }
      const u8 = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      const checksum = computePayloadChecksum(u8, msg.seed >>> 0);
      reply({ type: "pong", seq: msg.seq, checksum });
      return;
    }

    case "stream-consume": {
      const reader = msg.stream.getReader();
      const totalBytes = msg.totalBytes >>> 0;
      const assembled = new Uint8Array(totalBytes);
      let offset = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          assembled.set(value, offset);
          offset += value.byteLength;
        }
      }
      const checksum = computePayloadChecksum(assembled.subarray(0, offset), msg.seed >>> 0);
      reply({ type: "pong", seq: msg.seq, checksum, byteLength: offset });
      return;
    }

    case "broadcast-attach": {
      const bc = new BroadcastChannel(msg.channelName);
      const mode = msg.replyVia || "channel";
      bc.onmessage = (ev) => {
        const m = ev.data;
        if (!m || typeof m !== "object") return;
        const u8 = asUint8Array(m.buf);
        const checksum = u8
          ? computePayloadChecksum(u8, m.seed >>> 0)
          : computeEchoTagChecksum(m.seed >>> 0, "bc");
        const ack = { type: "broadcast-pong", seq: m.seq, workerId: msg.workerId ?? 0, checksum };
        if (mode === "port") {
          reply(ack);
        } else {
          bc.postMessage(ack);
        }
      };
      broadcastCleanups.push(() => bc.close());
      reply({ type: "broadcast-ready" });
      return;
    }

    case "idb-read": {
      const db = await openBenchIdb();
      const buf = await new Promise((resolve, reject) => {
        const tx = db.transaction("payloads", "readonly");
        const req = tx.objectStore("payloads").get(msg.key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const u8 = asUint8Array(buf);
      const checksum = u8 ? computePayloadChecksum(u8, msg.seed >>> 0) : "00000000";
      reply({ type: "pong", seq: msg.seq, checksum });
      return;
    }

    case "opfs-read": {
      const root = await navigator.storage.getDirectory();
      const handle = await root.getFileHandle(msg.fileName);
      let u8;
      if (typeof handle.createSyncAccessHandle === "function") {
        const sync = await handle.createSyncAccessHandle();
        try {
          const size = sync.getSize();
          u8 = new Uint8Array(size);
          sync.read(u8, { at: 0 });
        } finally {
          sync.close();
        }
      } else {
        const file = await handle.getFile();
        u8 = new Uint8Array(await file.arrayBuffer());
      }
      const checksum = computePayloadChecksum(u8, msg.seed >>> 0);
      reply({ type: "pong", seq: msg.seq, checksum });
      return;
    }

    case "sab-attach-pingpong": {
      runSabPingPongLoop(msg.controlSab, msg.dataSab, reply);
      return;
    }

    case "sab-attach-ring": {
      runSabRingConsumer(msg.ringSab, reply);
      return;
    }

    case "sab-w2w-host": {
      const control = new Int32Array(msg.controlSab);
      const data = new Uint8Array(msg.dataSab);
      const iterations = msg.iterations | 0;
      const warmup = msg.warmup | 0;
      const payloadLen = msg.payloadBytes >>> 0;
      const total = warmup + iterations;
      const samples = [];
      const checksums = [];

      for (let i = 0; i < total; i++) {
        const isTimed = i >= warmup;
        const idx = isTimed ? i - warmup : 0;
        const seed = msg.seeds ? msg.seeds[idx] >>> 0 : ((i + 1) * 2654435761) >>> 0;
        if (payloadLen > 0) {
          fillDeterministicBytes(data.subarray(0, payloadLen), seed);
        }
        const seq = i + 1;
        Atomics.store(control, 2, payloadLen | 0);
        Atomics.store(control, 3, seed | 0);

        const t0 = performance.now();
        Atomics.store(control, 0, seq);
        Atomics.notify(control, 0, 1);
        while (Atomics.load(control, 1) !== seq) {
          Atomics.wait(control, 1, Atomics.load(control, 1), 100);
        }
        const t1 = performance.now();
        const remoteHash = (Atomics.load(control, 4) >>> 0).toString(16).padStart(8, "0");
        if (isTimed) {
          samples.push(t1 - t0);
          checksums.push(remoteHash);
        }
      }

      Atomics.store(control, 0, -1);
      Atomics.notify(control, 0, 1);
      reply({ type: "sab-w2w-done", samples, checksums });
      return;
    }

    case "sab-w2w-guest": {
      runSabPingPongLoop(msg.controlSab, msg.dataSab, reply);
      return;
    }

    case "rw-rpc-batch": {
      const items = msg.items;
      let acc = 0;
      for (let i = 0; i < items.length; i++) {
        acc = (acc + (items[i].val | 0)) | 0;
      }
      reply({ type: "rw-rpc-batch-ack", seq: msg.seq, acc, checksum: computeEchoTagChecksum(msg.seed >>> 0, "rw-rpc") });
      return;
    }

    case "rw-video-frame": {
      let u8 = null;
      if (msg.imageData?.data) {
        u8 = new Uint8Array(msg.imageData.data.buffer, msg.imageData.data.byteOffset, msg.imageData.data.byteLength);
      } else if (msg.buf) {
        u8 = asUint8Array(msg.buf);
      } else if (msg.bitmap) {
        const valid = msg.bitmap.width === 1280 && msg.bitmap.height === 720;
        msg.bitmap.close();
        reply({ type: "rw-video-ack", seq: msg.seq, ok: valid });
        return;
      }
      if (!u8) {
        reply({ type: "error", seq: msg.seq, error: "Missing frame buffer" });
        return;
      }
      // Lightweight sampled luminance touch simulating frame inspection
      let sum = 0;
      for (let p = 0; p < u8.byteLength; p += 4096) {
        sum = (sum + u8[p]) | 0;
      }
      if (msg.transferBack) {
        reply({ type: "rw-video-ack", seq: msg.seq, sum, buf: u8.buffer }, [u8.buffer]);
      } else {
        reply({ type: "rw-video-ack", seq: msg.seq, sum });
      }
      return;
    }

    case "rw-state-apply": {
      if (msg.mode === "full-clone") {
        stateStore = msg.state;
        const count = countTreeNodesAndVerify(stateStore, msg.seed);
        reply({ type: "pong", seq: msg.seq, count, checksum: computeEchoTagChecksum(msg.seed >>> 0, "rw-state") });
        return;
      }
      if (msg.mode === "full-json") {
        stateStore = JSON.parse(msg.json);
        const count = countTreeNodesAndVerify(stateStore, msg.seed);
        reply({ type: "pong", seq: msg.seq, count, checksum: computeEchoTagChecksum(msg.seed >>> 0, "rw-state") });
        return;
      }
      if (msg.mode === "delta") {
        if (!stateStore) stateStore = { nodes: new Array(3000).fill(0) };
        for (let i = 0; i < msg.patches.length; i++) {
          const patch = msg.patches[i];
          if (stateStore.nodes) stateStore.nodes[patch.idx] = patch.val;
        }
        reply({ type: "pong", seq: msg.seq, checksum: computeEchoTagChecksum(msg.seed >>> 0, "rw-state") });
        return;
      }
      if (msg.mode === "binary") {
        const view = new Float64Array(msg.buf);
        const valid = view.length >= 100 && view[0] === msg.seed;
        reply(
          {
            type: "pong",
            seq: msg.seq,
            ok: valid,
            checksum: computeEchoTagChecksum(msg.seed >>> 0, "rw-state"),
            buf: msg.buf,
          },
          [msg.buf],
        );
        return;
      }
      return;
    }

    case "rw-sab-rpc-host": {
      const control = new Int32Array(msg.controlSab);
      const count = msg.rpcCount | 0;
      for (let i = 1; i <= count; i++) {
        Atomics.store(control, 2, i);
        Atomics.store(control, 0, i);
        Atomics.notify(control, 0, 1);
        while (Atomics.load(control, 1) !== i) {
          Atomics.wait(control, 1, Atomics.load(control, 1), 50);
        }
      }
      Atomics.store(control, 0, -1);
      Atomics.notify(control, 0, 1);
      reply({ type: "rw-sab-rpc-done", count, checksum: computeEchoTagChecksum(msg.seed >>> 0, "rw-rpc") });
      return;
    }

    case "rw-sab-rpc-worker": {
      const control = new Int32Array(msg.controlSab);
      let lastSeq = 0;
      reply({ type: "sab-ready" });
      while (true) {
        Atomics.wait(control, 0, lastSeq);
        const seq = Atomics.load(control, 0);
        if (seq === -1) return;
        lastSeq = seq;
        Atomics.store(control, 1, seq);
        Atomics.notify(control, 1, 1);
      }
    }

    case "rw-sab-fanout-worker": {
      const control = new Int32Array(msg.controlSab);
      const data = new Uint8Array(msg.dataSab);
      const slot = msg.workerIndex | 0;
      let lastSeq = 0;
      reply({ type: "fanout-ready" });
      while (true) {
        Atomics.wait(control, 0, lastSeq);
        const seq = Atomics.load(control, 0);
        if (seq === -1) return;
        lastSeq = seq;
        const len = Atomics.load(control, 2) >>> 0;
        const seed = Atomics.load(control, 3) >>> 0;
        const checksum = computePayloadChecksum(data.subarray(0, len), seed);
        Atomics.store(control, 4 + slot, seq);
        reply({ type: "fanout-ack", seq, workerIndex: slot, checksum });
      }
    }

    case "rw-port-bench": {
      const port = msg.port;
      const seeds = msg.seeds;
      const warmup = msg.warmup | 0;
      const iterations = msg.iterations | 0;
      const payloadBytes = msg.payloadBytes >>> 0;
      const buf = new Uint8Array(payloadBytes);
      const samples = [];
      const checksums = [];

      const sendOne = (seq, seed) =>
        new Promise((resolve, reject) => {
          const onMsg = (ev) => {
            if (ev.data && ev.data.type === "pong" && ev.data.seq === seq) {
              port.removeEventListener("message", onMsg);
              resolve(ev.data);
            } else if (ev.data && ev.data.type === "error") {
              port.removeEventListener("message", onMsg);
              reject(new Error(ev.data.error));
            }
          };
          port.addEventListener("message", onMsg);
          port.postMessage({ type: "ping", seq, seed, buf });
        });

      port.start();
      const total = warmup + iterations;
      for (let i = 0; i < total; i++) {
        const isTimed = i >= warmup;
        const idx = isTimed ? i - warmup : 0;
        const seed = seeds[idx] >>> 0;
        fillDeterministicBytes(buf, seed);
        const t0 = performance.now();
        const res = await sendOne(i + 1, seed);
        const t1 = performance.now();
        if (isTimed) {
          samples.push(t1 - t0);
          checksums.push(res.checksum);
        }
      }
      port.close();
      reply({ type: "rw-port-bench-done", samples, checksums });
      return;
    }

    case "ping-clone-rt": {
      const tRecv = performance.timeOrigin + performance.now();
      const u8 = asUint8Array(msg.buf);
      if (!u8) {
        reply({ type: "error", seq: msg.seq, error: "Missing buffer" });
        return;
      }
      const checksum = computePayloadChecksum(u8, msg.seed >>> 0);
      const workAcc = msg.workMs ? spinWorkMs(u8, msg.workMs) : 0;
      const out = msg.workMs
        ? computeEchoTagChecksum(msg.seed >>> 0, msg.tag || "rw-breakeven")
        : checksum;
      const tSend = performance.timeOrigin + performance.now();
      // Clone full buffer back intentionally (no transfer list)
      reply({ type: "pong", seq: msg.seq, checksum: out, workAcc, buf: u8, tRecv, tSend });
      return;
    }

    case "ping-transfer-work": {
      const tRecv = performance.timeOrigin + performance.now();
      const u8 = asUint8Array(msg.buf);
      if (!u8) {
        reply({ type: "error", seq: msg.seq, error: "Missing buffer" });
        return;
      }
      const workAcc = spinWorkMs(u8, msg.workMs || 0);
      const out = msg.tag
        ? computeEchoTagChecksum(msg.seed >>> 0, msg.tag)
        : computePayloadChecksum(u8, msg.seed >>> 0);
      const tSend = performance.timeOrigin + performance.now();
      reply({ type: "pong", seq: msg.seq, checksum: out, workAcc, buf: u8.buffer, tRecv, tSend }, [u8.buffer]);
      return;
    }

    case "resident-init": {
      residentBuf = new Uint8Array(msg.size >>> 0);
      fillDeterministicBytes(residentBuf, msg.seed >>> 0);
      reply({ type: "resident-ready", seq: msg.seq, byteLength: residentBuf.byteLength });
      return;
    }

    case "resident-op": {
      const workAcc = spinWorkMs(residentBuf, msg.workMs || 0);
      const checksum = computeEchoTagChecksum(msg.seed >>> 0, msg.tag || "resident");
      reply({ type: "pong", seq: msg.seq, checksum, workAcc });
      return;
    }

    case "sab-work-attach": {
      const control = new Int32Array(msg.controlSab);
      const data = new Uint8Array(msg.dataSab);
      let lastSeq = Atomics.load(control, 0);
      reply({ type: "sab-ready" });
      while (true) {
        const waitRes = Atomics.wait(control, 0, lastSeq);
        if (waitRes === "not-equal" || waitRes === "ok") {
          const seq = Atomics.load(control, 0);
          if (seq === -1) {
            reply({ type: "sab-stopped" });
            return;
          }
          if (seq === lastSeq) continue;
          lastSeq = seq;
          const len = Atomics.load(control, 2) >>> 0;
          const seed = Atomics.load(control, 3) >>> 0;
          const workUs = Atomics.load(control, 5) >>> 0;
          const h = fnv1a32(data.subarray(0, len), seed);
          const acc = workUs > 0 ? spinWorkMs(data.subarray(0, len), workUs / 1000) : 0;
          Atomics.store(control, 4, h | 0);
          Atomics.store(control, 6, acc | 0);
          Atomics.store(control, 1, seq);
          Atomics.notify(control, 1, 1);
        }
      }
    }

    case "offscreen-attach": {
      const canvas = msg.canvas;
      attachedOffscreenCtx = canvas ? canvas.getContext("2d") : null;
      if (attachedOffscreenCtx) {
        drawBenchScene(attachedOffscreenCtx, canvas.width, canvas.height, msg.seed >>> 0, 0);
      }
      const checksum = computeEchoTagChecksum(msg.seed >>> 0, msg.tag || "offscreen-handoff");
      reply({ type: "offscreen-ack", seq: msg.seq, checksum, ok: Boolean(attachedOffscreenCtx) });
      return;
    }

    case "offscreen-render": {
      if (attachedOffscreenCtx) {
        drawBenchScene(
          attachedOffscreenCtx,
          msg.width || 640,
          msg.height || 360,
          msg.seed >>> 0,
          msg.frameIdx || 0,
        );
      }
      reply({ type: "offscreen-ack", seq: msg.seq, checksum: computeEchoTagChecksum(msg.seed >>> 0, "rw-canvas") });
      return;
    }

    case "offscreen-to-bitmap": {
      const w = msg.width || 640;
      const h = msg.height || 360;
      if (!scratchCanvas || scratchCanvas.width !== w || scratchCanvas.height !== h) {
        scratchCanvas = new OffscreenCanvas(w, h);
        scratchCanvasCtx = scratchCanvas.getContext("2d");
      }
      drawBenchScene(scratchCanvasCtx, w, h, msg.seed >>> 0, msg.frameIdx || 0);
      const bitmap = scratchCanvas.transferToImageBitmap();
      reply({ type: "bitmap-frame", seq: msg.seq, bitmap }, [bitmap]);
      return;
    }

    case "imagedata-render": {
      const w = msg.width || 640;
      const h = msg.height || 360;
      if (!scratchCanvas || scratchCanvas.width !== w || scratchCanvas.height !== h) {
        scratchCanvas = new OffscreenCanvas(w, h);
        scratchCanvasCtx = scratchCanvas.getContext("2d");
      }
      drawBenchScene(scratchCanvasCtx, w, h, msg.seed >>> 0, msg.frameIdx || 0);
      const imageData = scratchCanvasCtx.getImageData(0, 0, w, h);
      reply({ type: "imagedata-frame", seq: msg.seq, imageData });
      return;
    }

    case "parallel-probe": {
      const tRecv = performance.timeOrigin + performance.now();
      spinWorkMs(null, msg.workMs || 4);
      const tDone = performance.timeOrigin + performance.now();
      reply({
        type: "parallel-probe-ack",
        seq: msg.seq,
        tRecv,
        tDone,
        originAgentCluster: typeof globalThis.originAgentCluster === "boolean" ? globalThis.originAgentCluster : null,
        crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
        checksum: computeEchoTagChecksum(msg.seed >>> 0, "rw-isolation"),
      });
      return;
    }

    default:
      reply({ type: "error", error: `Unknown message type: ${String(msg.type)}` });
  }
}

self.onmessage = (event) => {
  void handleMessage(event.data, (res, xfer) => self.postMessage(res, xfer ?? []));
};

self.onclose = () => {
  for (const fn of broadcastCleanups) fn();
};
