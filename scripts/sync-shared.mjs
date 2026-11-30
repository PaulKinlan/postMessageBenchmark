import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const sharedDir = path.join(root, "shared");
const publicSharedDir = path.join(root, "public", "shared");

fs.mkdirSync(publicSharedDir, { recursive: true });

const files = fs
  .readdirSync(sharedDir)
  .filter((name) => name.endsWith(".js"))
  .sort();

const fileHashes = {};
for (const file of files) {
  const src = path.join(sharedDir, file);
  const dst = path.join(publicSharedDir, file);
  const content = fs.readFileSync(src);
  fs.writeFileSync(dst, content);
  fileHashes[`shared/${file}`] = crypto.createHash("sha256").update(content).digest("hex");
}

// Generate classic-script variant of proof.js for classic Workers and Service Workers
// using importScripts() without duplicating implementation logic.
const proofSource = fs.readFileSync(path.join(sharedDir, "proof.js"), "utf8");
const proofClassicBody = proofSource.replace(/^export\s+function\s+/gm, "function ");
const proofClassic = `// Auto-generated from shared/proof.js by scripts/sync-shared.mjs. Do not edit.\n(function (globalScope) {\n${proofClassicBody}\n  globalScope.PostBenchProof = {\n    fnv1a32,\n    hashString32,\n    makeProofKey,\n    derivePayloadSeed,\n    fillDeterministicBytes,\n    computePayloadChecksum,\n    expectedPayloadChecksum,\n    generateDeterministicString,\n    expectedStringChecksum,\n    computeEchoTagChecksum,\n    computeCaseProof,\n    expectedDeterministicCaseProof,\n  };\n})(typeof globalThis !== "undefined" ? globalThis : self);\n`;
fs.writeFileSync(path.join(publicSharedDir, "proof.classic.js"), proofClassic);
fileHashes["shared/proof.classic.js"] = crypto
  .createHash("sha256")
  .update(proofClassic)
  .digest("hex");

const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const buildInfo = {
  suiteVersion: pkg.version,
  generatedAt: new Date().toISOString(),
  hashes: fileHashes,
};

fs.writeFileSync(
  path.join(publicSharedDir, "build-info.json"),
  `${JSON.stringify(buildInfo, null, 2)}\n`,
);

// Emit minimal cross-site eTLD+1 static receiver bundle for Cloudflare Pages
const etldDir = path.join(root, "dist", "etld-peer");
fs.mkdirSync(path.join(etldDir, "receivers"), { recursive: true });
fs.mkdirSync(path.join(etldDir, "shared"), { recursive: true });
fs.mkdirSync(path.join(etldDir, "css"), { recursive: true });

for (const relPath of [
  "favicon.svg",
  "receivers/frame.html",
  "receivers/popup.html",
  "receivers/frame-responder.js",
  "shared/proof.classic.js",
  "css/styles.css",
]) {
  fs.copyFileSync(path.join(root, "public", relPath), path.join(etldDir, relPath));
}

const mainOrigin = "https://postbench.dev";
fs.writeFileSync(
  path.join(etldDir, "index.html"),
  `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="light dark">
  <title>PostBench Cross-Site eTLD+1 Receiver Peer</title>
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/css/styles.css">
</head>
<body>
  <header class="masthead">
    <div class="masthead-inner">
      <a class="brand" href="${mainOrigin}/">PostBench</a>
      <nav class="primary-nav" aria-label="Primary">
        <a href="${mainOrigin}/">Runner (Isolated)</a>
        <a href="${mainOrigin}/standard/">Runner (Standard)</a>
        <a href="${mainOrigin}/results/">Results</a>
      </nav>
    </div>
  </header>
  <main class="container prose">
    <p class="eyebrow">PostBench Cross-Site Companion Host (pages.dev)</p>
    <h1>Cross-Site Different-<code>eTLD+1</code> IPC Receiver Peer</h1>
    <p class="lede">
      This origin sits on <code>pages.dev</code> (a separate registrable <code>eTLD+1</code> from
      <code>postbench.dev</code>) so <a href="${mainOrigin}/">PostBench</a> can measure true
      cross-site site-isolation IPC against an unrelated registrable domain.
    </p>
    <ul>
      <li><strong>Header Policy:</strong> <code>Origin-Agent-Cluster: ?1</code> · <code>Cross-Origin-Resource-Policy: cross-origin</code></li>
    </ul>
    <h2>Return to Benchmark Runner</h2>
    <p>
      <a class="btn btn-primary" href="${mainOrigin}/">Open Isolated Runner</a>
      <a class="btn" href="${mainOrigin}/standard/">Open Standard Mode Runner</a>
    </p>
    <h2>Receiver Endpoints</h2>
    <ul>
      <li><a href="/receivers/frame">Iframe Receiver (<code>/receivers/frame</code>)</a></li>
      <li><a href="/receivers/popup?mode=standard">Popup Receiver (<code>/receivers/popup?mode=standard</code>)</a></li>
    </ul>
  </main>
</body>
</html>
`,
);

fs.writeFileSync(
  path.join(etldDir, "_headers"),
  [
    "/*",
    "  Cross-Origin-Resource-Policy: cross-origin",
    "  Cross-Origin-Embedder-Policy: require-corp",
    "  Origin-Agent-Cluster: ?1",
    "  Access-Control-Allow-Origin: *",
    "  X-Content-Type-Options: nosniff",
    "  Referrer-Policy: no-referrer",
    "",
  ].join("\n"),
);

console.log(`Synced ${files.length} shared modules to public/shared/ and built dist/etld-peer/`);
