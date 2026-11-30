-- Initial D1 schema for PostBench (Web IPC & postMessage Benchmark Suite)

CREATE TABLE IF NOT EXISTS run_sessions (
  session_id TEXT PRIMARY KEY,
  work_seed TEXT NOT NULL,
  issued_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  redeemed_at_ms INTEGER,
  ip_hash TEXT NOT NULL,
  ua_family TEXT NOT NULL,
  suite_version TEXT NOT NULL,
  isolation_mode TEXT NOT NULL,
  signature TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_expires ON run_sessions(expires_at_ms);

CREATE TABLE IF NOT EXISTS benchmark_runs (
  run_id TEXT PRIMARY KEY,
  session_id TEXT,
  payload_sha256 TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  suite_version TEXT NOT NULL,
  preset TEXT NOT NULL,
  trust_tier TEXT NOT NULL,
  integrity_score INTEGER NOT NULL,
  integrity_flags_json TEXT NOT NULL,
  browser_family TEXT NOT NULL,
  browser_version TEXT NOT NULL,
  os_family TEXT NOT NULL,
  device_class TEXT NOT NULL,
  hardware_concurrency INTEGER,
  isolation_mode TEXT NOT NULL,
  cross_origin_isolated INTEGER NOT NULL,
  timer_resolution_us REAL,
  visibility_changes INTEGER NOT NULL DEFAULT 0,
  server_elapsed_ms INTEGER,
  client_elapsed_ms REAL,
  ip_hash TEXT,
  user_agent TEXT NOT NULL,
  capabilities_json TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_runs_created ON benchmark_runs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_trust_browser ON benchmark_runs(trust_tier, browser_family, isolation_mode);

CREATE TABLE IF NOT EXISTS benchmark_case_metrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  case_id TEXT NOT NULL,
  variant TEXT NOT NULL DEFAULT 'default',
  category TEXT NOT NULL,
  scope TEXT NOT NULL,
  payload_bytes INTEGER NOT NULL,
  iterations INTEGER NOT NULL,
  status TEXT NOT NULL,
  min_ms REAL,
  p50_ms REAL,
  p95_ms REAL,
  p99_ms REAL,
  max_ms REAL,
  mean_ms REAL,
  iqr_ms REAL,
  mad_ms REAL,
  send_block_p50_ms REAL,
  throughput_mbps REAL,
  proof_digest TEXT,
  proof_verified INTEGER NOT NULL DEFAULT 0,
  meta_json TEXT,
  FOREIGN KEY (run_id) REFERENCES benchmark_runs(run_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_metrics_case_status ON benchmark_case_metrics(case_id, variant, payload_bytes, status);
CREATE INDEX IF NOT EXISTS idx_metrics_run_id ON benchmark_case_metrics(run_id);

CREATE TABLE IF NOT EXISTS rate_limits (
  rate_key TEXT PRIMARY KEY,
  window_start_ms INTEGER NOT NULL,
  request_count INTEGER NOT NULL
);
