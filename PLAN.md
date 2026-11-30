# PostBench Architecture & Benchmark Plan

PostBench measures cross-browser Web IPC and `postMessage` performance across every major messaging boundary in modern browsers, testing the hypothesis stated in [wasm-vs-js.com/methodology](https://wasm-vs-js.com/methodology) and extending the context/port architecture explored in [port-authority.dev](https://port-authority.dev).

## 1. Core Benchmark Matrix

### Category 1 — Same-Thread Baselines (`baseline`)
- `baseline.microtask` — `Promise.resolve()` microtask hop floor
- `baseline.messagechannel-same-thread` — Same-thread `MessageChannel` macrotask dispatch + clone
- `baseline.settimeout-0` — Timer clamping floor
- `baseline.scheduler-posttask` — `scheduler.postTask()` priority scheduling floor
- `baseline.structured-clone` — Isolated `structuredClone(Uint8Array)` across `64 B -> 16 MiB`
- `baseline.json-roundtrip` — Isolated `JSON.parse(JSON.stringify(obj))`

### Category 2 — Workers, Transferables & Shared Memory (`worker`)
- `worker.cold-start-classic`, `worker.cold-start-module` — `new Worker()` spawn to first verified pong
- `worker.postmessage-clone` — Structured clone ping-pong (`64 B -> 16 MiB`)
- `worker.postmessage-transfer` — Zero-copy `ArrayBuffer` transfer ping-pong with `byteLength === 0` detachment checks
- `worker.postmessage-port` — Dedicated Worker via transferred `MessagePort`
- `worker.object-clone-vs-json`, `worker.object-json-string` — Nested object graph clone vs `JSON.stringify`
- `worker.string-ascii`, `worker.string-utf16` — ASCII vs multi-byte UTF-16/emoji strings
- `worker.blob-postmessage` — `Blob` transfer + `arrayBuffer()` read
- `worker.imagebitmap-transfer`, `worker.imagedata-clone` — 1280x720 compositor bitmap vs raw RGBA clone
- `worker.stream-transfer` — Transferable `ReadableStream` chunked throughput
- `worker.to-worker-direct-port`, `worker.to-worker-main-relay` — Direct worker-to-worker `MessagePort` vs main-thread relay
- `worker.sab-atomics-notify` — Main ↔ Worker `SharedArrayBuffer` + `Atomics.wait` / `Atomics.waitAsync`
- `worker.sab-ringbuffer` — Lock-free SPSC ring buffer over `SharedArrayBuffer`
- `worker.sab-worker-to-worker` — Blocking `Atomics.wait` / `Atomics.notify` off main thread
- `sharedworker.port-clone`, `sharedworker.port-transfer` — `SharedWorker` port messaging
- `audioworklet.port-rtt` — `AudioWorkletNode.port` real-time audio thread messaging (user-gesture triggered)

### Category 3 — Service Worker, BroadcastChannel & Storage Handoffs (`sw-storage`)
- `sw.postmessage-port` — Page ↔ Service Worker `MessagePort` (`clone` and `transfer` variants)
- `sw.fetch-echo` — Intercepted `fetch('/__bench-sw__/echo')` across `64 B -> 4 MiB`
- `sw.fetch-stream` — Streaming `ReadableStream` HTTP responses synthesized in SW
- `broadcast.channel-1to1`, `broadcast.channel-fanout-4` — `BroadcastChannel` 1-to-1 and 1-to-4 worker fan-out
- `storage.indexeddb-handoff`, `storage.cache-api-handoff`, `storage.opfs-sync-handoff`, `storage.localstorage-event`

### Category 4 — Iframes, Popups & Peer Channels (`window-frame`)
- `iframe.same-origin-postmessage`, `iframe.same-origin-transfer`, `iframe.same-origin-port`
- `iframe.sandbox-opaque` — `<iframe sandbox="allow-scripts">` opaque `'null'` origin boundary
- `iframe.cross-origin-postmessage`, `iframe.cross-origin-port` — Cross-origin iframe using `PEER_ORIGIN` or `localhost <-> 127.0.0.1`
- `popup.same-origin-port`, `popup.cross-origin-port` — User-gesture `window.open()` top-level window channels
- `webrtc.loopback-datachannel` — Local loopback `RTCPeerConnection` + `RTCDataChannel`

### Category 5 — Real-World Application Scenarios (`realworld`)
1. `realworld.rpc-chatty-vs-batched` — 500 sequential vs 500 pipelined vs 1 batched vs 500 `Atomics` RPCs
2. `realworld.video-frame-pipeline` — 20 frames of 1280x720 RGBA (`ImageData` clone vs `ArrayBuffer` transfer vs `ImageBitmap` transfer vs `SharedArrayBuffer` double-buffer)
3. `realworld.state-tree-sync` — 3,000-node UI state tree (`full-clone` vs `full-json` vs 20-node `delta-patch` vs `binary-transfer`)
4. `realworld.port-direct-vs-relay-under-load` — Direct Worker↔Iframe `MessagePort` vs Main-Thread Relay under simulated 8 ms UI animation frames
5. `realworld.sw-api-proxy-vs-worker` — Worker `MessagePort` vs ServiceWorker `MessagePort` vs ServiceWorker `fetch()`
6. `realworld.fanout-4-consumers` — `BroadcastChannel` vs 4 `MessagePort` copies vs `SharedArrayBuffer` `Atomics.notify(4)`
7. `realworld.main-thread-jank-impact` — 8 MiB `clone` vs `transfer` vs `sab` with `requestAnimationFrame` drop & Long Animation Frame monitoring

## 2. Dual-Mode Isolation & Cloudflare Architecture

- **Workers Static Assets + Worker API (`worker/index.ts`, `worker/api.ts`)**
  - `/` serves Cross-Origin Isolated headers (`COOP: same-origin`, `COEP: require-corp`) enabling `SharedArrayBuffer` and high-precision timers.
  - `/standard/` omits `COOP`/`COEP` so cross-origin `window.open()` popups retain `opener` access and standard timer coarsening can be compared.
  - `/sw.js` adds `Service-Worker-Allowed: /`.
  - `/receivers/*` and `/shared/*` include `Cross-Origin-Resource-Policy: cross-origin` and `Access-Control-Allow-Origin: *` for cross-origin peers and `sandbox="allow-scripts"` frames.
- **Cloudflare D1 (`migrations/0001_initial.sql`, `worker/d1-store.ts`)**
  - Stores `run_sessions`, `benchmark_runs`, `benchmark_case_metrics`, and `rate_limits`.

## 3. Anti-Spoofing & Trust Tiers

1. Single-use HMAC-SHA256 signed `workSeed` sessions (`POST /api/v1/sessions`) bound to IP hash, UA family, and isolation mode.
2. Deterministic payload/echo `proofDigest` verified independently on the Worker using <= 12 KiB scratch RAM (`expectedDeterministicCaseProof`).
3. Wall-clock envelope validation comparing server elapsed session time against claimed duration and summed sample durations.
4. Mathematical distribution invariants & physical-consistency heuristics (`shared/stats.js`).
5. Server-side UA/Client-Hint verification, daily-salted IP rate limiting, and optional Cloudflare Turnstile `siteverify`.
6. Explicit trust tiers (`verified-ci`, `attested-browser`, `local-dev`, `flagged`) with flagged runs excluded from default `/api/v1/summaries` medians.
