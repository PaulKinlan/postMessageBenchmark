import { getCaseDefinition } from "/shared/catalog.js";
import { computeCaseProof, derivePayloadSeed } from "/shared/proof.js";
import { computeThroughputMiBs, summarizeSamples } from "/shared/stats.js";
import { clearActiveCase, markActiveCase } from "/js/env.js";

export function yieldToBrowser(ms = 4) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function yieldCooperative() {
  if (
    typeof globalThis.scheduler !== "undefined" &&
    typeof globalThis.scheduler.yield === "function"
  ) {
    return globalThis.scheduler.yield();
  }
  return yieldToBrowser(0);
}

export function withTimeout(promise, ms, label) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

/**
 * Wait for a single matching message event on an EventTarget (Worker, MessagePort, Window, BroadcastChannel).
 */
export function waitForMessage(target, predicate, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      target.removeEventListener("message", onMsg);
      reject(new Error("Message wait timed out"));
    }, timeoutMs);

    function onMsg(event) {
      if (predicate(event.data, event)) {
        clearTimeout(timer);
        target.removeEventListener("message", onMsg);
        resolve(event);
      }
    }

    target.addEventListener("message", onMsg);
    if (typeof target.start === "function") {
      target.start();
    }
  });
}

/**
 * Execute warmup + timed iterations for a single case + variant + payload size,
 * returning a validated metric object bound to workSeed via proofDigest.
 */
export async function runSampleLoop({
  caseId,
  variant = "default",
  payloadBytes,
  warmup,
  iterations,
  workSeed,
  setup,
  step,
  teardown,
  signal,
  metaExtra = {},
}) {
  const def = getCaseDefinition(caseId);
  if (!def) {
    throw new Error(`Unknown caseId: ${caseId}`);
  }

  const samplesMs = [];
  const sendBlockSamplesMs = [];
  const checksums = [];
  let ctx = null;
  let allDetached = null;

  try {
    ctx = setup ? await setup() : {};

    for (let w = 0; w < warmup; w++) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const warmSeed = derivePayloadSeed(workSeed, caseId, w + 90000, variant);
      await step(ctx, w, warmSeed, false);
    }

    for (let i = 0; i < iterations; i++) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const iterSeed = derivePayloadSeed(workSeed, caseId, i, variant);
      const res = await step(ctx, i, iterSeed, true);
      samplesMs.push(res.rttMs);
      if (typeof res.sendBlockMs === "number") {
        sendBlockSamplesMs.push(res.sendBlockMs);
      }
      if (typeof res.detached === "boolean") {
        allDetached = allDetached === null ? res.detached : allDetached && res.detached;
      }
      checksums.push(res.checksum);
    }
  } finally {
    if (teardown) {
      try {
        await teardown(ctx);
      } catch {
        // best-effort resource cleanup
      }
    }
  }

  const stats = summarizeSamples(samplesMs);
  const sendBlockStats =
    sendBlockSamplesMs.length > 0 ? summarizeSamples(sendBlockSamplesMs) : null;
  const throughputMbps =
    def.scope === "throughput" && payloadBytes > 0
      ? computeThroughputMiBs(payloadBytes, stats.p50)
      : null;

  const proofDigest = computeCaseProof(
    workSeed,
    caseId,
    payloadBytes,
    iterations,
    checksums,
    variant,
  );

  const meta = { ...metaExtra };
  if (allDetached !== null) {
    meta.detachedVerified = allDetached;
  }
  if (typeof ctx?.meta === "object" && ctx.meta !== null) {
    Object.assign(meta, ctx.meta);
  }

  return {
    caseId,
    variant,
    category: def.category,
    scope: def.scope,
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
    sendBlockP50Ms: sendBlockStats ? sendBlockStats.p50 : null,
    throughputMbps,
    proofDigest,
    meta,
    samplesMs,
  };
}

export function buildStatusMetric(caseId, payloadBytes, status, reason, variant = "default") {
  const def = getCaseDefinition(caseId);
  return {
    caseId,
    variant,
    category: def ? def.category : "unknown",
    scope: def ? def.scope : "rtt-latency",
    payloadBytes,
    iterations: 0,
    status,
    minMs: null,
    p50Ms: null,
    p95Ms: null,
    p99Ms: null,
    maxMs: null,
    meanMs: null,
    iqrMs: null,
    madMs: null,
    sendBlockP50Ms: null,
    throughputMbps: null,
    proofDigest: null,
    meta: reason ? { reason } : null,
  };
}

/**
 * Execute an ordered list of benchmark tasks safely with crash guards, timeouts,
 * and inter-case GC breathing room.
 */
export async function executeBenchmarkQueue(tasks, options) {
  const {
    workSeed,
    signal,
    onCaseStart,
    onCaseComplete,
    onProgress,
  } = options;

  const results = [];
  const total = tasks.length;

  for (let idx = 0; idx < total; idx++) {
    if (signal?.aborted) break;
    const task = tasks[idx];
    if (onCaseStart) onCaseStart(task, idx, total);
    markActiveCase(task.caseId, task.payloadBytes);

    let produced = [];
    try {
      const timeoutMs = task.payloadBytes >= 4194304 ? 45000 : 20000;
      const out = await withTimeout(
        task.run(workSeed, signal),
        timeoutMs,
        `${task.caseId} (${task.payloadBytes} B)`,
      );
      produced = Array.isArray(out) ? out : [out];
    } catch (err) {
      if (err && err.name === "AbortError") {
        clearActiveCase();
        break;
      }
      produced = [
        buildStatusMetric(
          task.caseId,
          task.payloadBytes,
          "error",
          err instanceof Error ? err.message : String(err),
          task.variant || "default",
        ),
      ];
    } finally {
      clearActiveCase();
    }

    let uiBudgetDeadline = performance.now() + 50;
    for (const metric of produced) {
      results.push(metric);
      if (onCaseComplete) onCaseComplete(metric, idx, total);
      if (performance.now() >= uiBudgetDeadline) {
        await yieldCooperative();
        uiBudgetDeadline = performance.now() + 50;
      }
    }

    if (onProgress) onProgress(idx + 1, total);
    await yieldCooperative();
    if (task.payloadBytes >= 65536) {
      await yieldToBrowser(8);
    }
  }

  return results;
}
