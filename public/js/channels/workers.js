import { computeCaseProof, computePayloadChecksum, derivePayloadSeed, fillDeterministicBytes } from "/shared/proof.js";
import { computeThroughputMiBs, summarizeSamples } from "/shared/stats.js";
import {
  buildChunkedReadableStream,
  buildImageDataFrame,
  buildPayloadBytes,
  buildStringPayload,
  buildStructuredObjectPayload,
  createBenchImageBitmap,
} from "/js/payloads.js";
import { buildStatusMetric, runSampleLoop, waitForMessage } from "/js/runner.js";

function createRpcWorkerClient(url, options) {
  const worker = new Worker(url, options);
  const pending = new Map();
  let nextSeq = 0;

  worker.addEventListener("message", (ev) => {
    const msg = ev.data;
    if (!msg || typeof msg !== "object" || msg.seq === undefined) return;
    const entry = pending.get(msg.seq);
    if (entry) {
      pending.delete(msg.seq);
      if (msg.type === "error") entry.reject(new Error(msg.error || "Worker error"));
      else entry.resolve(msg);
    }
  });

  worker.addEventListener("error", (err) => {
    for (const entry of pending.values()) {
      entry.reject(new Error(err.message || "Worker runtime error"));
    }
    pending.clear();
  });

  return {
    worker,
    call(payload, transfer = []) {
      const seq = ++nextSeq;
      payload.seq = seq;
      return new Promise((resolve, reject) => {
        pending.set(seq, { resolve, reject });
        const tSend0 = performance.now();
        worker.postMessage(payload, transfer);
        const tSend1 = performance.now();
        // Attach sendBlockMs directly onto the promise wrapper
        pending.get(seq).sendBlockMs = tSend1 - tSend0;
      });
    },
    sendWithSendTime(payload, transfer = []) {
      const seq = ++nextSeq;
      payload.seq = seq;
      let sendBlockMs = 0;
      const promise = new Promise((resolve, reject) => {
        pending.set(seq, { resolve, reject });
        const tSend0 = performance.now();
        worker.postMessage(payload, transfer);
        const tSend1 = performance.now();
        sendBlockMs = tSend1 - tSend0;
      });
      return { promise, sendBlockMs };
    },
    close() {
      pending.clear();
      worker.terminate();
    },
  };
}

function createPortClient(port) {
  const pending = new Map();
  let nextSeq = 0;
  port.addEventListener("message", (ev) => {
    const msg = ev.data;
    if (!msg || typeof msg !== "object" || msg.seq === undefined) return;
    const entry = pending.get(msg.seq);
    if (entry) {
      pending.delete(msg.seq);
      if (msg.type === "error") entry.reject(new Error(msg.error || "Port error"));
      else entry.resolve(msg);
    }
  });
  port.start();
  return {
    sendWithSendTime(payload, transfer = []) {
      const seq = ++nextSeq;
      payload.seq = seq;
      const promise = new Promise((resolve, reject) => {
        pending.set(seq, { resolve, reject });
      });
      const tSend0 = performance.now();
      port.postMessage(payload, transfer);
      const tSend1 = performance.now();
      return { promise, sendBlockMs: tSend1 - tSend0 };
    },
    close() {
      pending.clear();
      port.close();
    },
  };
}

