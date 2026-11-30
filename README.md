# PostBench — Web IPC & `postMessage` Benchmark Suite

PostBench is a cross-browser benchmark suite and Cloudflare D1 results explorer measuring every browser messaging primitive: `window.postMessage`, `MessageChannel` / `MessagePort`, `Transferable` objects, `SharedArrayBuffer` + `Atomics`, `BroadcastChannel`, `ServiceWorker` (`postMessage` and intercepted `fetch()`), `SharedWorker`, `AudioWorklet`, storage handoffs (IndexedDB, Cache API, OPFS, `localStorage`), iframes (same-origin, sandboxed opaque, cross-origin), `window.open()` popups, WebRTC loopback `RTCDataChannel`, and 7 real-world application scenarios.

Built as a follow-up to [wasm-vs-js.com](https://wasm-vs-js.com/) and [port-authority.dev](https://port-authority.dev/) to empirically test when `postMessage` is a `0.05–0.30 ms` rounding error versus when structured cloning dominates frame budgets.

## Features

- **Comprehensive IPC Coverage**: 40+ benchmark families across 5 categories, scaling from `64 B` control messages up to `16 MiB` payloads.
- **Real-World Workload Scenarios**:
  - 500 chatty sequential RPCs vs pipelined vs single batch vs `Atomics` SAB
  - 720p RGBA video frame pipeline (`ImageData` clone vs `ArrayBuffer` transfer vs `ImageBitmap` transfer vs SAB double-buffer)
  - 3,000-node UI state tree (`full-clone` vs `full-json` vs 20-node `delta-patch` vs `Float64Array` transfer)
  - Direct Worker↔Iframe `MessagePort` vs Main-Thread Relay under simulated 8 ms UI frame load
  - Local API proxy (`Worker` port vs `ServiceWorker` port vs `ServiceWorker` `fetch()`)
  - 4-consumer pub/sub fan-out (`BroadcastChannel` vs 4 `MessagePort`s vs `Atomics.notify` wake-all)
  - Main-thread UI jank impact (`sendBlockP50Ms`, `rAF` frame gaps, Long Animation Frames)
- **Dual-Mode Isolation**:
  - `/` runs with `COOP: same-origin` + `COEP: require-corp` for `SharedArrayBuffer` and high-resolution timers.
  - `/standard/` runs without `COOP`/`COEP` to test cross-origin `window.open()` popups and standard timer coarsening.
- **6-Layer Anti-Spoofing & Trust Tiers**:
  - Single-use HMAC-SHA256 signed server sessions (`POST /api/v1/sessions`)
  - Deterministic proof-of-execution checksums verified server-side (`expectedDeterministicCaseProof`)
  - Server wall-clock envelope checks
  - Order-statistic & physical-consistency heuristics
  - Server UA / Client-Hint checks, daily-salted IP rate limits, optional Cloudflare Turnstile
  - Separated trust tiers (`verified-ci`, `attested-browser`, `local-dev`, `flagged`)

## Local Development

```bash
npm install
npm run build
npm run db:migrate:local
cp .dev.vars.example .dev.vars
npm run dev
```

Open:
- `http://localhost:8787/` — Isolated runner (`SharedArrayBuffer` enabled)
- `http://localhost:8787/standard/` — Standard runner (for cross-origin `window.open` tests)
- `http://localhost:8787/results/` — Stored D1 Results Explorer
- `http://localhost:8787/methodology/` — Methodology & Anti-Spoofing documentation

> **Cross-origin iframe & popup testing locally:** When running on `http://localhost:8787`, PostBench automatically detects `http://127.0.0.1:8787` as a distinct cross-origin peer served by the exact same local `wrangler dev` server.

## Testing

```bash
npm run typecheck
npm test
```

- `npm run test:node` runs unit tests for proof digests, order statistics, physical consistency heuristics, and submission schema validation.
- `npm run test:worker` runs integration tests inside the Cloudflare Workers runtime (`@cloudflare/vitest-pool-workers`) backed by local Miniflare D1 migrations, verifying headers, D1 persistence, replay defense, signature verification, wall-clock enforcement, proof mismatch rejection, and `REPORTER_TOKEN` CI auth.

## Deploying to Cloudflare

1. Create a D1 database and update `database_id` in `wrangler.jsonc`:
   ```bash
   npx wrangler d1 create postmessage-bench-db
   ```
2. Apply remote migrations:
   ```bash
   npm run db:migrate:remote
   ```
3. Configure production secrets and environment mode (`SERVER_MODE="public"` in `wrangler.jsonc` or dashboard):
   ```bash
   npx wrangler secret put SESSION_SIGNING_KEY
   npx wrangler secret put REPORTER_TOKEN
   npx wrangler secret put IP_HASH_SALT
   # Optional Cloudflare Turnstile bot protection:
   npx wrangler secret put TURNSTILE_SECRET
   ```
   Set `PEER_ORIGIN` (a secondary hostname serving `/receivers/frame.html` and `/receivers/popup.html`), `TURNSTILE_SITE_KEY`, and `TURNSTILE_HOSTNAMES` in `wrangler.jsonc` if desired.
4. Deploy:
   ```bash
   npm run deploy
   ```

## Automated CI Runs (`verified-ci`)

```bash
POSTBENCH_URL="https://your-worker.workers.dev" \
REPORTER_TOKEN="your-secret-token" \
node scripts/ci-runner.mjs --preset quick
```
