import type { SessionRecord, TrustTier, ValidatedCaseInput } from "./integrity.ts";

export interface StoredRunRecord {
  runId: string;
  sessionId: string | null;
  payloadSha256: string;
  createdAt: string;
  suiteVersion: string;
  preset: string;
  trustTier: TrustTier;
  integrityScore: number;
  integrityFlags: string[];
  browserFamily: string;
  browserVersion: string;
  osFamily: string;
  deviceClass: string;
  hardwareConcurrency: number | null;
  isolationMode: string;
  crossOriginIsolated: boolean;
  timerResolutionUs: number | null;
  visibilityChanges: number;
  serverElapsedMs: number | null;
  clientElapsedMs: number;
  ipHash: string | null;
  userAgent: string;
  capabilities: Record<string, boolean>;
  summary: Record<string, unknown>;
}

export interface RunListFilters {
  trustTier?: string;
  browserFamily?: string;
  osFamily?: string;
  isolationMode?: string;
  includeFlagged?: boolean;
  limit: number;
  offset: number;
}

export interface SummaryFilters {
  trustTier?: string;
  browserFamily?: string;
  isolationMode?: string;
  category?: string;
  includeFlagged?: boolean;
}

function medianSorted(arr: number[]): number {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return Math.round(sorted[mid] * 10000) / 10000;
  return Math.round(((sorted[mid - 1] + sorted[mid]) / 2) * 10000) / 10000;
}

function p95Sorted(arr: number[]): number {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * 0.95));
  return Math.round(sorted[idx] * 10000) / 10000;
}

export class D1BenchStore {
  constructor(private readonly db: D1Database) {}

  async health(): Promise<{ ok: boolean; latencyMs: number }> {
    const start = Date.now();
    try {
      await this.db.prepare("SELECT 1 AS ok").first();
      return { ok: true, latencyMs: Date.now() - start };
    } catch {
      return { ok: false, latencyMs: Date.now() - start };
    }
  }

  async checkAndIncrementRateLimit(
    rateKey: string,
    maxRequests: number,
    windowMs: number,
    nowMs: number,
  ): Promise<{ allowed: boolean; remaining: number }> {
    const row = await this.db
      .prepare("SELECT window_start_ms, request_count FROM rate_limits WHERE rate_key = ?")
      .bind(rateKey)
      .first<{ window_start_ms: number; request_count: number }>();

    if (!row || nowMs - row.window_start_ms >= windowMs) {
      await this.db
        .prepare(
          `INSERT INTO rate_limits (rate_key, window_start_ms, request_count)
           VALUES (?, ?, 1)
           ON CONFLICT(rate_key) DO UPDATE SET window_start_ms = excluded.window_start_ms, request_count = 1`,
        )
        .bind(rateKey, nowMs)
        .run();
      return { allowed: true, remaining: Math.max(0, maxRequests - 1) };
    }

    if (row.request_count >= maxRequests) {
      return { allowed: false, remaining: 0 };
    }

    await this.db
      .prepare("UPDATE rate_limits SET request_count = request_count + 1 WHERE rate_key = ?")
      .bind(rateKey)
      .run();
    return { allowed: true, remaining: Math.max(0, maxRequests - row.request_count - 1) };
  }

  async createSession(session: SessionRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO run_sessions (
           session_id, work_seed, issued_at_ms, expires_at_ms, redeemed_at_ms,
           ip_hash, ua_family, suite_version, isolation_mode, signature
         ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
      )
      .bind(
        session.session_id,
        session.work_seed,
        session.issued_at_ms,
        session.expires_at_ms,
        session.ip_hash,
        session.ua_family,
        session.suite_version,
        session.isolation_mode,
        session.signature,
      )
      .run();
  }

