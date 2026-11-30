import { BENCHMARK_CATALOG, CATEGORIES, formatBytes } from "/shared/catalog.js";
import { esc, fmtMs, renderCrossBrowserChart, renderOriginComparison } from "/js/charts.js";
import { safeSetHTML } from "/js/safe-html.js";
import "/js/ui-enhancements.js";
import { registerResultsWebMcpTools } from "/js/webmcp.js";

const $ = (id) => document.getElementById(id);

function populateSelectOptions(selectEl, items, selectedValue = "") {
  if (!selectEl) return;
  selectEl.replaceChildren(
    ...items.map(({ value, label }) => {
      const opt = document.createElement("option");
      opt.value = value;
      opt.textContent = label;
      if (value === selectedValue) opt.selected = true;
      return opt;
    }),
  );
}

const resultsState = {
  summaries: null,
  runs: [],
  total: 0,
};

function trustBadge(tier) {
  if (tier === "verified-ci") return `<span class="badge badge-ok">verified-ci</span>`;
  if (tier === "attested-browser") return `<span class="badge badge-ok">attested-browser</span>`;
  if (tier === "local-dev") return `<span class="badge badge-warn">local-dev</span>`;
  return `<span class="badge badge-error">flagged</span>`;
}

function buildFilterParams() {
  const params = new URLSearchParams();
  const trust = $("filter-trust").value;
  const browser = $("filter-browser").value;
  const isolation = $("filter-isolation").value;
  const category = $("filter-category").value;

  if (trust === "all") {
    params.set("includeFlagged", "true");
  } else if (trust !== "trusted") {
    params.set("trustTier", trust);
    if (trust === "flagged") params.set("includeFlagged", "true");
  }
  if (browser) params.set("browserFamily", browser);
  if (isolation) params.set("isolationMode", isolation);
  if (category) params.set("category", category);
  return params;
}

async function refreshData() {
  const params = buildFilterParams();
  $("results-status").textContent = "Loading stored runs and cross-browser medians from Cloudflare D1...";

  try {
    const [sumResp, runsResp] = await Promise.all([
      fetch(`/api/v1/summaries?${params.toString()}`),
      fetch(`/api/v1/runs?limit=50&${params.toString()}`),
    ]);

    if (!sumResp.ok || !runsResp.ok) {
      $("results-status").textContent = "Unable to load D1 results right now.";
      return;
    }

    const sumData = await sumResp.json();
    const runsData = await runsResp.json();
    resultsState.summaries = sumData;
    resultsState.runs = runsData.runs || [];
    resultsState.total = runsData.total || 0;

    $("results-status").textContent = `Showing ${resultsState.runs.length} of ${resultsState.total} stored runs (${sumData.totalMatchingRuns} matching summary cohort).`;

    // Update browser filter options cleanly while preserving current selection
    const browserSelect = $("filter-browser");
    const prevBrowser = browserSelect.value;
    const known = new Set(["Chrome", "Firefox", "Safari", "Edge", "HeadlessChrome", ...(sumData.browsers || [])]);
    populateSelectOptions(
      browserSelect,
      [{ value: "", label: "All browsers" }, ...[...known].sort().map((b) => ({ value: b, label: b }))],
      prevBrowser,
    );

    renderSummaryMatrix(sumData.groups || []);
    renderRunsTable(resultsState.runs);
    renderComparisonChart();
    renderOriginSummary();
  } catch (err) {
    $("results-status").textContent = `Failed to fetch results: ${err.message}`;
  }
}

function renderOriginSummary() {
  const bytes = Number.parseInt($("results-origin-bytes")?.value || "64", 10) || 64;
  renderOriginComparison(
    $("results-origin-comparison"),
    resultsState.summaries?.groups || [],
    bytes,
  );
}

function renderComparisonChart() {
  const caseId = $("chart-case-select").value;
  const bytes = Number.parseInt($("chart-bytes-select").value, 10) || 64;
  renderCrossBrowserChart(
    $("cross-browser-chart"),
    resultsState.summaries?.groups || [],
    caseId,
    bytes,
  );
}

function renderSummaryMatrix(groups) {
  const wrap = $("summary-matrix-wrap");
  if (groups.length === 0) {
    safeSetHTML(
      wrap,
      `<p class="stat-card-note">No summary metrics stored yet for the selected filters. Run benchmarks on the Playground and submit to D1.</p>`,
    );
    return;
  }

  const rows = groups
    .slice(0, 120)
    .map(
      (g) => `
        <tr>
          <td class="mono">${esc(g.caseId)}${g.variant && g.variant !== "default" ? ` [${esc(g.variant)}]` : ""}</td>
          <td class="num">${esc(formatBytes(g.payloadBytes))}</td>
          <td>${esc(g.browserFamily)}</td>
          <td>${esc(g.isolationMode)}</td>
          <td class="num">${esc(g.sampleRuns)}</td>
          <td class="num"><strong>${esc(fmtMs(g.medianP50Ms))}</strong></td>
          <td class="num">${esc(fmtMs(g.medianP95Ms))}</td>
          <td class="num">${g.medianThroughputMbps ? `${g.medianThroughputMbps.toFixed(1)} MiB/s` : "—"}</td>
        </tr>
      `,
    )
    .join("");

  safeSetHTML(
    wrap,
    `
    <div class="table-wrap">
      <table class="bench-table">
        <caption>Cross-Browser Summary Matrix (Medians across Stored Runs)</caption>
        <thead>
          <tr>
            <th scope="col">Case</th>
            <th scope="col" class="num">Payload</th>
            <th scope="col">Browser</th>
            <th scope="col">Isolation</th>
            <th scope="col" class="num">Runs</th>
            <th scope="col" class="num">Median p50</th>
            <th scope="col" class="num">Median p95</th>
            <th scope="col" class="num">Throughput</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `,
  );
}

