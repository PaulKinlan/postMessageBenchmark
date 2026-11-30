import { computePayloadChecksum, fillDeterministicBytes } from "/shared/proof.js";
import { buildPayloadBytes, buildStringPayload } from "/js/payloads.js";
import { buildStatusMetric, runSampleLoop, waitForMessage, withTimeout } from "/js/runner.js";

export async function ensureActiveServiceWorker() {
  if (!("serviceWorker" in navigator)) {
    throw new Error("Service Worker unavailable");
  }
  const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  if (reg.active && reg.active.state === "activated") {
    return reg.active;
  }
  const candidate = reg.installing || reg.waiting || reg.active;
  if (!candidate) {
    const readyReg = await withTimeout(navigator.serviceWorker.ready, 8000, "ServiceWorker ready");
    return readyReg.active;
  }
  if (candidate.state !== "activated") {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Service Worker activation timed out")), 8000);
      candidate.addEventListener("statechange", () => {
        if (candidate.state === "activated") {
          clearTimeout(timer);
          resolve();
        }
      });
    });
  }
  return reg.active || (await navigator.serviceWorker.ready).active;
}

export async function ensureControlledServiceWorker() {
  const sw = await ensureActiveServiceWorker();
  if (navigator.serviceWorker.controller) {
    return sw;
  }
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("Service Worker has not claimed this page (hard reload bypasses SW control; reload normally)."));
    }, 3000);
    navigator.serviceWorker.addEventListener(
      "controllerchange",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
  return sw;
}

function createSwPortClient(port) {
  const pending = new Map();
  let seq = 0;
  port.addEventListener("message", (ev) => {
    const msg = ev.data;
    if (!msg || typeof msg !== "object" || msg.seq === undefined) return;
    const entry = pending.get(msg.seq);
    if (entry) {
      pending.delete(msg.seq);
      if (msg.type === "error") entry.reject(new Error(msg.error || "SW port error"));
      else entry.resolve(msg);
    }
  });
  port.start();
  return {
    send(payload, transfer = []) {
      const id = ++seq;
      payload.seq = id;
      const promise = new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
      });
      const t0 = performance.now();
      port.postMessage(payload, transfer);
      const t1 = performance.now();
      return { promise, sendBlockMs: t1 - t0 };
    },
    close() {
      pending.clear();
      port.close();
    },
  };
}

