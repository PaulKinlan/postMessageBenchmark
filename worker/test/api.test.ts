import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { expectedDeterministicCaseProof } from "../../shared/proof.js";

async function issueSession(isolationMode: "isolated" | "standard" = "isolated", ua = "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36") {
  const resp = await SELF.fetch("https://example.com/api/v1/sessions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": ua,
    },
    body: JSON.stringify({ isolationMode, suiteVersion: "1.0.0" }),
  });
  expect(resp.status).toBe(201);
  return (await resp.json()) as {
    sessionId: string;
    workSeed: string;
    issuedAtMs: number;
    expiresAtMs: number;
    signature: string;
  };
}

function buildVerifiedRunBody(session: Awaited<ReturnType<typeof issueSession>>, overrides: Record<string, unknown> = {}) {
  const caseId = "worker.postmessage-clone";
  const payloadBytes = 64;
  const iterations = 10;
  const proofDigest = expectedDeterministicCaseProof(session.workSeed, caseId, payloadBytes, iterations, "bytes");

  const xferCaseId = "worker.postmessage-transfer";
  const xferBytes = 1048576;
  const xferProof = expectedDeterministicCaseProof(session.workSeed, xferCaseId, xferBytes, iterations, "bytes");

  return {
    sessionId: session.sessionId,
    sessionSignature: session.signature,
    suiteVersion: "1.0.0",
    preset: "quick",
    isolationMode: "isolated",
    clientElapsedMs: 25,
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
        caseId,
        variant: "default",
        payloadBytes,
        iterations,
        status: "ok",
        minMs: 0.08,
        p50Ms: 0.14,
        p95Ms: 0.22,
        p99Ms: 0.26,
        maxMs: 0.28,
        meanMs: 0.15,
        iqrMs: 0.04,
        madMs: 0.02,
        sendBlockP50Ms: 0.01,
        throughputMbps: null,
        proofDigest,
      },
      {
        caseId: xferCaseId,
        variant: "default",
        payloadBytes: xferBytes,
        iterations,
        status: "ok",
        minMs: 0.12,
        p50Ms: 0.19,
        p95Ms: 0.28,
        p99Ms: 0.31,
        maxMs: 0.34,
        meanMs: 0.2,
        iqrMs: 0.05,
        madMs: 0.02,
        sendBlockP50Ms: 0.01,
        throughputMbps: 5263.16,
        proofDigest: xferProof,
        meta: { detachedVerified: true },
      },
    ],
    summary: { totalCases: 2, passedCases: 2 },
    ...overrides,
  };
}

