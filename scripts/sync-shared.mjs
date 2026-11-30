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

console.log(`Synced ${files.length} shared modules to public/shared/`);
