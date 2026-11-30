import { computeEchoTagChecksum } from "/shared/proof.js";

self.onmessage = (event) => {
  const msg = event.data;
  if (msg && msg.type === "cold-ping") {
    const checksum = computeEchoTagChecksum(msg.seed >>> 0, "cold-module");
    self.postMessage({ type: "cold-pong", checksum });
  }
};

self.postMessage({ type: "ready" });
