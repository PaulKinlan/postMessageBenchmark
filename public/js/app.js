import { CATEGORIES, PRESETS, formatBytes, getCaseDefinition } from "/shared/catalog.js";
import {
  VisibilityTracker,
  detectClientBrowser,
  measureTimerResolutionUs,
  probeCapabilities,
  readAndClearCrashNote,
  resolveCrossOriginPeer,
  resolvePeerOrigins,
} from "/js/env.js";
import {
  esc,
  fmtMs,
  renderChannelWhiskerSvg,
  renderHypothesisStrip,
  renderOriginComparison,
  renderRealworldScorecards,
  renderScalingCurveSvg,
} from "/js/charts.js";
import { executeBenchmarkQueue } from "/js/runner.js";
import { safeSetHTML } from "/js/safe-html.js";
import { buildBenchmarkTasks, buildFocusedTasks, buildManualTask } from "/js/suite.js";
import "/js/ui-enhancements.js";
import { registerRunnerWebMcpTools } from "/js/webmcp.js";

const $ = (id) => document.getElementById(id);

const ORIGIN_COMPARISON_CASES = [
  "iframe.same-origin-postmessage",
  "iframe.same-origin-port",
  "iframe.same-origin-transfer",
  "iframe.sandbox-opaque",
  "iframe.cross-origin-postmessage",
  "iframe.cross-origin-port",
  "iframe.samesite-oac-off",
  "iframe.samesite-oac-on",
  "iframe.cross-site-etld-postmessage",
  "iframe.cross-site-etld-port",
  "realworld.process-isolation-probe",
];

const state = {
  config: {
    suiteVersion: "1.0.0",
    serverMode: "local",
    peerOrigin: "",
    turnstileSiteKey: "",
    turnstileRequired: false,
  },
  capabilities: probeCapabilities(),
  browserInfo: detectClientBrowser(),
  timerResolutionUs: measureTimerResolutionUs(),
  isolationMode: "isolated",
  activeSession: null,
  submittedRunUrl: null,
  workSeed: null,
  clientElapsedMs: 0,
  visibilityChanges: 0,
  presetId: "standard",
  metrics: [],
  running: false,
  abortController: null,
  yMode: "latency",
  scalingGroup: "auto",
  originCompareBytes: 64,
  whiskerBytes: 64,
  turnstileWidgetId: null,
  turnstileToken: null,
};

