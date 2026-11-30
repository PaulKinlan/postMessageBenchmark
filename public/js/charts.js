import { formatBytes } from "/shared/catalog.js";
import { safeSetHTML } from "/js/safe-html.js";

function esc(val) {
  return String(val ?? "").replace(/[&<>"]/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
  }[ch]));
}

function fmtMs(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
  if (ms < 0.01) return `${(ms * 1000).toFixed(1)} µs`;
  if (ms < 1) return `${ms.toFixed(3)} ms`;
  if (ms < 100) return `${ms.toFixed(2)} ms`;
  return `${ms.toFixed(1)} ms`;
}

function findMetric(metrics, caseId, payloadBytes = null, variant = "default") {
  return metrics.find(
    (m) =>
      m.status === "ok" &&
      m.caseId === caseId &&
      (variant === null || m.variant === variant) &&
      (payloadBytes === null || m.payloadBytes === payloadBytes),
  );
}

/**
 * Render the 4-card Hypothesis Verdict Strip comparing observed measurements
 * against wasm-vs-js.com's 0.05-0.30 ms control-message baseline.
 */
export function renderHypothesisStrip(container, metrics) {
  const port64 = findMetric(metrics, "worker.postmessage-port", 64);
  const worker64 = findMetric(metrics, "worker.postmessage-clone", 64);
  const clone1M = findMetric(metrics, "worker.postmessage-clone", 1048576);
  const xfer1M = findMetric(metrics, "worker.postmessage-transfer", 1048576);
  const clone4M = findMetric(metrics, "worker.postmessage-clone", 4194304);
  const xfer4M = findMetric(metrics, "worker.postmessage-transfer", 4194304);
  const sab64 = findMetric(metrics, "worker.sab-atomics-notify", 64);
  const rpcSeq = findMetric(metrics, "realworld.rpc-chatty-vs-batched", 64, "sequential");
  const rpcBatch = findMetric(metrics, "realworld.rpc-chatty-vs-batched", 64, "batched");

  const smallControl = port64 || worker64;
  const controlVerdict = smallControl
    ? smallControl.p50Ms <= 0.35
      ? "Within 0.05–0.30 ms band"
      : `Above 0.30 ms (${fmtMs(smallControl.p50Ms)})`
    : "Run suite to test";

  const bigClone = clone4M || clone1M;
  const bigXfer = xfer4M || xfer1M;
  const bigLabel = clone4M ? "4 MiB" : "1 MiB";
  const speedup =
    bigClone && bigXfer && bigXfer.p50Ms > 0
      ? `${(bigClone.p50Ms / bigXfer.p50Ms).toFixed(1)}× faster`
      : "Pending";

  const rpcSpeedup =
    rpcSeq && rpcBatch && rpcBatch.p50Ms > 0
      ? `${(rpcSeq.p50Ms / rpcBatch.p50Ms).toFixed(0)}× faster`
      : "Pending";

  safeSetHTML(
    container,
    `
    <div class="stat-card">
      <div class="stat-card-label">Small Control Message (64 B RTT)</div>
      <div class="stat-card-num num">${smallControl ? fmtMs(smallControl.p50Ms) : "—"}</div>
      <div class="stat-card-note">${esc(controlVerdict)} · ref: 0.05–0.30 ms</div>
    </div>
    <div class="stat-card">
      <div class="stat-card-label">${bigLabel} Clone vs Transfer</div>
      <div class="stat-card-num num">${bigClone && bigXfer ? `${fmtMs(bigClone.p50Ms)} vs ${fmtMs(bigXfer.p50Ms)}` : "—"}</div>
      <div class="stat-card-note">Transfer is <strong>${esc(speedup)}</strong></div>
    </div>
    <div class="stat-card">
      <div class="stat-card-label">SharedArrayBuffer Atomics RTT</div>
      <div class="stat-card-num num">${sab64 ? fmtMs(sab64.p50Ms) : "—"}</div>
      <div class="stat-card-note">${sab64 ? `p95: ${fmtMs(sab64.p95Ms)}` : "Requires COOP + COEP"}</div>
    </div>
    <div class="stat-card">
      <div class="stat-card-label">500 Small RPCs (Sequential vs Batched)</div>
      <div class="stat-card-num num">${rpcSeq && rpcBatch ? `${fmtMs(rpcSeq.p50Ms)} vs ${fmtMs(rpcBatch.p50Ms)}` : "—"}</div>
      <div class="stat-card-note">Batching is <strong>${esc(rpcSpeedup)}</strong></div>
    </div>
  `,
  );
}

