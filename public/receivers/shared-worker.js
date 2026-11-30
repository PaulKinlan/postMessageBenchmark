import { computeEchoTagChecksum, computePayloadChecksum } from "/shared/proof.js";

function asUint8Array(val) {
  if (val instanceof Uint8Array) return val;
  if (val instanceof ArrayBuffer) return new Uint8Array(val);
  if (ArrayBuffer.isView(val)) {
    return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
  }
  return null;
}

self.onconnect = (event) => {
  const port = event.ports[0];
  port.onmessage = (ev) => {
    const msg = ev.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "ping") {
      const u8 = asUint8Array(msg.buf);
      const checksum = u8 ? computePayloadChecksum(u8, msg.seed >>> 0) : "00000000";
      if (u8 && msg.transferBack) {
        port.postMessage({ type: "pong", seq: msg.seq, checksum, buf: u8.buffer }, [u8.buffer]);
      } else {
        port.postMessage({ type: "pong", seq: msg.seq, checksum });
      }
      return;
    }

    if (msg.type === "parallel-probe") {
      const tRecv = performance.timeOrigin + performance.now();
      const target = performance.now() + (msg.workMs || 4);
      let acc = 0;
      while (performance.now() < target) acc = (acc + 1) | 0;
      const tDone = performance.timeOrigin + performance.now();
      port.postMessage({
        type: "parallel-probe-ack",
        seq: msg.seq,
        acc,
        tRecv,
        tDone,
        originAgentCluster: typeof globalThis.originAgentCluster === "boolean" ? globalThis.originAgentCluster : null,
        crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
        checksum: computeEchoTagChecksum(msg.seed >>> 0, "rw-isolation"),
      });
    }
  };
  port.start();
  port.postMessage({ type: "ready" });
};
