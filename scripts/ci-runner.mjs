#!/usr/bin/env node
/**
 * Automated headless Chrome runner for PostBench CI verification.
 * Uses native Node fetch + WebSocket over Chrome DevTools Protocol (no Playwright/Puppeteer needed).
 *
 * Usage:
 *   POSTBENCH_URL=http://localhost:8787 REPORTER_TOKEN=... node scripts/ci-runner.mjs --preset quick
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
const presetArgIdx = args.indexOf("--preset");
const preset = presetArgIdx >= 0 && args[presetArgIdx + 1] ? args[presetArgIdx + 1] : "quick";
const baseUrl = (process.env.POSTBENCH_URL || "http://localhost:8787").replace(/\/+$/, "");
const reporterToken = process.env.REPORTER_TOKEN || "";

const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter(Boolean);

const chromeBin = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!chromeBin) {
  console.error("Could not find Chrome/Chromium binary. Set CHROME_BIN.");
  process.exit(1);
}

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "postbench-chrome-"));
const chrome = spawn(
  chromeBin,
  [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "about:blank",
  ],
  { stdio: ["ignore", "pipe", "pipe"] },
);

let ws = null;
let nextCmdId = 1;
const pendingCmds = new Map();

function cdpCall(method, params = {}) {
  const id = nextCmdId++;
  return new Promise((resolve, reject) => {
    pendingCmds.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function run() {
  const wsEndpoint = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Chrome DevTools startup timed out")), 15000);
    const onData = (chunk) => {
      const text = chunk.toString();
      const match = text.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    };
    chrome.stderr.on("data", onData);
    chrome.stdout.on("data", onData);
    chrome.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited prematurely with code ${code}`));
    });
  });

  const infoUrl = wsEndpoint.replace(/^ws:/, "http:").replace(/\/devtools\/browser\/.*$/, "/json/list");
  const pages = await (await fetch(infoUrl)).json();
  const pageWsUrl = pages[0]?.webSocketDebuggerUrl;
  if (!pageWsUrl) throw new Error("No DevTools page target found");

  ws = new WebSocket(pageWsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });

  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pendingCmds.has(msg.id)) {
      const entry = pendingCmds.get(msg.id);
      pendingCmds.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error.message));
      else entry.resolve(msg.result);
    }
  });

  await cdpCall("Page.enable");
  await cdpCall("Runtime.enable");
  await cdpCall("Page.navigate", { url: `${baseUrl}/` });
  await new Promise((r) => setTimeout(r, 1200));

  const evalExpr = async (expression) => {
    const res = await cdpCall("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Browser eval error: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value;
  };

  const payload = await evalExpr(`(async () => {
    const { buildBenchmarkTasks } = await import('/js/suite.js');
    const { executeBenchmarkQueue } = await import('/js/runner.js');
    const { probeCapabilities, detectClientBrowser, measureTimerResolutionUs } = await import('/js/env.js');

    const capabilities = probeCapabilities();
    const browserInfo = detectClientBrowser();
    const timerResolutionUs = measureTimerResolutionUs();
    const config = await (await fetch('/api/v1/config')).json();
    const sessResp = await fetch('/api/v1/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ isolationMode: capabilities.crossOriginIsolated ? 'isolated' : 'standard', suiteVersion: config.suiteVersion }),
    });
    const sessText = await sessResp.text();
    if (!sessResp.ok) {
      throw new Error('Session creation failed (' + sessResp.status + '): ' + sessText);
    }
    const sess = JSON.parse(sessText);

    const tasks = buildBenchmarkTasks({
      presetId: ${JSON.stringify(preset)},
      selectedCategories: ['baseline', 'worker', 'sw-storage', 'window-frame', 'realworld'],
      capabilities,
      config,
    });

    const t0 = performance.now();
    const metrics = await executeBenchmarkQueue(tasks, { workSeed: sess.workSeed });
    const clientElapsedMs = Math.round((performance.now() - t0) * 100) / 100;
    const cases = metrics.map(({ samplesMs, ...rest }) => rest);

    return {
      sessionId: sess.sessionId,
      sessionSignature: sess.signature,
      suiteVersion: config.suiteVersion,
      preset: ${JSON.stringify(preset)},
      isolationMode: capabilities.crossOriginIsolated ? 'isolated' : 'standard',
      clientElapsedMs,
      envInfo: {
        ...browserInfo,
        crossOriginIsolated: capabilities.crossOriginIsolated,
        timerResolutionUs,
        visibilityChanges: 0,
        capabilities,
      },
      cases,
      summary: {
        totalCases: cases.length,
        passedCases: cases.filter((c) => c.status === 'ok').length,
      },
    };
  })()`);

  const headers = { "content-type": "application/json" };
  if (reporterToken) {
    headers.authorization = `Bearer ${reporterToken}`;
  }

  const submitResp = await fetch(`${baseUrl}/api/v1/runs`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  const submitJson = await submitResp.json();
  console.log(JSON.stringify({ status: submitResp.status, passed: payload.summary.passedCases, total: payload.summary.totalCases, result: submitJson }, null, 2));
  if (!submitResp.ok) process.exitCode = 1;
}

try {
  await run();
} finally {
  if (ws) ws.close();
  chrome.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 200));
  try {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  } catch {
    // ignore temp profile lock on fast exit
  }
}
