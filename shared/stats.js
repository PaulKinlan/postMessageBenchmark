// Statistical summarization and physical-consistency anti-spoofing heuristics
// shared between the browser runner and the Cloudflare Worker verifier.

function quantileSorted(sorted, q) {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const next = sorted[base + 1] !== undefined ? sorted[base + 1] : sorted[base];
  return sorted[base] + rest * (next - sorted[base]);
}

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

/**
 * Summarize numeric latency samples (milliseconds) into robust order statistics.
 */
export function summarizeSamples(samplesMs) {
  const valid = samplesMs.filter((n) => typeof n === "number" && Number.isFinite(n) && n >= 0);
  if (valid.length === 0) {
    return {
      count: 0,
      min: 0,
      p50: 0,
      p95: 0,
      p99: 0,
      max: 0,
      mean: 0,
      iqr: 0,
      mad: 0,
      totalMs: 0,
    };
  }

  const sorted = [...valid].sort((a, b) => a - b);
  let sum = 0;
  for (let i = 0; i < sorted.length; i++) sum += sorted[i];

  const p25 = quantileSorted(sorted, 0.25);
  const p50 = quantileSorted(sorted, 0.5);
  const p75 = quantileSorted(sorted, 0.75);
  const p95 = quantileSorted(sorted, 0.95);
  const p99 = quantileSorted(sorted, 0.99);

  const absDevs = sorted.map((v) => Math.abs(v - p50)).sort((a, b) => a - b);
  const mad = quantileSorted(absDevs, 0.5);

  return {
    count: sorted.length,
    min: round4(sorted[0]),
    p50: round4(p50),
    p95: round4(p95),
    p99: round4(p99),
    max: round4(sorted[sorted.length - 1]),
    mean: round4(sum / sorted.length),
    iqr: round4(p75 - p25),
    mad: round4(mad),
    totalMs: round4(sum),
  };
}

/**
 * Compute round-trip throughput in MiB/s given byte length and median RTT in ms.
 */
export function computeThroughputMiBs(payloadBytes, medianMs) {
  if (!payloadBytes || payloadBytes <= 0 || !medianMs || medianMs <= 0) return null;
  const mib = payloadBytes / (1024 * 1024);
  const seconds = medianMs / 1000;
  return Math.round((mib / seconds) * 100) / 100;
}

/**
 * Verify mathematical invariants on a submitted case metric object.
 * Returns { valid: boolean, reason?: string }.
 */
export function validateDistributionInvariants(metric) {
  if (!metric || typeof metric !== "object") {
    return { valid: false, reason: "metric is not an object" };
  }

  if (metric.status !== "ok") {
    return { valid: true };
  }

  const nums = [
    metric.minMs,
    metric.p50Ms,
    metric.p95Ms,
    metric.p99Ms,
    metric.maxMs,
    metric.meanMs,
  ];
  for (const val of nums) {
    if (typeof val !== "number" || !Number.isFinite(val) || val < 0 || val > 600_000) {
      return { valid: false, reason: "metric contains non-finite or out-of-range timing" };
    }
  }

  if (typeof metric.iterations !== "number" || !Number.isInteger(metric.iterations) || metric.iterations <= 0) {
    return { valid: false, reason: "iterations must be a positive integer" };
  }

  const eps = 0.0005;
  if (
    metric.minMs > metric.p50Ms + eps ||
    metric.p50Ms > metric.p95Ms + eps ||
    metric.p95Ms > metric.p99Ms + eps ||
    metric.p99Ms > metric.maxMs + eps
  ) {
    return { valid: false, reason: "percentile ordering invariant violated (min <= p50 <= p95 <= p99 <= max)" };
  }

  if (metric.meanMs < metric.minMs - eps || metric.meanMs > metric.maxMs + eps) {
    return { valid: false, reason: "mean outside [min, max] bounds" };
  }

  if (metric.throughputMbps !== null && metric.throughputMbps !== undefined) {
    if (typeof metric.throughputMbps !== "number" || !Number.isFinite(metric.throughputMbps) || metric.throughputMbps < 0) {
      return { valid: false, reason: "invalid throughputMbps" };
    }
    if (metric.p50Ms > 0.005 && metric.payloadBytes > 0) {
      const expected = computeThroughputMiBs(metric.payloadBytes, metric.p50Ms);
      if (expected !== null && expected > 0) {
        const ratio = metric.throughputMbps / expected;
        if (ratio > 2.5 || ratio < 0.4) {
          return { valid: false, reason: "throughputMbps inconsistent with payloadBytes and p50Ms" };
        }
      }
    }
  }

  return { valid: true };
}

/**
 * Cross-case physical consistency heuristics to catch implausible or spoofed runs.
 * Returns { scoreDelta: number, flags: string[] }.
 */
export function evaluatePhysicalConsistency(cases, envInfo) {
  const flags = [];
  let scoreDelta = 0;

  if (envInfo && envInfo.visibilityChanges > 0) {
    flags.push("visibility_tainted");
    scoreDelta -= 15;
  }

  if (
    envInfo &&
    envInfo.crossOriginIsolated === false &&
    typeof envInfo.timerResolutionUs === "number" &&
    envInfo.timerResolutionUs > 0 &&
    envInfo.timerResolutionUs < 1.5
  ) {
    flags.push("suspicious_timer_precision");
    scoreDelta -= 10;
  }

  const okCases = cases.filter((c) => c && c.status === "ok");

  // Cross-thread or IPC round-trips cannot reliably complete in < 0.0005 ms (500 ns).
  const crossContextFast = okCases.find(
    (c) => !c.caseId.startsWith("baseline.") && c.p50Ms < 0.0005,
  );
  if (crossContextFast) {
    flags.push("implausible_cross_thread_rtt");
    scoreDelta -= 35;
  }

  // Check if any transfer case reported detachment failure in metadata.
  const failedDetach = okCases.find(
    (c) => c.meta && c.meta.detachedVerified === false,
  );
  if (failedDetach) {
    flags.push("transfer_not_detached");
    scoreDelta -= 30;
  }

  // Compare 1 MiB / 4 MiB worker structured-clone against in-thread baseline.structured-clone.
  const byKey = new Map();
  for (const c of okCases) {
    byKey.set(`${c.caseId}:${c.payloadBytes}`, c);
  }
  for (const size of [1048576, 4194304]) {
    const localClone = byKey.get(`baseline.structured-clone:${size}`);
    const workerClone = byKey.get(`worker.postmessage-clone:${size}`);
    if (localClone && workerClone && localClone.p50Ms > 0.2 && workerClone.p50Ms > 0) {
      if (workerClone.p50Ms * 5 < localClone.p50Ms) {
        flags.push("clone_faster_than_local");
        scoreDelta -= 25;
        break;
      }
    }
  }

  return { scoreDelta, flags };
}
