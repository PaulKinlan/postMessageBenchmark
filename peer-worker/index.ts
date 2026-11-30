interface PeerEnv {
  ASSETS: Fetcher;
  OAC_HEADER?: string;
  MAIN_ORIGIN?: string;
}

const DEFAULT_MAIN_ORIGIN = "https://postbench.dev";
const ALLOWED_PREFIXES = ["/receivers/", "/shared/", "/css/"];
const ALLOWED_EXACT = new Set(["/favicon.svg"]);

function escHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function buildSecurityHeaders(oacValue: string, isStandard: boolean, base?: HeadersInit): Headers {
  const headers = new Headers(base);
  headers.set("cross-origin-resource-policy", "cross-origin");
  headers.set("access-control-allow-origin", "*");
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "no-referrer");
  headers.set("origin-agent-cluster", oacValue);
  headers.set(
    "content-security-policy",
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'self'",
  );
  if (!isStandard) {
    headers.set("cross-origin-embedder-policy", "require-corp");
  } else {
    headers.delete("cross-origin-embedder-policy");
  }
  return headers;
}

function renderPeerLandingHtml({
  origin,
  oac,
  mainOrigin,
}: {
  origin: string;
  oac: string;
  mainOrigin: string;
}): string {
  const modeDesc =
    oac === "?0"
      ? "Site-keyed clustering requested (<code>Origin-Agent-Cluster: ?0</code>)"
      : "Origin-keyed clustering requested (<code>Origin-Agent-Cluster: ?1</code>)";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="light dark">
  <title>PostBench Cross-Origin Receiver Peer (${escHtml(oac)})</title>
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/css/styles.css">
</head>
<body>
  <header class="masthead">
    <div class="masthead-inner">
      <a class="brand" href="${escHtml(mainOrigin)}/">PostBench</a>
      <nav class="primary-nav" aria-label="Primary">
        <a href="${escHtml(mainOrigin)}/">Runner (Isolated)</a>
        <a href="${escHtml(mainOrigin)}/standard/">Runner (Standard)</a>
        <a href="${escHtml(mainOrigin)}/standard/?oac=0">Standard (OAC ?0)</a>
        <a href="${escHtml(mainOrigin)}/results/">Results</a>
      </nav>
    </div>
  </header>
  <main class="container prose">
    <p class="eyebrow">PostBench Cross-Origin Companion Worker</p>
    <h1>Same-Site Cross-Origin IPC Receiver Peer</h1>
    <p class="lede">
      This origin (<code>${escHtml(origin)}</code>) is a dedicated companion peer for
      <a href="${escHtml(mainOrigin)}/">PostBench</a>. It serves passive receiver documents so the main benchmark
      runner can measure real cross-origin and <code>Origin-Agent-Cluster</code> process boundaries.
    </p>
    <ul>
      <li><strong>Peer Origin:</strong> <code>${escHtml(origin)}</code></li>
      <li><strong>Header Policy:</strong> ${modeDesc} · <code>Cross-Origin-Resource-Policy: cross-origin</code></li>
    </ul>
    <h2>Return to Benchmark Runner</h2>
    <p>
      <a class="btn btn-primary" href="${escHtml(mainOrigin)}/">Open Isolated Runner</a>
      <a class="btn" href="${escHtml(mainOrigin)}/standard/">Open Standard Mode Runner</a>
      <a class="btn" href="${escHtml(mainOrigin)}/standard/?oac=0">Open Standard (OAC ?0)</a>
    </p>
    <h2>Receiver &amp; Diagnostic Endpoints</h2>
    <ul>
      <li><a href="/receivers/frame">Iframe Receiver (<code>/receivers/frame</code>)</a></li>
      <li><a href="/receivers/popup?mode=standard">Popup Receiver (<code>/receivers/popup?mode=standard</code>)</a></li>
      <li><a href="/health">Health JSON (<code>/health</code>)</a></li>
    </ul>
  </main>
</body>
</html>
`;
}

export default {
  async fetch(request: Request, env: PeerEnv): Promise<Response> {
    const url = new URL(request.url);
    const oacValue = env.OAC_HEADER === "?0" ? "?0" : "?1";
    const mainOrigin = (env.MAIN_ORIGIN || DEFAULT_MAIN_ORIGIN).trim().replace(/\/+$/, "");

    if (url.pathname === "/health") {
      return new Response(
        JSON.stringify({
          ok: true,
          role: "postbench-peer",
          oac: oacValue,
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "access-control-allow-origin": "*",
            "cross-origin-resource-policy": "cross-origin",
          },
        },
      );
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const isStandard = url.searchParams.get("mode") === "standard";

    if (url.pathname === "/" || url.pathname === "/index.html") {
      const headers = buildSecurityHeaders(oacValue, isStandard);
      headers.set("content-type", "text/html; charset=utf-8");
      const html = renderPeerLandingHtml({ origin: url.origin, oac: oacValue, mainOrigin });
      return new Response(request.method === "HEAD" ? null : html, {
        status: 200,
        headers,
      });
    }

    if (
      !ALLOWED_EXACT.has(url.pathname) &&
      !ALLOWED_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))
    ) {
      return new Response("Not Found", { status: 404 });
    }

    const assetResponse = await env.ASSETS.fetch(request);
    const headers = buildSecurityHeaders(oacValue, isStandard, assetResponse.headers);

    return new Response(assetResponse.body, {
      status: assetResponse.status,
      statusText: assetResponse.statusText,
      headers,
    });
  },
} satisfies ExportedHandler<PeerEnv>;