export async function runWorkerCase({ caseId, payloadBytes, warmup, iterations, workSeed, capabilities, signal }) {
  if (!capabilities.worker && !caseId.startsWith("sharedworker.") && !caseId.startsWith("audioworklet.")) {
    return buildStatusMetric(caseId, payloadBytes, "unsupported", "Web Workers unavailable");
  }

  switch (caseId) {
    case "worker.cold-start-classic":
    case "worker.cold-start-module": {
      const isModule = caseId === "worker.cold-start-module";
      const url = isModule ? "/receivers/worker-cold-module.js" : "/receivers/worker-cold.js";
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        step: async (_ctx, _i, seed) => {
          const t0 = performance.now();
          const w = new Worker(url, isModule ? { type: "module" } : undefined);
          try {
            const replyPromise = waitForMessage(w, (d) => d && d.type === "cold-pong", 8000);
            w.postMessage({ type: "cold-ping", seed });
            const ev = await replyPromise;
            const t1 = performance.now();
            return {
              rttMs: t1 - t0,
              checksum: ev.data.checksum,
            };
          } finally {
            w.terminate();
          }
        },
      });
    }

    case "worker.postmessage-clone":
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: () => ({
          client: createRpcWorkerClient("/receivers/worker-echo.js", { type: "module" }),
          buf: new Uint8Array(payloadBytes),
        }),
        step: async (ctx, _i, seed) => {
          fillDeterministicBytes(ctx.buf, seed);
          const t0 = performance.now();
          const { promise, sendBlockMs } = ctx.client.sendWithSendTime({
            type: "ping",
            seed,
            buf: ctx.buf,
            transferBack: false,
          });
          const res = await promise;
          const t1 = performance.now();
          return { rttMs: t1 - t0, sendBlockMs, checksum: res.checksum };
        },
        teardown: (ctx) => ctx.client.close(),
      });

    case "worker.postmessage-transfer":
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: () => ({
          client: createRpcWorkerClient("/receivers/worker-echo.js", { type: "module" }),
          buf: new Uint8Array(payloadBytes),
        }),
        step: async (ctx, _i, seed) => {
          fillDeterministicBytes(ctx.buf, seed);
          const ab = ctx.buf.buffer;
          const t0 = performance.now();
          const { promise, sendBlockMs } = ctx.client.sendWithSendTime(
            { type: "ping", seed, buf: ab, transferBack: true },
            [ab],
          );
          const detached = ab.byteLength === 0;
          const res = await promise;
          const t1 = performance.now();
          ctx.buf = new Uint8Array(res.buf);
          return {
            rttMs: t1 - t0,
            sendBlockMs,
            detached,
            checksum: res.checksum,
          };
        },
        teardown: (ctx) => ctx.client.close(),
      });

    case "worker.postmessage-port":
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: async () => {
          const w = new Worker("/receivers/worker-echo.js", { type: "module" });
          const mc = new MessageChannel();
          const ready = waitForMessage(mc.port1, (d) => d && d.type === "port-attached", 5000);
          w.postMessage({ type: "attach-port", port: mc.port2 }, [mc.port2]);
          await ready;
          return {
            w,
            portClient: createPortClient(mc.port1),
            buf: new Uint8Array(payloadBytes),
          };
        },
        step: async (ctx, _i, seed) => {
          fillDeterministicBytes(ctx.buf, seed);
          const t0 = performance.now();
          const { promise, sendBlockMs } = ctx.portClient.sendWithSendTime({
            type: "ping",
            seed,
            buf: ctx.buf,
            transferBack: false,
          });
          const res = await promise;
          const t1 = performance.now();
          return { rttMs: t1 - t0, sendBlockMs, checksum: res.checksum };
        },
        teardown: (ctx) => {
          ctx.portClient.close();
          ctx.w.terminate();
        },
      });

    case "worker.object-clone-vs-json":
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: () => ({
          client: createRpcWorkerClient("/receivers/worker-echo.js", { type: "module" }),
        }),
        step: async (ctx, _i, seed) => {
          const data = buildStructuredObjectPayload(payloadBytes, seed);
          const t0 = performance.now();
          const { promise, sendBlockMs } = ctx.client.sendWithSendTime({
            type: "object-clone",
            seed,
            tag: "obj-clone",
            data,
          });
          const res = await promise;
          const t1 = performance.now();
          return { rttMs: t1 - t0, sendBlockMs, checksum: res.checksum };
        },
        teardown: (ctx) => ctx.client.close(),
      });

    case "worker.object-json-string":
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: () => ({
          client: createRpcWorkerClient("/receivers/worker-echo.js", { type: "module" }),
        }),
        step: async (ctx, _i, seed) => {
          const data = buildStructuredObjectPayload(payloadBytes, seed);
          const t0 = performance.now();
          const json = JSON.stringify(data);
          const { promise, sendBlockMs } = ctx.client.sendWithSendTime({
            type: "object-json",
            seed,
            tag: "obj-json",
            json,
          });
          const res = await promise;
          const t1 = performance.now();
          return { rttMs: t1 - t0, sendBlockMs, checksum: res.checksum };
        },
        teardown: (ctx) => ctx.client.close(),
      });

    case "worker.string-ascii":
    case "worker.string-utf16": {
      const isUtf16 = caseId === "worker.string-utf16";
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: () => ({
          client: createRpcWorkerClient("/receivers/worker-echo.js", { type: "module" }),
        }),
        step: async (ctx, _i, seed) => {
          const text = buildStringPayload(payloadBytes, seed, isUtf16);
          const t0 = performance.now();
          const { promise, sendBlockMs } = ctx.client.sendWithSendTime({
            type: "string-echo",
            seed,
            text,
          });
          const res = await promise;
          const t1 = performance.now();
          return { rttMs: t1 - t0, sendBlockMs, checksum: res.checksum };
        },
        teardown: (ctx) => ctx.client.close(),
      });
    }

    case "worker.blob-postmessage":
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: () => ({
          client: createRpcWorkerClient("/receivers/worker-echo.js", { type: "module" }),
          buf: new Uint8Array(payloadBytes),
        }),
        step: async (ctx, _i, seed) => {
          fillDeterministicBytes(ctx.buf, seed);
          const blob = new Blob([ctx.buf]);
          const t0 = performance.now();
          const { promise, sendBlockMs } = ctx.client.sendWithSendTime({
            type: "blob-echo",
            seed,
            blob,
          });
          const res = await promise;
          const t1 = performance.now();
          return { rttMs: t1 - t0, sendBlockMs, checksum: res.checksum };
        },
        teardown: (ctx) => ctx.client.close(),
      });

    case "worker.imagebitmap-transfer": {
      if (!capabilities.imageBitmap) {
        return buildStatusMetric(caseId, payloadBytes, "unsupported", "createImageBitmap unavailable");
      }
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: () => ({
          client: createRpcWorkerClient("/receivers/worker-echo.js", { type: "module" }),
        }),
        step: async (ctx, _i, seed) => {
          const bitmap = await createBenchImageBitmap(1280, 720, seed);
          const t0 = performance.now();
          const { promise, sendBlockMs } = ctx.client.sendWithSendTime(
            {
              type: "imagebitmap-echo",
              seed,
              width: 1280,
              height: 720,
              bitmap,
            },
            [bitmap],
          );
          const detached = bitmap.width === 0;
          const res = await promise;
          const t1 = performance.now();
          return {
            rttMs: t1 - t0,
            sendBlockMs,
            detached,
            checksum: res.checksum,
          };
        },
        teardown: (ctx) => ctx.client.close(),
      });
    }

    case "worker.imagedata-clone": {
      if (typeof ImageData === "undefined") {
        return buildStatusMetric(caseId, payloadBytes, "unsupported", "ImageData unavailable");
      }
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: () => ({
          client: createRpcWorkerClient("/receivers/worker-echo.js", { type: "module" }),
          imageData: buildImageDataFrame(1280, 720, 1),
        }),
        step: async (ctx, _i, seed) => {
          const u8 = new Uint8Array(
            ctx.imageData.data.buffer,
            ctx.imageData.data.byteOffset,
            ctx.imageData.data.byteLength,
          );
          fillDeterministicBytes(u8, seed);
          const t0 = performance.now();
          const { promise, sendBlockMs } = ctx.client.sendWithSendTime({
            type: "imagedata-echo",
            seed,
            imageData: ctx.imageData,
          });
          const res = await promise;
          const t1 = performance.now();
          return { rttMs: t1 - t0, sendBlockMs, checksum: res.checksum };
        },
        teardown: (ctx) => ctx.client.close(),
      });
    }

    case "worker.stream-transfer": {
      if (!capabilities.transferableStreams) {
        return buildStatusMetric(caseId, payloadBytes, "unsupported", "Transferable ReadableStream unsupported in this browser");
      }
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: () => ({
          client: createRpcWorkerClient("/receivers/worker-echo.js", { type: "module" }),
          buf: new Uint8Array(payloadBytes),
        }),
        step: async (ctx, _i, seed) => {
          fillDeterministicBytes(ctx.buf, seed);
          const stream = buildChunkedReadableStream(ctx.buf, 65536);
          const t0 = performance.now();
          const { promise, sendBlockMs } = ctx.client.sendWithSendTime(
            { type: "stream-consume", seed, totalBytes: payloadBytes, stream },
            [stream],
          );
          const res = await promise;
          const t1 = performance.now();
          return { rttMs: t1 - t0, sendBlockMs, checksum: res.checksum };
        },
        teardown: (ctx) => ctx.client.close(),
      });
    }

    case "worker.to-worker-direct-port": {
      const wA = new Worker("/receivers/worker-echo.js", { type: "module" });
      const wB = new Worker("/receivers/worker-echo.js", { type: "module" });
      try {
        const mc = new MessageChannel();
        const readyB = waitForMessage(mc.port1, (d) => d && d.type === "port-attached", 5000);
        wB.postMessage({ type: "attach-port", port: mc.port2 }, [mc.port2]);
        await readyB;

        const seeds = new Array(iterations);
        for (let i = 0; i < iterations; i++) {
          seeds[i] = derivePayloadSeed(workSeed, caseId, i);
        }

        const donePromise = waitForMessage(wA, (d) => d && d.type === "rw-port-bench-done", 30000);
        wA.postMessage(
          {
            type: "rw-port-bench",
            port: mc.port1,
            seeds,
            payloadBytes,
            warmup,
            iterations,
          },
          [mc.port1],
        );
        const ev = await donePromise;
        const { samples, checksums } = ev.data;
        const stats = summarizeSamples(samples);
        const proofDigest = computeCaseProof(workSeed, caseId, payloadBytes, iterations, checksums);
        return {
          caseId,
          variant: "default",
          category: "worker",
          scope: "rtt-latency",
          payloadBytes,
          iterations,
          status: "ok",
          minMs: stats.min,
          p50Ms: stats.p50,
          p95Ms: stats.p95,
          p99Ms: stats.p99,
          maxMs: stats.max,
          meanMs: stats.mean,
          iqrMs: stats.iqr,
          madMs: stats.mad,
          sendBlockP50Ms: null,
          throughputMbps: computeThroughputMiBs(payloadBytes, stats.p50),
          proofDigest,
          meta: { directPeer: true },
          samplesMs: samples,
        };
      } finally {
        wA.terminate();
        wB.terminate();
      }
    }

    case "worker.to-worker-main-relay":
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: () => ({
          wA: createRpcWorkerClient("/receivers/worker-echo.js", { type: "module" }),
          wB: createRpcWorkerClient("/receivers/worker-echo.js", { type: "module" }),
          buf: new Uint8Array(payloadBytes),
        }),
        step: async (ctx, _i, seed) => {
          fillDeterministicBytes(ctx.buf, seed);
          const ab = ctx.buf.buffer;
          const t0 = performance.now();
          const hop1 = await ctx.wA.sendWithSendTime(
            { type: "ping", seed, buf: ab, transferBack: true },
            [ab],
          ).promise;
          const hop2 = await ctx.wB.sendWithSendTime(
            { type: "ping", seed, buf: hop1.buf, transferBack: true },
            [hop1.buf],
          ).promise;
          const t1 = performance.now();
          ctx.buf = new Uint8Array(hop2.buf);
          return { rttMs: t1 - t0, checksum: hop2.checksum };
        },
        teardown: (ctx) => {
          ctx.wA.close();
          ctx.wB.close();
        },
      });

    case "sharedworker.port-clone":
    case "sharedworker.port-transfer": {
      if (!capabilities.sharedWorker) {
        return buildStatusMetric(caseId, payloadBytes, "unsupported", "SharedWorker unavailable in this browser");
      }
      const isTransfer = caseId === "sharedworker.port-transfer";
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: async () => {
          const sw = new SharedWorker(
            `/receivers/shared-worker.js?s=${crypto.randomUUID().slice(0, 8)}`,
            { type: "module" },
          );
          const ready = waitForMessage(sw.port, (d) => d && d.type === "ready", 5000);
          await ready;
          return {
            portClient: createPortClient(sw.port),
            buf: new Uint8Array(payloadBytes),
          };
        },
        step: async (ctx, _i, seed) => {
          fillDeterministicBytes(ctx.buf, seed);
          if (isTransfer) {
            const ab = ctx.buf.buffer;
            const t0 = performance.now();
            const { promise, sendBlockMs } = ctx.portClient.sendWithSendTime(
              { type: "ping", seed, buf: ab, transferBack: true },
              [ab],
            );
            const detached = ab.byteLength === 0;
            const res = await promise;
            const t1 = performance.now();
            ctx.buf = new Uint8Array(res.buf);
            return { rttMs: t1 - t0, sendBlockMs, detached, checksum: res.checksum };
          }
          const t0 = performance.now();
          const { promise, sendBlockMs } = ctx.portClient.sendWithSendTime({
            type: "ping",
            seed,
            buf: ctx.buf,
            transferBack: false,
          });
          const res = await promise;
          const t1 = performance.now();
          return { rttMs: t1 - t0, sendBlockMs, checksum: res.checksum };
        },
        teardown: (ctx) => ctx.portClient.close(),
      });
    }

    case "audioworklet.port-rtt": {
      if (!capabilities.audioWorklet) {
        return buildStatusMetric(caseId, payloadBytes, "unsupported", "AudioWorklet unavailable");
      }
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: async () => {
          const audio = new AudioContext();
          await audio.resume();
          await audio.audioWorklet.addModule("/receivers/audio-worklet.js");
          const node = new AudioWorkletNode(audio, "postbench-processor");
          await waitForMessage(node.port, (d) => d && d.type === "ready", 5000);
          return {
            audio,
            portClient: createPortClient(node.port),
            buf: new Uint8Array(payloadBytes),
          };
        },
        step: async (ctx, _i, seed) => {
          fillDeterministicBytes(ctx.buf, seed);
          const t0 = performance.now();
          const { promise, sendBlockMs } = ctx.portClient.sendWithSendTime({
            type: "ping",
            seed,
            buf: ctx.buf,
            transferBack: false,
          });
          const res = await promise;
          const t1 = performance.now();
          return { rttMs: t1 - t0, sendBlockMs, checksum: res.checksum };
        },
        teardown: async (ctx) => {
          ctx.portClient.close();
          await ctx.audio.close();
        },
      });
    }

    case "worker.roundtrip-clone-both-ways":
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: () => ({
          client: createRpcWorkerClient("/receivers/worker-echo.js", { type: "module" }),
          buf: new Uint8Array(payloadBytes),
          phases: { outboundMs: [], returnMs: [] },
        }),
        step: async (ctx, _i, seed, isTimed) => {
          fillDeterministicBytes(ctx.buf, seed);
          const t0Abs = performance.timeOrigin + performance.now();
          const t0 = performance.now();
          const { promise, sendBlockMs } = ctx.client.sendWithSendTime({
            type: "ping-clone-rt",
            seed,
            buf: ctx.buf,
            workMs: 0,
          });
          const res = await promise;
          const t1 = performance.now();
          const t1Abs = performance.timeOrigin + t1;
          const returnedU8 =
            res.buf instanceof Uint8Array ? res.buf : new Uint8Array(res.buf);
          const checksum = computePayloadChecksum(returnedU8, seed >>> 0);
          if (isTimed && typeof res.tRecv === "number" && typeof res.tSend === "number") {
            ctx.phases.outboundMs.push(Math.max(0, res.tRecv - t0Abs));
            ctx.phases.returnMs.push(Math.max(0, t1Abs - res.tSend));
          }
          if (isTimed) {
            ctx.meta = {
              symmetricCloneBothWays: true,
              avgOutboundMs:
                ctx.phases.outboundMs.length > 0
                  ? Math.round((ctx.phases.outboundMs.reduce((a, b) => a + b, 0) / ctx.phases.outboundMs.length) * 1000) / 1000
                  : null,
              avgReturnMs:
                ctx.phases.returnMs.length > 0
                  ? Math.round((ctx.phases.returnMs.reduce((a, b) => a + b, 0) / ctx.phases.returnMs.length) * 1000) / 1000
                  : null,
            };
          }
          return { rttMs: t1 - t0, sendBlockMs, checksum };
        },
        teardown: (ctx) => ctx.client.close(),
      });

    case "worker.state-resident-rpc":
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: async () => {
          const client = createRpcWorkerClient("/receivers/worker-echo.js", { type: "module" });
          await client.call({ type: "resident-init", size: payloadBytes, seed: 42 }).promise;
          return { client, meta: { residentBytes: payloadBytes } };
        },
        step: async (ctx, _i, seed) => {
          const t0 = performance.now();
          const { promise, sendBlockMs } = ctx.client.sendWithSendTime({
            type: "resident-op",
            seed,
            tag: "resident",
            workMs: 0,
          });
          const res = await promise;
          const t1 = performance.now();
          return { rttMs: t1 - t0, sendBlockMs, checksum: res.checksum };
        },
        teardown: (ctx) => ctx.client.close(),
      });

    case "worker.offscreencanvas-handoff": {
      if (!capabilities.offscreenCanvasControl) {
        return buildStatusMetric(
          caseId,
          payloadBytes,
          "unsupported",
          "HTMLCanvasElement.transferControlToOffscreen() unavailable",
        );
      }
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        step: async (_ctx, _i, seed) => {
          const canvas = document.createElement("canvas");
          canvas.width = 640;
          canvas.height = 360;
          const worker = new Worker("/receivers/worker-echo.js", { type: "module" });
          try {
            const t0 = performance.now();
            const offscreen = canvas.transferControlToOffscreen();
            const ack = waitForMessage(worker, (d) => d && d.type === "offscreen-ack", 8000);
            worker.postMessage(
              { type: "offscreen-attach", seq: 1, seed, canvas: offscreen, tag: "offscreen-handoff" },
              [offscreen],
            );
            const ev = await ack;
            const t1 = performance.now();
            return { rttMs: t1 - t0, checksum: ev.data.checksum };
          } finally {
            worker.terminate();
          }
        },
      });
    }

    default:
      return buildStatusMetric(caseId, payloadBytes, "unsupported", `Unhandled worker case: ${caseId}`);
  }
}