describe("Worker API + D1 Persistence + Anti-Spoofing", () => {
  it("reports healthy D1 status and suite config", async () => {
    const health = await SELF.fetch("https://example.com/api/v1/health");
    expect(health.status).toBe(200);
    const hJson = (await health.json()) as { ok: boolean; d1: string };
    expect(hJson.ok).toBe(true);
    expect(hJson.d1).toBe("connected");

    const cfg = await SELF.fetch("https://example.com/api/v1/config");
    expect(cfg.status).toBe(200);
    const cJson = (await cfg.json()) as {
      suiteVersion: string;
      isolationModes: string[];
      peerOrigin: string;
      oacPeerOrigin: string;
      crossSitePeerOrigin: string;
    };
    expect(cJson.suiteVersion).toBe("1.0.0");
    expect(cJson.isolationModes).toEqual(["isolated", "standard"]);
    expect(cJson.peerOrigin).toBe("https://postmessage-benchmark-peer.kinlan-test.workers.dev");
    expect(cJson.oacPeerOrigin).toBe("https://postmessage-benchmark-oac.kinlan-test.workers.dev");
    expect(cJson.crossSitePeerOrigin).toBe("https://postmessage-bench-etld.pages.dev");
  });

  it("stores a valid signed session run and rejects replay of the same session", async () => {
    const session = await issueSession();
    const body = buildVerifiedRunBody(session);

    const postResp = await SELF.fetch("https://example.com/api/v1/runs", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36",
      },
      body: JSON.stringify(body),
    });
    expect(postResp.status).toBe(201);
    const created = (await postResp.json()) as {
      runId: string;
      trustTier: string;
      integrityScore: number;
    };
    expect(created.trustTier).toBe("local-dev");
    expect(created.integrityScore).toBe(100);

    // Fetch single stored run
    const getResp = await SELF.fetch(`https://example.com/api/v1/runs/${created.runId}`);
    expect(getResp.status).toBe(200);
    const stored = (await getResp.json()) as { cases: Array<{ proofVerified: boolean }> };
    expect(stored.cases).toHaveLength(2);
    expect(stored.cases.every((c) => c.proofVerified)).toBe(true);

    // Replay same session with slightly modified payload -> 409 SESSION_REPLAYED
    const replayBody = buildVerifiedRunBody(session, { clientElapsedMs: 30 });
    const replayResp = await SELF.fetch("https://example.com/api/v1/runs", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36",
      },
      body: JSON.stringify(replayBody),
    });
    expect(replayResp.status).toBe(409);
  });

  it("rejects tampered session signature (403), wall-clock cheating (422), and forged proofDigest (422)", async () => {
    const session = await issueSession();

    // 1. Tampered signature
    const badSigBody = buildVerifiedRunBody(session, { sessionSignature: "f".repeat(64) });
    const badSigResp = await SELF.fetch("https://example.com/api/v1/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(badSigBody),
    });
    expect(badSigResp.status).toBe(403);

    // 2. Wall-clock cheating (claims 25,000 ms elapsed only milliseconds after session issued)
    const cheatClockBody = buildVerifiedRunBody(session, { clientElapsedMs: 25000 });
    const cheatClockResp = await SELF.fetch("https://example.com/api/v1/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(cheatClockBody),
    });
    expect(cheatClockResp.status).toBe(422);

    // 3. Forged proofDigest
    const forgedProofBody = buildVerifiedRunBody(session);
    forgedProofBody.cases[0].proofDigest = "0000000000000000";
    const forgedResp = await SELF.fetch("https://example.com/api/v1/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(forgedProofBody),
    });
    expect(forgedResp.status).toBe(422);
    const forgedErr = (await forgedResp.json()) as { code: string };
    expect(forgedErr.code).toBe("PROOF_MISMATCH");
  });

  it("flags physically inconsistent or visibility-tainted runs and excludes them from default summaries", async () => {
    const session = await issueSession();
    const tainted = buildVerifiedRunBody(session, {
      envInfo: {
        browserFamily: "Firefox", // UA mismatch vs Chrome header below!
        browserVersion: "131",
        osFamily: "macOS",
        deviceClass: "desktop",
        hardwareConcurrency: 8,
        crossOriginIsolated: false,
        timerResolutionUs: 0.4,
        visibilityChanges: 2,
        capabilities: { worker: true },
      },
    });
    tainted.cases[0].p50Ms = 0.0001; // implausible cross-thread RTT
    tainted.cases[0].minMs = 0.0001;
    tainted.cases[0].meanMs = 0.0001;

    const beforeSum = await SELF.fetch("https://example.com/api/v1/summaries");
    const beforeCount = ((await beforeSum.json()) as { totalMatchingRuns: number }).totalMatchingRuns;

    const resp = await SELF.fetch("https://example.com/api/v1/runs", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36",
      },
      body: JSON.stringify(tainted),
    });
    expect(resp.status).toBe(201);
    const created = (await resp.json()) as { trustTier: string; integrityFlags: string[] };
    expect(created.trustTier).toBe("flagged");
    expect(created.integrityFlags).toContain("ua_mismatch");
    expect(created.integrityFlags).toContain("visibility_tainted");
    expect(created.integrityFlags).toContain("suspicious_timer_precision");
    expect(created.integrityFlags).toContain("implausible_cross_thread_rtt");

    // Flagged runs should NOT increase default summary cohort count
    const afterSum = await SELF.fetch("https://example.com/api/v1/summaries");
    const afterCount = ((await afterSum.json()) as { totalMatchingRuns: number }).totalMatchingRuns;
    expect(afterCount).toBe(beforeCount);

    // Explicitly querying flagged runs finds it stored under server-observed browserFamily ("Chrome")
    const flaggedSum = await SELF.fetch("https://example.com/api/v1/summaries?trustTier=flagged&includeFlagged=true");
    const flaggedJson = (await flaggedSum.json()) as { totalMatchingRuns: number; browsers: string[] };
    expect(flaggedJson.totalMatchingRuns).toBe(1);
    expect(flaggedJson.browsers).toContain("Chrome");
  });

  it("accepts Bearer REPORTER_TOKEN as verified-ci and rejects invalid Bearer token with 401", async () => {
    // Wait: local env in vitest.config.ts has no REPORTER_TOKEN by default unless bound,
    // so check 401 when REPORTER_TOKEN is unset or mismatched, and verify verified-ci when env binding has it!
    const session = await issueSession();
    const body = buildVerifiedRunBody(session);

    const unauth = await SELF.fetch("https://example.com/api/v1/runs", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer wrong-token",
      },
      body: JSON.stringify(body),
    });
    expect(unauth.status).toBe(401);

    const ciResp = await SELF.fetch("https://example.com/api/v1/runs", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-ci-reporter-token",
        "user-agent": "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36",
      },
      body: JSON.stringify(buildVerifiedRunBody(session, { sessionId: null, sessionSignature: null })),
    });
    expect(ciResp.status).toBe(201);
    const ciJson = (await ciResp.json()) as { trustTier: string; integrityScore: number };
    expect(ciJson.trustTier).toBe("verified-ci");
    expect(ciJson.integrityScore).toBe(100);

    // Check D1 schema tables exist directly via env.DB
    const tableCheck = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    ).all<{ name: string }>();
    const names = (tableCheck.results ?? []).map((r) => r.name);
    expect(names).toContain("benchmark_runs");
    expect(names).toContain("benchmark_case_metrics");
    expect(names).toContain("run_sessions");
    expect(names).toContain("rate_limits");
  });
});
