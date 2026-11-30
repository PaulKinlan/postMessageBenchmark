import { describe, expect, it } from "vitest";
import {
  computeCaseProof,
  computeEchoTagChecksum,
  computePayloadChecksum,
  derivePayloadSeed,
  expectedDeterministicCaseProof,
  expectedPayloadChecksum,
  expectedStringChecksum,
  fillDeterministicBytes,
  generateDeterministicString,
  hashString32,
} from "../shared/proof.js";
import {
  computeThroughputMiBs,
  evaluatePhysicalConsistency,
  summarizeSamples,
  validateDistributionInvariants,
} from "../shared/stats.js";

describe("shared/proof deterministic verification", () => {
  it("matches client fillDeterministicBytes + computePayloadChecksum against server expectedPayloadChecksum for small and large buffers", () => {
    const workSeed = "a1b2c3d4e5f60708";
    for (const size of [64, 4096, 12288, 65536, 1048576, 4194304]) {
      const seed = derivePayloadSeed(workSeed, "worker.postmessage-clone", 3);
      const buf = new Uint8Array(size);
      fillDeterministicBytes(buf, seed);
      const actual = computePayloadChecksum(buf, seed);
      const expected = expectedPayloadChecksum(size, seed);
      expect(actual).toBe(expected);
    }
  });

  it("matches client string generators against server expectedStringChecksum for ASCII and UTF-16", () => {
    const seed = derivePayloadSeed("deadbeef12345678", "worker.string-utf16", 2);
    for (const [len, isUtf16] of [
      [1024, false],
      [65536, false],
      [512, true],
      [32768, true],
    ] as const) {
      const str = generateDeterministicString(len, seed, isUtf16);
      expect(str.length).toBe(len);
      const actual = hashString32(str, seed).toString(16).padStart(8, "0");
      const expected = expectedStringChecksum(len, seed, isUtf16);
      expect(actual).toBe(expected);
    }
  });

  it("produces identical full case proofs across bytes, string, echo, and variant modes", () => {
    const workSeed = "00112233445566778899aabbccddeeff";
    const iterations = 5;
    const checksums: string[] = [];

    for (let i = 0; i < iterations; i++) {
      const seed = derivePayloadSeed(workSeed, "worker.postmessage-transfer", i, "default");
      const u8 = new Uint8Array(65536);
      fillDeterministicBytes(u8, seed);
      checksums.push(computePayloadChecksum(u8, seed));
    }

    const clientProof = computeCaseProof(workSeed, "worker.postmessage-transfer", 65536, iterations, checksums);
    const serverProof = expectedDeterministicCaseProof(workSeed, "worker.postmessage-transfer", 65536, iterations, "bytes");
    expect(clientProof).toBe(serverProof);

    // Variant binding for real-world scenarios
    const rwChecksums = Array.from({ length: 4 }, (_, i) => {
      const seed = derivePayloadSeed(workSeed, "realworld.rpc-chatty-vs-batched", i, "batched");
      return computeEchoTagChecksum(seed, "rw-rpc");
    });
    const rwClient = computeCaseProof(
      workSeed,
      "realworld.rpc-chatty-vs-batched",
      64,
      4,
      rwChecksums,
      "batched",
    );
    const rwServer = expectedDeterministicCaseProof(
      workSeed,
      "realworld.rpc-chatty-vs-batched",
      64,
      4,
      "echo:rw-rpc",
      "batched",
    );
    expect(rwClient).toBe(rwServer);

    // Proof verification for new breakeven, offscreencanvas, and isolation probe variants
    for (const [caseId, proofMode, variant, bytes] of [
      ["realworld.offload-breakeven", "echo:rw-breakeven", "worker-clone-rt", 1048576],
      ["realworld.offscreencanvas-models", "echo:rw-canvas", "offscreencanvas-direct", 921600],
      ["realworld.process-isolation-probe", "echo:rw-isolation", "cross-site-etld", 64],
      ["worker.offscreencanvas-handoff", "echo:offscreen-handoff", "default", 64],
    ] as const) {
      const tag = proofMode.slice("echo:".length);
      const list = Array.from({ length: 4 }, (_, i) =>
        computeEchoTagChecksum(derivePayloadSeed(workSeed, caseId, i, variant), tag),
      );
      expect(computeCaseProof(workSeed, caseId, bytes, 4, list, variant)).toBe(
        expectedDeterministicCaseProof(workSeed, caseId, bytes, 4, proofMode, variant),
      );
    }
  });
});

describe("shared/stats order statistics and physical consistency", () => {
  it("computes accurate quantiles, IQR, MAD, and validates ordering invariants", () => {
    const stats = summarizeSamples([0.1, 0.2, 0.3, 0.4, 0.5, 1.0]);
    expect(stats.count).toBe(6);
    expect(stats.min).toBe(0.1);
    expect(stats.p50).toBe(0.35);
    expect(stats.max).toBe(1.0);
    expect(stats.p95).toBeGreaterThanOrEqual(stats.p50);
    expect(stats.iqr).toBeGreaterThan(0);

    const okCheck = validateDistributionInvariants({
      status: "ok",
      payloadBytes: 1048576,
      iterations: 6,
      minMs: stats.min,
      p50Ms: stats.p50,
      p95Ms: stats.p95,
      p99Ms: stats.p99,
      maxMs: stats.max,
      meanMs: stats.mean,
      throughputMbps: computeThroughputMiBs(1048576, stats.p50),
    });
    expect(okCheck.valid).toBe(true);
  });

  it("flags physical anomalies (impossible RTT, visibility taint, clone faster than local, failed detach)", () => {
    const res = evaluatePhysicalConsistency(
      [
        { caseId: "worker.postmessage-port", scope: "rtt-latency", payloadBytes: 64, status: "ok", p50Ms: 0.0001 },
        { caseId: "baseline.structured-clone", scope: "throughput", payloadBytes: 1048576, status: "ok", p50Ms: 5.0 },
        { caseId: "worker.postmessage-clone", scope: "throughput", payloadBytes: 1048576, status: "ok", p50Ms: 0.2 },
        { caseId: "worker.postmessage-transfer", scope: "throughput", payloadBytes: 1048576, status: "ok", p50Ms: 0.15, meta: { detachedVerified: false } },
      ],
      {
        crossOriginIsolated: false,
        timerResolutionUs: 0.5,
        visibilityChanges: 2,
      },
    );

    expect(res.flags).toContain("visibility_tainted");
    expect(res.flags).toContain("suspicious_timer_precision");
    expect(res.flags).toContain("implausible_cross_thread_rtt");
    expect(res.flags).toContain("clone_faster_than_local");
    expect(res.flags).toContain("transfer_not_detached");
    expect(res.scoreDelta).toBeLessThan(-80);
  });
});
