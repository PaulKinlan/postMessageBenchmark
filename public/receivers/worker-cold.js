importScripts("/shared/proof.classic.js");

self.onmessage = (event) => {
  const msg = event.data;
  if (msg && msg.type === "cold-ping") {
    const checksum = globalThis.PostBenchProof.computeEchoTagChecksum(msg.seed >>> 0, "cold-classic");
    self.postMessage({ type: "cold-pong", checksum });
  }
};

self.postMessage({ type: "ready" });