export async function runAudioWorkletSuiteWithContext({
  audioCtx,
  resumePromise,
  sizes,
  warmup,
  iterations,
  workSeed,
  signal,
}) {
  let portClient = null;
  try {
    await resumePromise;
    await audioCtx.audioWorklet.addModule("/receivers/audio-worklet.js");
    const node = new AudioWorkletNode(audioCtx, "postbench-processor");
    await waitForMessage(node.port, (d) => d && d.type === "ready", 5000);
    portClient = createPortClient(node.port);

    const results = [];
    for (const payloadBytes of sizes) {
      if (signal?.aborted) break;
      const metric = await runSampleLoop({
        caseId: "audioworklet.port-rtt",
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: () => ({ buf: new Uint8Array(payloadBytes) }),
        step: async (ctx, _i, seed) => {
          fillDeterministicBytes(ctx.buf, seed);
          const t0 = performance.now();
          const { promise, sendBlockMs } = portClient.sendWithSendTime({
            type: "ping",
            seed,
            buf: ctx.buf,
            transferBack: false,
          });
          const res = await promise;
          const t1 = performance.now();
          return { rttMs: t1 - t0, sendBlockMs, checksum: res.checksum };
        },
      });
      results.push(metric);
    }
    return results;
  } finally {
    if (portClient) portClient.close();
    try {
      await audioCtx.close();
    } catch {
      // ignore
    }
  }
}
