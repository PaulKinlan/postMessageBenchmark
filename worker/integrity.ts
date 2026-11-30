import { getCaseDefinition } from "../shared/catalog.js";
import { expectedDeterministicCaseProof } from "../shared/proof.js";
import { evaluatePhysicalConsistency } from "../shared/stats.js";

export type ServerMode = "local" | "public";
export type TrustTier = "verified-ci" | "attested-browser" | "flagged" | "local-dev";

export interface AppEnv
  extends Omit<
    Env,
    | "SERVER_MODE"
    | "SUITE_VERSION"
    | "PEER_ORIGIN"
    | "OAC_PEER_ORIGIN"
    | "CROSS_SITE_PEER_ORIGIN"
    | "TURNSTILE_SITE_KEY"
    | "TURNSTILE_HOSTNAMES"
  > {
  SERVER_MODE?: string;
  SUITE_VERSION?: string;
  PEER_ORIGIN?: string;
  OAC_PEER_ORIGIN?: string;
  CROSS_SITE_PEER_ORIGIN?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_HOSTNAMES?: string;
  SESSION_SIGNING_KEY?: string;
  REPORTER_TOKEN?: string;
  TURNSTILE_SECRET?: string;
  IP_HASH_SALT?: string;
}

export interface SessionRecord {
  session_id: string;
  work_seed: string;
  issued_at_ms: number;
  expires_at_ms: number;
  redeemed_at_ms: number | null;
  ip_hash: string;
  ua_family: string;
  suite_version: string;
  isolation_mode: string;
  signature: string;
}

export interface ParsedUA {
  browserFamily: string;
  browserVersion: string;
  osFamily: string;
  deviceClass: string;
  userAgent: string;
}

const LOCAL_DEV_SIGNING_KEY = "postbench-local-dev-signing-key-not-for-prod";
const LOCAL_DEV_IP_SALT = "postbench-local-dev-ip-salt";

export function resolveServerMode(raw: string | undefined): ServerMode {
  return raw === "local" ? "local" : "public";
}

export function getSigningKey(env: AppEnv, serverMode: ServerMode): string | null {
  if (typeof env.SESSION_SIGNING_KEY === "string" && env.SESSION_SIGNING_KEY.trim().length > 0) {
    return env.SESSION_SIGNING_KEY.trim();
  }
  if (serverMode === "local") {
    return LOCAL_DEV_SIGNING_KEY;
  }
  return null;
}

function bytesToHex(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = "";
  for (let i = 0; i < arr.length; i++) {
    out += arr[i].toString(16).padStart(2, "0");
  }
  return out;
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const data = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const digest = await crypto.subtle.digest("SHA-256", data);
  return bytesToHex(digest);
}

/**
 * Constant-time equality for non-empty strings using SHA-256 + timingSafeEqual
 * so length differences do not leak timing information or throw.
 */
