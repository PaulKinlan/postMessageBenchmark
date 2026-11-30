import {
  computeCaseProof,
  computeEchoTagChecksum,
  computePayloadChecksum,
  derivePayloadSeed,
  fillDeterministicBytes,
} from "/shared/proof.js";
import { computeThroughputMiBs, summarizeSamples } from "/shared/stats.js";
import { buildImageDataFrame, buildStateTree3000, createBenchImageBitmap } from "/js/payloads.js";
import { ensureActiveServiceWorker, ensureControlledServiceWorker } from "/js/channels/sw-storage.js";
import { buildStatusMetric, runSampleLoop, waitForMessage } from "/js/runner.js";

function round2(n) {
  return Math.round(n * 100) / 100;
}

function createWorkerSession() {
  const worker = new Worker("/receivers/worker-echo.js", { type: "module" });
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

  return {
    worker,
    call(payload, transfer = []) {
      const seq = ++nextSeq;
      payload.seq = seq;
      const promise = new Promise((resolve, reject) => pending.set(seq, { resolve, reject }));
      const t0 = performance.now();
      worker.postMessage(payload, transfer);
      const t1 = performance.now();
      return { promise, sendBlockMs: t1 - t0 };
    },
    close() {
      pending.clear();
      worker.terminate();
    },
  };
}

