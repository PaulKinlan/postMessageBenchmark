import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("Dual-mode isolation & security headers", () => {
  it("serves COOP+COEP+CORP+CSP+OAC(?1) on / (Isolated Mode)", async () => {
    const resp = await SELF.fetch("https://example.com/");
    expect(resp.status).toBe(200);
    expect(resp.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(resp.headers.get("cross-origin-embedder-policy")).toBe("require-corp");
    expect(resp.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    expect(resp.headers.get("origin-agent-cluster")).toBe("?1");
    expect(resp.headers.get("x-content-type-options")).toBe("nosniff");
    expect(resp.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(resp.headers.get("content-security-policy")).toContain("https://peer.postbench.dev");
    expect(resp.headers.get("content-security-policy")).toContain("https://oac.postbench.dev");
    expect(resp.headers.get("content-security-policy")).toContain("https://postmessage-bench-etld.pages.dev");
    expect(resp.headers.get("speculation-rules")).toBe('"/speculation.json"');
  });

  it("redirects www.postbench.dev to apex postbench.dev with 301", async () => {
    const resp = await SELF.fetch("https://www.postbench.dev/standard/?oac=0", {
      redirect: "manual",
    });
    expect(resp.status).toBe(301);
    expect(resp.headers.get("location")).toBe("https://postbench.dev/standard/?oac=0");
  });

  it("omits COOP and COEP on /standard/ and supports ?oac=0 / ?oac=1 toggling", async () => {
    const stdResp = await SELF.fetch("https://example.com/standard/");
    expect(stdResp.status).toBe(200);
    expect(stdResp.headers.get("speculation-rules")).toBe('"/speculation.json"');
    expect(stdResp.headers.get("cross-origin-opener-policy")).toBeNull();
    expect(stdResp.headers.get("cross-origin-embedder-policy")).toBeNull();
    expect(stdResp.headers.get("origin-agent-cluster")).toBeNull();
    expect(stdResp.headers.get("cross-origin-resource-policy")).toBe("cross-origin");

    const oacOff = await SELF.fetch("https://example.com/standard/?oac=0");
    expect(oacOff.status).toBe(200);
    expect(oacOff.headers.get("origin-agent-cluster")).toBe("?0");

    const oacOn = await SELF.fetch("https://example.com/standard/?oac=1");
    expect(oacOn.status).toBe(200);
    expect(oacOn.headers.get("origin-agent-cluster")).toBe("?1");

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

    const specResp = await SELF.fetch("https://example.com/speculation.json");
    expect(specResp.status).toBe(200);
    expect(specResp.headers.get("content-type")).toContain("application/speculationrules+json");
    const specJson = (await specResp.json()) as { prefetch?: Array<{ eagerness?: string }> };
    expect(specJson.prefetch?.[0]?.eagerness).toBe("moderate");
  });
});