export async function constantTimeStringEqual(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

export async function verifyBearerToken(authHeader: string | null, expectedToken: string): Promise<boolean> {
  if (!authHeader) return false;
  return constantTimeStringEqual(authHeader, `Bearer ${expectedToken}`);
}

export function buildSessionCanonicalString(params: {
  sessionId: string;
  workSeed: string;
  issuedAtMs: number;
  expiresAtMs: number;
  uaFamily: string;
  isolationMode: string;
}): string {
  return [
    params.sessionId,
    params.workSeed,
    String(params.issuedAtMs),
    String(params.expiresAtMs),
    params.uaFamily,
    params.isolationMode,
  ].join("|");
}

export async function signHmacHex(secret: string, message: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return bytesToHex(sig);
}

export async function verifyHmacHex(secret: string, message: string, providedHex: string): Promise<boolean> {
  const expectedHex = await signHmacHex(secret, message);
  return constantTimeStringEqual(expectedHex, providedHex);
}

export function extractClientIp(request: Request): string {
  const cfIp = request.headers.get("cf-connecting-ip");
  if (cfIp && cfIp.trim()) return cfIp.trim();
  const xff = request.headers.get("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first) return first;
  }
  return "127.0.0.1";
}

export async function hashClientIp(request: Request, env: AppEnv, serverMode: ServerMode): Promise<string> {
  const ip = extractClientIp(request);
  const salt =
    typeof env.IP_HASH_SALT === "string" && env.IP_HASH_SALT.trim().length > 0
      ? env.IP_HASH_SALT.trim()
      : serverMode === "local"
        ? LOCAL_DEV_IP_SALT
        : "postbench-ephemeral-salt";
  const day = new Date().toISOString().slice(0, 10);
  const full = await sha256Hex(`${salt}|${day}|${ip}`);
  return full.slice(0, 24);
}

export function parseUserAgent(request: Request): ParsedUA {
  const ua = (request.headers.get("user-agent") ?? "").slice(0, 512);
  const secChUa = request.headers.get("sec-ch-ua") ?? "";
  const secChPlatform = (request.headers.get("sec-ch-ua-platform") ?? "").replace(/"/g, "");
  const secChMobile = request.headers.get("sec-ch-ua-mobile") ?? "";

  let browserFamily = "Unknown";
  let browserVersion = "0";

  if (/HeadlessChrome\/([\d.]+)/.test(ua)) {
    browserFamily = "HeadlessChrome";
    browserVersion = RegExp.$1;
  } else if (/Edg\/([\d.]+)/.test(ua) || /EdgA\/([\d.]+)/.test(ua) || /EdgiOS\/([\d.]+)/.test(ua)) {
    browserFamily = "Edge";
    browserVersion = RegExp.$1;
  } else if (/OPR\/([\d.]+)/.test(ua)) {
    browserFamily = "Opera";
    browserVersion = RegExp.$1;
  } else if (/Firefox\/([\d.]+)/.test(ua) || /FxiOS\/([\d.]+)/.test(ua)) {
    browserFamily = "Firefox";
    browserVersion = RegExp.$1;
  } else if (/CriOS\/([\d.]+)/.test(ua)) {
    browserFamily = "Chrome";
    browserVersion = RegExp.$1;
  } else if (/Chrome\/([\d.]+)/.test(ua)) {
    browserFamily = "Chrome";
    browserVersion = RegExp.$1;
  } else if (/Version\/([\d.]+).*Safari\//.test(ua)) {
    browserFamily = "Safari";
    browserVersion = RegExp.$1;
  } else if (/Safari\//.test(ua)) {
    browserFamily = "Safari";
  } else if (secChUa.includes("Google Chrome")) {
    browserFamily = "Chrome";
  } else if (secChUa.includes("Microsoft Edge")) {
    browserFamily = "Edge";
  }

  let osFamily = "Unknown";
  if (/iPhone|iPad|iPod/.test(ua) || secChPlatform === "iOS") {
    osFamily = "iOS";
  } else if (/Android/.test(ua) || secChPlatform === "Android") {
    osFamily = "Android";
  } else if (/CrOS/.test(ua) || secChPlatform === "Chrome OS") {
    osFamily = "ChromeOS";
  } else if (/Mac OS X|Macintosh/.test(ua) || secChPlatform === "macOS") {
    osFamily = "macOS";
  } else if (/Windows/.test(ua) || secChPlatform === "Windows") {
    osFamily = "Windows";
  } else if (/Linux/.test(ua) || secChPlatform === "Linux") {
    osFamily = "Linux";
  }

  let deviceClass = "desktop";
  if (secChMobile === "?1" || /Mobile|iPhone|Android.*Mobile/.test(ua)) {
    deviceClass = "mobile";
  } else if (/iPad|Tablet/.test(ua)) {
    deviceClass = "tablet";
  }

  return {
    browserFamily,
    browserVersion: browserVersion.split(".")[0] || "0",
    osFamily,
    deviceClass,
    userAgent: ua || "unknown",
  };
}

export async function verifyTurnstileToken(
  token: string | null | undefined,
  remoteIp: string,
  env: AppEnv,
  serverMode: ServerMode,
): Promise<{ ok: boolean; reason?: string }> {
  const secret = env.TURNSTILE_SECRET?.trim();
  if (!secret) {
    return { ok: true };
  }

  const expectedHostnames = new Set(
    (env.TURNSTILE_HOSTNAMES ?? "")
      .split(",")
      .map((h) => h.trim())
      .filter(Boolean),
  );
  if (serverMode === "local") {
    expectedHostnames.add("localhost");
    expectedHostnames.add("127.0.0.1");
  }

  if (typeof token !== "string" || token.length === 0 || token.length > 2048 || expectedHostnames.size === 0) {
    return { ok: false, reason: "missing or invalid Turnstile token" };
  }

  let result: {
    success?: boolean;
    action?: string;
    hostname?: string;
  };
  try {
    const resp = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(10_000),
      body: new URLSearchParams({
        secret,
        response: token,
        remoteip: remoteIp,
      }),
    });
    if (!resp.ok) {
      return { ok: false, reason: `siteverify HTTP ${resp.status}` };
    }
    result = (await resp.json()) as typeof result;
  } catch {
    return { ok: false, reason: "Turnstile verification network error" };
  }

  if (
    result.success !== true ||
    result.action !== "submit_benchmark" ||
    !result.hostname ||
    !expectedHostnames.has(result.hostname)
  ) {
    return { ok: false, reason: "Turnstile verification rejected" };
  }

  return { ok: true };
}