export async function runRealworldCase({ caseId, payloadBytes, warmup, iterations, workSeed, capabilities, signal }) {
  switch (caseId) {
    case "realworld.rpc-chatty-vs-batched": {
      if (!capabilities.worker) {
        return [buildStatusMetric(caseId, payloadBytes, "unsupported", "Web Workers unavailable")];
      }
      const rpcCount = 500;
      const results = [];

      // 1. Sequential 500 RPCs
      results.push(
        await runSampleLoop({
          caseId,
          variant: "sequential",
          payloadBytes,
          warmup,
          iterations,
          workSeed,
          signal,
          setup: () => ({ client: createWorkerSession() }),
          step: async (ctx, _i, seed) => {
            const t0 = performance.now();
            for (let k = 0; k < rpcCount; k++) {
              await ctx.client.call({ type: "ping", seed: (seed + k) >>> 0, tag: "rw-rpc" }).promise;
            }
            const t1 = performance.now();
            return {
              rttMs: t1 - t0,
              checksum: computeEchoTagChecksum(seed, "rw-rpc"),
            };
          },
          teardown: (ctx) => ctx.client.close(),
          metaExtra: { rpcCount, strategy: "500 sequential await postMessage()" },
        }),
      );

      // 2. Pipelined 500 RPCs
      results.push(
        await runSampleLoop({
          caseId,
          variant: "pipelined",
          payloadBytes,
          warmup,
          iterations,
          workSeed,
          signal,
          setup: () => ({ client: createWorkerSession() }),
          step: async (ctx, _i, seed) => {
            const promises = new Array(rpcCount);
            const t0 = performance.now();
            for (let k = 0; k < rpcCount; k++) {
              promises[k] = ctx.client.call({ type: "ping", seed: (seed + k) >>> 0, tag: "rw-rpc" }).promise;
            }
            await Promise.all(promises);
            const t1 = performance.now();
            return {
              rttMs: t1 - t0,
              checksum: computeEchoTagChecksum(seed, "rw-rpc"),
            };
          },
          teardown: (ctx) => ctx.client.close(),
          metaExtra: { rpcCount, strategy: "500 pipelined Promise.all(postMessage)" },
        }),
      );

      // 3. Single Batched RPC
      results.push(
        await runSampleLoop({
          caseId,
          variant: "batched",
          payloadBytes,
          warmup,
          iterations,
          workSeed,
          signal,
          setup: () => ({
            client: createWorkerSession(),
            items: Array.from({ length: rpcCount }, (_, idx) => ({ id: idx, val: idx & 255 })),
          }),
          step: async (ctx, _i, seed) => {
            const t0 = performance.now();
            const res = await ctx.client.call({ type: "rw-rpc-batch", seed, items: ctx.items }).promise;
            const t1 = performance.now();
            return {
              rttMs: t1 - t0,
              checksum: res.checksum,
            };
          },
          teardown: (ctx) => ctx.client.close(),
          metaExtra: { rpcCount, strategy: "1 batched message of 500 ops" },
        }),
      );

      // 4. SharedArrayBuffer Atomics 500 RPCs (Worker <-> Worker)
      if (capabilities.crossOriginIsolated && capabilities.sharedArrayBuffer) {
        results.push(
          await runSampleLoop({
            caseId,
            variant: "sab",
            payloadBytes,
            warmup,
            iterations,
            workSeed,
            signal,
            setup: () => ({
              wHost: new Worker("/receivers/worker-echo.js", { type: "module" }),
              controlSab: new SharedArrayBuffer(32),
            }),
            step: async (ctx, _i, seed) => {
              const control = new Int32Array(ctx.controlSab);
              Atomics.store(control, 0, 0);
              Atomics.store(control, 1, 0);
              const wGuest = new Worker("/receivers/worker-echo.js", { type: "module" });
              try {
                const ready = waitForMessage(wGuest, (d) => d && d.type === "sab-ready", 5000);
                wGuest.postMessage({ type: "rw-sab-rpc-worker", controlSab: ctx.controlSab });
                await ready;
                const t0 = performance.now();
                const done = waitForMessage(ctx.wHost, (d) => d && d.type === "rw-sab-rpc-done", 10000);
                ctx.wHost.postMessage({ type: "rw-sab-rpc-host", controlSab: ctx.controlSab, rpcCount, seed });
                const ev = await done;
                const t1 = performance.now();
                return { rttMs: t1 - t0, checksum: ev.data.checksum };
              } finally {
                wGuest.terminate();
              }
            },
            teardown: (ctx) => {
              ctx.wHost.terminate();
            },
            metaExtra: { rpcCount, strategy: "500 Atomics.wait/notify RPCs" },
          }),
        );
      }

      for (const m of results) {
        if (m.status === "ok" && m.p50Ms > 0) {
          m.meta = {
            ...(m.meta || {}),
            perRpcUs: round2((m.p50Ms * 1000) / rpcCount),
          };
        }
      }
      return results;
    }

    case "realworld.video-frame-pipeline": {
      if (!capabilities.worker || typeof ImageData === "undefined") {
        return [buildStatusMetric(caseId, payloadBytes, "unsupported", "Workers or ImageData unavailable")];
      }
      const frames = 20;
      const results = [];

      const finalizeVideoMeta = (m, label) => {
        if (m.status === "ok" && m.p50Ms > 0) {
          const msPerFrame = round2(m.p50Ms / frames);
          m.meta = {
            ...(m.meta || {}),
            strategy: label,
            frames,
            msPerFrame,
            achievableFps: round2(1000 / msPerFrame),
            frameBudgetPct60Hz: round2((msPerFrame / 16.667) * 100),
          };
        }
        return m;
      };

      // 1. ImageData Clone
      results.push(
        finalizeVideoMeta(
          await runSampleLoop({
            caseId,
            variant: "imagedata",
            payloadBytes,
            warmup,
            iterations,
            workSeed,
            signal,
            setup: () => ({
              client: createWorkerSession(),
              frame: buildImageDataFrame(1280, 720, 11),
            }),
            step: async (ctx, _i, seed) => {
              const t0 = performance.now();
              for (let f = 0; f < frames; f++) {
                await ctx.client.call({ type: "rw-video-frame", imageData: ctx.frame }).promise;
              }
              const t1 = performance.now();
              return { rttMs: t1 - t0, checksum: computeEchoTagChecksum(seed, "rw-video") };
            },
            teardown: (ctx) => ctx.client.close(),
          }),
          "Clone 1280x720 ImageData",
        ),
      );

      // 2. ArrayBuffer Transfer
      results.push(
        finalizeVideoMeta(
          await runSampleLoop({
            caseId,
            variant: "arraybuffer",
            payloadBytes,
            warmup,
            iterations,
            workSeed,
            signal,
            setup: () => ({
              client: createWorkerSession(),
              buf: new Uint8Array(payloadBytes),
            }),
            step: async (ctx, _i, seed) => {
              const t0 = performance.now();
              for (let f = 0; f < frames; f++) {
                const ab = ctx.buf.buffer;
                const res = await ctx.client.call(
                  { type: "rw-video-frame", buf: ab, transferBack: true },
                  [ab],
                ).promise;
                ctx.buf = new Uint8Array(res.buf);
              }
              const t1 = performance.now();
              return { rttMs: t1 - t0, checksum: computeEchoTagChecksum(seed, "rw-video") };
            },
            teardown: (ctx) => ctx.client.close(),
          }),
          "Transfer 3.68 MiB ArrayBuffer",
        ),
      );

      // 3. ImageBitmap Transfer
      if (capabilities.imageBitmap) {
        results.push(
          finalizeVideoMeta(
            await runSampleLoop({
              caseId,
              variant: "imagebitmap",
              payloadBytes,
              warmup,
              iterations,
              workSeed,
              signal,
              setup: async () => ({
                client: createWorkerSession(),
              }),
              step: async (ctx, _i, seed) => {
                const bitmaps = await Promise.all(
                  Array.from({ length: frames }, (_, f) => createBenchImageBitmap(1280, 720, seed + f)),
                );
                const t0 = performance.now();
                for (let f = 0; f < frames; f++) {
                  await ctx.client.call(
                    { type: "rw-video-frame", bitmap: bitmaps[f] },
                    [bitmaps[f]],
                  ).promise;
                }
                const t1 = performance.now();
                return { rttMs: t1 - t0, checksum: computeEchoTagChecksum(seed, "rw-video") };
              },
              teardown: (ctx) => ctx.client.close(),
            }),
            "Transfer 720p ImageBitmap",
          ),
        );
      }

      // 4. SharedArrayBuffer Double-Buffer
      if (capabilities.crossOriginIsolated && capabilities.sharedArrayBuffer && capabilities.atomicsWaitAsync) {
        results.push(
          finalizeVideoMeta(
            await runSampleLoop({
              caseId,
              variant: "sab-double",
              payloadBytes,
              warmup,
              iterations,
              workSeed,
              signal,
              setup: async () => {
                const worker = new Worker("/receivers/worker-echo.js", { type: "module" });
                const controlSab = new SharedArrayBuffer(32);
                const dataSab = new SharedArrayBuffer(payloadBytes);
                const ready = waitForMessage(worker, (d) => d && d.type === "sab-ready", 5000);
                worker.postMessage({ type: "sab-attach-pingpong", controlSab, dataSab });
                await ready;
                return { worker, control: new Int32Array(controlSab), seq: 0 };
              },
              step: async (ctx, _i, seed) => {
                const t0 = performance.now();
                for (let f = 0; f < frames; f++) {
                  const seq = ++ctx.seq;
                  const prevAck = Atomics.load(ctx.control, 1);
                  const waiter = Atomics.waitAsync(ctx.control, 1, prevAck);
                  Atomics.store(ctx.control, 2, 4096);
                  Atomics.store(ctx.control, 3, seed | 0);
                  Atomics.store(ctx.control, 0, seq);
                  Atomics.notify(ctx.control, 0, 1);
                  if (waiter.async) await waiter.value;
                }
                const t1 = performance.now();
                return { rttMs: t1 - t0, checksum: computeEchoTagChecksum(seed, "rw-video") };
              },
              teardown: (ctx) => {
                Atomics.store(ctx.control, 0, -1);
                Atomics.notify(ctx.control, 0, 1);
                ctx.worker.terminate();
              },
            }),
            "SharedArrayBuffer Zero-Copy Double-Buffer",
          ),
        );
      }

      return results;
    }

    case "realworld.state-tree-sync": {
      if (!capabilities.worker) {
        return [buildStatusMetric(caseId, payloadBytes, "unsupported", "Web Workers unavailable")];
      }
      const results = [];

      // Full structured clone
      results.push(
        await runSampleLoop({
          caseId,
          variant: "full-clone",
          payloadBytes,
          warmup,
          iterations,
          workSeed,
          signal,
          setup: () => ({ client: createWorkerSession() }),
          step: async (ctx, _i, seed) => {
            const state = buildStateTree3000(seed);
            const t0 = performance.now();
            const { promise, sendBlockMs } = ctx.client.call({ type: "rw-state-apply", mode: "full-clone", seed, state });
            const res = await promise;
            const t1 = performance.now();
            return { rttMs: t1 - t0, sendBlockMs, checksum: res.checksum };
          },
          teardown: (ctx) => ctx.client.close(),
          metaExtra: { strategy: "Full 3,000-node structuredClone" },
        }),
      );

      // Full JSON string
      results.push(
        await runSampleLoop({
          caseId,
          variant: "full-json",
          payloadBytes,
          warmup,
          iterations,
          workSeed,
          signal,
          setup: () => ({ client: createWorkerSession() }),
          step: async (ctx, _i, seed) => {
            const state = buildStateTree3000(seed);
            const t0 = performance.now();
            const json = JSON.stringify(state);
            const { promise, sendBlockMs } = ctx.client.call({ type: "rw-state-apply", mode: "full-json", seed, json });
            const res = await promise;
            const t1 = performance.now();
            return { rttMs: t1 - t0, sendBlockMs, checksum: res.checksum };
          },
          teardown: (ctx) => ctx.client.close(),
          metaExtra: { strategy: "Full 3,000-node JSON.stringify + parse" },
        }),
      );

      // Delta patch (20 nodes)
      results.push(
        await runSampleLoop({
          caseId,
          variant: "delta-patch",
          payloadBytes,
          warmup,
          iterations,
          workSeed,
          signal,
          setup: () => ({ client: createWorkerSession() }),
          step: async (ctx, _i, seed) => {
            const patches = Array.from({ length: 20 }, (_, idx) => ({
              idx: (seed + idx * 17) % 3000,
              val: (seed + idx) & 0xffff,
            }));
            const t0 = performance.now();
            const { promise, sendBlockMs } = ctx.client.call({ type: "rw-state-apply", mode: "delta", seed, patches });
            const res = await promise;
            const t1 = performance.now();
            return { rttMs: t1 - t0, sendBlockMs, checksum: res.checksum };
          },
          teardown: (ctx) => ctx.client.close(),
          metaExtra: { strategy: "20-node Delta Patch (Worker-held state)" },
        }),
      );

      // Binary Float64Array transfer
      results.push(
        await runSampleLoop({
          caseId,
          variant: "binary-transfer",
          payloadBytes,
          warmup,
          iterations,
          workSeed,
          signal,
          setup: () => ({
            client: createWorkerSession(),
            f64: new Float64Array(3000),
          }),
          step: async (ctx, _i, seed) => {
            ctx.f64[0] = seed;
            const ab = ctx.f64.buffer;
            const t0 = performance.now();
            const { promise, sendBlockMs } = ctx.client.call(
              { type: "rw-state-apply", mode: "binary", seed, buf: ab },
              [ab],
            );
            const res = await promise;
            const t1 = performance.now();
            ctx.f64 = new Float64Array(res.buf);
            return { rttMs: t1 - t0, sendBlockMs, checksum: res.checksum };
          },
          teardown: (ctx) => ctx.client.close(),
          metaExtra: { strategy: "Flat Float64Array(3000) Transfer" },
        }),
      );

      return results;
    }

    case "realworld.port-direct-vs-relay-under-load": {
      if (!capabilities.worker) {
        return [buildStatusMetric(caseId, payloadBytes, "unsupported", "Web Workers unavailable")];
      }
      const iframe = document.createElement("iframe");
      iframe.hidden = true;
      iframe.src = "/receivers/frame.html";
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Iframe load timed out")), 8000);
        function onReady(ev) {
          if (ev.source === iframe.contentWindow && ev.data?.type === "bench-frame-ready") {
            clearTimeout(timer);
            window.removeEventListener("message", onReady);
            resolve();
          }
        }
        window.addEventListener("message", onReady);
        document.body.append(iframe);
      });

      let rafActive = true;
      const pulseMainThreadLoad = () => {
        if (!rafActive) return;
        const end = performance.now() + 8;
        while (performance.now() < end) {
          // Simulate 8 ms UI layout/paint script frame load
        }
        requestAnimationFrame(pulseMainThreadLoad);
      };
      requestAnimationFrame(pulseMainThreadLoad);

      const results = [];
      try {
        // 1. Direct Worker <-> Iframe MessagePort
        const worker = new Worker("/receivers/worker-echo.js", { type: "module" });
        try {
          const mc = new MessageChannel();
          const framePortReady = waitForMessage(mc.port1, (d) => d && d.type === "port-attached", 5000);
          iframe.contentWindow.postMessage({ type: "attach-port" }, location.origin, [mc.port2]);
          await framePortReady;

          const seeds = Array.from({ length: iterations }, (_, i) =>
            derivePayloadSeed(workSeed, caseId, i, "direct-port"),
          );
          const done = waitForMessage(worker, (d) => d && d.type === "rw-port-bench-done", 30000);
          worker.postMessage(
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
          const ev = await done;
          const stats = summarizeSamples(ev.data.samples);
          results.push({
            caseId,
            variant: "direct-port",
            category: "realworld",
            scope: "realworld",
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
            proofDigest: computeCaseProof(workSeed, caseId, payloadBytes, iterations, ev.data.checksums, "direct-port"),
            meta: { strategy: "Direct Worker↔Iframe MessagePort (bypasses main thread)" },
          });
        } finally {
          worker.terminate();
        }

        // 2. Main-Thread Relay under the exact same 8 ms UI load
        results.push(
          await runSampleLoop({
            caseId,
            variant: "main-relay",
            payloadBytes,
            warmup,
            iterations,
            workSeed,
            signal,
            setup: () => ({
              client: createWorkerSession(),
              buf: new Uint8Array(payloadBytes),
              seq: 0,
            }),
            step: async (ctx, _i, seed) => {
              fillDeterministicBytes(ctx.buf, seed);
              const seq = ++ctx.seq;
              const t0 = performance.now();
              await ctx.client.call({ type: "ping", seed, buf: ctx.buf }).promise;
              const frameReply = new Promise((resolve) => {
                function onMsg(ev) {
                  if (ev.source === iframe.contentWindow && ev.data?.type === "pong" && ev.data.seq === seq) {
                    window.removeEventListener("message", onMsg);
                    resolve(ev.data);
                  }
                }
                window.addEventListener("message", onMsg);
              });
              iframe.contentWindow.postMessage({ type: "ping", seq, seed, buf: ctx.buf }, location.origin);
              const res = await frameReply;
              const t1 = performance.now();
              return { rttMs: t1 - t0, checksum: res.checksum };
            },
            teardown: (ctx) => ctx.client.close(),
            metaExtra: { strategy: "Main-Thread Relay (blocked by 8 ms UI frames)" },
          }),
        );
      } finally {
        rafActive = false;
        iframe.remove();
      }

      return results;
    }

    case "realworld.sw-api-proxy-vs-worker": {
      const results = [];

      if (capabilities.worker) {
        results.push(
          await runSampleLoop({
            caseId,
            variant: "worker-port",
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
              mc.port1.start();
              return { w, port: mc.port1, buf: new Uint8Array(payloadBytes), seq: 0 };
            },
            step: async (ctx, _i, seed) => {
              fillDeterministicBytes(ctx.buf, seed);
              const seq = ++ctx.seq;
              const reply = waitForMessage(ctx.port, (d) => d && d.type === "pong" && d.seq === seq, 5000);
              const t0 = performance.now();
              ctx.port.postMessage({ type: "ping", seq, seed, buf: ctx.buf });
              const ev = await reply;
              const t1 = performance.now();
              return { rttMs: t1 - t0, checksum: ev.data.checksum };
            },
            teardown: (ctx) => {
              ctx.port.close();
              ctx.w.terminate();
            },
            metaExtra: { strategy: "Dedicated Worker MessagePort" },
          }),
        );
      }

      if (capabilities.serviceWorker) {
        try {
          const sw = await ensureActiveServiceWorker();
          results.push(
            await runSampleLoop({
              caseId,
              variant: "sw-port",
              payloadBytes,
              warmup,
              iterations,
              workSeed,
              signal,
              setup: async () => {
                const mc = new MessageChannel();
                const ready = waitForMessage(mc.port1, (d) => d && d.type === "port-attached", 5000);
                sw.postMessage({ type: "attach-port", port: mc.port2 }, [mc.port2]);
                await ready;
                mc.port1.start();
                return { port: mc.port1, buf: new Uint8Array(payloadBytes), seq: 0 };
              },
              step: async (ctx, _i, seed) => {
                fillDeterministicBytes(ctx.buf, seed);
                const seq = ++ctx.seq;
                const reply = waitForMessage(ctx.port, (d) => d && d.type === "pong" && d.seq === seq, 5000);
                const t0 = performance.now();
                ctx.port.postMessage({ type: "ping", seq, seed, buf: ctx.buf });
                const ev = await reply;
                const t1 = performance.now();
                return { rttMs: t1 - t0, checksum: ev.data.checksum };
              },
              teardown: (ctx) => ctx.port.close(),
              metaExtra: { strategy: "ServiceWorker MessagePort" },
            }),
          );

          await ensureControlledServiceWorker();
          results.push(
            await runSampleLoop({
              caseId,
              variant: "sw-fetch",
              payloadBytes,
              warmup,
              iterations,
              workSeed,
              signal,
              setup: () => ({ buf: new Uint8Array(payloadBytes) }),
              step: async (ctx, _i, seed) => {
                fillDeterministicBytes(ctx.buf, seed);
                const t0 = performance.now();
                const resp = await fetch("/__bench-sw__/rpc", {
                  method: "POST",
                  body: ctx.buf,
                  headers: { "x-bench-seed": String(seed >>> 0) },
                });
                const json = await resp.json();
                const t1 = performance.now();
                return { rttMs: t1 - t0, checksum: json.checksum };
              },
              metaExtra: { strategy: "ServiceWorker Intercepted fetch()" },
            }),
          );
        } catch (err) {
          results.push(buildStatusMetric(caseId, payloadBytes, "skipped", err.message, "sw-fetch"));
        }
      }

      return results;
    }

    case "realworld.fanout-4-consumers": {
      if (!capabilities.worker) {
        return [buildStatusMetric(caseId, payloadBytes, "unsupported", "Web Workers unavailable")];
      }
      const results = [];

      // 1. BroadcastChannel fanout
      if (capabilities.broadcastChannel) {
        results.push(
          await runSampleLoop({
            caseId,
            variant: "broadcast",
            payloadBytes,
            warmup,
            iterations,
            workSeed,
            signal,
            setup: async () => {
              const channelName = `postbench-rw-fan-${crypto.randomUUID().slice(0, 8)}`;
              const workers = [];
              const collectors = new Map();
              for (let wIdx = 0; wIdx < 4; wIdx++) {
                const w = new Worker("/receivers/worker-echo.js", { type: "module" });
                w.addEventListener("message", (ev) => {
                  const m = ev.data;
                  if (m?.type === "broadcast-pong") {
                    const entry = collectors.get(m.seq);
                    if (entry) {
                      entry.checksum = m.checksum;
                      if (++entry.count === 4) {
                        collectors.delete(m.seq);
                        entry.resolve(entry.checksum);
                      }
                    }
                  }
                });
                const ready = waitForMessage(w, (d) => d && d.type === "broadcast-ready", 5000);
                w.postMessage({ type: "broadcast-attach", channelName, replyVia: "port", workerId: wIdx });
                await ready;
                workers.push(w);
              }
              return { workers, bc: new BroadcastChannel(channelName), collectors, seq: 0, buf: new Uint8Array(payloadBytes) };
            },
            step: async (ctx, _i, seed) => {
              fillDeterministicBytes(ctx.buf, seed);
              const seq = ++ctx.seq;
              const wait = new Promise((resolve) => ctx.collectors.set(seq, { count: 0, checksum: "", resolve }));
              const t0 = performance.now();
              ctx.bc.postMessage({ seq, seed, buf: ctx.buf });
              const tSend = performance.now();
              const checksum = await wait;
              const t1 = performance.now();
              return { rttMs: t1 - t0, sendBlockMs: tSend - t0, checksum };
            },
            teardown: (ctx) => {
              ctx.bc.close();
              for (const w of ctx.workers) w.terminate();
            },
            metaExtra: { strategy: "1 BroadcastChannel.postMessage -> 4 Workers" },
          }),
        );
      }

      // 2. 4 Dedicated MessagePorts
      results.push(
        await runSampleLoop({
          caseId,
          variant: "4-ports",
          payloadBytes,
          warmup,
          iterations,
          workSeed,
          signal,
          setup: async () => {
            const clients = [];
            for (let i = 0; i < 4; i++) {
              clients.push(createWorkerSession());
            }
            return { clients, buf: new Uint8Array(payloadBytes) };
          },
          step: async (ctx, _i, seed) => {
            fillDeterministicBytes(ctx.buf, seed);
            const t0 = performance.now();
            const res = await Promise.all(
              ctx.clients.map((c) => c.call({ type: "ping", seed, buf: ctx.buf }).promise),
            );
            const t1 = performance.now();
            return { rttMs: t1 - t0, checksum: res[0].checksum };
          },
          teardown: (ctx) => {
            for (const c of ctx.clients) c.close();
          },
          metaExtra: { strategy: "4 Separate postMessage() Copies" },
        }),
      );

      // 3. SharedArrayBuffer Wake-All
      if (capabilities.crossOriginIsolated && capabilities.sharedArrayBuffer) {
        results.push(
          await runSampleLoop({
            caseId,
            variant: "sab-wake",
            payloadBytes,
            warmup,
            iterations,
            workSeed,
            signal,
            setup: async () => {
              const controlSab = new SharedArrayBuffer(64);
              const dataSab = new SharedArrayBuffer(Math.max(64, payloadBytes));
              const control = new Int32Array(controlSab);
              const data = new Uint8Array(dataSab);
              const collectors = new Map();
              const workers = [];
              for (let i = 0; i < 4; i++) {
                const w = new Worker("/receivers/worker-echo.js", { type: "module" });
                w.addEventListener("message", (ev) => {
                  const m = ev.data;
                  if (m?.type === "fanout-ack") {
                    const entry = collectors.get(m.seq);
                    if (entry) {
                      entry.checksum = m.checksum;
                      if (++entry.count === 4) {
                        collectors.delete(m.seq);
                        entry.resolve(entry.checksum);
                      }
                    }
                  }
                });
                const ready = waitForMessage(w, (d) => d && d.type === "fanout-ready", 5000);
                w.postMessage({ type: "rw-sab-fanout-worker", controlSab, dataSab, workerIndex: i });
                await ready;
                workers.push(w);
              }
              return { workers, control, data, collectors, seq: 0 };
            },
            step: async (ctx, _i, seed) => {
              fillDeterministicBytes(ctx.data.subarray(0, payloadBytes), seed);
              const seq = ++ctx.seq;
              const wait = new Promise((resolve) => ctx.collectors.set(seq, { count: 0, checksum: "", resolve }));
              const t0 = performance.now();
              Atomics.store(ctx.control, 2, payloadBytes | 0);
              Atomics.store(ctx.control, 3, seed | 0);
              Atomics.store(ctx.control, 0, seq);
              Atomics.notify(ctx.control, 0, 4);
              const tSend = performance.now();
              const checksum = await wait;
              const t1 = performance.now();
              return { rttMs: t1 - t0, sendBlockMs: tSend - t0, checksum };
            },
            teardown: (ctx) => {
              Atomics.store(ctx.control, 0, -1);
              Atomics.notify(ctx.control, 0, 4);
              for (const w of ctx.workers) w.terminate();
            },
            metaExtra: { strategy: "SharedArrayBuffer + Atomics.notify(4)" },
          }),
        );
      }

      return results;
    }

    case "realworld.main-thread-jank-impact": {
      if (!capabilities.worker) {
        return [buildStatusMetric(caseId, payloadBytes, "unsupported", "Web Workers unavailable")];
      }
      const runJankVariant = async (variant, mode) => {
        let rafActive = true;
        let lastRaf = performance.now();
        let maxFrameGapMs = 0;
        let droppedFrames = 0;
        let loafCount = 0;
        let observer = null;

        const tick = (now) => {
          if (!rafActive) return;
          const gap = now - lastRaf;
          lastRaf = now;
          if (gap > maxFrameGapMs) maxFrameGapMs = gap;
          if (gap > 22) droppedFrames++;
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);

        if (capabilities.longAnimationFrames) {
          try {
            observer = new PerformanceObserver((list) => {
              loafCount += list.getEntries().length;
            });
            observer.observe({ type: "long-animation-frame", buffered: false });
          } catch {
            observer = null;
          }
        }

        try {
          const metric = await runSampleLoop({
            caseId,
            variant,
            payloadBytes,
            warmup,
            iterations,
            workSeed,
            signal,
            setup: async () => {
              if (mode === "sab") {
                const worker = new Worker("/receivers/worker-echo.js", { type: "module" });
                const controlSab = new SharedArrayBuffer(32);
                const dataSab = new SharedArrayBuffer(payloadBytes);
                const ready = waitForMessage(worker, (d) => d && d.type === "sab-ready", 5000);
                worker.postMessage({ type: "sab-attach-pingpong", controlSab, dataSab });
                await ready;
                return { worker, control: new Int32Array(controlSab), data: new Uint8Array(dataSab), seq: 0 };
              }
              return { client: createWorkerSession(), buf: new Uint8Array(payloadBytes) };
            },
            step: async (ctx, _i, seed) => {
              if (mode === "sab") {
                fillDeterministicBytes(ctx.data, seed);
                const seq = ++ctx.seq;
                const prevAck = Atomics.load(ctx.control, 1);
                const waiter = Atomics.waitAsync(ctx.control, 1, prevAck);
                const t0 = performance.now();
                Atomics.store(ctx.control, 2, payloadBytes | 0);
                Atomics.store(ctx.control, 3, seed | 0);
                Atomics.store(ctx.control, 0, seq);
                Atomics.notify(ctx.control, 0, 1);
                const tSend = performance.now();
                if (waiter.async) await waiter.value;
                const t1 = performance.now();
                const checksum = (Atomics.load(ctx.control, 4) >>> 0).toString(16).padStart(8, "0");
                return { rttMs: t1 - t0, sendBlockMs: tSend - t0, checksum };
              }
              fillDeterministicBytes(ctx.buf, seed);
              if (mode === "transfer") {
                const ab = ctx.buf.buffer;
                const t0 = performance.now();
                const { promise, sendBlockMs } = ctx.client.call(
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
              const { promise, sendBlockMs } = ctx.client.call({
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
              if (mode === "sab") {
                Atomics.store(ctx.control, 0, -1);
                Atomics.notify(ctx.control, 0, 1);
                ctx.worker.terminate();
              } else {
                ctx.client.close();
              }
            },
          });

          metric.meta = {
            ...(metric.meta || {}),
            strategy:
              mode === "clone"
                ? "8 MiB Structured Clone"
                : mode === "transfer"
                  ? "8 MiB ArrayBuffer Transfer"
                  : "8 MiB SharedArrayBuffer",
            maxFrameGapMs: round2(maxFrameGapMs),
            droppedFrames,
            loafCount,
          };
          return metric;
        } finally {
          rafActive = false;
          if (observer) observer.disconnect();
        }
      };

      const res = [
        await runJankVariant("clone", "clone"),
        await runJankVariant("transfer", "transfer"),
      ];
      if (capabilities.crossOriginIsolated && capabilities.sharedArrayBuffer && capabilities.atomicsWaitAsync) {
        res.push(await runJankVariant("sab", "sab"));
      }
      return res;
    }

    default:
      return [buildStatusMetric(caseId, payloadBytes, "unsupported", `Unhandled realworld case: ${caseId}`)];
  }
}
