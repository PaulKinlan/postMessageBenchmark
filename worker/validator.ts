import { getCaseDefinition } from "../shared/catalog.js";
import { validateDistributionInvariants } from "../shared/stats.js";
import type { ValidatedCaseInput, ValidatedRunInput } from "./integrity.ts";

export const MAX_RUN_BYTES = 512 * 1024;
export const MAX_SESSION_REQ_BYTES = 8 * 1024;

const ALLOWED_STATUSES = new Set(["ok", "unsupported", "skipped", "error"]);
const ALLOWED_PRESETS = new Set(["quick", "standard", "deep", "custom", "manual"]);

/**
 * Stream request body up to maxBytes without unbounded memory buffering.
 */
export async function readBodyWithLimit(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string; bytes: Uint8Array } | { ok: false; status: number; error: string }> {
  if (!request.body) {
    return { ok: true, text: "", bytes: new Uint8Array(0) };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false, status: 413, error: `Request body exceeds ${maxBytes} bytes limit.` };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400, error: "Failed to read request body." };
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return {
    ok: true,
    text: new TextDecoder().decode(merged),
    bytes: merged,
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isFiniteNonNeg(v: unknown, max = 600_000): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max;
}

export function validateSessionRequest(
  body: unknown,
): { ok: true; isolationMode: "isolated" | "standard"; suiteVersion: string } | { ok: false; error: string } {
  if (!isPlainObject(body)) {
    return { ok: false, error: "Session request body must be a JSON object." };
  }
  const isolationMode = body.isolationMode === "standard" ? "standard" : body.isolationMode === "isolated" ? "isolated" : null;
  if (!isolationMode) {
    return { ok: false, error: "isolationMode must be 'isolated' or 'standard'." };
  }
  const suiteVersion = typeof body.suiteVersion === "string" && /^[0-9]+\.[0-9]+\.[0-9]+$/.test(body.suiteVersion)
    ? body.suiteVersion
    : "1.0.0";
  return { ok: true, isolationMode, suiteVersion };
}