export interface ValidatedCaseInput {
  caseId: string;
  variant: string;
  category: string;
  scope: string;
  payloadBytes: number;
  iterations: number;
  status: string;
  minMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  maxMs: number | null;
  meanMs: number | null;
  iqrMs: number | null;
  madMs: number | null;
  sendBlockP50Ms: number | null;
  throughputMbps: number | null;
  proofDigest: string | null;
  meta: Record<string, unknown> | null;
}

export interface ValidatedRunInput {
  sessionId: string | null;
  sessionSignature: string | null;
  turnstileToken: string | null;
  suiteVersion: string;
  preset: string;
  isolationMode: "isolated" | "standard";
  clientElapsedMs: number;
  envInfo: {
    browserFamily?: string;
    browserVersion?: string;
    osFamily?: string;
    deviceClass?: string;
    hardwareConcurrency?: number | null;
    crossOriginIsolated: boolean;
    timerResolutionUs: number | null;
    visibilityChanges: number;
    capabilities: Record<string, boolean>;
  };
  cases: ValidatedCaseInput[];
  summary: Record<string, unknown>;
}

export interface IntegrityVerdict {
  accepted: boolean;
  httpStatus?: number;
  code?: string;
  reason?: string;
  trustTier: TrustTier;
  integrityScore: number;
  integrityFlags: string[];
  serverElapsedMs: number | null;
  caseProofMap: Map<string, boolean>;
}

function caseKey(c: ValidatedCaseInput): string {
  return `${c.caseId}|${c.variant}|${c.payloadBytes}`;
}