function randomHexClient(byteLen = 16) {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function configureCrossOriginPopupButton(btn, {
  available,
  missingTitle,
  isolatedLabel,
  isolatedTitle,
  standardLabel,
}) {
  if (!btn) return;
  if (!available) {
    btn.disabled = true;
    btn.classList.remove("btn-mode-reload");
    btn.title = missingTitle;
    return;
  }
  btn.disabled = false;
  btn.classList.toggle("btn-mode-reload", Boolean(state.capabilities.crossOriginIsolated));
  if (state.capabilities.crossOriginIsolated) {
    btn.textContent = isolatedLabel;
    btn.title = isolatedTitle;
  } else {
    btn.textContent = standardLabel;
    btn.title = "";
  }
}

function renderEnvStrip() {
  state.isolationMode = state.capabilities.crossOriginIsolated ? "isolated" : "standard";
  const peers = resolvePeerOrigins(state.config);
  const crossPeer =
    peers.sameSiteOacOff || peers.crossSiteEtld || resolveCrossOriginPeer(state.config.peerOrigin);

  $("env-browser").textContent = `${state.browserInfo.browserFamily} ${state.browserInfo.browserVersion} · ${state.browserInfo.osFamily}`;
  $("env-cores").textContent = state.browserInfo.hardwareConcurrency
    ? `${state.browserInfo.hardwareConcurrency} logical cores`
    : "Unknown";
  const oacState = state.capabilities.originAgentCluster;
  const oacLabel =
    oacState === true ? "OAC: true" : oacState === false ? "OAC: false" : "OAC: n/a";
  safeSetHTML(
    $("env-isolation"),
    state.capabilities.crossOriginIsolated
      ? `<span class="badge badge-ok">Isolated (COOP+COEP)</span> <span class="badge badge-muted">${esc(oacLabel)}</span>`
      : `<span class="badge badge-warn">Standard (non-isolated)</span> <span class="badge badge-muted">${esc(oacLabel)}</span>`,
  );
  $("env-timer").textContent =
    state.timerResolutionUs !== null ? `~${state.timerResolutionUs} µs` : "Unavailable";

  const peerParts = [];
  if (peers.sameSiteOacOff) peerParts.push(`OAC?0: ${peers.sameSiteOacOff.replace(/^https?:\/\//, "")}`);
  if (peers.sameSiteOacOn) peerParts.push(`OAC?1: ${peers.sameSiteOacOn.replace(/^https?:\/\//, "")}`);
  if (peers.crossSiteEtld) peerParts.push(`eTLD+1: ${peers.crossSiteEtld.replace(/^https?:\/\//, "")}`);
  $("env-peer").textContent = peerParts.length ? peerParts.join(" · ") : "Not configured";

  const capList = Object.entries(state.capabilities)
    .map(([name, ok]) => {
      const label = ok === null ? "n/a" : ok ? "Yes" : "No";
      const cls = ok === true ? "badge-ok" : "badge-muted";
      return `<div class="cap-item"><span>${esc(name)}</span><span class="badge ${cls}">${label}</span></div>`;
    })
    .join("");
  safeSetHTML($("capability-grid"), capList);

  const crossIframesBtn = $("btn-manual-cross-iframes");
  if (crossIframesBtn) {
    crossIframesBtn.disabled = !peers.anyCrossOrigin;
    crossIframesBtn.title = peers.anyCrossOrigin
      ? "Run same-origin baselines alongside cross-origin, Origin-Agent-Cluster (?0 vs ?1), cross-site eTLD+1 iframe, and process isolation benchmarks"
      : "Requires PEER_ORIGIN, OAC_PEER_ORIGIN, CROSS_SITE_PEER_ORIGIN, or localhost↔127.0.0.1";
  }

  configureCrossOriginPopupButton($("btn-manual-popup-cross"), {
    available: Boolean(crossPeer),
    missingTitle: "Requires PEER_ORIGIN or localhost↔127.0.0.1",
    isolatedLabel: "Cross-Origin Popup ↻ Reloads in Standard Mode",
    isolatedTitle:
      "Reloads this page into Standard Mode (/standard/) without COOP so cross-origin window.open() can keep window.opener. Unsaved results on this page will be cleared.",
    standardLabel: "Cross-Origin Popup (window.open)",
  });

  configureCrossOriginPopupButton($("btn-manual-popup-etld"), {
    available: Boolean(peers.crossSiteEtld),
    missingTitle: "Requires CROSS_SITE_PEER_ORIGIN",
    isolatedLabel: "Cross-Site eTLD+1 Popup ↻ Reloads in Standard Mode",
    isolatedTitle:
      "Reloads this page into Standard Mode (/standard/) without COOP so cross-site eTLD+1 window.open() can keep window.opener. Unsaved results on this page will be cleared.",
    standardLabel: "Cross-Site eTLD+1 Popup",
  });

  const manualNote = $("manual-strip-note");
  if (manualNote) {
    manualNote.textContent = state.capabilities.crossOriginIsolated
      ? "Cross-origin iframes (OAC ?0, OAC ?1, eTLD+1) run inline here. Cross-origin window.open() popup buttons reload this page into Standard Mode (/standard/) without COOP (clearing unsaved results on this page)."
      : "Standard Mode (no COOP): both cross-origin iframes and cross-origin window.open() popups run directly here.";
  }
}

function renderAllVisuals() {
  renderHypothesisStrip($("hypothesis-strip"), state.metrics);
  renderScalingCurveSvg($("chart-scaling"), state.metrics, state.yMode, state.scalingGroup);
  renderChannelWhiskerSvg($("chart-whisker"), state.metrics, state.whiskerBytes);
  renderOriginComparison($("origin-comparison"), state.metrics, state.originCompareBytes);
  renderRealworldScorecards($("realworld-cards"), state.metrics);
  renderTables();
  updateSubmitState();
}

function renderTables() {
  const container = $("tables-container");
  if (state.metrics.length === 0) {
    safeSetHTML(
      container,
      `<p class="stat-card-note">No benchmark results yet. Choose a preset above and press <strong>Run Benchmarks</strong>.</p>`,
    );
    return;
  }

  const byCat = new Map(CATEGORIES.map((c) => [c.id, []]));
  for (const m of state.metrics) {
    if (!byCat.has(m.category)) byCat.set(m.category, []);
    byCat.get(m.category).push(m);
  }

  const sections = [];
  for (const cat of CATEGORIES) {
    const rows = byCat.get(cat.id) || [];
    if (rows.length === 0) continue;

    const bodyRows = rows
      .map((m) => {
        const idx = state.metrics.indexOf(m);
        const def = getCaseDefinition(m.caseId);
        const variantStr = m.variant && m.variant !== "default" ? ` [${m.variant}]` : "";
        const statusBadge =
          m.status === "ok"
            ? `<span class="badge badge-ok">ok</span>`
            : m.status === "unsupported"
              ? `<span class="badge badge-muted">unsupported</span>`
              : m.status === "skipped"
                ? `<span class="badge badge-warn">skipped</span>`
                : `<span class="badge badge-error">error</span>`;

        const noteOrSpeed =
          m.status === "ok"
            ? m.throughputMbps !== null
              ? `${m.throughputMbps.toFixed(1)} MiB/s`
              : m.sendBlockP50Ms !== null
                ? `send ${fmtMs(m.sendBlockP50Ms)}`
                : "—"
            : m.meta?.reason || "—";

        return `
          <tr class="clickable" tabindex="0" data-metric-index="${idx}">
            <td><strong>${esc(def ? def.label : m.caseId)}</strong><span class="mono">${esc(variantStr)}</span><br><small class="mono">${esc(m.caseId)}</small></td>
            <td class="num">${esc(formatBytes(m.payloadBytes))}</td>
            <td>${statusBadge}</td>
            <td class="num">${m.status === "ok" ? esc(fmtMs(m.p50Ms)) : "—"}</td>
            <td class="num">${m.status === "ok" ? esc(fmtMs(m.p95Ms)) : "—"}</td>
            <td class="num">${m.status === "ok" ? esc(fmtMs(m.p99Ms)) : "—"}</td>
            <td class="num">${esc(noteOrSpeed)}</td>
          </tr>
        `;
      })
      .join("");

    sections.push(`
      <div class="table-wrap">
        <table class="bench-table">
          <caption>${esc(cat.label)}</caption>
          <thead>
            <tr>
              <th scope="col">Benchmark Case</th>
              <th scope="col" class="num">Payload</th>
              <th scope="col">Status</th>
              <th scope="col" class="num">p50 RTT</th>
              <th scope="col" class="num">p95 RTT</th>
              <th scope="col" class="num">p99 RTT</th>
              <th scope="col" class="num">Throughput / Note</th>
            </tr>
          </thead>
          <tbody>${bodyRows}</tbody>
        </table>
      </div>
    `);
  }

  safeSetHTML(container, sections.join(""));
}

function openMetricDialog(metric) {
  const dlg = $("case-detail-dialog");
  const def = getCaseDefinition(metric.caseId);
  $("dialog-title").textContent = `${def ? def.label : metric.caseId} (${formatBytes(metric.payloadBytes)})`;
  const cleanCopy = { ...metric };
  safeSetHTML(
    $("dialog-body"),
    `
    <p>${esc(def ? def.description : "")}</p>
    <p class="num">
      <strong>Status:</strong> ${esc(metric.status)} ·
      <strong>Variant:</strong> ${esc(metric.variant)} ·
      <strong>Iterations:</strong> ${esc(metric.iterations)}
      ${metric.proofDigest ? ` · <strong>Proof:</strong> <code>${esc(metric.proofDigest)}</code>` : ""}
    </p>
    ${
      metric.status === "ok"
        ? `<p class="num">
             min ${esc(fmtMs(metric.minMs))} · p50 ${esc(fmtMs(metric.p50Ms))} ·
             p95 ${esc(fmtMs(metric.p95Ms))} · p99 ${esc(fmtMs(metric.p99Ms))} ·
             max ${esc(fmtMs(metric.maxMs))} · IQR ${esc(fmtMs(metric.iqrMs))} · MAD ${esc(fmtMs(metric.madMs))}
           </p>`
        : ""
    }
    <pre tabindex="0"><code>${esc(JSON.stringify(cleanCopy, null, 2))}</code></pre>
  `,
  );
  dlg.showModal();
}

function updateSubmitState() {
  const hasOk = state.metrics.some((m) => m.status === "ok");
  $("btn-export-json").disabled = state.metrics.length === 0 || state.running;
  $("btn-export-csv").disabled = state.metrics.length === 0 || state.running;
  $("btn-submit-run").disabled = !hasOk || state.running || !state.activeSession;
  if (!state.activeSession && hasOk && !state.running && !state.submittedRunUrl) {
    $("submit-status").textContent =
      "Run executed in offline/un-sessioned mode (export JSON/CSV is enabled; reload online to submit to D1).";
  }
}

async function requestSession() {
  try {
    const resp = await fetch("/api/v1/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        isolationMode: state.isolationMode,
        suiteVersion: state.config.suiteVersion || "1.0.0",
      }),
    });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

