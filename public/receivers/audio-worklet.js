// AudioWorkletProcessor loads via addModule() without guaranteed cross-origin ES import paths in all browsers,
// so keep an ultra-compact matching FNV-1a window checksum matching shared/proof.js.
function fnvStep(h, b) {
  h ^= b & 0xff;
  return Math.imul(h, 0x01000193) >>> 0;
}
function fnvStepU32(h, v) {
  let out = fnvStep(h, v & 0xff);
  out = fnvStep(out, (v >>> 8) & 0xff);
  out = fnvStep(out, (v >>> 16) & 0xff);
  out = fnvStep(out, (v >>> 24) & 0xff);
  return out >>> 0;
}
function payloadChecksum(bytes, seed) {
  const len = bytes.byteLength >>> 0;
  let h = seed >>> 0;
  if (len <= 12288) {
    for (let i = 0; i < len; i++) h = fnvStep(h, bytes[i]);
  } else {
    const mid = (len - 4096) >>> 1;
    const tail = len - 4096;
    for (let i = 0; i < 4096; i++) h = fnvStep(h, bytes[i]);
    for (let i = mid; i < mid + 4096; i++) h = fnvStep(h, bytes[i]);
    for (let i = tail; i < len; i++) h = fnvStep(h, bytes[i]);
  }
  return fnvStepU32(h, len).toString(16).padStart(8, "0");
}

class PostBenchAudioProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.port.onmessage = (event) => {
      const msg = event.data;
      if (msg && msg.type === "ping") {
        const u8 =
          msg.buf instanceof Uint8Array
            ? msg.buf
            : msg.buf instanceof ArrayBuffer
              ? new Uint8Array(msg.buf)
              : null;
        const checksum = u8 ? payloadChecksum(u8, msg.seed >>> 0) : "00000000";
        if (u8 && msg.transferBack) {
          this.port.postMessage({ type: "pong", seq: msg.seq, checksum, buf: u8.buffer }, [u8.buffer]);
        } else {
          this.port.postMessage({ type: "pong", seq: msg.seq, checksum });
        }
      }
    };
    this.port.postMessage({ type: "ready" });
  }

  process() {
    return true;
  }
}

registerProcessor("postbench-processor", PostBenchAudioProcessor);