export async function verifySubmissionIntegrity(params: {
  request: Request;
  env: AppEnv;
  serverMode: ServerMode;
  session: SessionRecord | null;
  payload: ValidatedRunInput;
  parsedUa: ParsedUA;
  isCiAuthenticated: boolean;
  serverNowMs: number;
}): Promise<IntegrityVerdict> {
  const { request, env, serverMode, session, payload, parsedUa, isCiAuthenticated, serverNowMs } = params;
  const flags: string[] = [];
  let score = 100;
  const caseProofMap = new Map<string, boolean>();
  const okCases = payload.cases.filter((c) => c.status === "ok");

  if (okCases.length === 0) {
    return {
      accepted: false,
      httpStatus: 422,
      code: "NO_COMPLETED_CASES",
      reason: "Submission must contain at least one completed benchmark case.",
      trustTier: "flagged",
      integrityScore: 0,
      integrityFlags: ["no_completed_cases"],
      serverElapsedMs: null,
      caseProofMap,
    };
  }

  let serverElapsedMs: number | null = null;

  if (!isCiAuthenticated) {
    if (!payload.sessionId || !payload.sessionSignature) {
      return {
        accepted: false,
        httpStatus: 403,
        code: "SESSION_REQUIRED",
        reason: "Signed benchmark session is required.",
        trustTier: "flagged",
        integrityScore: 0,
        integrityFlags: ["missing_session"],
        serverElapsedMs: null,
        caseProofMap,
      };
    }

    const signingKey = getSigningKey(env, serverMode);
    if (!signingKey) {
      return {
        accepted: false,
        httpStatus: 503,
        code: "SERVER_MISCONFIGURED",
        reason: "SESSION_SIGNING_KEY is required in public mode.",
        trustTier: "flagged",
        integrityScore: 0,
        integrityFlags: ["server_misconfigured"],
        serverElapsedMs: null,
        caseProofMap,
      };
    }

    if (!session) {
      return {
        accepted: false,
        httpStatus: 403,
        code: "SESSION_NOT_FOUND",
        reason: "Unknown benchmark session.",
        trustTier: "flagged",
        integrityScore: 0,
        integrityFlags: ["session_not_found"],
        serverElapsedMs: null,
        caseProofMap,
      };
    }

    if (session.redeemed_at_ms !== null) {
      return {
        accepted: false,
        httpStatus: 409,
        code: "SESSION_REPLAYED",
        reason: "Benchmark session has already been redeemed.",
        trustTier: "flagged",
        integrityScore: 0,
        integrityFlags: ["session_replayed"],
        serverElapsedMs: null,
        caseProofMap,
      };
    }

    if (serverNowMs > session.expires_at_ms) {
      return {
        accepted: false,
        httpStatus: 403,
        code: "SESSION_EXPIRED",
        reason: "Benchmark session expired before submission.",
        trustTier: "flagged",
        integrityScore: 0,
        integrityFlags: ["session_expired"],
        serverElapsedMs: null,
        caseProofMap,
      };
    }

    const canonical = buildSessionCanonicalString({
      sessionId: session.session_id,
      workSeed: session.work_seed,
      issuedAtMs: session.issued_at_ms,
      expiresAtMs: session.expires_at_ms,
      uaFamily: session.ua_family,
      isolationMode: session.isolation_mode,
    });
    const sigValid = await verifyHmacHex(signingKey, canonical, payload.sessionSignature);
    if (!sigValid || !(await constantTimeStringEqual(session.signature, payload.sessionSignature))) {
      return {
        accepted: false,
        httpStatus: 403,
        code: "INVALID_SESSION_SIGNATURE",
        reason: "Session signature verification failed.",
        trustTier: "flagged",
        integrityScore: 0,
        integrityFlags: ["invalid_session_signature"],
        serverElapsedMs: null,
        caseProofMap,
      };
    }

    if (session.isolation_mode !== payload.isolationMode) {
      flags.push("isolation_mode_mismatch");
      score -= 15;
    }

    // Wall-clock envelope validation
    serverElapsedMs = Math.max(0, serverNowMs - session.issued_at_ms);
    if (serverElapsedMs + 250 < payload.clientElapsedMs * 0.75) {
      return {
        accepted: false,
        httpStatus: 422,
        code: "WALL_CLOCK_VIOLATION",
        reason: "Claimed benchmark elapsed duration exceeds server session wall-clock envelope.",
        trustTier: "flagged",
        integrityScore: 0,
        integrityFlags: ["wall_clock_violation"],
        serverElapsedMs,
        caseProofMap,
      };
    }

    // Check aggregate work time vs server elapsed time
    let totalMeasuredMs = 0;
    for (const c of okCases) {
      if (typeof c.meanMs === "number") {
        totalMeasuredMs += c.meanMs * c.iterations;
      }
    }
    if (totalMeasuredMs > serverElapsedMs * 1.5 + 1000) {
      return {
        accepted: false,
        httpStatus: 422,
        code: "SUMMED_TIME_EXCEEDS_WALL_CLOCK",
        reason: "Total reported sample duration exceeds elapsed session time.",
        trustTier: "flagged",
        integrityScore: 0,
        integrityFlags: ["summed_time_exceeds_wall_clock"],
        serverElapsedMs,
        caseProofMap,
      };
    }

    // Turnstile check when configured
    const turnstile = await verifyTurnstileToken(
      payload.turnstileToken,
      extractClientIp(request),
      env,
      serverMode,
    );
    if (!turnstile.ok) {
      return {
        accepted: false,
        httpStatus: 403,
        code: "TURNSTILE_REJECTED",
        reason: turnstile.reason ?? "Turnstile check failed.",
        trustTier: "flagged",
        integrityScore: 0,
        integrityFlags: ["turnstile_rejected"],
        serverElapsedMs,
        caseProofMap,
      };
    }

    // Deterministic proof-of-execution verification for every completed case
    let mismatchCount = 0;
    for (const c of okCases) {
      const def = getCaseDefinition(c.caseId);
      if (!def) continue;
      const expected = expectedDeterministicCaseProof(
        session.work_seed,
        c.caseId,
        c.payloadBytes,
        c.iterations,
        def.proofMode,
        c.variant,
      );
      const matches = typeof c.proofDigest === "string" && c.proofDigest === expected;
      caseProofMap.set(caseKey(c), matches);
      if (!matches) {
        mismatchCount++;
      }
    }

    if (mismatchCount > 0) {
      return {
        accepted: false,
        httpStatus: 422,
        code: "PROOF_MISMATCH",
        reason: `Proof-of-execution digest mismatch on ${mismatchCount} case(s).`,
        trustTier: "flagged",
        integrityScore: 0,
        integrityFlags: ["proof_mismatch"],
        serverElapsedMs,
        caseProofMap,
      };
    }
  } else {
    // CI runs authenticated via REPORTER_TOKEN still record proof status if session provided
    for (const c of okCases) {
      if (session) {
        const def = getCaseDefinition(c.caseId);
        if (def) {
          const expected = expectedDeterministicCaseProof(
            session.work_seed,
            c.caseId,
            c.payloadBytes,
            c.iterations,
            def.proofMode,
            c.variant,
          );
          caseProofMap.set(caseKey(c), typeof c.proofDigest === "string" && c.proofDigest === expected);
        }
      } else {
        caseProofMap.set(caseKey(c), true);
      }
    }
  }

  // UA consistency check (client-claimed browserFamily vs server-observed headers)
  const claimedFamily = payload.envInfo.browserFamily;
  if (
    claimedFamily &&
    parsedUa.browserFamily !== "Unknown" &&
    claimedFamily !== "Unknown" &&
    claimedFamily !== parsedUa.browserFamily &&
    !(claimedFamily === "Chrome" && parsedUa.browserFamily === "HeadlessChrome")
  ) {
    flags.push("ua_mismatch");
    score -= 20;
  }

  // Cross-case physical consistency heuristics
  const physical = evaluatePhysicalConsistency(okCases, payload.envInfo);
  score += physical.scoreDelta;
  for (const f of physical.flags) {
    flags.push(f);
  }

  const clampedScore = Math.max(0, Math.min(100, score));
  let trustTier: TrustTier;
  if (isCiAuthenticated) {
    trustTier = clampedScore < 70 ? "flagged" : "verified-ci";
  } else if (clampedScore < 70 || flags.includes("implausible_cross_thread_rtt") || flags.includes("clone_faster_than_local")) {
    trustTier = "flagged";
  } else if (serverMode === "local") {
    trustTier = "local-dev";
  } else {
    trustTier = "attested-browser";
  }

  return {
    accepted: true,
    trustTier,
    integrityScore: clampedScore,
    integrityFlags: flags,
    serverElapsedMs,
    caseProofMap,
  };
}
