import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("Dual-mode isolation & security headers", () => {
  it("serves COOP+COEP+CORP+CSP on / (Isolated Mode)", async () => {
    const resp = await SELF.fetch("https://example.com/");
    expect(resp.status).toBe(200);
    expect(resp.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(resp.headers.get("cross-origin-embedder-policy")).toBe("require-corp");
    expect(resp.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    expect(resp.headers.get("x-content-type-options")).toBe("nosniff");
    expect(resp.headers.get("content-security-policy")).toContain("script-src 'self'");
  });

  it("omits COOP and COEP on /standard/ and ?mode=standard receivers", async () => {
    const stdResp = await SELF.fetch("https://example.com/standard/");
    expect(stdResp.status).toBe(200);
    expect(stdResp.headers.get("cross-origin-opener-policy")).toBeNull();
    expect(stdResp.headers.get("cross-origin-embedder-policy")).toBeNull();
    expect(stdResp.headers.get("cross-origin-resource-policy")).toBe("cross-origin");

    const receiverStd = await SELF.fetch("https://example.com/receivers/frame.html?mode=standard");
    expect(receiverStd.status).toBe(200);
    expect(receiverStd.headers.get("cross-origin-opener-policy")).toBeNull();
    expect(receiverStd.headers.get("cross-origin-embedder-policy")).toBeNull();
    expect(receiverStd.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("serves /sw.js with Service-Worker-Allowed: / and CORS headers on /shared/", async () => {
    const swResp = await SELF.fetch("https://example.com/sw.js");
    expect(swResp.status).toBe(200);
    expect(swResp.headers.get("service-worker-allowed")).toBe("/");

    const sharedResp = await SELF.fetch("https://example.com/shared/proof.js");
    expect(sharedResp.status).toBe(200);
    expect(sharedResp.headers.get("access-control-allow-origin")).toBe("*");
    expect(sharedResp.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
  });
});
