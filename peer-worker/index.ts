interface PeerEnv {
  ASSETS: Fetcher;
  OAC_HEADER?: string;
}

const ALLOWED_PREFIXES = ["/receivers/", "/shared/", "/css/"];

export default {
  async fetch(request: Request, env: PeerEnv): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return new Response(
        JSON.stringify({
          ok: true,
          role: "postbench-peer",
          oac: env.OAC_HEADER || "?1",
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

    if (!ALLOWED_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))) {
      return new Response("Not Found", { status: 404 });
    }

    const assetResponse = await env.ASSETS.fetch(request);
    const headers = new Headers(assetResponse.headers);
    const isStandard = url.searchParams.get("mode") === "standard";

    headers.set("cross-origin-resource-policy", "cross-origin");
    headers.set("access-control-allow-origin", "*");
    headers.set("x-content-type-options", "nosniff");
    headers.set("referrer-policy", "no-referrer");
    headers.set("origin-agent-cluster", env.OAC_HEADER === "?0" ? "?0" : "?1");
    headers.set(
      "content-security-policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'self'",
    );

    if (!isStandard) {
      headers.set("cross-origin-embedder-policy", "require-corp");
    } else {
      headers.delete("cross-origin-embedder-policy");
    }

    return new Response(assetResponse.body, {
      status: assetResponse.status,
      statusText: assetResponse.statusText,
      headers,
    });
  },
} satisfies ExportedHandler<PeerEnv>;
