import { computeEchoTagChecksum, computePayloadChecksum } from "/shared/proof.js";
import { buildPayloadBytes, buildStructuredObjectPayload } from "/js/payloads.js";
import { buildStatusMetric, runSampleLoop } from "/js/runner.js";

export async function runBaselineCase({ caseId, payloadBytes, warmup, iterations, workSeed, capabilities, signal }) {
  switch (caseId) {
    case "baseline.microtask":
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        step: async (_ctx, _i, seed) => {
          const t0 = performance.now();
          await Promise.resolve();
          const t1 = performance.now();
          return {
            rttMs: t1 - t0,
            checksum: computeEchoTagChecksum(seed, "microtask"),
          };
        },
      });

    case "baseline.messagechannel-same-thread": {
      if (!capabilities.messageChannel) {
        return buildStatusMetric(caseId, payloadBytes, "unsupported", "MessageChannel unavailable");
      }
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: () => {
          const mc = new MessageChannel();
          const u8 = new Uint8Array(payloadBytes);
          const pending = new Map();
          mc.port2.onmessage = (ev) => {
            const msg = ev.data;
            const checksum = computePayloadChecksum(msg.buf, msg.seed >>> 0);
            mc.port2.postMessage({ seq: msg.seq, checksum });
          };
          mc.port1.onmessage = (ev) => {
            const resolver = pending.get(ev.data.seq);
            if (resolver) {
              pending.delete(ev.data.seq);
              resolver(ev.data.checksum);
            }
          };
          mc.port1.start();
          mc.port2.start();
          return { mc, u8, pending, seq: 0 };
        },
        step: async (ctx, _i, seed) => {
          const buf = buildPayloadBytes(payloadBytes, seed);
          const seq = ++ctx.seq;
          const wait = new Promise((resolve) => ctx.pending.set(seq, resolve));
          const t0 = performance.now();
          ctx.mc.port1.postMessage({ seq, seed, buf });
          const tSend = performance.now();
          const checksum = await wait;
          const t1 = performance.now();
          return {
            rttMs: t1 - t0,
            sendBlockMs: tSend - t0,
            checksum,
          };
        },
        teardown: (ctx) => {
          ctx.mc.port1.close();
          ctx.mc.port2.close();
        },
      });
    }

    case "baseline.settimeout-0":
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        step: async (_ctx, _i, seed) => {
          const t0 = performance.now();
          await new Promise((resolve) => setTimeout(resolve, 0));
          const t1 = performance.now();
          return {
            rttMs: t1 - t0,
            checksum: computeEchoTagChecksum(seed, "timeout"),
          };
        },
      });

    case "baseline.scheduler-posttask": {
      if (!capabilities.schedulerPostTask) {
        return buildStatusMetric(caseId, payloadBytes, "unsupported", "scheduler.postTask() unavailable in this browser");
      }
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        step: async (_ctx, _i, seed) => {
          const t0 = performance.now();
          await globalThis.scheduler.postTask(() => {});
          const t1 = performance.now();
          return {
            rttMs: t1 - t0,
            checksum: computeEchoTagChecksum(seed, "posttask"),
          };
        },
      });
    }

    case "baseline.structured-clone": {
      if (!capabilities.structuredClone) {
        return buildStatusMetric(caseId, payloadBytes, "unsupported", "structuredClone() unavailable");
      }
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: () => ({ u8: new Uint8Array(payloadBytes) }),
        step: async (ctx, _i, seed) => {
          // Reuse buffer filled outside timed block so OS page faults do not skew clone measurement
          buildPayloadBytesInto(ctx.u8, seed);
          const t0 = performance.now();
          const cloned = globalThis.structuredClone(ctx.u8);
          const t1 = performance.now();
          const checksum = computePayloadChecksum(cloned, seed);
          return {
            rttMs: t1 - t0,
            checksum,
          };
        },
      });
    }

    case "baseline.json-roundtrip":
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        step: async (_ctx, _i, seed) => {
          const obj = buildStructuredObjectPayload(payloadBytes, seed);
          const t0 = performance.now();
          const text = JSON.stringify(obj);
          const parsed = JSON.parse(text);
          const t1 = performance.now();
          if (parsed.seed !== seed) {
            throw new Error("JSON round-trip seed verification failed");
          }
          return {
            rttMs: t1 - t0,
            checksum: computeEchoTagChecksum(seed, "json-local"),
            meta: { jsonChars: text.length },
          };
        },
      });

    default:
      return buildStatusMetric(caseId, payloadBytes, "unsupported", `Unhandled baseline case: ${caseId}`);
  }
}

import { fillDeterministicBytes } from "/shared/proof.js";

function buildPayloadBytesInto(target, seed) {
  fillDeterministicBytes(target, seed >>> 0);
}
