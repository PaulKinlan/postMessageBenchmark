// Optional WebMCP client-side tool registration when supported in preview browsers.

function resolveModelContext() {
  const ctx = document.modelContext || navigator.modelContext;
  if (!ctx || typeof ctx.registerTool !== "function") return null;
  return ctx;
}

function registerSafe(modelContext, tool, signal) {
  try {
    return modelContext.registerTool(tool, { signal });
  } catch {
    return null;
  }
}

/**
 * Register benchmark runner tools with AbortController cleanup on pagehide.
 */
export function registerRunnerWebMcpTools({ getState, runPreset, runOriginComparison }) {
  const modelContext = resolveModelContext();
  if (!modelContext) return null;

  const controller = new AbortController();
  const { signal } = controller;

  registerSafe(
    modelContext,
    {
      name: "get_environment_capabilities",
      description: "Inspect detected browser IPC capabilities, isolation mode, timer resolution, and configured peer origins.",
      inputSchema: { type: "object", properties: {} },
      execute() {
        const s = getState();
        return {
          isolationMode: s.isolationMode,
          timerResolutionUs: s.timerResolutionUs,
          browser: s.browserInfo,
          capabilities: s.capabilities,
          config: s.config,
        };
      },
      annotations: { readOnlyHint: true },
    },
    signal,
  );

  registerSafe(
    modelContext,
    {
      name: "get_current_results",
      description: "Read benchmark metrics currently held in the active PostBench runner session without modifying state.",
      inputSchema: {
        type: "object",
        properties: {
          caseIdPrefix: {
            type: "string",
            description: "Optional caseId prefix filter (e.g. 'iframe.', 'worker.', 'realworld.').",
          },
        },
      },
      execute(input = {}) {
        const s = getState();
        const prefix = typeof input.caseIdPrefix === "string" ? input.caseIdPrefix : "";
        const metrics = prefix ? s.metrics.filter((m) => m.caseId.startsWith(prefix)) : s.metrics;
        return {
          running: s.running,
          presetId: s.presetId,
          isolationMode: s.isolationMode,
          count: metrics.length,
          metrics,
        };
      },
      annotations: { readOnlyHint: true },
    },
    signal,
  );

  registerSafe(
    modelContext,
    {
      name: "run_origin_comparison",
      description: "Run the Same-Origin vs Cross-Origin Iframes benchmark suite and return the completed metrics.",
      inputSchema: {
        type: "object",
        properties: {
          presetId: {
            type: "string",
            enum: ["quick", "standard"],
            description: "Payload ladder preset to run for origin boundaries (defaults to 'quick').",
          },
        },
      },
      async execute(input = {}) {
        if (getState().running) {
          return { error: "A benchmark run is already in progress." };
        }
        const presetId = input.presetId === "standard" ? "standard" : "quick";
        await runOriginComparison(presetId);
        return {
          presetId,
          metrics: getState().metrics,
        };
      },
    },
    signal,
  );

  registerSafe(
    modelContext,
    {
      name: "run_benchmark_preset",
      description: "Run a PostBench benchmark preset locally in the current browser tab without auto-submitting to D1.",
      inputSchema: {
        type: "object",
        properties: {
          presetId: {
            type: "string",
            enum: ["quick", "standard", "deep"],
            description: "Benchmark preset granularity.",
          },
          categories: {
            type: "array",
            items: {
              type: "string",
              enum: ["baseline", "worker", "sw-storage", "window-frame", "realworld"],
            },
            description: "Categories to run (defaults to all categories).",
          },
        },
      },
      async execute(input = {}) {
        if (getState().running) {
          return { error: "A benchmark run is already in progress." };
        }
        const presetId = ["quick", "standard", "deep"].includes(input.presetId) ? input.presetId : "quick";
        const categories = Array.isArray(input.categories) && input.categories.length > 0
          ? input.categories
          : ["baseline", "worker", "sw-storage", "window-frame", "realworld"];
        await runPreset(presetId, categories);
        return {
          presetId,
          categories,
          metrics: getState().metrics,
        };
      },
    },
    signal,
  );

  window.addEventListener("pagehide", () => controller.abort(), { once: true });
  return controller;
}

/**
 * Register read-only D1 results query tool on /results/.
 */
export function registerResultsWebMcpTools({ fetchSummaries }) {
  const modelContext = resolveModelContext();
  if (!modelContext) return null;

  const controller = new AbortController();
  registerSafe(
    modelContext,
    {
      name: "query_stored_summaries",
      description: "Query aggregated cross-browser Web IPC benchmark medians from Cloudflare D1.",
      inputSchema: {
        type: "object",
        properties: {
          browserFamily: { type: "string", description: "Optional browser family filter (e.g. Chrome, Firefox, Safari)." },
          isolationMode: { type: "string", enum: ["isolated", "standard"], description: "Optional isolation mode filter." },
          category: { type: "string", description: "Optional category ID filter." },
          trustTier: {
            type: "string",
            enum: ["verified-ci", "attested-browser", "local-dev", "flagged"],
            description: "Optional trust tier filter.",
          },
        },
      },
      async execute(input = {}) {
        return fetchSummaries(input);
      },
      annotations: { readOnlyHint: true },
    },
    controller.signal,
  );

  window.addEventListener("pagehide", () => controller.abort(), { once: true });
  return controller;
}
