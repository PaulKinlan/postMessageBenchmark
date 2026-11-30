// Browser capability probing, timer precision measurement, visibility tracking,
// and sessionStorage crash detection for PostBench.

const CRASH_KEY = "postbench_active_case_v1";

export function probeCapabilities() {
  let transferableStreams = false;
  if (typeof ReadableStream !== "undefined" && typeof MessageChannel !== "undefined") {
    try {
      const mc = new MessageChannel();
      const rs = new ReadableStream();
      mc.port1.postMessage(rs, [rs]);
      mc.port1.close();
      mc.port2.close();
      transferableStreams = true;
    } catch {
      transferableStreams = false;
    }
  }

  return {
    crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
    originAgentCluster:
      typeof globalThis.originAgentCluster === "boolean"
        ? globalThis.originAgentCluster
        : null,
    sharedArrayBuffer: typeof SharedArrayBuffer !== "undefined",
    atomicsWaitAsync:
      typeof Atomics !== "undefined" && typeof Atomics.waitAsync === "function",
    worker: typeof Worker !== "undefined",
    sharedWorker: typeof SharedWorker !== "undefined",
    serviceWorker: typeof navigator !== "undefined" && "serviceWorker" in navigator,
    broadcastChannel: typeof BroadcastChannel !== "undefined",
    messageChannel: typeof MessageChannel !== "undefined",
    structuredClone: typeof globalThis.structuredClone === "function",
    transferableStreams,
    imageBitmap: typeof createImageBitmap === "function",
    offscreenCanvas: typeof OffscreenCanvas !== "undefined",
    offscreenCanvasControl:
      typeof HTMLCanvasElement !== "undefined" &&
      typeof HTMLCanvasElement.prototype.transferControlToOffscreen === "function",
    indexedDB: typeof indexedDB !== "undefined",
    cacheStorage: typeof caches !== "undefined",
    opfs: Boolean(
      typeof navigator !== "undefined" &&
        navigator.storage &&
        typeof navigator.storage.getDirectory === "function",
    ),
    schedulerPostTask: Boolean(
      typeof globalThis.scheduler !== "undefined" &&
        typeof globalThis.scheduler.postTask === "function",
    ),
    audioWorklet:
      typeof AudioContext !== "undefined" &&
      "audioWorklet" in AudioContext.prototype,
    webrtc: typeof RTCPeerConnection !== "undefined",
    longAnimationFrames:
      typeof PerformanceObserver !== "undefined" &&
      Array.isArray(PerformanceObserver.supportedEntryTypes) &&
      PerformanceObserver.supportedEntryTypes.includes("long-animation-frame"),
    schedulerYield:
      typeof globalThis.scheduler !== "undefined" &&
      typeof globalThis.scheduler.yield === "function",
    visibilityStateEntry: "VisibilityStateEntry" in globalThis,
    sanitizerApi:
      typeof Element !== "undefined" && Object.hasOwn(Element.prototype, "setHTML"),
    popoverApi:
      typeof HTMLElement !== "undefined" && "popover" in HTMLElement.prototype,
    dialogClosedBy:
      typeof HTMLDialogElement !== "undefined" && "closedBy" in HTMLDialogElement.prototype,
    webMcp: Boolean(
      (typeof document !== "undefined" &&
        document.modelContext &&
        typeof document.modelContext.registerTool === "function") ||
        (typeof navigator !== "undefined" &&
          navigator.modelContext &&
          typeof navigator.modelContext.registerTool === "function"),
    ),
  };
}

/**
 * Empirically probe minimum positive performance.now() tick resolution in microseconds.
 */
export function measureTimerResolutionUs() {
  const deltas = [];
  let prev = performance.now();
  let spins = 0;
  while (deltas.length < 40 && spins < 200000) {
    spins++;
    const now = performance.now();
    const d = now - prev;
    if (d > 0) {
      deltas.push(d);
      prev = now;
    }
  }
  if (deltas.length === 0) return null;
  deltas.sort((a, b) => a - b);
  const minMs = deltas[0];
  return Math.round(minMs * 1000 * 100) / 100;
}

export function detectClientBrowser() {
  const ua = navigator.userAgent || "";
  let browserFamily = "Unknown";
  let browserVersion = "0";

  if (/HeadlessChrome\/([\d.]+)/.test(ua)) {
    browserFamily = "HeadlessChrome";
    browserVersion = RegExp.$1;
  } else if (/Edg\/([\d.]+)/.test(ua) || /EdgA\/([\d.]+)/.test(ua) || /EdgiOS\/([\d.]+)/.test(ua)) {
    browserFamily = "Edge";
    browserVersion = RegExp.$1;
  } else if (/OPR\/([\d.]+)/.test(ua)) {
    browserFamily = "Opera";
    browserVersion = RegExp.$1;
  } else if (/Firefox\/([\d.]+)/.test(ua) || /FxiOS\/([\d.]+)/.test(ua)) {
    browserFamily = "Firefox";
    browserVersion = RegExp.$1;
  } else if (/CriOS\/([\d.]+)/.test(ua)) {
    browserFamily = "Chrome";
    browserVersion = RegExp.$1;
  } else if (/Chrome\/([\d.]+)/.test(ua)) {
    browserFamily = "Chrome";
    browserVersion = RegExp.$1;
  } else if (/Version\/([\d.]+).*Safari\//.test(ua)) {
    browserFamily = "Safari";
    browserVersion = RegExp.$1;
  } else if (/Safari\//.test(ua)) {
    browserFamily = "Safari";
  }

  let osFamily = "Unknown";
  if (/iPhone|iPad|iPod/.test(ua)) osFamily = "iOS";
  else if (/Android/.test(ua)) osFamily = "Android";
  else if (/CrOS/.test(ua)) osFamily = "ChromeOS";
  else if (/Mac OS X|Macintosh/.test(ua)) osFamily = "macOS";
  else if (/Windows/.test(ua)) osFamily = "Windows";
  else if (/Linux/.test(ua)) osFamily = "Linux";

  let deviceClass = "desktop";
  if (/Mobile|iPhone|Android.*Mobile/.test(ua)) deviceClass = "mobile";
  else if (/iPad|Tablet/.test(ua)) deviceClass = "tablet";

  return {
    browserFamily,
    browserVersion: browserVersion.split(".")[0] || "0",
    osFamily,
    deviceClass,
    hardwareConcurrency: navigator.hardwareConcurrency || null,
  };
}

