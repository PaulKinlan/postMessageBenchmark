import { handleApiRoute } from "./api.ts";
import { type AppEnv, resolveServerMode } from "./integrity.ts";

function buildCsp(env: AppEnv): string {
  const peerOrigin = (env.PEER_ORIGIN ?? "").trim();
  const hasTurnstile = Boolean(env.TURNSTILE_SITE_KEY && env.TURNSTILE_SITE_KEY.trim().length > 0);

  const scriptSrc = ["'self'"];
  const frameSrc = ["'self'"];
  const connectSrc = ["'self'"];

  if (hasTurnstile) {
    scriptSrc.push("https://challenges.cloudflare.com");
    frameSrc.push("https://challenges.cloudflare.com");
  }

  if (peerOrigin) {
    frameSrc.push(peerOrigin);
    connectSrc.push(peerOrigin);
  } else {
    // Allow local loopback peer testing between localhost <-> 127.0.0.1 in development.
    frameSrc.push("http://127.0.0.1:*", "http://localhost:*");
    connectSrc.push("http://127.0.0.1:*", "http://localhost:*");
  }

  return [
    "default-src 'self'",
    `script-src ${scriptSrc.join(" ")}`,
    "worker-src 'self' blob:",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    `connect-src ${connectSrc.join(" ")}`,
    `frame-src ${frameSrc.join(" ")}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; ");
}

function isStandardModeRequest(url: URL): boolean {
  if (url.pathname === "/standard" || url.pathname.startsWith("/standard/")) {
    return true;
  }
  if (url.searchParams.get("mode") === "standard") {
    return true;
  }
  return false;
}

function applySecurityHeaders(response: Response, url: URL, env: AppEnv): Response {
  const headers = new Headers(response.headers);
  const standardMode = isStandardModeRequest(url);

  if (!standardMode) {
    headers.set("cross-origin-opener-policy", "same-origin");
    headers.set("cross-origin-embedder-policy", "require-corp");
  } else {
    headers.delete("cross-origin-opener-policy");
    headers.delete("cross-origin-embedder-policy");
  }

  headers.set("cross-origin-resource-policy", "cross-origin");
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "no-referrer");
  headers.set("permissions-policy", "camera=(), microphone=(), geolocation=()");
  headers.set("content-security-policy", buildCsp(env));

  if (url.pathname.startsWith("/receivers/") || url.pathname.startsWith("/shared/")) {
    headers.set("access-control-allow-origin", "*");
  }

  if (url.pathname === "/sw.js") {
    headers.set("service-worker-allowed", "/");
    headers.set("cache-control", "no-cache");
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: AppEnv): Promise<Response> {
    const url = new URL(request.url);
    const serverMode = resolveServerMode(env.SERVER_MODE);

    try {
      const apiResponse = await handleApiRoute(request, url, env, serverMode);
      if (apiResponse) {
        return apiResponse;
      }

      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response(JSON.stringify({ error: "Method not allowed" }), {
          status: 405,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "x-content-type-options": "nosniff",
          },
        });
      }

      const assetResponse = await env.ASSETS.fetch(request);
      return applySecurityHeaders(assetResponse, url, env);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown internal error";
      console.error(
        JSON.stringify({
          message: "unhandled worker error",
          path: url.pathname,
          method: request.method,
          error: message,
        }),
      );
      return new Response(JSON.stringify({ error: "Internal server error" }), {
        status: 500,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }
  },
} satisfies ExportedHandler<AppEnv>;
