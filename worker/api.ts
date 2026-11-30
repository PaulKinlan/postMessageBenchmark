import { D1BenchStore } from "./d1-store.ts";
import {
  type AppEnv,
  type ServerMode,
  buildSessionCanonicalString,
  getSigningKey,
  hashClientIp,
  parseUserAgent,
  sha256Hex,
  signHmacHex,
  verifyBearerToken,
  verifySubmissionIntegrity,
} from "./integrity.ts";
import {
  MAX_RUN_BYTES,
  MAX_SESSION_REQ_BYTES,
  readBodyWithLimit,
  validateRunSubmission,
  validateSessionRequest,
} from "./validator.ts";

const SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes
const SESSION_RATE_LIMIT = 40;
const RUN_RATE_LIMIT = 30;
const RATE_WINDOW_MS = 60 * 60 * 1000; // 1 hour

function jsonApi(data: unknown, status = 200): Response {
  return new Response(`${JSON.stringify(data)}\n`, {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function randomHex(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export async function handleApiRoute(
  request: Request,
  url: URL,
  env: AppEnv,
  serverMode: ServerMode,
): Promise<Response | null> {
  const path = url.pathname;
  if (!path.startsWith("/api/v1/")) {
    return null;
  }

  const store = env.DB ? new D1BenchStore(env.DB) : null;

  // ── GET /api/v1/health ──
  if (path === "/api/v1/health") {
    if (request.method !== "GET") {
      return jsonApi({ error: "Method not allowed" }, 405);
    }
    const health = store ? await store.health() : { ok: false, latencyMs: 0 };
    return jsonApi({
      ok: health.ok,
      storage: "d1",
      d1: health.ok ? "connected" : "unavailable",
      latencyMs: health.latencyMs,
      mode: serverMode,
      suiteVersion: env.SUITE_VERSION || "1.0.0",
    });
  }

  // ── GET /api/v1/config ──
  if (path === "/api/v1/config") {
    if (request.method !== "GET") {
      return jsonApi({ error: "Method not allowed" }, 405);
    }
    return jsonApi({
      suiteVersion: env.SUITE_VERSION || "1.0.0",
      serverMode,
      peerOrigin: (env.PEER_ORIGIN ?? "").trim(),
      oacPeerOrigin: (env.OAC_PEER_ORIGIN ?? "").trim(),
      crossSitePeerOrigin: (env.CROSS_SITE_PEER_ORIGIN ?? "").trim(),
      turnstileSiteKey: (env.TURNSTILE_SITE_KEY ?? "").trim(),
      turnstileRequired: Boolean(env.TURNSTILE_SECRET && env.TURNSTILE_SECRET.trim().length > 0),
      isolationModes: ["isolated", "standard"],
    });
  }

  if (!store) {
    return jsonApi({ error: "D1 database binding unavailable" }, 503);
  }

  // ── POST /api/v1/sessions ──
  if (path === "/api/v1/sessions") {
    if (request.method !== "POST") {
      return jsonApi({ error: "Method not allowed" }, 405);
    }

    const signingKey = getSigningKey(env, serverMode);
    if (!signingKey) {
      return jsonApi(
        { error: "SESSION_SIGNING_KEY is not configured for public ingestion." },
        503,
      );
    }

    const bodyRead = await readBodyWithLimit(request, MAX_SESSION_REQ_BYTES);
    if (!bodyRead.ok) {
      return jsonApi({ error: bodyRead.error }, bodyRead.status);
    }

    let parsedBody: unknown = {};
    if (bodyRead.text.trim().length > 0) {
      try {
        parsedBody = JSON.parse(bodyRead.text);
      } catch {
        return jsonApi({ error: "Invalid JSON body." }, 400);
      }
    }

    const validated = validateSessionRequest(parsedBody);
    if (!validated.ok) {
      return jsonApi({ error: validated.error }, 400);
    }

    const ipHash = await hashClientIp(request, env, serverMode);
    const nowMs = Date.now();
    const rate = await store.checkAndIncrementRateLimit(
      `sess:${ipHash}`,
      SESSION_RATE_LIMIT,
      RATE_WINDOW_MS,
      nowMs,
    );
    if (!rate.allowed) {
      return jsonApi({ error: "Rate limit exceeded for benchmark sessions." }, 429);
    }

    const parsedUa = parseUserAgent(request);
    const sessionId = `pbs_${crypto.randomUUID().replace(/-/g, "")}`;
    const workSeed = randomHex(16);
    const issuedAtMs = nowMs;
    const expiresAtMs = nowMs + SESSION_TTL_MS;

    const canonical = buildSessionCanonicalString({
      sessionId,
      workSeed,
      issuedAtMs,
      expiresAtMs,
      uaFamily: parsedUa.browserFamily,
      isolationMode: validated.isolationMode,
    });
    const signature = await signHmacHex(signingKey, canonical);

    await store.createSession({
      session_id: sessionId,
      work_seed: workSeed,
      issued_at_ms: issuedAtMs,
      expires_at_ms: expiresAtMs,
      redeemed_at_ms: null,
      ip_hash: ipHash,
      ua_family: parsedUa.browserFamily,
      suite_version: validated.suiteVersion,
      isolation_mode: validated.isolationMode,
      signature,
    });

    return jsonApi(
      {
        sessionId,
        workSeed,
        issuedAtMs,
        expiresAtMs,
        isolationMode: validated.isolationMode,
        signature,
        observedBrowser: {
          browserFamily: parsedUa.browserFamily,
          browserVersion: parsedUa.browserVersion,
          osFamily: parsedUa.osFamily,
          deviceClass: parsedUa.deviceClass,
        },
      },
      201,
    );
  }

  // ── /api/v1/runs ──
  if (path === "/api/v1/runs") {
    if (request.method === "POST") {
      return handlePostRun(request, env, serverMode, store);
    }
    if (request.method === "GET") {
      return handleListRuns(url, store);
    }
    return jsonApi({ error: "Method not allowed" }, 405);
  }

  // ── GET /api/v1/runs/:id ──
  if (path.startsWith("/api/v1/runs/") && path.length > "/api/v1/runs/".length) {
    if (request.method !== "GET") {
      return jsonApi({ error: "Method not allowed" }, 405);
    }
    const runId = path.slice("/api/v1/runs/".length);
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(runId)) {
      return jsonApi({ error: "Invalid runId format." }, 400);
    }
    const run = await store.getRunById(runId);
    if (!run) {
      return jsonApi({ error: "Run not found." }, 404);
    }
    return jsonApi(run);
  }

  // ── GET /api/v1/summaries ──
  if (path === "/api/v1/summaries") {
    if (request.method !== "GET") {
      return jsonApi({ error: "Method not allowed" }, 405);
    }
    const trustTier = url.searchParams.get("trustTier") || undefined;
    const browserFamily = url.searchParams.get("browserFamily") || undefined;
    const isolationMode = url.searchParams.get("isolationMode") || undefined;
    const category = url.searchParams.get("category") || undefined;
    const includeFlagged = url.searchParams.get("includeFlagged") === "true";

    const data = await store.getSummaries({
      trustTier,
      browserFamily,
      isolationMode,
      category,
      includeFlagged,
    });
    return jsonApi(data);
  }

  return jsonApi({ error: "Unknown API route" }, 404);
}

async function handlePostRun(
  request: Request,
  env: AppEnv,
  serverMode: ServerMode,
  store: D1BenchStore,
): Promise<Response> {
  const authHeader = request.headers.get("authorization");
  let isCiAuthenticated = false;
  if (authHeader !== null) {
    const expectedToken = env.REPORTER_TOKEN?.trim();
    if (!expectedToken || !(await verifyBearerToken(authHeader, expectedToken))) {
      return jsonApi({ error: "Unauthorized reporter token." }, 401);
    }
    isCiAuthenticated = true;
  }

  const bodyRead = await readBodyWithLimit(request, MAX_RUN_BYTES);
  if (!bodyRead.ok) {
    return jsonApi({ error: bodyRead.error }, bodyRead.status);
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(bodyRead.text);
  } catch {
    return jsonApi({ error: "Invalid JSON payload." }, 400);
  }

  const validated = validateRunSubmission(parsedBody);
  if (!validated.ok) {
    return jsonApi({ error: validated.error }, 400);
  }

  const ipHash = await hashClientIp(request, env, serverMode);
  const nowMs = Date.now();
  if (!isCiAuthenticated) {
    const rate = await store.checkAndIncrementRateLimit(
      `run:${ipHash}`,
      RUN_RATE_LIMIT,
      RATE_WINDOW_MS,
      nowMs,
    );
    if (!rate.allowed) {
      return jsonApi({ error: "Rate limit exceeded for benchmark submissions." }, 429);
    }
  }

  const payloadSha256 = await sha256Hex(bodyRead.bytes);
  const existingRunId = await store.findRunByPayloadSha(payloadSha256);
  if (existingRunId) {
    return jsonApi(
      {
        error: "Duplicate run payload already stored.",
        runId: existingRunId,
      },
      409,
    );
  }

  const session = validated.data.sessionId
    ? await store.getSession(validated.data.sessionId)
    : null;
  const parsedUa = parseUserAgent(request);

  const verdict = await verifySubmissionIntegrity({
    request,
    env,
    serverMode,
    session,
    payload: validated.data,
    parsedUa,
    isCiAuthenticated,
    serverNowMs: nowMs,
  });

  if (!verdict.accepted) {
    return jsonApi(
      {
        error: verdict.reason ?? "Submission rejected by integrity verifier.",
        code: verdict.code ?? "INTEGRITY_REJECTED",
        flags: verdict.integrityFlags,
      },
      verdict.httpStatus ?? 422,
    );
  }

  const runId = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const createdAt = new Date(nowMs).toISOString();

  const browserFamily =
    parsedUa.browserFamily !== "Unknown"
      ? parsedUa.browserFamily
      : validated.data.envInfo.browserFamily || "Unknown";
  const browserVersion =
    parsedUa.browserVersion !== "0"
      ? parsedUa.browserVersion
      : validated.data.envInfo.browserVersion || "0";
  const osFamily =
    parsedUa.osFamily !== "Unknown"
      ? parsedUa.osFamily
      : validated.data.envInfo.osFamily || "Unknown";
  const deviceClass =
    parsedUa.deviceClass !== "desktop"
      ? parsedUa.deviceClass
      : validated.data.envInfo.deviceClass || parsedUa.deviceClass;

  const insertResult = await store.insertRunWithMetrics({
    run: {
      runId,
      sessionId: validated.data.sessionId,
      payloadSha256,
      createdAt,
      suiteVersion: validated.data.suiteVersion,
      preset: validated.data.preset,
      trustTier: verdict.trustTier,
      integrityScore: verdict.integrityScore,
      integrityFlags: verdict.integrityFlags,
      browserFamily,
      browserVersion,
      osFamily,
      deviceClass,
      hardwareConcurrency: validated.data.envInfo.hardwareConcurrency ?? null,
      isolationMode: validated.data.isolationMode,
      crossOriginIsolated: validated.data.envInfo.crossOriginIsolated,
      timerResolutionUs: validated.data.envInfo.timerResolutionUs,
      visibilityChanges: validated.data.envInfo.visibilityChanges,
      serverElapsedMs: verdict.serverElapsedMs,
      clientElapsedMs: validated.data.clientElapsedMs,
      ipHash,
      userAgent: parsedUa.userAgent,
      capabilities: validated.data.envInfo.capabilities,
      summary: validated.data.summary,
    },
    payloadJson: bodyRead.text,
    cases: validated.data.cases,
    caseProofMap: verdict.caseProofMap,
    redeemSessionAtMs: !isCiAuthenticated && validated.data.sessionId ? nowMs : null,
  });

  if (!insertResult.ok) {
    return jsonApi(
      { error: insertResult.conflict, code: "SESSION_REPLAYED" },
      409,
    );
  }

  console.log(
    JSON.stringify({
      event: "benchmark_run_stored",
      runId,
      trustTier: verdict.trustTier,
      integrityScore: verdict.integrityScore,
      flags: verdict.integrityFlags,
      browserFamily,
      isolationMode: validated.data.isolationMode,
      caseCount: validated.data.cases.length,
    }),
  );

  return jsonApi(
    {
      runId,
      createdAt,
      trustTier: verdict.trustTier,
      integrityScore: verdict.integrityScore,
      integrityFlags: verdict.integrityFlags,
      serverElapsedMs: verdict.serverElapsedMs,
      url: `/results/#run=${runId}`,
    },
    201,
  );
}

async function handleListRuns(url: URL, store: D1BenchStore): Promise<Response> {
  const limitRaw = Number.parseInt(url.searchParams.get("limit") ?? "25", 10);
  const offsetRaw = Number.parseInt(url.searchParams.get("offset") ?? "0", 10);
  const limit = Number.isFinite(limitRaw) ? Math.min(100, Math.max(1, limitRaw)) : 25;
  const offset = Number.isFinite(offsetRaw) ? Math.max(0, offsetRaw) : 0;

  const trustTier = url.searchParams.get("trustTier") || undefined;
  const browserFamily = url.searchParams.get("browserFamily") || undefined;
  const osFamily = url.searchParams.get("osFamily") || undefined;
  const isolationMode = url.searchParams.get("isolationMode") || undefined;
  const includeFlagged = url.searchParams.get("includeFlagged") === "true";

  const data = await store.listRuns({
    trustTier,
    browserFamily,
    osFamily,
    isolationMode,
    includeFlagged,
    limit,
    offset,
  });

  return jsonApi({
    runs: data.runs,
    total: data.total,
    limit,
    offset,
  });
}
