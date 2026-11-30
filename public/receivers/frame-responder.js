(function () {
  const proof = globalThis.PostBenchProof;

  function asUint8Array(val) {
    if (val instanceof Uint8Array) return val;
    if (val instanceof ArrayBuffer) return new Uint8Array(val);
    if (ArrayBuffer.isView(val)) {
      return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
    }
    return null;
  }

  function replyTarget(event) {
    if (event.ports && event.ports[0]) {
      const port = event.ports[0];
      return (msg, xfer) => port.postMessage(msg, xfer || []);
    }
    if (event.source) {
      const targetOrigin = event.origin === "null" || !event.origin ? "*" : event.origin;
      return (msg, xfer) => event.source.postMessage(msg, targetOrigin, xfer || []);
    }
    return () => {};
  }

  function handleMessage(msg, sendReply) {
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "attach-port" && msg.port) {
      const port = msg.port;
      port.onmessage = (ev) => {
        handleMessage(ev.data, (res, xfer) => port.postMessage(res, xfer || []));
      };
      port.postMessage({ type: "port-attached" });
      return;
    }

    if (msg.type === "ping") {
      const u8 = asUint8Array(msg.buf);
      const checksum = u8
        ? proof.computePayloadChecksum(u8, msg.seed >>> 0)
        : proof.computeEchoTagChecksum(msg.seed >>> 0, "frame");
      if (u8 && msg.transferBack) {
        sendReply({ type: "pong", seq: msg.seq, checksum, buf: u8.buffer }, [u8.buffer]);
      } else {
        sendReply({ type: "pong", seq: msg.seq, checksum });
      }
      return;
    }

    if (msg.type === "parallel-probe") {
      const tRecv = performance.timeOrigin + performance.now();
      const target = performance.now() + (msg.workMs || 4);
      let acc = 0;
      while (performance.now() < target) {
        acc = (acc + 1) | 0;
      }
      const tDone = performance.timeOrigin + performance.now();
      sendReply({
        type: "parallel-probe-ack",
        seq: msg.seq,
        acc,
        tRecv,
        tDone,
        origin: location.origin,
        originAgentCluster: typeof window.originAgentCluster === "boolean" ? window.originAgentCluster : null,
        crossOriginIsolated: Boolean(window.crossOriginIsolated),
        checksum: proof.computeEchoTagChecksum(msg.seed >>> 0, "rw-isolation"),
      });
    }
  }

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg && msg.type === "attach-port" && event.ports && event.ports[0]) {
      const port = event.ports[0];
      port.onmessage = (ev) => {
        handleMessage(ev.data, (res, xfer) => port.postMessage(res, xfer || []));
      };
      port.postMessage({ type: "port-attached" });
      return;
    }
    handleMessage(msg, replyTarget(event));
  });

  window.addEventListener("storage", (event) => {
    if (!event.key || !event.key.startsWith("postbench-ls-req:")) return;
    try {
      const parsed = JSON.parse(event.newValue || "{}");
      const checksum = proof
        .hashString32(parsed.text || "", parsed.seed >>> 0)
        .toString(16)
        .padStart(8, "0");
      localStorage.setItem(
        `postbench-ls-res:${parsed.nonce}`,
        JSON.stringify({ seq: parsed.seq, checksum }),
      );
    } catch {
      // ignore malformed storage payloads
    }
  });

  const host = window.opener || window.parent;
  if (host && host !== window) {
    host.postMessage(
      {
        type: "bench-frame-ready",
        origin: location.origin,
        originAgentCluster: typeof window.originAgentCluster === "boolean" ? window.originAgentCluster : null,
        crossOriginIsolated: Boolean(window.crossOriginIsolated),
      },
      "*",
    );
  }
})();
