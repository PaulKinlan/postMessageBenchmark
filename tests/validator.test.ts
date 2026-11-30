import { describe, expect, it } from "vitest";
import { validateRunSubmission, validateSessionRequest } from "../worker/validator.ts";

function makeValidPayload(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: "pbs_1234567890abcdef",
    sessionSignature: "a".repeat(64),
    suiteVersion: "1.0.0",
    preset: "quick",
    isolationMode: "isolated",
    clientElapsedMs: 1200,
    envInfo: {
      browserFamily: "Chrome",
      browserVersion: "130",
      osFamily: "macOS",
      deviceClass: "desktop",
      hardwareConcurrency: 8,
      crossOriginIsolated: true,
      timerResolutionUs: 5,
      visibilityChanges: 0,
      capabilities: { worker: true, sharedArrayBuffer: true },
    },
    cases: [
      {
        caseId: "worker.postmessage-clone",
        variant: "default",
        payloadBytes: 64,
        iterations: 10,
        status: "ok",
        minMs: 0.08,
        p50Ms: 0.14,
        p95Ms: 0.25,
        p99Ms: 0.31,
        maxMs: 0.35,
        meanMs: 0.16,
        iqrMs: 0.05,
        madMs: 0.02,
        sendBlockP50Ms: 0.02,
        throughputMbps: 0.44,
        proofDigest: "0123456789abcdef",
      },
    ],
    summary: { totalCases: 1, passedCases: 1 },
    ...overrides,
  };
}

describe("worker/validator schema and invariant enforcement", () => {
  it("accepts valid session requests and run payloads", () => {
    expect(validateSessionRequest({ isolationMode: "isolated", suiteVersion: "1.0.0" })).toEqual({
      ok: true,
      isolationMode: "isolated",
      suiteVersion: "1.0.0",
    });

    const runRes = validateRunSubmission(makeValidPayload());
    expect(runRes.ok).toBe(true);
  });

  it("rejects unknown caseIds", () => {
    const payload = makeValidPayload({
      cases: [
        {
          caseId: "invented.benchmark",
          payloadBytes: 64,
          iterations: 5,
          status: "ok",
          minMs: 0.1,
          p50Ms: 0.1,
          p95Ms: 0.1,
          p99Ms: 0.1,
          maxMs: 0.1,
          meanMs: 0.1,
          proofDigest: "0123456789abcdef",
        },
      ],
    });
    const res = validateRunSubmission(payload);
    expect(res.ok).toBe(false);
  });

  it("rejects percentile ordering violations (p95 < p50)", () => {
    const payload = makeValidPayload();
    (payload.cases[0] as Record<string, unknown>).p95Ms = 0.05;
    const res = validateRunSubmission(payload);
    expect(res.ok).toBe(false);
  });

  it("rejects duplicate (caseId, variant, payloadBytes) entries", () => {
    const base = makeValidPayload();
    base.cases.push({ ...base.cases[0] });
    const res = validateRunSubmission(base);
    expect(res.ok).toBe(false);
  });

  it("rejects non-finite numbers and invalid proofDigest formats", () => {
    const payload = makeValidPayload();
    (payload.cases[0] as Record<string, unknown>).proofDigest = "not-hex";
    expect(validateRunSubmission(payload).ok).toBe(false);

    const payloadInf = makeValidPayload();
    (payloadInf.cases[0] as Record<string, unknown>).maxMs = Number.NaN;
    expect(validateRunSubmission(payloadInf).ok).toBe(false);
  });
});