async function runTasks(tasks, presetLabel) {
  if (state.running) return;
  state.running = true;
  state.presetId = presetLabel;
  state.abortController = new AbortController();
  $("btn-run-suite").disabled = true;
  $("btn-stop-suite").disabled = false;
  $("submit-status").textContent = "";

  const session = await requestSession();
  state.activeSession = session;
  state.submittedRunUrl = null;
  state.workSeed = session ? session.workSeed : randomHexClient(16);

  const visTracker = new VisibilityTracker();
  visTracker.start();
  const runStart = performance.now();

  $("progress-bar").value = 0;
  $("progress-text").textContent = `Starting ${tasks.length} benchmark tasks...`;

  try {
    await executeBenchmarkQueue(tasks, {
      workSeed: state.workSeed,
      signal: state.abortController.signal,
      onCaseStart: (task, idx, total) => {
        $("progress-text").textContent = `Running [${idx + 1}/${total}] ${task.caseId} (${formatBytes(task.payloadBytes)})...`;
      },
      onCaseComplete: (metric, idx, total) => {
        // Replace existing matching (caseId, variant, payloadBytes) or append
        const existingIdx = state.metrics.findIndex(
          (m) =>
            m.caseId === metric.caseId &&
            m.variant === metric.variant &&
            m.payloadBytes === metric.payloadBytes,
        );
        if (existingIdx >= 0) state.metrics[existingIdx] = metric;
        else state.metrics.push(metric);

        $("progress-bar").value = Math.round(((idx + 1) / total) * 100);
        renderAllVisuals();
      },
    });
  } finally {
    state.clientElapsedMs = Math.round((performance.now() - runStart) * 100) / 100;
    state.visibilityChanges = visTracker.stop();
    visTracker.destroy();
    state.running = false;
    state.abortController = null;
    $("btn-run-suite").disabled = false;
    $("btn-stop-suite").disabled = true;
    $("progress-text").textContent = `Finished ${state.metrics.filter((m) => m.status === "ok").length} passed cases in ${(state.clientElapsedMs / 1000).toFixed(1)} s.`;
    updateSubmitState();
  }
}