export function validateRunSubmission(
  body: unknown,
): { ok: true; data: ValidatedRunInput } | { ok: false; error: string } {
  if (!isPlainObject(body)) {
    return { ok: false, error: "Run payload must be a JSON object." };
  }

  const sessionId =
    body.sessionId === null || body.sessionId === undefined
      ? null
      : typeof body.sessionId === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(body.sessionId)
        ? body.sessionId
        : null;
  if (body.sessionId !== undefined && body.sessionId !== null && sessionId === null) {
    return { ok: false, error: "Invalid sessionId format." };
  }

  const sessionSignature =
    body.sessionSignature === null || body.sessionSignature === undefined
      ? null
      : typeof body.sessionSignature === "string" && /^[a-f0-9]{64}$/.test(body.sessionSignature)
        ? body.sessionSignature
        : null;
  if (body.sessionSignature !== undefined && body.sessionSignature !== null && sessionSignature === null) {
    return { ok: false, error: "Invalid sessionSignature format." };
  }

  const turnstileToken =
    typeof body.turnstileToken === "string" && body.turnstileToken.length <= 2048
      ? body.turnstileToken
      : null;

  const suiteVersion = typeof body.suiteVersion === "string" ? body.suiteVersion.slice(0, 32) : "";
  if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(suiteVersion)) {
    return { ok: false, error: "Invalid suiteVersion." };
  }

  const preset = typeof body.preset === "string" && ALLOWED_PRESETS.has(body.preset) ? body.preset : null;
  if (!preset) {
    return { ok: false, error: "Invalid preset." };
  }

  const isolationMode =
    body.isolationMode === "isolated" || body.isolationMode === "standard" ? body.isolationMode : null;
  if (!isolationMode) {
    return { ok: false, error: "isolationMode must be 'isolated' or 'standard'." };
  }

  if (!isFiniteNonNeg(body.clientElapsedMs, 3_600_000)) {
    return { ok: false, error: "clientElapsedMs must be a finite non-negative number." };
  }

  if (!isPlainObject(body.envInfo)) {
    return { ok: false, error: "envInfo must be an object." };
  }
  const envRaw = body.envInfo;
  if (typeof envRaw.crossOriginIsolated !== "boolean") {
    return { ok: false, error: "envInfo.crossOriginIsolated must be boolean." };
  }
  const timerResolutionUs =
    envRaw.timerResolutionUs === null || envRaw.timerResolutionUs === undefined
      ? null
      : isFiniteNonNeg(envRaw.timerResolutionUs, 1_000_000)
        ? envRaw.timerResolutionUs
        : null;
  if (envRaw.timerResolutionUs !== undefined && envRaw.timerResolutionUs !== null && timerResolutionUs === null) {
    return { ok: false, error: "Invalid envInfo.timerResolutionUs." };
  }
  const visibilityChanges =
    typeof envRaw.visibilityChanges === "number" &&
    Number.isInteger(envRaw.visibilityChanges) &&
    envRaw.visibilityChanges >= 0 &&
    envRaw.visibilityChanges <= 10000
      ? envRaw.visibilityChanges
      : 0;
  const hardwareConcurrency =
    typeof envRaw.hardwareConcurrency === "number" &&
    Number.isInteger(envRaw.hardwareConcurrency) &&
    envRaw.hardwareConcurrency >= 1 &&
    envRaw.hardwareConcurrency <= 512
      ? envRaw.hardwareConcurrency
      : null;

  const capabilities: Record<string, boolean> = {};
  if (isPlainObject(envRaw.capabilities)) {
    for (const [k, v] of Object.entries(envRaw.capabilities)) {
      if (/^[a-zA-Z0-9_.-]{1,48}$/.test(k) && typeof v === "boolean") {
        capabilities[k] = v;
      }
    }
  }

  if (!Array.isArray(body.cases) || body.cases.length === 0 || body.cases.length > 500) {
    return { ok: false, error: "cases must be a non-empty array with at most 500 items." };
  }

  const cases: ValidatedCaseInput[] = [];
  const seenKeys = new Set<string>();
  for (let i = 0; i < body.cases.length; i++) {
    const rawCase = body.cases[i];
    if (!isPlainObject(rawCase)) {
      return { ok: false, error: `cases[${i}] must be an object.` };
    }
    if (typeof rawCase.caseId !== "string") {
      return { ok: false, error: `cases[${i}].caseId must be a string.` };
    }
    const def = getCaseDefinition(rawCase.caseId);
    if (!def) {
      return { ok: false, error: `cases[${i}].caseId '${rawCase.caseId}' is not in BENCHMARK_CATALOG.` };
    }

    const variant =
      typeof rawCase.variant === "string" && /^[a-z0-9._-]{1,48}$/.test(rawCase.variant)
        ? rawCase.variant
        : "default";

    const status = typeof rawCase.status === "string" && ALLOWED_STATUSES.has(rawCase.status) ? rawCase.status : null;
    if (!status) {
      return { ok: false, error: `cases[${i}].status is invalid.` };
    }

    if (
      typeof rawCase.payloadBytes !== "number" ||
      !Number.isInteger(rawCase.payloadBytes) ||
      rawCase.payloadBytes < 0 ||
      rawCase.payloadBytes > 64 * 1024 * 1024
    ) {
      return { ok: false, error: `cases[${i}].payloadBytes is invalid.` };
    }

    const dedupKey = `${def.caseId}|${variant}|${rawCase.payloadBytes}`;
    if (seenKeys.has(dedupKey)) {
      return { ok: false, error: `Duplicate case entry '${dedupKey}'.` };
    }
    seenKeys.add(dedupKey);

    const iterations =
      typeof rawCase.iterations === "number" &&
      Number.isInteger(rawCase.iterations) &&
      rawCase.iterations >= 0 &&
      rawCase.iterations <= 5000
        ? rawCase.iterations
        : -1;
    if (iterations < 0) {
      return { ok: false, error: `cases[${i}].iterations is invalid.` };
    }

    let minMs: number | null = null;
    let p50Ms: number | null = null;
    let p95Ms: number | null = null;
    let p99Ms: number | null = null;
    let maxMs: number | null = null;
    let meanMs: number | null = null;
    let iqrMs: number | null = null;
    let madMs: number | null = null;
    let sendBlockP50Ms: number | null = null;
    let throughputMbps: number | null = null;
    let proofDigest: string | null = null;

    if (status === "ok") {
      const distCheck = validateDistributionInvariants(rawCase);
      if (!distCheck.valid) {
        return { ok: false, error: `cases[${i}] (${rawCase.caseId}): ${distCheck.reason}` };
      }
      minMs = rawCase.minMs as number;
      p50Ms = rawCase.p50Ms as number;
      p95Ms = rawCase.p95Ms as number;
      p99Ms = rawCase.p99Ms as number;
      maxMs = rawCase.maxMs as number;
      meanMs = rawCase.meanMs as number;
      iqrMs = isFiniteNonNeg(rawCase.iqrMs) ? rawCase.iqrMs : 0;
      madMs = isFiniteNonNeg(rawCase.madMs) ? rawCase.madMs : 0;
      sendBlockP50Ms = isFiniteNonNeg(rawCase.sendBlockP50Ms) ? rawCase.sendBlockP50Ms : null;
      throughputMbps = isFiniteNonNeg(rawCase.throughputMbps, 1_000_000) ? rawCase.throughputMbps : null;

      if (rawCase.proofDigest !== null && rawCase.proofDigest !== undefined) {
        if (typeof rawCase.proofDigest !== "string" || !/^[a-f0-9]{16}$/.test(rawCase.proofDigest)) {
          return { ok: false, error: `cases[${i}].proofDigest must be a 16-char hex string.` };
        }
        proofDigest = rawCase.proofDigest;
      }
    }

    const meta = isPlainObject(rawCase.meta) ? rawCase.meta : null;

    cases.push({
      caseId: def.caseId,
      variant,
      category: def.category,
      scope: def.scope,
      payloadBytes: rawCase.payloadBytes,
      iterations,
      status,
      minMs,
      p50Ms,
      p95Ms,
      p99Ms,
      maxMs,
      meanMs,
      iqrMs,
      madMs,
      sendBlockP50Ms,
      throughputMbps,
      proofDigest,
      meta,
    });
  }

  const summary = isPlainObject(body.summary) ? body.summary : {};

  return {
    ok: true,
    data: {
      sessionId,
      sessionSignature,
      turnstileToken,
      suiteVersion,
      preset,
      isolationMode,
      clientElapsedMs: body.clientElapsedMs,
      envInfo: {
        browserFamily: typeof envRaw.browserFamily === "string" ? envRaw.browserFamily.slice(0, 48) : undefined,
        browserVersion: typeof envRaw.browserVersion === "string" ? envRaw.browserVersion.slice(0, 32) : undefined,
        osFamily: typeof envRaw.osFamily === "string" ? envRaw.osFamily.slice(0, 32) : undefined,
        deviceClass: typeof envRaw.deviceClass === "string" ? envRaw.deviceClass.slice(0, 24) : undefined,
        hardwareConcurrency,
        crossOriginIsolated: envRaw.crossOriginIsolated,
        timerResolutionUs,
        visibilityChanges,
        capabilities,
      },
      cases,
      summary,
    },
  };
}