  async getSession(sessionId: string): Promise<SessionRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT session_id, work_seed, issued_at_ms, expires_at_ms, redeemed_at_ms,
                ip_hash, ua_family, suite_version, isolation_mode, signature
         FROM run_sessions WHERE session_id = ?`,
      )
      .bind(sessionId)
      .first<SessionRecord>();
    return row ?? null;
  }

  async findRunByPayloadSha(payloadSha256: string): Promise<string | null> {
    const row = await this.db
      .prepare("SELECT run_id FROM benchmark_runs WHERE payload_sha256 = ?")
      .bind(payloadSha256)
      .first<{ run_id: string }>();
    return row?.run_id ?? null;
  }

  async insertRunWithMetrics(params: {
    run: StoredRunRecord;
    payloadJson: string;
    cases: ValidatedCaseInput[];
    caseProofMap: Map<string, boolean>;
    redeemSessionAtMs: number | null;
  }): Promise<{ ok: true } | { ok: false; conflict: string }> {
    const { run, payloadJson, cases, caseProofMap, redeemSessionAtMs } = params;
    const statements: D1PreparedStatement[] = [];

    if (run.sessionId && redeemSessionAtMs !== null) {
      // Atomic conditional check on session redemption prevents concurrent double-spend.
      const res = await this.db
        .prepare(
          "UPDATE run_sessions SET redeemed_at_ms = ? WHERE session_id = ? AND redeemed_at_ms IS NULL",
        )
        .bind(redeemSessionAtMs, run.sessionId)
        .run();
      if ((res.meta?.changes ?? 0) === 0) {
        return { ok: false, conflict: "Session was already redeemed." };
      }
    }

    statements.push(
      this.db
        .prepare(
          `INSERT INTO benchmark_runs (
             run_id, session_id, payload_sha256, created_at, suite_version, preset,
             trust_tier, integrity_score, integrity_flags_json,
             browser_family, browser_version, os_family, device_class, hardware_concurrency,
             isolation_mode, cross_origin_isolated, timer_resolution_us, visibility_changes,
             server_elapsed_ms, client_elapsed_ms, ip_hash, user_agent,
             capabilities_json, summary_json, payload_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          run.runId,
          run.sessionId,
          run.payloadSha256,
          run.createdAt,
          run.suiteVersion,
          run.preset,
          run.trustTier,
          run.integrityScore,
          JSON.stringify(run.integrityFlags),
          run.browserFamily,
          run.browserVersion,
          run.osFamily,
          run.deviceClass,
          run.hardwareConcurrency,
          run.isolationMode,
          run.crossOriginIsolated ? 1 : 0,
          run.timerResolutionUs,
          run.visibilityChanges,
          run.serverElapsedMs,
          run.clientElapsedMs,
          run.ipHash,
          run.userAgent,
          JSON.stringify(run.capabilities),
          JSON.stringify(run.summary),
          payloadJson,
        ),
    );

    const metricStmt = this.db.prepare(
      `INSERT INTO benchmark_case_metrics (
         run_id, case_id, variant, category, scope, payload_bytes, iterations, status,
         min_ms, p50_ms, p95_ms, p99_ms, max_ms, mean_ms, iqr_ms, mad_ms,
         send_block_p50_ms, throughput_mbps, proof_digest, proof_verified, meta_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    for (const c of cases) {
      const key = `${c.caseId}|${c.variant}|${c.payloadBytes}`;
      const proofVerified = c.status === "ok" && caseProofMap.get(key) === true ? 1 : 0;
      statements.push(
        metricStmt.bind(
          run.runId,
          c.caseId,
          c.variant,
          c.category,
          c.scope,
          c.payloadBytes,
          c.iterations,
          c.status,
          c.minMs,
          c.p50Ms,
          c.p95Ms,
          c.p99Ms,
          c.maxMs,
          c.meanMs,
          c.iqrMs,
          c.madMs,
          c.sendBlockP50Ms,
          c.throughputMbps,
          c.proofDigest,
          proofVerified,
          c.meta ? JSON.stringify(c.meta) : null,
        ),
      );
    }

    await this.db.batch(statements);
    return { ok: true };
  }

  async listRuns(filters: RunListFilters): Promise<{
    runs: Array<Record<string, unknown>>;
    total: number;
  }> {
    const conditions: string[] = [];
    const binds: unknown[] = [];

    if (filters.trustTier) {
      conditions.push("trust_tier = ?");
      binds.push(filters.trustTier);
    } else if (!filters.includeFlagged) {
      conditions.push("trust_tier != 'flagged'");
    }

    if (filters.browserFamily) {
      conditions.push("browser_family = ?");
      binds.push(filters.browserFamily);
    }
    if (filters.osFamily) {
      conditions.push("os_family = ?");
      binds.push(filters.osFamily);
    }
    if (filters.isolationMode) {
      conditions.push("isolation_mode = ?");
      binds.push(filters.isolationMode);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const countRow = await this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM benchmark_runs ${whereClause}`)
      .bind(...binds)
      .first<{ cnt: number }>();

    const rows = await this.db
      .prepare(
        `SELECT run_id, created_at, suite_version, preset, trust_tier, integrity_score,
                integrity_flags_json, browser_family, browser_version, os_family, device_class,
                hardware_concurrency, isolation_mode, cross_origin_isolated, timer_resolution_us,
                visibility_changes, server_elapsed_ms, client_elapsed_ms, summary_json
         FROM benchmark_runs ${whereClause}
         ORDER BY created_at DESC
         LIMIT ? OFFSET ?`,
      )
      .bind(...binds, filters.limit, filters.offset)
      .all<Record<string, unknown>>();

    const runs = (rows.results ?? []).map((r) => ({
      runId: r.run_id,
      createdAt: r.created_at,
      suiteVersion: r.suite_version,
      preset: r.preset,
      trustTier: r.trust_tier,
      integrityScore: r.integrity_score,
      integrityFlags: JSON.parse(String(r.integrity_flags_json || "[]")),
      browserFamily: r.browser_family,
      browserVersion: r.browser_version,
      osFamily: r.os_family,
      deviceClass: r.device_class,
      hardwareConcurrency: r.hardware_concurrency,
      isolationMode: r.isolation_mode,
      crossOriginIsolated: Boolean(r.cross_origin_isolated),
      timerResolutionUs: r.timer_resolution_us,
      visibilityChanges: r.visibility_changes,
      serverElapsedMs: r.server_elapsed_ms,
      clientElapsedMs: r.client_elapsed_ms,
      summary: JSON.parse(String(r.summary_json || "{}")),
    }));

    return { runs, total: countRow?.cnt ?? 0 };
  }

  async getRunById(runId: string): Promise<Record<string, unknown> | null> {
    const run = await this.db
      .prepare(
        `SELECT run_id, session_id, payload_sha256, created_at, suite_version, preset,
                trust_tier, integrity_score, integrity_flags_json,
                browser_family, browser_version, os_family, device_class, hardware_concurrency,
                isolation_mode, cross_origin_isolated, timer_resolution_us, visibility_changes,
                server_elapsed_ms, client_elapsed_ms, capabilities_json, summary_json
         FROM benchmark_runs WHERE run_id = ?`,
      )
      .bind(runId)
      .first<Record<string, unknown>>();

    if (!run) return null;

    const metricsRes = await this.db
      .prepare(
        `SELECT case_id, variant, category, scope, payload_bytes, iterations, status,
                min_ms, p50_ms, p95_ms, p99_ms, max_ms, mean_ms, iqr_ms, mad_ms,
                send_block_p50_ms, throughput_mbps, proof_digest, proof_verified, meta_json
         FROM benchmark_case_metrics WHERE run_id = ? ORDER BY id ASC`,
      )
      .bind(runId)
      .all<Record<string, unknown>>();

    const cases = (metricsRes.results ?? []).map((m) => ({
      caseId: m.case_id,
      variant: m.variant,
      category: m.category,
      scope: m.scope,
      payloadBytes: m.payload_bytes,
      iterations: m.iterations,
      status: m.status,
      minMs: m.min_ms,
      p50Ms: m.p50_ms,
      p95Ms: m.p95_ms,
      p99Ms: m.p99_ms,
      maxMs: m.max_ms,
      meanMs: m.mean_ms,
      iqrMs: m.iqr_ms,
      madMs: m.mad_ms,
      sendBlockP50Ms: m.send_block_p50_ms,
      throughputMbps: m.throughput_mbps,
      proofDigest: m.proof_digest,
      proofVerified: Boolean(m.proof_verified),
      meta: m.meta_json ? JSON.parse(String(m.meta_json)) : null,
    }));

    return {
      runId: run.run_id,
      sessionId: run.session_id,
      payloadSha256: run.payload_sha256,
      createdAt: run.created_at,
      suiteVersion: run.suite_version,
      preset: run.preset,
      trustTier: run.trust_tier,
      integrityScore: run.integrity_score,
      integrityFlags: JSON.parse(String(run.integrity_flags_json || "[]")),
      browserFamily: run.browser_family,
      browserVersion: run.browser_version,
      osFamily: run.os_family,
      deviceClass: run.device_class,
      hardwareConcurrency: run.hardware_concurrency,
      isolationMode: run.isolation_mode,
      crossOriginIsolated: Boolean(run.cross_origin_isolated),
      timerResolutionUs: run.timer_resolution_us,
      visibilityChanges: run.visibility_changes,
      serverElapsedMs: run.server_elapsed_ms,
      clientElapsedMs: run.client_elapsed_ms,
      capabilities: JSON.parse(String(run.capabilities_json || "{}")),
      summary: JSON.parse(String(run.summary_json || "{}")),
      cases,
    };
  }

  async getSummaries(filters: SummaryFilters): Promise<{
    totalMatchingRuns: number;
    groups: Array<Record<string, unknown>>;
    browsers: string[];
  }> {
    const conditions: string[] = ["m.status = 'ok'"];
    const binds: unknown[] = [];

    if (filters.trustTier) {
      conditions.push("r.trust_tier = ?");
      binds.push(filters.trustTier);
    } else if (!filters.includeFlagged) {
      conditions.push("r.trust_tier != 'flagged'");
    }

    if (filters.browserFamily) {
      conditions.push("r.browser_family = ?");
      binds.push(filters.browserFamily);
    }
    if (filters.isolationMode) {
      conditions.push("r.isolation_mode = ?");
      binds.push(filters.isolationMode);
    }
    if (filters.category) {
      conditions.push("m.category = ?");
      binds.push(filters.category);
    }

    const whereClause = `WHERE ${conditions.join(" AND ")}`;

    const rowsRes = await this.db
      .prepare(
        `SELECT r.run_id, r.browser_family, r.isolation_mode,
                m.case_id, m.variant, m.category, m.scope, m.payload_bytes,
                m.p50_ms, m.p95_ms, m.send_block_p50_ms, m.throughput_mbps
         FROM benchmark_case_metrics m
         JOIN benchmark_runs r ON r.run_id = m.run_id
         ${whereClause}
         ORDER BY r.created_at DESC
         LIMIT 5000`,
      )
      .bind(...binds)
      .all<{
        run_id: string;
        browser_family: string;
        isolation_mode: string;
        case_id: string;
        variant: string;
        category: string;
        scope: string;
        payload_bytes: number;
        p50_ms: number;
        p95_ms: number;
        send_block_p50_ms: number | null;
        throughput_mbps: number | null;
      }>();

    const rows = rowsRes.results ?? [];
    const runIds = new Set<string>();
    const browsers = new Set<string>();
    const grouped = new Map<
      string,
      {
        caseId: string;
        variant: string;
        category: string;
        scope: string;
        payloadBytes: number;
        browserFamily: string;
        isolationMode: string;
        p50s: number[];
        p95s: number[];
        sendBlocks: number[];
        throughputs: number[];
      }
    >();

    for (const row of rows) {
      runIds.add(row.run_id);
      browsers.add(row.browser_family);
      const key = `${row.case_id}|${row.variant}|${row.payload_bytes}|${row.browser_family}|${row.isolation_mode}`;
      let bucket = grouped.get(key);
      if (!bucket) {
        bucket = {
          caseId: row.case_id,
          variant: row.variant,
          category: row.category,
          scope: row.scope,
          payloadBytes: row.payload_bytes,
          browserFamily: row.browser_family,
          isolationMode: row.isolation_mode,
          p50s: [],
          p95s: [],
          sendBlocks: [],
          throughputs: [],
        };
        grouped.set(key, bucket);
      }
      if (typeof row.p50_ms === "number") bucket.p50s.push(row.p50_ms);
      if (typeof row.p95_ms === "number") bucket.p95s.push(row.p95_ms);
      if (typeof row.send_block_p50_ms === "number") bucket.sendBlocks.push(row.send_block_p50_ms);
      if (typeof row.throughput_mbps === "number") bucket.throughputs.push(row.throughput_mbps);
    }

    const groups = [...grouped.values()].map((g) => ({
      caseId: g.caseId,
      variant: g.variant,
      category: g.category,
      scope: g.scope,
      payloadBytes: g.payloadBytes,
      browserFamily: g.browserFamily,
      isolationMode: g.isolationMode,
      sampleRuns: g.p50s.length,
      medianP50Ms: medianSorted(g.p50s),
      p95OfP50Ms: p95Sorted(g.p50s),
      medianP95Ms: medianSorted(g.p95s),
      medianSendBlockP50Ms: g.sendBlocks.length > 0 ? medianSorted(g.sendBlocks) : null,
      medianThroughputMbps: g.throughputs.length > 0 ? medianSorted(g.throughputs) : null,
    }));

    return {
      totalMatchingRuns: runIds.size,
      groups,
      browsers: [...browsers].sort(),
    };
  }
}