function buildSubmissionPayload() {
  const okCount = state.metrics.filter((m) => m.status === "ok").length;
  const casesForUpload = state.metrics.map(({ samplesMs: _drop, ...rest }) => rest);
  return {
    sessionId: state.activeSession ? state.activeSession.sessionId : null,
    sessionSignature: state.activeSession ? state.activeSession.signature : null,
    turnstileToken: state.turnstileToken,
    suiteVersion: state.config.suiteVersion || "1.0.0",
    preset: state.presetId,
    isolationMode: state.isolationMode,
    clientElapsedMs: state.clientElapsedMs,
    envInfo: {
      browserFamily: state.browserInfo.browserFamily,
      browserVersion: state.browserInfo.browserVersion,
      osFamily: state.browserInfo.osFamily,
      deviceClass: state.browserInfo.deviceClass,
      hardwareConcurrency: state.browserInfo.hardwareConcurrency,
      crossOriginIsolated: state.capabilities.crossOriginIsolated,
      timerResolutionUs: state.timerResolutionUs,
      visibilityChanges: state.visibilityChanges,
      capabilities: state.capabilities,
    },
    cases: casesForUpload,
    summary: {
      totalCases: state.metrics.length,
      passedCases: okCount,
    },
  };
}

async function submitRun() {
  if (!state.activeSession) return;
  $("btn-submit-run").disabled = true;
  $("submit-status").textContent = "Verifying proof digests and submitting to Cloudflare D1...";

  try {
    const payload = buildSubmissionPayload();
    const resp = await fetch("/api/v1/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = await resp.json();
    if (!resp.ok) {
      safeSetHTML($("submit-status"), `<span class="badge badge-error">Rejected (${resp.status})</span> ${esc(body.error || "Unknown error")}`);
      return;
    }
    state.activeSession = null; // single-use session redeemed
    state.submittedRunUrl = body.url || null;
    safeSetHTML(
      $("submit-status"),
      `
      <span class="badge badge-ok">Stored (${esc(body.trustTier)})</span>
      Integrity score: <strong class="num">${esc(body.integrityScore)}/100</strong> ·
      <a href="${esc(body.url)}">View stored run (${esc(body.runId)})</a>
    `,
    );
  } catch (err) {
    safeSetHTML($("submit-status"), `<span class="badge badge-error">Network error</span> ${esc(err.message)}`);
  } finally {
    if (globalThis.turnstile && state.turnstileWidgetId !== null) {
      try {
        globalThis.turnstile.reset(state.turnstileWidgetId);
        state.turnstileToken = null;
      } catch {
        // ignore reset error
      }
    }
    updateSubmitState();
  }
}

function downloadFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function mountTurnstileIfConfigured() {
  const siteKey = state.config.turnstileSiteKey;
  const mount = $("turnstile-mount");
  if (!siteKey || !mount) return;

  const script = document.createElement("script");
  script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
  script.async = true;
  script.onload = () => {
    if (globalThis.turnstile) {
      state.turnstileWidgetId = globalThis.turnstile.render(mount, {
        sitekey: siteKey,
        action: "submit_benchmark",
        callback: (token) => {
          state.turnstileToken = token;
        },
        "expired-callback": () => {
          state.turnstileToken = null;
        },
      });
    }
  };
  document.head.append(script);
}

async function startPresetRun(presetId, selectedCats) {
  if (state.running || !selectedCats || selectedCats.length === 0) return;
  state.metrics = [];
  renderAllVisuals();
  const tasks = buildBenchmarkTasks({
    presetId,
    selectedCategories: selectedCats,
    capabilities: state.capabilities,
    config: state.config,
  });
  await runTasks(tasks, presetId);
}

async function startOriginComparisonRun(presetId = "quick") {
  if (state.running) return;
  const tasks = buildFocusedTasks(ORIGIN_COMPARISON_CASES, {
    presetId,
    capabilities: state.capabilities,
    config: state.config,
  });
  await runTasks(tasks, "custom");
}

async function init() {
  const crashNote = readAndClearCrashNote();
  if (crashNote) {
    const banner = $("crash-banner");
    banner.hidden = false;
    safeSetHTML(
      banner,
      `<strong>Previous run stopped early:</strong> Browser interrupted during <code>${esc(crashNote.caseId)}</code> (${esc(formatBytes(crashNote.payloadBytes))}).`,
    );
  }

  try {
    const resp = await fetch("/api/v1/config");
    if (resp.ok) {
      state.config = await resp.json();
    }
  } catch {
    // offline or static preview
  }

  renderEnvStrip();
  mountTurnstileIfConfigured();

  registerRunnerWebMcpTools({
    getState: () => state,
    runPreset: startPresetRun,
    runOriginComparison: startOriginComparisonRun,
  });

  if (!state.capabilities.crossOriginIsolated) {
    const prompt = new URLSearchParams(location.search).get("prompt");
    const promptBtn =
      prompt === "popup-cross"
        ? $("btn-manual-popup-cross")
        : prompt === "popup-etld"
          ? $("btn-manual-popup-etld")
          : null;
    if (promptBtn && !promptBtn.disabled) {
      promptBtn.classList.add("btn-highlight");
      promptBtn.focus();
      promptBtn.scrollIntoView({ behavior: "smooth", block: "center" });
      $("progress-text").textContent =
        "Standard Mode active (no COOP) — click the highlighted button to launch the cross-origin popup test.";
    }
  }

  // Populate category checkboxes using DOM APIs
  const catWrap = $("category-filters");
  catWrap.replaceChildren(
    ...CATEGORIES.map((c) => {
      const label = document.createElement("label");
      const input = document.createElement("input");
      input.type = "checkbox";
      input.name = "cat";
      input.value = c.id;
      input.checked = true;
      label.append(input, ` ${c.shortLabel}`);
      return label;
    }),
  );

  // Populate preset select using DOM APIs
  const presetSelect = $("preset-select");
  presetSelect.replaceChildren(
    ...Object.values(PRESETS).map((p) => {
      const opt = document.createElement("option");
      opt.value = p.id;
      opt.textContent = p.label;
      if (p.id === "standard") opt.selected = true;
      return opt;
    }),
  );

  $("btn-run-suite").addEventListener("click", () => {
    const presetId = $("preset-select").value;
    const selectedCats = [...document.querySelectorAll('input[name="cat"]:checked')].map(
      (el) => el.value,
    );
    void startPresetRun(presetId, selectedCats);
  });

  $("btn-stop-suite").addEventListener("click", () => {
    if (state.abortController) {
      state.abortController.abort();
      $("progress-text").textContent = "Stopping after current operation...";
    }
  });

  $("btn-manual-cross-iframes")?.addEventListener("click", () => {
    void startOriginComparisonRun("quick");
  });

  $("btn-manual-popup-same")?.addEventListener("click", () => {
    if (state.running) return;
    const modeQuery = state.capabilities.crossOriginIsolated ? "" : "?mode=standard";
    const popup = window.open(
      `${location.origin}/receivers/popup.html${modeQuery}`,
      "postbench_popup",
      "popup,width=420,height=260",
    );
    if (!popup) {
      $("progress-text").textContent = "Same-origin popup was blocked by the browser popup blocker.";
      return;
    }
    const tasks = buildManualTask("popup.same-origin-port", state.capabilities, state.config, {
      popup,
      targetOrigin: location.origin,
    });
    void runTasks(tasks, "manual");
  });

  const handleCrossPopupClick = ({
    button,
    promptKey,
    resolveTargetOrigin,
    windowName,
    caseId,
    missingMessage,
    blockedMessage,
  }) => {
    button.classList.remove("btn-highlight");
    if (state.running) return;
    if (state.capabilities.crossOriginIsolated) {
      if (
        state.metrics.length > 0 &&
        !window.confirm(
          "Switching to Standard Mode (/standard/) reloads this page and clears your current unsaved benchmark results. Continue?",
        )
      ) {
        return;
      }
      location.assign(`/standard/?prompt=${promptKey}`);
      return;
    }
    const targetOrigin = resolveTargetOrigin();
    if (!targetOrigin) {
      $("progress-text").textContent = missingMessage;
      return;
    }
    const popup = window.open(
      `${targetOrigin}/receivers/popup.html?mode=standard`,
      windowName,
      "popup,width=420,height=260",
    );
    if (!popup) {
      $("progress-text").textContent = blockedMessage;
      return;
    }
    const tasks = buildManualTask(caseId, state.capabilities, state.config, {
      popup,
      targetOrigin,
    });
    void runTasks(tasks, "manual");
  };

  $("btn-manual-popup-cross")?.addEventListener("click", (ev) => {
    handleCrossPopupClick({
      button: ev.currentTarget,
      promptKey: "popup-cross",
      resolveTargetOrigin: () => {
        const peers = resolvePeerOrigins(state.config);
        return peers.sameSiteOacOff || peers.crossSiteEtld || resolveCrossOriginPeer(state.config.peerOrigin);
      },
      windowName: "postbench_popup",
      caseId: "popup.cross-origin-port",
      missingMessage: "Cross-origin popup requires /standard/ mode and a reachable cross-origin peer.",
      blockedMessage: "Cross-origin popup was blocked by the browser popup blocker.",
    });
  });

  $("btn-manual-popup-etld")?.addEventListener("click", (ev) => {
    handleCrossPopupClick({
      button: ev.currentTarget,
      promptKey: "popup-etld",
      resolveTargetOrigin: () => resolvePeerOrigins(state.config).crossSiteEtld,
      windowName: "postbench_popup_etld",
      caseId: "popup.cross-site-etld-port",
      missingMessage: "Cross-site eTLD+1 popup requires /standard/ mode and CROSS_SITE_PEER_ORIGIN.",
      blockedMessage: "Cross-site popup was blocked by the browser popup blocker.",
    });
  });

  $("btn-manual-audioworklet")?.addEventListener("click", () => {
    if (state.running) return;
    if (!state.capabilities.audioWorklet) {
      $("progress-text").textContent = "AudioWorklet is unavailable in this browser.";
      return;
    }
    const audioCtx = new AudioContext();
    const resumePromise = audioCtx.resume();
    const tasks = buildManualTask("audioworklet.port-rtt", state.capabilities, state.config, {
      audioCtx,
      resumePromise,
    });
    void runTasks(tasks, "manual");
  });

  $("scaling-ymode")?.addEventListener("change", (ev) => {
    state.yMode = ev.target.value;
    renderScalingCurveSvg($("chart-scaling"), state.metrics, state.yMode, state.scalingGroup);
  });

  $("scaling-group")?.addEventListener("change", (ev) => {
    state.scalingGroup = ev.target.value;
    renderScalingCurveSvg($("chart-scaling"), state.metrics, state.yMode, state.scalingGroup);
  });

  $("whisker-bytes")?.addEventListener("change", (ev) => {
    state.whiskerBytes = Number.parseInt(ev.target.value, 10) || 64;
    renderChannelWhiskerSvg($("chart-whisker"), state.metrics, state.whiskerBytes);
  });

  $("origin-compare-bytes")?.addEventListener("change", (ev) => {
    state.originCompareBytes = Number.parseInt(ev.target.value, 10) || 64;
    renderOriginComparison($("origin-comparison"), state.metrics, state.originCompareBytes);
  });

  $("tables-container").addEventListener("click", (ev) => {
    const tr = ev.target.closest("tr[data-metric-index]");
    if (!tr) return;
    const metric = state.metrics[Number.parseInt(tr.dataset.metricIndex, 10)];
    if (metric) openMetricDialog(metric);
  });

  $("tables-container").addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" && ev.key !== " ") return;
    const tr = ev.target.closest("tr[data-metric-index]");
    if (!tr) return;
    ev.preventDefault();
    const metric = state.metrics[Number.parseInt(tr.dataset.metricIndex, 10)];
    if (metric) openMetricDialog(metric);
  });

  $("btn-submit-run").addEventListener("click", () => void submitRun());

  $("btn-export-json").addEventListener("click", () => {
    downloadFile(
      `postbench-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.json`,
      JSON.stringify(buildSubmissionPayload(), null, 2),
      "application/json",
    );
  });

  $("btn-export-csv").addEventListener("click", () => {
    const header = "caseId,variant,category,scope,payloadBytes,iterations,status,minMs,p50Ms,p95Ms,p99Ms,maxMs,sendBlockP50Ms,throughputMbps,proofDigest";
    const rows = state.metrics.map((m) =>
      [
        m.caseId,
        m.variant,
        m.category,
        m.scope,
        m.payloadBytes,
        m.iterations,
        m.status,
        m.minMs ?? "",
        m.p50Ms ?? "",
        m.p95Ms ?? "",
        m.p99Ms ?? "",
        m.maxMs ?? "",
        m.sendBlockP50Ms ?? "",
        m.throughputMbps ?? "",
        m.proofDigest ?? "",
      ].join(","),
    );
    downloadFile("postbench-results.csv", [header, ...rows].join("\n"), "text/csv");
  });

  renderAllVisuals();
}

void init();