const SERIES_SPEC = [
  { caseId: "baseline.structured-clone", variant: "default", label: "In-Thread structuredClone()", color: "#6b7280", dash: "4,3" },
  { caseId: "worker.postmessage-clone", variant: "default", label: "Worker Clone (1-way + ack)", color: "#b45309", dash: "" },
  { caseId: "worker.roundtrip-clone-both-ways", variant: "default", label: "Worker Clone Both Ways", color: "#d97706", dash: "5,2" },
  { caseId: "worker.postmessage-transfer", variant: "default", label: "Worker Transfer Ping-Pong", color: "#0f766e", dash: "" },
  { caseId: "worker.sab-inplace-roundtrip", variant: "default", label: "SAB In-Place Round-Trip", color: "#047857", dash: "3,2" },
  { caseId: "worker.sab-ringbuffer", variant: "default", label: "SAB RingBuffer", color: "#1e4b7a", dash: "" },
  { caseId: "sw.fetch-echo", variant: "default", label: "ServiceWorker fetch()", color: "#9f1239", dash: "" },
  { caseId: "broadcast.channel-1to1", variant: "default", label: "BroadcastChannel", color: "#7c2d12", dash: "6,3" },
  { caseId: "iframe.same-origin-transfer", variant: "default", label: "Same-Origin Iframe Transfer", color: "#0369a1", dash: "2,2" },
];

const ORIGIN_SERIES_SPEC = [
  { caseId: "iframe.same-origin-postmessage", variant: "default", label: "Same-Origin Iframe postMessage", color: "#1e4b7a", dash: "4,3" },
  { caseId: "iframe.same-origin-port", variant: "default", label: "Same-Origin Iframe Port", color: "#0f766e", dash: "" },
  { caseId: "iframe.same-origin-transfer", variant: "default", label: "Same-Origin Iframe Transfer", color: "#047857", dash: "3,2" },
  { caseId: "iframe.sandbox-opaque", variant: "default", label: "Sandboxed Opaque Iframe", color: "#6b7280", dash: "2,2" },
  { caseId: "iframe.cross-origin-postmessage", variant: "default", label: "Cross-Origin Iframe postMessage", color: "#b45309", dash: "" },
  { caseId: "iframe.cross-origin-port", variant: "default", label: "Cross-Origin Iframe Port", color: "#d97706", dash: "5,2" },
  { caseId: "iframe.samesite-oac-off", variant: "default", label: "Same-Site Iframe (OAC ?0)", color: "#0369a1", dash: "" },
  { caseId: "iframe.samesite-oac-on", variant: "default", label: "Same-Site Iframe (OAC ?1)", color: "#7c2d12", dash: "6,3" },
  { caseId: "iframe.cross-site-etld-postmessage", variant: "default", label: "Cross-Site eTLD+1 postMessage", color: "#9f1239", dash: "" },
  { caseId: "iframe.cross-site-etld-port", variant: "default", label: "Cross-Site eTLD+1 Port", color: "#be185d", dash: "5,2" },
  { caseId: "popup.same-origin-port", variant: "default", label: "Same-Origin Popup Port", color: "#0d9488", dash: "2,2" },
  { caseId: "popup.cross-origin-port", variant: "default", label: "Cross-Origin Popup Port", color: "#ea580c", dash: "2,2" },
  { caseId: "popup.cross-site-etld-port", variant: "default", label: "Cross-Site eTLD+1 Popup Port", color: "#dc2626", dash: "4,2" },
];

