import { computeCaseProof, derivePayloadSeed, fillDeterministicBytes } from "/shared/proof.js";
import { computeThroughputMiBs, summarizeSamples } from "/shared/stats.js";
import { buildStatusMetric, runSampleLoop, waitForMessage } from "/js/runner.js";

function waitRingAckViaChannel(header, prevAck) {
  return new Promise((resolve) => {
    const mc = new MessageChannel();
    mc.port1.onmessage = () => {
      if (Atomics.load(header, 3) !== prevAck) {
        mc.port1.close();
        mc.port2.close();
        resolve();
      } else {
        mc.port2.postMessage(null);
      }
    };
    mc.port2.postMessage(null);
  });
}

export async function runSabCase({ caseId, payloadBytes, warmup, iterations, workSeed, capabilities, signal }) {
  if (!capabilities.crossOriginIsolated || !capabilities.sharedArrayBuffer) {
    return buildStatusMetric(
      caseId,
      payloadBytes,
      "unsupported",
      "SharedArrayBuffer requires Cross-Origin Isolation (COOP + COEP). Switch to Isolated mode at /.",
    );
  }
  if (!capabilities.worker) {
    return buildStatusMetric(caseId, payloadBytes, "unsupported", "Web Workers unavailable");
  }

  switch (caseId) {
    case "worker.sab-atomics-notify": {
      if (!capabilities.atomicsWaitAsync) {
        return buildStatusMetric(
          caseId,
          payloadBytes,
          "unsupported",
          "Atomics.waitAsync unavailable on main thread; run worker.sab-worker-to-worker for blocking Atomics.wait.",
        );
      }
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: async () => {
          const worker = new Worker("/receivers/worker-echo.js", { type: "module" });
          const controlSab = new SharedArrayBuffer(32);
          const dataSab = new SharedArrayBuffer(Math.max(64, payloadBytes));
          const control = new Int32Array(controlSab);
          const data = new Uint8Array(dataSab);
          const ready = waitForMessage(worker, (d) => d && d.type === "sab-ready", 5000);
          worker.postMessage({ type: "sab-attach-pingpong", controlSab, dataSab });
          await ready;
          return { worker, control, data, seq: 0, meta: { waitMode: "Atomics.waitAsync" } };
        },
        step: async (ctx, _i, seed) => {
          fillDeterministicBytes(ctx.data.subarray(0, payloadBytes), seed);
          const seq = ++ctx.seq;
          const prevAck = Atomics.load(ctx.control, 1);
          const waiter = Atomics.waitAsync(ctx.control, 1, prevAck);
          const t0 = performance.now();
          Atomics.store(ctx.control, 2, payloadBytes | 0);
          Atomics.store(ctx.control, 3, seed | 0);
          Atomics.store(ctx.control, 0, seq);
          Atomics.notify(ctx.control, 0, 1);
          const tSend = performance.now();
          if (waiter.async) {
            await waiter.value;
          }
          const t1 = performance.now();
          const checksum = (Atomics.load(ctx.control, 4) >>> 0).toString(16).padStart(8, "0");
          return { rttMs: t1 - t0, sendBlockMs: tSend - t0, checksum };
        },
        teardown: (ctx) => {
          Atomics.store(ctx.control, 0, -1);
          Atomics.notify(ctx.control, 0, 1);
          ctx.worker.terminate();
        },
      });
    }

    case "worker.sab-ringbuffer":
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: async () => {
          const worker = new Worker("/receivers/worker-echo.js", { type: "module" });
          const capacity = Math.max(payloadBytes * 2, 131072);
          const ringSab = new SharedArrayBuffer(64 + capacity);
          const header = new Int32Array(ringSab, 0, 16);
          const data = new Uint8Array(ringSab, 64);
          const scratch = new Uint8Array(payloadBytes);
          const ready = waitForMessage(worker, (d) => d && d.type === "sab-ring-ready", 5000);
          worker.postMessage({ type: "sab-attach-ring", ringSab });
          await ready;
          return {
            worker,
            header,
            data,
            capacity,
            scratch,
            writeCursor: 0,
            meta: {
              waitMechanism: capabilities.atomicsWaitAsync ? "Atomics.waitAsync" : "MessageChannel-yield",
            },
          };
        },
        step: async (ctx, _i, seed) => {
          fillDeterministicBytes(ctx.scratch, seed);
          const prevAck = Atomics.load(ctx.header, 3);
          const waiter = capabilities.atomicsWaitAsync
            ? Atomics.waitAsync(ctx.header, 3, prevAck)
            : null;

          const t0 = performance.now();
          const offset = ctx.writeCursor % ctx.capacity;
          if (offset + payloadBytes <= ctx.capacity) {
            ctx.data.set(ctx.scratch, offset);
          } else {
            const firstPart = ctx.capacity - offset;
            ctx.data.set(ctx.scratch.subarray(0, firstPart), offset);
            ctx.data.set(ctx.scratch.subarray(firstPart), 0);
          }
          ctx.writeCursor += payloadBytes;
          Atomics.store(ctx.header, 5, payloadBytes | 0);
          Atomics.store(ctx.header, 6, seed | 0);
          Atomics.store(ctx.header, 0, ctx.writeCursor);
          Atomics.notify(ctx.header, 0, 1);
          const tSend = performance.now();

          if (waiter) {
            if (waiter.async) await waiter.value;
          } else {
            await waitRingAckViaChannel(ctx.header, prevAck);
          }
          const t1 = performance.now();
          const checksum = (Atomics.load(ctx.header, 4) >>> 0).toString(16).padStart(8, "0");
          return { rttMs: t1 - t0, sendBlockMs: tSend - t0, checksum };
        },
        teardown: (ctx) => {
          Atomics.store(ctx.header, 2, 1);
          Atomics.notify(ctx.header, 0, 1);
          ctx.worker.terminate();
        },
      });

    case "worker.sab-worker-to-worker": {
      const wHost = new Worker("/receivers/worker-echo.js", { type: "module" });
      const wGuest = new Worker("/receivers/worker-echo.js", { type: "module" });
      try {
        const controlSab = new SharedArrayBuffer(32);
        const dataSab = new SharedArrayBuffer(Math.max(64, payloadBytes));
        const guestReady = waitForMessage(wGuest, (d) => d && d.type === "sab-ready", 5000);
        wGuest.postMessage({ type: "sab-w2w-guest", controlSab, dataSab });
        await guestReady;

        const seeds = new Array(iterations);
        for (let i = 0; i < iterations; i++) {
          seeds[i] = derivePayloadSeed(workSeed, caseId, i);
        }

        const done = waitForMessage(wHost, (d) => d && d.type === "sab-w2w-done", 20000);
        wHost.postMessage({
          type: "sab-w2w-host",
          controlSab,
          dataSab,
          payloadBytes,
          warmup,
          iterations,
          seeds,
        });
        const ev = await done;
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
          meta: { blockingAtomicsWait: true },
          samplesMs: samples,
        };
      } finally {
        wHost.terminate();
        wGuest.terminate();
      }
    }

    case "worker.sab-inplace-roundtrip": {
      if (!capabilities.atomicsWaitAsync) {
        return buildStatusMetric(
          caseId,
          payloadBytes,
          "unsupported",
          "Atomics.waitAsync unavailable on main thread for SAB round-trip timing",
        );
      }
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: async () => {
          const worker = new Worker("/receivers/worker-echo.js", { type: "module" });
          const controlSab = new SharedArrayBuffer(32);
          const dataSab = new SharedArrayBuffer(Math.max(64, payloadBytes));
          const control = new Int32Array(controlSab);
          const data = new Uint8Array(dataSab);
          const ready = waitForMessage(worker, (d) => d && d.type === "sab-ready", 5000);
          worker.postMessage({ type: "sab-work-attach", controlSab, dataSab });
          await ready;
          return { worker, control, data, seq: 0, meta: { inPlaceZeroCopy: true } };
        },
        step: async (ctx, _i, seed) => {
          fillDeterministicBytes(ctx.data.subarray(0, payloadBytes), seed);
          const seq = ++ctx.seq;
          const prevAck = Atomics.load(ctx.control, 1);
          const waiter = Atomics.waitAsync(ctx.control, 1, prevAck);
          const t0 = performance.now();
          Atomics.store(ctx.control, 2, payloadBytes | 0);
          Atomics.store(ctx.control, 3, seed | 0);
          Atomics.store(ctx.control, 5, 0); // pure IPC round-trip (0 us extra work)
          Atomics.store(ctx.control, 0, seq);
          Atomics.notify(ctx.control, 0, 1);
          const tSend = performance.now();
          if (waiter.async) await waiter.value;
          const t1 = performance.now();
          const checksum = (Atomics.load(ctx.control, 4) >>> 0).toString(16).padStart(8, "0");
          return { rttMs: t1 - t0, sendBlockMs: tSend - t0, checksum };
        },
        teardown: (ctx) => {
          Atomics.store(ctx.control, 0, -1);
          Atomics.notify(ctx.control, 0, 1);
          ctx.worker.terminate();
        },
      });
    }

    default:
      return buildStatusMetric(caseId, payloadBytes, "unsupported", `Unhandled SAB case: ${caseId}`);
  }
}
