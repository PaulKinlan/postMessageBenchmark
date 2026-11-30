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

This repository is wired to the provisioned Cloudflare Worker and D1 database:

- **Worker name:** `postmessage-benchmark` (`https://postbench.dev` / `https://postmessage-benchmark.kinlan-test.workers.dev`)
- **Cross-origin peers:** `https://peer.postbench.dev` (`OAC: ?0`), `https://oac.postbench.dev` (`OAC: ?1`), and `https://postmessage-bench-etld.pages.dev` (cross-site `eTLD+1`)
- **D1 database (`DB`):** `postmessage-bench-db` (`730ccea5-4973-4702-80dc-dbe4f907c10a`)
- **Production mode:** `SERVER_MODE="public"` in `wrangler.jsonc`

### Attaching Cloudflare Workers Builds (GitHub Autodeploy)

In the Cloudflare Dashboard under **Workers & Pages → `postmessage-benchmark` → Settings → Builds & Deployments**:

- **GitHub Repository:** `PaulKinlan/postMessageBenchmark`
- **Production branch:** `main`
- **Build command:** `npm run build`
- **Deploy command:** `npx wrangler deploy`
- **Root directory:** `/`

> `wrangler.jsonc` also configures `"build": { "command": "npm run sync:shared" }`, so `public/shared/` is regenerated before asset bundling even if a deploy invokes `npx wrangler deploy` directly.

### Manual Deploy / Fresh Environment Setup

1. Apply remote migrations if deploying schema changes:
   ```bash
   npm run db:migrate:remote
   ```
2. Configure production secrets (`SESSION_SIGNING_KEY`, `IP_HASH_SALT`, `REPORTER_TOKEN`, and optional `TURNSTILE_SECRET`):
   ```bash
   npx wrangler secret put SESSION_SIGNING_KEY --name postmessage-benchmark
   npx wrangler secret put REPORTER_TOKEN --name postmessage-benchmark
   npx wrangler secret put IP_HASH_SALT --name postmessage-benchmark
   ```
   `wrangler.jsonc` also configures `PEER_ORIGIN` (`OAC: ?0` same-site Worker), `OAC_PEER_ORIGIN` (`OAC: ?1` same-site Worker), `CROSS_SITE_PEER_ORIGIN` (different `eTLD+1` Pages peer), and optional `TURNSTILE_SITE_KEY` / `TURNSTILE_HOSTNAMES`.
3. Deploy manually:
   ```bash
   npm run deploy
   npm run deploy:peers
   ```
   (`npm run deploy:peers` publishes the companion `postmessage-benchmark-peer`, `postmessage-benchmark-oac`, and `postmessage-bench-etld` Pages peer.)

## Automated CI Runs (`verified-ci`)

```bash
POSTBENCH_URL="https://postbench.dev" \
REPORTER_TOKEN="your-secret-token" \
node scripts/ci-runner.mjs --preset quick
```