function buildPopulatedSeries(specs, metrics, yMode) {
  return specs
    .map((spec) => {
      const pts = metrics
        .filter((m) => m.status === "ok" && m.caseId === spec.caseId && m.variant === spec.variant && m.payloadBytes > 0 && m.p50Ms > 0)
        .sort((a, b) => a.payloadBytes - b.payloadBytes)
        .map((m) => ({
          xVal: m.payloadBytes,
          yVal: yMode === "throughput" ? (m.throughputMbps ?? ((m.payloadBytes / (1024 * 1024)) / (m.p50Ms / 1000))) : m.p50Ms,
          raw: m,
        }))
        .filter((p) => typeof p.yVal === "number" && Number.isFinite(p.yVal) && p.yVal > 0);
      return { ...spec, pts };
    })
    .filter((s) => s.pts.length > 0);
}

/**
 * Render Log-Scale Payload Scaling Curve (64 B -> 16 MiB) in pure SVG.
 */
export function renderScalingCurveSvg(container, metrics, yMode = "latency", seriesGroup = "auto") {
  let populated;
  if (seriesGroup === "origins") {
    populated = buildPopulatedSeries(ORIGIN_SERIES_SPEC, metrics, yMode);
  } else if (seriesGroup === "core") {
    populated = buildPopulatedSeries(SERIES_SPEC, metrics, yMode);
  } else {
    const corePopulated = buildPopulatedSeries(SERIES_SPEC, metrics, yMode);
    const hasCoreNonIframe = corePopulated.some((s) => !s.caseId.startsWith("iframe."));
    const originPopulated = hasCoreNonIframe ? [] : buildPopulatedSeries(ORIGIN_SERIES_SPEC, metrics, yMode);
    populated = !hasCoreNonIframe && originPopulated.length > 0 ? originPopulated : corePopulated;
  }

  if (populated.length === 0) {
    safeSetHTML(
      container,
      `<p class="stat-card-note">Run Worker, SAB, SW, Baseline, or Origin benchmarks to render the payload scaling curve.</p>`,
    );
    return;
  }

  const W = 680;
  const H = 310;
  const pad = { top: 20, right: 24, bottom: 42, left: 66 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;

  const allX = populated.flatMap((s) => s.pts.map((p) => p.xVal));
  const allY = populated.flatMap((s) => s.pts.map((p) => p.yVal));
  const minLogX = Math.log10(Math.min(...allX));
  const maxLogX = Math.log10(Math.max(...allX, 1024));
  const minLogY = Math.floor(Math.log10(Math.max(0.002, Math.min(...allY))));
  const maxLogY = Math.ceil(Math.log10(Math.max(1, Math.max(...allY))));

  const xPos = (x) =>
    pad.left + ((Math.log10(x) - minLogX) / Math.max(0.1, maxLogX - minLogX)) * plotW;
  const yPos = (y) =>
    pad.top + plotH - ((Math.log10(Math.max(10 ** minLogY, y)) - minLogY) / Math.max(0.5, maxLogY - minLogY)) * plotH;

  const xTicks = [64, 1024, 16384, 65536, 262144, 1048576, 4194304, 16777216].filter(
    (b) => Math.log10(b) >= minLogX - 0.1 && Math.log10(b) <= maxLogX + 0.1,
  );
  const yTicks = [];
  for (let exp = minLogY; exp <= maxLogY; exp++) {
    yTicks.push(10 ** exp);
  }

  const gridLines = yTicks
    .map((v) => {
      const y = yPos(v);
      const label = yMode === "throughput" ? `${v >= 1 ? v : v.toFixed(2)} MiB/s` : fmtMs(v);
      return `<line x1="${pad.left}" y1="${y}" x2="${W - pad.right}" y2="${y}" stroke="var(--rule)" stroke-dasharray="2,3" />
              <text x="${pad.left - 8}" y="${y + 4}" text-anchor="end" fill="var(--muted)" font-size="11" class="num">${esc(label)}</text>`;
    })
    .join("");

  const xGrid = xTicks
    .map((b) => {
      const x = xPos(b);
      return `<line x1="${x}" y1="${pad.top}" x2="${x}" y2="${pad.top + plotH}" stroke="var(--rule)" stroke-opacity="0.45" />
              <text x="${x}" y="${H - 14}" text-anchor="middle" fill="var(--muted)" font-size="11" class="num">${esc(formatBytes(b))}</text>`;
    })
    .join("");

  const linesSvg = populated
    .map((s) => {
      const d = s.pts
        .map((p, idx) => `${idx === 0 ? "M" : "L"}${xPos(p.xVal).toFixed(1)},${yPos(p.yVal).toFixed(1)}`)
        .join(" ");
      const dots = s.pts
        .map((p) => {
          const title = `${s.label} @ ${formatBytes(p.xVal)}: ${yMode === "throughput" ? `${p.yVal.toFixed(1)} MiB/s` : fmtMs(p.yVal)} (p95: ${fmtMs(p.raw.p95Ms)})`;
          return `<circle cx="${xPos(p.xVal).toFixed(1)}" cy="${yPos(p.yVal).toFixed(1)}" r="4" fill="${s.color}" stroke="var(--raised)" stroke-width="1.5"><title>${esc(title)}</title></circle>`;
        })
        .join("");
      return `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2.4" ${s.dash ? `stroke-dasharray="${s.dash}"` : ""} />${dots}`;
    })
    .join("");

  const legendHtml = populated
    .map(
      (s) =>
        `<span class="legend-item"><svg width="11" height="11" viewBox="0 0 11 11" aria-hidden="true"><rect width="11" height="11" rx="2" fill="${s.color}"/></svg>${esc(s.label)}</span>`,
    )
    .join("");

  safeSetHTML(
    container,
    `
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Payload size scaling chart comparing IPC transport mechanisms">
      <title>Payload Size Scaling (${yMode === "throughput" ? "Throughput MiB/s" : "Median RTT ms"})</title>
      ${gridLines}
      ${xGrid}
      <line x1="${pad.left}" y1="${pad.top + plotH}" x2="${W - pad.right}" y2="${pad.top + plotH}" stroke="var(--ink)" stroke-opacity="0.4" />
      <line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${pad.top + plotH}" stroke="var(--ink)" stroke-opacity="0.4" />
      ${linesSvg}
    </svg>
    <div class="chart-legend">${legendHtml}</div>
  `,
  );
}

/**
 * Render horizontal p50 bar + p95 whisker chart for a target payload size.
 */
export function renderChannelWhiskerSvg(container, metrics, targetBytes = 64) {
  const rows = metrics
    .filter((m) => m.status === "ok" && m.payloadBytes === targetBytes && !m.caseId.startsWith("realworld.") && typeof m.p50Ms === "number")
    .sort((a, b) => a.p50Ms - b.p50Ms)
    .slice(0, 14);

  if (rows.length === 0) {
    safeSetHTML(container, `<p class="stat-card-note">No completed cases at ${esc(formatBytes(targetBytes))} yet.</p>`);
    return;
  }

  const rowH = 26;
  const W = 680;
  const pad = { top: 18, right: 86, bottom: 26, left: 230 };
  const H = pad.top + pad.bottom + rows.length * rowH;
  const plotW = W - pad.left - pad.right;
  const maxVal = Math.max(0.2, ...rows.map((r) => r.p95Ms || r.p50Ms));

  const xScale = (v) => pad.left + (Math.min(maxVal, v) / maxVal) * plotW;

  const refBand =
    targetBytes === 64 && maxVal >= 0.3
      ? `<rect x="${xScale(0.05).toFixed(1)}" y="${pad.top}" width="${Math.max(2, xScale(0.3) - xScale(0.05)).toFixed(1)}" height="${rows.length * rowH}" fill="var(--teal)" fill-opacity="0.12" />
         <text x="${xScale(0.175).toFixed(1)}" y="12" text-anchor="middle" fill="var(--teal)" font-size="10">0.05–0.30 ms ref</text>`
      : "";

  const bars = rows
    .map((r, i) => {
      const y = pad.top + i * rowH;
      const barW = Math.max(2, xScale(r.p50Ms) - pad.left);
      const p95X = xScale(r.p95Ms ?? r.p50Ms);
      const label = r.variant && r.variant !== "default" ? `${r.caseId} (${r.variant})` : r.caseId;
      const barColor = r.caseId.includes("sab") || r.caseId.includes("transfer") ? "var(--teal)" : r.caseId.includes("clone") ? "var(--amber)" : "var(--accent)";
      return `
        <text x="${pad.left - 8}" y="${y + 17}" text-anchor="end" fill="var(--ink)" font-size="11" class="mono">${esc(label.slice(0, 34))}</text>
        <rect x="${pad.left}" y="${y + 5}" width="${barW.toFixed(1)}" height="14" rx="2" fill="${barColor}" />
        <line x1="${(pad.left + barW).toFixed(1)}" y1="${y + 12}" x2="${p95X.toFixed(1)}" y2="${y + 12}" stroke="var(--ink)" stroke-width="1.5" />
        <line x1="${p95X.toFixed(1)}" y1="${y + 7}" x2="${p95X.toFixed(1)}" y2="${y + 17}" stroke="var(--ink)" stroke-width="1.5" />
        <text x="${p95X + 6}" y="${y + 16}" fill="var(--muted)" font-size="11" class="num">${esc(fmtMs(r.p50Ms))}</text>
      `;
    })
    .join("");

  safeSetHTML(
    container,
    `
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Channel p50 and p95 latency comparison at ${esc(formatBytes(targetBytes))}">
      <title>Channel Latency Comparison (${esc(formatBytes(targetBytes))})</title>
      ${refBand}
      ${bars}
    </svg>
  `,
  );
}

/**
 * Render strategy comparison scorecards for Real-World Scenarios.
 */
export function renderRealworldScorecards(container, metrics) {
  const rw = metrics.filter((m) => m.caseId.startsWith("realworld.") && m.status === "ok");
  if (rw.length === 0) {
    safeSetHTML(
      container,
      `<p class="stat-card-note">Run Real-World App Scenarios to see RPC batching, 720p video frame pipeline, state tree sync, UI-load tail latency, and main-thread jank comparisons.</p>`,
    );
    return;
  }

  const byCase = new Map();
  for (const m of rw) {
    if (!byCase.has(m.caseId)) byCase.set(m.caseId, []);
    byCase.get(m.caseId).push(m);
  }

  const titles = {
    "realworld.rpc-chatty-vs-batched": "500 Chatty RPCs vs Batched vs SAB",
    "realworld.video-frame-pipeline": "720p Video Pipeline (20 × 3.68 MiB Frames)",
    "realworld.state-tree-sync": "3,000-Node UI State Tree Sync",
    "realworld.port-direct-vs-relay-under-load": "Direct Worker↔Iframe Port vs Main-Thread Relay",
    "realworld.sw-api-proxy-vs-worker": "Local API Gateway: Worker vs SW Port vs SW fetch()",
    "realworld.fanout-4-consumers": "4-Worker Pub/Sub Fan-out",
    "realworld.main-thread-jank-impact": "8 MiB Main-Thread Jank & Send-Block",
    "realworld.offload-breakeven": "Round-Trip Offload Break-Even (1 MiB + 1.5 ms Work)",
    "realworld.offscreencanvas-models": "640×360 Render Architecture (Main vs ImageData vs Bitmap vs OffscreenCanvas)",
    "realworld.process-isolation-probe": "Empirical Process Isolation & Origin-Agent-Cluster Probe",
  };

  const cardsHtml = [...byCase.entries()]
    .map(([caseId, variants]) => {
      const sorted = [...variants].sort((a, b) => a.p50Ms - b.p50Ms);
      const fastest = sorted[0].p50Ms || 0.001;
      const slowest = Math.max(0.01, ...sorted.map((v) => v.p50Ms));
      const speedup = (slowest / Math.max(0.001, fastest)).toFixed(1);

      const rows = sorted
        .map((v, idx) => {
          const pct = Math.max(3, Math.round((v.p50Ms / slowest) * 100));
          const isParallel = v.meta?.parallelWithMainThread === true;
          const isSharedLoop = v.meta?.parallelWithMainThread === false;
          const fillColor =
            isParallel
              ? "var(--teal)"
              : isSharedLoop
                ? "var(--amber)"
                : idx === 0
                  ? "var(--teal)"
                  : idx === sorted.length - 1
                    ? "var(--amber)"
                    : "var(--accent)";
          const extra = [];
          if (v.meta?.perRpcUs !== undefined) extra.push(`${v.meta.perRpcUs} µs/op`);
          if (v.meta?.achievableFps !== undefined) extra.push(`${v.meta.achievableFps} fps`);
          if (v.meta?.ipcOverheadMs !== undefined) extra.push(`IPC: ${v.meta.ipcOverheadMs} ms`);
          if (v.meta?.mainThreadBlockedMs !== undefined) extra.push(`UI block: ${v.meta.mainThreadBlockedMs} ms`);
          if (v.sendBlockP50Ms !== null && v.sendBlockP50Ms !== undefined && v.meta?.mainThreadBlockedMs === undefined) {
            extra.push(`send block: ${fmtMs(v.sendBlockP50Ms)}`);
          }
          if (v.meta?.droppedFrames !== undefined) extra.push(`${v.meta.droppedFrames} dropped rAF`);
          if (v.meta?.parallelWithMainThread !== undefined) {
            extra.push(v.meta.parallelWithMainThread ? "Parallel (Out-of-Process)" : "Serialized (Shared Main Loop)");
          }
          if (v.meta?.receiverOriginAgentCluster !== undefined && v.meta?.receiverOriginAgentCluster !== null) {
            extra.push(`OAC: ${v.meta.receiverOriginAgentCluster}`);
          }
          return `
            <div class="rw-bar-row">
              <div class="rw-bar-label">
                <span><strong>${esc(v.variant)}</strong> ${extra.length ? `· <span class="num">${esc(extra.join(" · "))}</span>` : ""}</span>
                <span class="num">${esc(fmtMs(v.p50Ms))} <small>(p95 ${esc(fmtMs(v.p95Ms))})</small></span>
              </div>
              <svg viewBox="0 0 100 7" preserveAspectRatio="none" class="rw-bar-svg" aria-hidden="true">
                <rect x="0" y="0" width="100" height="7" rx="3" fill="var(--surface)" />
                <rect x="0" y="0" width="${pct}" height="7" rx="3" fill="${fillColor}" />
              </svg>
            </div>
          `;
        })
        .join("");

      return `
        <article class="rw-card">
          <h3>${esc(titles[caseId] || caseId)}</h3>
          <p class="stat-card-note">Fastest strategy is <strong>${esc(speedup)}× faster</strong> than slowest.</p>
          ${rows}
        </article>
      `;
    })
    .join("");

  safeSetHTML(container, cardsHtml);
}

/**
 * Render Cross-Browser Comparison SVG used on /results/.
 */
export function renderCrossBrowserChart(container, groups, targetCaseId, targetBytes) {
  const matching = groups.filter(
    (g) => g.caseId === targetCaseId && g.payloadBytes === targetBytes,
  );
  if (matching.length === 0) {
    safeSetHTML(container, `<p class="stat-card-note">No stored multi-browser runs match ${esc(targetCaseId)} yet.</p>`);
    return;
  }

  const W = 680;
  const rowH = 28;
  const pad = { top: 20, right: 90, bottom: 24, left: 210 };
  const H = pad.top + pad.bottom + matching.length * rowH;
  const plotW = W - pad.left - pad.right;
  const maxVal = Math.max(0.1, ...matching.map((g) => g.p95OfP50Ms || g.medianP50Ms));

  const bars = matching
    .sort((a, b) => a.medianP50Ms - b.medianP50Ms)
    .map((g, idx) => {
      const y = pad.top + idx * rowH;
      const w = Math.max(3, (g.medianP50Ms / maxVal) * plotW);
      const label = `${g.browserFamily} (${g.isolationMode}) · n=${g.sampleRuns}`;
      return `
        <text x="${pad.left - 8}" y="${y + 18}" text-anchor="end" fill="var(--ink)" font-size="11">${esc(label)}</text>
        <rect x="${pad.left}" y="${y + 5}" width="${w.toFixed(1)}" height="16" rx="3" fill="var(--accent)" />
        <text x="${pad.left + w + 8}" y="${y + 17}" fill="var(--muted)" font-size="11" class="num">${esc(fmtMs(g.medianP50Ms))}</text>
      `;
    })
    .join("");

  safeSetHTML(
    container,
    `
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Cross-browser median latency for ${esc(targetCaseId)}">
      <title>Cross-Browser Comparison: ${esc(targetCaseId)}</title>
      ${bars}
    </svg>
  `,
  );
}

const ORIGIN_COMPARE_GROUPS = [
  {
    id: "iframe-postmessage",
    title: "window.postMessage() — Same-Origin vs Cross-Origin Iframes",
    baselineCase: "iframe.same-origin-postmessage",
    entries: [
      { caseId: "iframe.same-origin-postmessage", label: "Same-Origin Iframe" },
      { caseId: "iframe.cross-origin-postmessage", label: "Cross-Origin Peer Iframe" },
      { caseId: "iframe.cross-site-etld-postmessage", label: "Cross-Site eTLD+1 Iframe" },
    ],
  },
  {
    id: "iframe-port",
    title: "MessagePort — Same-Origin vs OAC vs Cross-Site Iframes",
    baselineCase: "iframe.same-origin-port",
    entries: [
      { caseId: "iframe.same-origin-port", label: "Same-Origin Iframe Port" },
      { caseId: "iframe.same-origin-transfer", label: "Same-Origin Iframe Transfer" },
      { caseId: "iframe.sandbox-opaque", label: "Sandboxed Opaque Iframe" },
      { caseId: "iframe.cross-origin-port", label: "Cross-Origin Peer Port" },
      { caseId: "iframe.samesite-oac-off", label: "Same-Site Iframe (OAC ?0)" },
      { caseId: "iframe.samesite-oac-on", label: "Same-Site Iframe (OAC ?1)" },
      { caseId: "iframe.cross-site-etld-port", label: "Cross-Site eTLD+1 Port" },
    ],
  },
  {
    id: "popup-port",
    title: "window.open() Popups (MessagePort) — Same-Origin vs Cross-Origin",
    baselineCase: "popup.same-origin-port",
    entries: [
      { caseId: "popup.same-origin-port", label: "Same-Origin Popup" },
      { caseId: "popup.cross-origin-port", label: "Cross-Origin Popup" },
      { caseId: "popup.cross-site-etld-port", label: "Cross-Site eTLD+1 Popup" },
    ],
  },
];

function fmtSignedMs(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
  if (ms === 0) return "0.0 µs";
  return `${ms > 0 ? "+" : "-"}${fmtMs(Math.abs(ms))}`;
}

function indexOriginMetricsByCase(metricsOrGroups, targetBytes) {
  const buckets = new Map();
  for (const item of metricsOrGroups || []) {
    if (!item || item.payloadBytes !== targetBytes) continue;
    if (item.variant && item.variant !== "default") continue;
    if (item.status !== undefined && item.status !== "ok") continue;

    const p50 = typeof item.p50Ms === "number" ? item.p50Ms : item.medianP50Ms;
    const p95 = typeof item.p95Ms === "number" ? item.p95Ms : item.medianP95Ms;
    if (typeof p50 !== "number" || !Number.isFinite(p50)) continue;

    const weight = typeof item.sampleRuns === "number" && item.sampleRuns > 0 ? item.sampleRuns : 1;
    if (!buckets.has(item.caseId)) buckets.set(item.caseId, []);
    buckets.get(item.caseId).push({
      p50Ms: p50,
      p95Ms: typeof p95 === "number" && Number.isFinite(p95) ? p95 : p50,
      weight,
      isSummaryGroup: typeof item.medianP50Ms === "number",
    });
  }

  const resolved = new Map();
  for (const [caseId, list] of buckets.entries()) {
    let totalWeight = 0;
    let p50Sum = 0;
    let p95Sum = 0;
    let hasSummary = false;
    for (const entry of list) {
      totalWeight += entry.weight;
      p50Sum += entry.p50Ms * entry.weight;
      p95Sum += entry.p95Ms * entry.weight;
      if (entry.isSummaryGroup) hasSummary = true;
    }
    resolved.set(caseId, {
      p50Ms: p50Sum / totalWeight,
      p95Ms: p95Sum / totalWeight,
      sampleRuns: hasSummary ? totalWeight : null,
    });
  }
  return resolved;
}

/**
 * Render structured Same-Origin vs Cross-Origin comparison cards for either live metrics or D1 summary groups.
 */
export function renderOriginComparison(container, metricsOrGroups, targetBytes = 64) {
  if (!container) return;
  const byCase = indexOriginMetricsByCase(metricsOrGroups, targetBytes);

  const cards = ORIGIN_COMPARE_GROUPS.map((group) => {
    const present = group.entries
      .map((entry) => ({ ...entry, stat: byCase.get(entry.caseId) }))
      .filter((entry) => Boolean(entry.stat));
    if (present.length === 0) return "";

    const baseStat = byCase.get(group.baselineCase) || null;
    const baselineMeta = group.entries.find((e) => e.caseId === group.baselineCase);
    const maxP50 = Math.max(0.01, ...present.map((e) => e.stat.p50Ms));

    const rowsHtml = present
      .map((entry) => {
        const { p50Ms, p95Ms, sampleRuns } = entry.stat;
        const pct = p50Ms === 0 ? 2 : Math.max(3, Math.round((p50Ms / maxP50) * 100));

        let deltaTag = "";
        let fillColor = "var(--accent)";
        if (entry.caseId === group.baselineCase) {
          deltaTag = "Baseline (1.0×)";
          fillColor = "var(--accent)";
        } else if (baseStat) {
          const deltaMs = p50Ms - baseStat.p50Ms;
          const ratioStr =
            baseStat.p50Ms > 0
              ? `${(p50Ms / baseStat.p50Ms).toFixed(1)}×`
              : p50Ms === 0
                ? "1.0×"
                : "—";
          deltaTag = `${fmtSignedMs(deltaMs)} · ${ratioStr}`;
          fillColor =
            p50Ms <= baseStat.p50Ms * 1.15
              ? "var(--teal)"
              : p50Ms >= baseStat.p50Ms * 1.5
                ? "var(--amber)"
                : "var(--accent)";
        }

        const noteParts = [deltaTag, sampleRuns ? `${sampleRuns} runs` : ""].filter(Boolean);
        return `
          <div class="rw-bar-row">
            <div class="rw-bar-label">
              <span><strong>${esc(entry.label)}</strong>${noteParts.length ? ` · <span class="num">${esc(noteParts.join(" · "))}</span>` : ""}</span>
              <span class="num">${esc(fmtMs(p50Ms))} <small>(p95 ${esc(fmtMs(p95Ms))})</small></span>
            </div>
            <svg viewBox="0 0 100 7" preserveAspectRatio="none" class="rw-bar-svg" aria-hidden="true">
              <rect x="0" y="0" width="100" height="7" rx="3" fill="var(--surface)" />
              <rect x="0" y="0" width="${pct}" height="7" rx="3" fill="${fillColor}" />
            </svg>
          </div>
        `;
      })
      .join("");

    const subtitle = baseStat
      ? `Comparing against ${baselineMeta ? baselineMeta.label : group.baselineCase} at ${formatBytes(targetBytes)}.`
      : `Run ${baselineMeta ? baselineMeta.label : group.baselineCase} at ${formatBytes(targetBytes)} to calculate exact baseline ratios.`;

    return `
      <article class="rw-card">
        <h3>${esc(group.title)}</h3>
        <p class="stat-card-note">${esc(subtitle)}</p>
        ${rowsHtml}
      </article>
    `;
  }).filter(Boolean);

  if (cards.length === 0) {
    safeSetHTML(
      container,
      `<p class="stat-card-note">No same-origin or cross-origin measurements at ${esc(formatBytes(targetBytes))} yet. Click <strong>Same-Origin vs Cross-Origin Iframes</strong> above (or run the popup buttons in Standard Mode) to compare them side by side.</p>`,
    );
    return;
  }

  safeSetHTML(container, cards.join(""));
}

export { fmtMs, esc };