function renderRunsTable(runs) {
  const wrap = $("runs-table-wrap");
  if (runs.length === 0) {
    safeSetHTML(wrap, `<p class="stat-card-note">No stored run records match the current filters.</p>`);
    return;
  }

  const rows = runs
    .map(
      (r) => `
        <tr class="clickable" tabindex="0" data-run-id="${esc(r.runId)}">
          <td class="mono">${esc(r.runId)}</td>
          <td>${trustBadge(r.trustTier)} <span class="num">${esc(r.integrityScore)}/100</span></td>
          <td>${esc(r.browserFamily)} ${esc(r.browserVersion)} · ${esc(r.osFamily)}</td>
          <td>${esc(r.isolationMode)}</td>
          <td>${esc(r.preset)}</td>
          <td class="num">${esc(r.summary?.passedCases ?? "—")}/${esc(r.summary?.totalCases ?? "—")}</td>
          <td class="num">${esc(r.createdAt.slice(0, 19).replace("T", " "))}</td>
        </tr>
      `,
    )
    .join("");

  safeSetHTML(
    wrap,
    `
    <div class="table-wrap">
      <table class="bench-table">
        <caption>Stored Benchmark Runs (Click row to inspect full record &amp; proofs)</caption>
        <thead>
          <tr>
            <th scope="col">Run ID</th>
            <th scope="col">Trust Tier &amp; Integrity</th>
            <th scope="col">Browser / OS</th>
            <th scope="col">Mode</th>
            <th scope="col">Preset</th>
            <th scope="col" class="num">Cases</th>
            <th scope="col" class="num">Captured (UTC)</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `,
  );
}

async function openRunDialog(runId) {
  const dlg = $("run-detail-dialog");
  $("run-dialog-title").textContent = `Loading ${runId}...`;
  safeSetHTML($("run-dialog-body"), "<p>Fetching run record...</p>");
  dlg.showModal();

  try {
    const resp = await fetch(`/api/v1/runs/${encodeURIComponent(runId)}`);
    if (!resp.ok) {
      safeSetHTML($("run-dialog-body"), `<p class="banner banner-error">Failed to fetch run (${resp.status}).</p>`);
      return;
    }
    const data = await resp.json();
    $("run-dialog-title").textContent = `${data.runId} · ${data.browserFamily} ${data.browserVersion}`;
    safeSetHTML(
      $("run-dialog-body"),
      `
      <p>
        ${trustBadge(data.trustTier)}
        Integrity score: <strong class="num">${esc(data.integrityScore)}/100</strong> ·
        Flags: <code>${esc(data.integrityFlags?.length ? data.integrityFlags.join(", ") : "none")}</code>
      </p>
      <p class="num">
        Isolation: ${esc(data.isolationMode)} ·
        Timer resolution: ${data.timerResolutionUs ?? "?"} µs ·
        Server elapsed: ${data.serverElapsedMs ?? "?"} ms ·
        Client elapsed: ${data.clientElapsedMs ?? "?"} ms
      </p>
      <pre tabindex="0"><code>${esc(JSON.stringify(data, null, 2))}</code></pre>
    `,
    );
  } catch (err) {
    safeSetHTML($("run-dialog-body"), `<p class="banner banner-error">${esc(err.message)}</p>`);
  }
}

async function init() {
  populateSelectOptions(
    $("filter-category"),
    [{ value: "", label: "All categories" }, ...CATEGORIES.map((c) => ({ value: c.id, label: c.shortLabel }))],
    "",
  );

  populateSelectOptions(
    $("chart-case-select"),
    BENCHMARK_CATALOG.map((c) => ({
      value: c.caseId,
      label: `${c.caseId}${c.manualOnly ? " (manual)" : ""}`,
    })),
    "worker.postmessage-clone",
  );

  registerResultsWebMcpTools({
    async fetchSummaries(query = {}) {
      const p = new URLSearchParams();
      if (query.browserFamily) p.set("browserFamily", query.browserFamily);
      if (query.isolationMode) p.set("isolationMode", query.isolationMode);
      if (query.category) p.set("category", query.category);
      if (query.trustTier) {
        p.set("trustTier", query.trustTier);
        if (query.trustTier === "flagged") p.set("includeFlagged", "true");
      }
      const resp = await fetch(`/api/v1/summaries?${p.toString()}`);
      return await resp.json();
    },
  });

  $("results-filter-form").addEventListener("submit", (ev) => {
    ev.preventDefault();
    void refreshData();
  });

  $("chart-case-select").addEventListener("change", renderComparisonChart);
  $("chart-bytes-select").addEventListener("change", renderComparisonChart);
  $("results-origin-bytes")?.addEventListener("change", renderOriginSummary);

  $("runs-table-wrap").addEventListener("click", (ev) => {
    const tr = ev.target.closest("tr[data-run-id]");
    if (tr) void openRunDialog(tr.dataset.runId);
  });

  $("runs-table-wrap").addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" && ev.key !== " ") return;
    const tr = ev.target.closest("tr[data-run-id]");
    if (tr) {
      ev.preventDefault();
      void openRunDialog(tr.dataset.runId);
    }
  });

  await refreshData();

  if (location.hash.startsWith("#run=")) {
    const runId = location.hash.slice("#run=".length);
    if (/^[A-Za-z0-9_-]{8,80}$/.test(runId)) {
      void openRunDialog(runId);
    }
  }
}

void init();