export async function runSwStorageCase({ caseId, payloadBytes, warmup, iterations, workSeed, capabilities, signal }) {
  switch (caseId) {
    case "sw.postmessage-port": {
      if (!capabilities.serviceWorker) {
        return [buildStatusMetric(caseId, payloadBytes, "unsupported", "Service Worker unavailable")];
      }
      let sw;
      try {
        sw = await ensureActiveServiceWorker();
      } catch (err) {
        return [buildStatusMetric(caseId, payloadBytes, "error", err.message)];
      }

      const runVariant = async (variant, isTransfer) =>
        runSampleLoop({
          caseId,
          variant,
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
            return {
              client: createSwPortClient(mc.port1),
              buf: new Uint8Array(payloadBytes),
            };
          },
          step: async (ctx, _i, seed) => {
            fillDeterministicBytes(ctx.buf, seed);
            if (isTransfer) {
              const ab = ctx.buf.buffer;
              const t0 = performance.now();
              const { promise, sendBlockMs } = ctx.client.send(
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
            const { promise, sendBlockMs } = ctx.client.send({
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

      const cloneRes = await runVariant("clone", false);
      const xferRes = await runVariant("transfer", true);
      return [cloneRes, xferRes];
    }

    case "sw.fetch-echo": {
      if (!capabilities.serviceWorker) {
        return buildStatusMetric(caseId, payloadBytes, "unsupported", "Service Worker unavailable");
      }
      try {
        await ensureControlledServiceWorker();
      } catch (err) {
        return buildStatusMetric(caseId, payloadBytes, "skipped", err.message);
      }
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: () => ({ buf: new Uint8Array(payloadBytes) }),
        step: async (ctx, _i, seed) => {
          fillDeterministicBytes(ctx.buf, seed);
          const t0 = performance.now();
          const resp = await fetch("/__bench-sw__/echo", {
            method: "POST",
            body: ctx.buf,
            headers: { "x-bench-seed": String(seed >>> 0) },
          });
          if (!resp.ok) throw new Error(`SW fetch echo failed: ${resp.status}`);
          const ab = await resp.arrayBuffer();
          const t1 = performance.now();
          const checksum = computePayloadChecksum(new Uint8Array(ab), seed >>> 0);
          return { rttMs: t1 - t0, checksum };
        },
      });
    }

    case "sw.fetch-stream": {
      if (!capabilities.serviceWorker) {
        return buildStatusMetric(caseId, payloadBytes, "unsupported", "Service Worker unavailable");
      }
      try {
        await ensureControlledServiceWorker();
      } catch (err) {
        return buildStatusMetric(caseId, payloadBytes, "skipped", err.message);
      }
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: () => ({ assembled: new Uint8Array(payloadBytes) }),
        step: async (ctx, _i, seed) => {
          const t0 = performance.now();
          const resp = await fetch(`/__bench-sw__/stream?size=${payloadBytes}&seed=${seed >>> 0}`);
          if (!resp.ok || !resp.body) throw new Error(`SW stream failed: ${resp.status}`);
          const reader = resp.body.getReader();
          let offset = 0;
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              ctx.assembled.set(value, offset);
              offset += value.byteLength;
            }
          }
          const t1 = performance.now();
          const checksum = computePayloadChecksum(ctx.assembled.subarray(0, offset), seed >>> 0);
          return { rttMs: t1 - t0, checksum };
        },
      });
    }

    case "broadcast.channel-1to1": {
      if (!capabilities.broadcastChannel || !capabilities.worker) {
        return buildStatusMetric(caseId, payloadBytes, "unsupported", "BroadcastChannel or Worker unavailable");
      }
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: async () => {
          const channelName = `postbench-bc-${crypto.randomUUID().slice(0, 8)}`;
          const worker = new Worker("/receivers/worker-echo.js", { type: "module" });
          const ready = waitForMessage(worker, (d) => d && d.type === "broadcast-ready", 5000);
          worker.postMessage({ type: "broadcast-attach", channelName, replyVia: "channel" });
          await ready;
          const bc = new BroadcastChannel(channelName);
          const pending = new Map();
          bc.onmessage = (ev) => {
            const m = ev.data;
            if (m && m.type === "broadcast-pong") {
              const res = pending.get(m.seq);
              if (res) {
                pending.delete(m.seq);
                res(m.checksum);
              }
            }
          };
          return { worker, bc, pending, seq: 0, buf: new Uint8Array(payloadBytes) };
        },
        step: async (ctx, _i, seed) => {
          fillDeterministicBytes(ctx.buf, seed);
          const seq = ++ctx.seq;
          const wait = new Promise((resolve) => ctx.pending.set(seq, resolve));
          const t0 = performance.now();
          ctx.bc.postMessage({ seq, seed, buf: ctx.buf });
          const tSend = performance.now();
          const checksum = await wait;
          const t1 = performance.now();
          return { rttMs: t1 - t0, sendBlockMs: tSend - t0, checksum };
        },
        teardown: (ctx) => {
          ctx.bc.close();
          ctx.worker.terminate();
        },
      });
    }

    case "broadcast.channel-fanout-4": {
      if (!capabilities.broadcastChannel || !capabilities.worker) {
        return buildStatusMetric(caseId, payloadBytes, "unsupported", "BroadcastChannel or Worker unavailable");
      }
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: async () => {
          const channelName = `postbench-fan4-${crypto.randomUUID().slice(0, 8)}`;
          const workers = [];
          const ackCollectors = new Map();
          for (let wIdx = 0; wIdx < 4; wIdx++) {
            const w = new Worker("/receivers/worker-echo.js", { type: "module" });
            w.addEventListener("message", (ev) => {
              const m = ev.data;
              if (m && m.type === "broadcast-pong") {
                const entry = ackCollectors.get(m.seq);
                if (entry) {
                  entry.checksum = m.checksum;
                  entry.count++;
                  if (entry.count === 4) {
                    ackCollectors.delete(m.seq);
                    entry.resolve(entry.checksum);
                  }
                }
              }
            });
            const ready = waitForMessage(w, (d) => d && d.type === "broadcast-ready", 5000);
            w.postMessage({
              type: "broadcast-attach",
              channelName,
              replyVia: "port",
              workerId: wIdx,
            });
            await ready;
            workers.push(w);
          }
          const bc = new BroadcastChannel(channelName);
          return { workers, bc, ackCollectors, seq: 0, buf: new Uint8Array(payloadBytes) };
        },
        step: async (ctx, _i, seed) => {
          fillDeterministicBytes(ctx.buf, seed);
          const seq = ++ctx.seq;
          const wait = new Promise((resolve) => {
            ctx.ackCollectors.set(seq, { count: 0, checksum: "", resolve });
          });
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
      });
    }

    case "storage.indexeddb-handoff": {
      if (!capabilities.indexedDB || !capabilities.worker) {
        return buildStatusMetric(caseId, payloadBytes, "unsupported", "IndexedDB or Worker unavailable");
      }
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: async () => {
          const db = await new Promise((resolve, reject) => {
            const req = indexedDB.open("postbench-idb", 1);
            req.onupgradeneeded = () => {
              if (!req.result.objectStoreNames.contains("payloads")) {
                req.result.createObjectStore("payloads");
              }
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          });
          const worker = new Worker("/receivers/worker-echo.js", { type: "module" });
          return { db, worker, seq: 0, buf: new Uint8Array(payloadBytes) };
        },
        step: async (ctx, _i, seed) => {
          fillDeterministicBytes(ctx.buf, seed);
          const seq = ++ctx.seq;
          const key = `k-${seq % 4}`;
          const t0 = performance.now();
          await new Promise((resolve, reject) => {
            const tx = ctx.db.transaction("payloads", "readwrite");
            const req = tx.objectStore("payloads").put(ctx.buf, key);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error || req.error);
          });
          const reply = waitForMessage(ctx.worker, (d) => d && d.type === "pong" && d.seq === seq, 8000);
          ctx.worker.postMessage({ type: "idb-read", seq, seed, key });
          const ev = await reply;
          const t1 = performance.now();
          return { rttMs: t1 - t0, checksum: ev.data.checksum };
        },
        teardown: (ctx) => {
          ctx.worker.terminate();
          ctx.db.close();
        },
      });
    }

    case "storage.cache-api-handoff": {
      if (!capabilities.cacheStorage || !capabilities.serviceWorker) {
        return buildStatusMetric(caseId, payloadBytes, "unsupported", "Cache Storage or Service Worker unavailable");
      }
      let sw;
      try {
        sw = await ensureActiveServiceWorker();
      } catch (err) {
        return buildStatusMetric(caseId, payloadBytes, "skipped", err.message);
      }
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: async () => {
          const cache = await caches.open("postbench-cache-v1");
          const mc = new MessageChannel();
          const ready = waitForMessage(mc.port1, (d) => d && d.type === "port-attached", 5000);
          sw.postMessage({ type: "attach-port", port: mc.port2 }, [mc.port2]);
          await ready;
          return {
            cache,
            client: createSwPortClient(mc.port1),
            buf: new Uint8Array(payloadBytes),
          };
        },
        step: async (ctx, i, seed) => {
          fillDeterministicBytes(ctx.buf, seed);
          const cacheUrl = `/__bench-cache__/item-${i % 4}`;
          const t0 = performance.now();
          await ctx.cache.put(
            cacheUrl,
            new Response(ctx.buf, { headers: { "content-type": "application/octet-stream" } }),
          );
          const { promise } = ctx.client.send({ type: "cache-read", seed, cacheUrl });
          const res = await promise;
          const t1 = performance.now();
          return { rttMs: t1 - t0, checksum: res.checksum };
        },
        teardown: async (ctx) => {
          ctx.client.close();
          await caches.delete("postbench-cache-v1");
        },
      });
    }

    case "storage.opfs-sync-handoff": {
      if (!capabilities.opfs || !capabilities.worker) {
        return buildStatusMetric(caseId, payloadBytes, "unsupported", "OPFS (navigator.storage.getDirectory) unavailable");
      }
      try {
        const probeRoot = await navigator.storage.getDirectory();
        const probeHandle = await probeRoot.getFileHandle("postbench-opfs-probe.bin", { create: true });
        const hasWritable = typeof probeHandle.createWritable === "function";
        await probeRoot.removeEntry("postbench-opfs-probe.bin").catch(() => {});
        if (!hasWritable) {
          return buildStatusMetric(
            caseId,
            payloadBytes,
            "unsupported",
            "FileSystemFileHandle.createWritable() unavailable on main thread in this browser.",
          );
        }
      } catch (err) {
        return buildStatusMetric(caseId, payloadBytes, "skipped", err.message);
      }
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: async () => {
          const root = await navigator.storage.getDirectory();
          const worker = new Worker("/receivers/worker-echo.js", { type: "module" });
          const fileName = `postbench-opfs-${crypto.randomUUID().slice(0, 8)}.bin`;
          const handle = await root.getFileHandle(fileName, { create: true });
          return { root, worker, fileName, handle, seq: 0, buf: new Uint8Array(payloadBytes) };
        },
        step: async (ctx, _i, seed) => {
          fillDeterministicBytes(ctx.buf, seed);
          const seq = ++ctx.seq;
          const t0 = performance.now();
          const writable = await ctx.handle.createWritable();
          await writable.write(ctx.buf);
          await writable.close();
          const reply = waitForMessage(ctx.worker, (d) => d && d.type === "pong" && d.seq === seq, 10000);
          ctx.worker.postMessage({ type: "opfs-read", seq, seed, fileName: ctx.fileName });
          const ev = await reply;
          const t1 = performance.now();
          return { rttMs: t1 - t0, checksum: ev.data.checksum };
        },
        teardown: async (ctx) => {
          ctx.worker.terminate();
          try {
            await ctx.root.removeEntry(ctx.fileName);
          } catch {
            // ignore cleanup errors
          }
        },
      });
    }

    case "storage.localstorage-event": {
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: async () => {
          const iframe = document.createElement("iframe");
          iframe.hidden = true;
          iframe.src = "/receivers/frame.html";
          const ready = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("Iframe load timed out")), 8000);
            function onMsg(ev) {
              if (ev.source === iframe.contentWindow && ev.data?.type === "bench-frame-ready") {
                clearTimeout(timer);
                window.removeEventListener("message", onMsg);
                resolve();
              }
            }
            window.addEventListener("message", onMsg);
          });
          document.body.append(iframe);
          await ready;
          return { iframe, seq: 0 };
        },
        step: async (ctx, _i, seed) => {
          const text = buildStringPayload(payloadBytes, seed, false);
          const seq = ++ctx.seq;
          const nonce = `${seq}-${seed}`;
          const reqKey = `postbench-ls-req:${nonce}`;
          const resKey = `postbench-ls-res:${nonce}`;
          const wait = new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              window.removeEventListener("storage", onStorage);
              reject(new Error("localStorage storage event timed out"));
            }, 5000);
            function onStorage(ev) {
              if (ev.key === resKey && ev.newValue) {
                clearTimeout(timer);
                window.removeEventListener("storage", onStorage);
                resolve(JSON.parse(ev.newValue));
              }
            }
            window.addEventListener("storage", onStorage);
          });

          const t0 = performance.now();
          localStorage.setItem(reqKey, JSON.stringify({ seq, seed, nonce, text }));
          const tSend = performance.now();
          const res = await wait;
          const t1 = performance.now();
          localStorage.removeItem(reqKey);
          localStorage.removeItem(resKey);
          return { rttMs: t1 - t0, sendBlockMs: tSend - t0, checksum: res.checksum };
        },
        teardown: (ctx) => {
          ctx.iframe.remove();
        },
      });
    }

    default:
      return buildStatusMetric(caseId, payloadBytes, "unsupported", `Unhandled SW/Storage case: ${caseId}`);
  }
}
