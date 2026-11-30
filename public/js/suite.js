import { BENCHMARK_CATALOG, PRESETS, getCaseDefinition } from "/shared/catalog.js";
import { runBaselineCase } from "/js/channels/baselines.js";
import { runContextCase, runPopupSuiteWithWindow } from "/js/channels/contexts.js";
import { runRealworldCase } from "/js/channels/realworld.js";
import { runSabCase } from "/js/channels/sab.js";
import { runSwStorageCase } from "/js/channels/sw-storage.js";
import { runAudioWorkletSuiteWithContext, runWorkerCase } from "/js/channels/workers.js";

function scaleCount(base, scale, minVal) {
  return Math.max(minVal, Math.round(base * scale));
}

export async function runSingleCatalogEntry(def, payloadBytes, warmup, iterations, envCtx) {
  const args = {
    caseId: def.caseId,
    payloadBytes,
    warmup,
    iterations,
    workSeed: envCtx.workSeed,
    capabilities: envCtx.capabilities,
    config: envCtx.config,
    signal: envCtx.signal,
  };

  switch (def.category) {
    case "baseline":
      return runBaselineCase(args);
    case "worker":
      if (def.caseId.startsWith("worker.sab-")) {
        return runSabCase(args);
      }
      return runWorkerCase(args);
    case "sw-storage":
      return runSwStorageCase(args);
    case "window-frame":
      return runContextCase(args);
    case "realworld":
      return runRealworldCase(args);
    default:
      throw new Error(`Unknown benchmark category: ${def.category}`);
  }
}

function buildTasksFromDefs(defs, { presetId = "standard", capabilities, config }) {
  const preset = PRESETS[presetId] || PRESETS.standard;
  const allowedSizes = new Set(preset.sizes);
  const tasks = [];

  for (const def of defs) {
    if (!def || def.manualOnly) continue;

    // Determine which payload sizes apply for this preset
    let sizesToRun = def.sizes;
    if (def.sizes.length > 1) {
      const filtered = def.sizes.filter((s) => allowedSizes.has(s));
      if (filtered.length > 0) {
        sizesToRun = filtered;
      } else {
        sizesToRun = presetId === "quick" ? [def.sizes[0]] : def.sizes.filter((s) => s <= 4194304);
      }
    } else if (!preset.includeDeepOnly && def.sizes[0] > 8388608) {
      continue;
    }

    for (const payloadBytes of sizesToRun) {
      // Scale iterations downward slightly for huge buffers (>= 4 MiB) so deep runs finish quickly
      const sizeFactor = payloadBytes >= 16777216 ? 0.25 : payloadBytes >= 4194304 ? 0.45 : 1;
      const warmup = scaleCount(def.warmup, preset.iterationScale * sizeFactor, 1);
      const iterations = scaleCount(def.iterations, preset.iterationScale * sizeFactor, 3);

      tasks.push({
        caseId: def.caseId,
        label: def.label,
        category: def.category,
        scope: def.scope,
        payloadBytes,
        warmup,
        iterations,
        run: (workSeed, signal) =>
          runSingleCatalogEntry(def, payloadBytes, warmup, iterations, {
            workSeed,
            capabilities,
            config,
            signal,
          }),
      });
    }
  }

  return tasks;
}

/**
 * Expand selected preset + categories into an ordered list of runnable benchmark tasks.
 */
export function buildBenchmarkTasks({
  presetId = "standard",
  selectedCategories = null,
  capabilities,
  config,
}) {
  const categorySet = selectedCategories ? new Set(selectedCategories) : null;
  const defs = BENCHMARK_CATALOG.filter(
    (def) => !def.manualOnly && (!categorySet || categorySet.has(def.category)),
  );
  return buildTasksFromDefs(defs, { presetId, capabilities, config });
}

/**
 * Expand an explicit list of non-manual case IDs into runnable tasks.
 */
export function buildFocusedTasks(
  caseIds,
  { presetId = "quick", capabilities, config },
) {
  const defs = caseIds.map((id) => getCaseDefinition(id)).filter(Boolean);
  return buildTasksFromDefs(defs, { presetId, capabilities, config });
}

export function buildManualTask(caseId, capabilities, config, manualHandles = {}) {
  const def = getCaseDefinition(caseId);
  if (!def) throw new Error(`Unknown manual case: ${caseId}`);

  if (caseId === "audioworklet.port-rtt" && manualHandles.audioCtx) {
    return [
      {
        caseId: def.caseId,
        label: def.label,
        category: def.category,
        scope: def.scope,
        payloadBytes: 64,
        warmup: def.warmup,
        iterations: def.iterations,
        run: (workSeed, signal) =>
          runAudioWorkletSuiteWithContext({
            audioCtx: manualHandles.audioCtx,
            resumePromise: manualHandles.resumePromise,
            sizes: [64, 4096],
            warmup: def.warmup,
            iterations: def.iterations,
            workSeed,
            signal,
          }),
      },
    ];
  }

  if (
    (caseId === "popup.same-origin-port" ||
      caseId === "popup.cross-origin-port" ||
      caseId === "popup.cross-site-etld-port") &&
    manualHandles.popup
  ) {
    return [
      {
        caseId: def.caseId,
        label: def.label,
        category: def.category,
        scope: def.scope,
        payloadBytes: 64,
        warmup: def.warmup,
        iterations: def.iterations,
        run: (workSeed, signal) =>
          runPopupSuiteWithWindow({
            caseId: def.caseId,
            popup: manualHandles.popup,
            targetOrigin: manualHandles.targetOrigin,
            sizes: [64, 65536, 1048576],
            warmup: def.warmup,
            iterations: def.iterations,
            workSeed,
            signal,
          }),
      },
    ];
  }

  const sizes = caseId === "audioworklet.port-rtt" ? [64, 4096] : [64, 65536, 1048576];
  return sizes.map((payloadBytes) => ({
    caseId: def.caseId,
    label: def.label,
    category: def.category,
    scope: def.scope,
    payloadBytes,
    warmup: def.warmup,
    iterations: def.iterations,
    run: (workSeed, signal) =>
      runSingleCatalogEntry(def, payloadBytes, def.warmup, def.iterations, {
        workSeed,
        capabilities,
        config,
        signal,
      }),
  }));
}
