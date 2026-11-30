import { computePayloadChecksum } from "/shared/proof.js";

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
    }
  };
  port.start();
  port.postMessage({ type: "ready" });
};