export function resolveCrossOriginPeer(configuredPeerOrigin = "") {
  if (configuredPeerOrigin && configuredPeerOrigin.trim()) {
    return configuredPeerOrigin.trim().replace(/\/+$/, "");
  }
  const port = location.port ? `:${location.port}` : "";
  if (location.hostname === "localhost") {
    return `${location.protocol}//127.0.0.1${port}`;
  }
  if (location.hostname === "127.0.0.1") {
    return `${location.protocol}//localhost${port}`;
  }
  return "";
}

export function resolvePeerOrigins(config = {}) {
  const port = location.port ? `:${location.port}` : "";
  const loopbackPeer =
    location.hostname === "localhost"
      ? `${location.protocol}//127.0.0.1${port}`
      : location.hostname === "127.0.0.1"
        ? `${location.protocol}//localhost${port}`
        : "";

  const sameSiteOacOff = (config?.peerOrigin || "").trim().replace(/\/+$/, "");
  const sameSiteOacOn = (config?.oacPeerOrigin || "").trim().replace(/\/+$/, "");
  const crossSiteEtld =
    (config?.crossSitePeerOrigin || "").trim().replace(/\/+$/, "") || loopbackPeer;

  return {
    sameSiteOacOff,
    sameSiteOacOn,
    crossSiteEtld,
    anyCrossOrigin: sameSiteOacOff || sameSiteOacOn || crossSiteEtld,
  };
}

export function readAndClearCrashNote() {
  try {
    const raw = sessionStorage.getItem(CRASH_KEY);
    if (!raw) return null;
    sessionStorage.removeItem(CRASH_KEY);
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function markActiveCase(caseId, payloadBytes) {
  try {
    sessionStorage.setItem(
      CRASH_KEY,
      JSON.stringify({ caseId, payloadBytes, startedAt: new Date().toISOString() }),
    );
  } catch {
    // ignore storage errors
  }
}

export function clearActiveCase() {
  try {
    sessionStorage.removeItem(CRASH_KEY);
  } catch {
    // ignore
  }
}

export class VisibilityTracker {
  constructor() {
    this.changes = 0;
    this._active = false;
    this._startPerf = 0;
    this._initiallyHidden = false;
    this._firstHiddenAtMs = null;
    this._supportsVisibilityEntry =
      typeof window !== "undefined" && "VisibilityStateEntry" in window;
    this._onChange = () => {
      if (this._active && document.hidden) {
        this.changes++;
        if (this._firstHiddenAtMs === null) {
          this._firstHiddenAtMs = performance.now();
        }
      }
    };
    document.addEventListener("visibilitychange", this._onChange);
  }

  start() {
    this._startPerf = performance.now();
    this._initiallyHidden = document.visibilityState === "hidden";
    this._firstHiddenAtMs = this._initiallyHidden ? this._startPerf : null;

    if (this._supportsVisibilityEntry) {
      const entries = performance.getEntriesByType("visibility-state");
      if (entries.length > 0 && entries[0].name === "hidden") {
        this._initiallyHidden = true;
        this._firstHiddenAtMs = entries[0].startTime;
      }
    }

    this.changes = document.hidden ? 1 : 0;
    this._active = true;
  }

  stop() {
    const endPerf = performance.now();
    this._active = false;

    if (this._supportsVisibilityEntry) {
      const entries = performance.getEntriesByType("visibility-state");
      if (entries.length > 0) {
        let count = document.visibilityState === "hidden" ? 1 : 0;
        let overlapCount = 0;
        for (const entry of entries) {
          if (entry.name === "hidden" && entry.startTime >= this._startPerf && entry.startTime <= endPerf) {
            overlapCount++;
            if (this._firstHiddenAtMs === null) {
              this._firstHiddenAtMs = entry.startTime;
            }
          }
        }
        this.changes = Math.max(this.changes, overlapCount, count);
      }
    }

    return this.changes;
  }

  getDetails() {
    return {
      initiallyBackgrounded: this._initiallyHidden,
      firstHiddenAtMs: this._firstHiddenAtMs,
      changes: this.changes,
      usedVisibilityStateEntry: this._supportsVisibilityEntry,
    };
  }

  destroy() {
    document.removeEventListener("visibilitychange", this._onChange);
  }
}
