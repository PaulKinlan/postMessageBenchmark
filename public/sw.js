importScripts("/shared/proof.classic.js");

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

function asUint8Array(val) {
  if (val instanceof Uint8Array) return val;
  if (val instanceof ArrayBuffer) return new Uint8Array(val);
  if (ArrayBuffer.isView(val)) {
    return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
  }
  return null;
}

function handlePortMessage(msg, reply) {
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "ping") {
    const u8 = asUint8Array(msg.buf);
    const checksum = u8
      ? globalThis.PostBenchProof.computePayloadChecksum(u8, msg.seed >>> 0)
      : globalThis.PostBenchProof.computeEchoTagChecksum(msg.seed >>> 0, "sw");
    if (u8 && msg.transferBack) {
      reply({ type: "pong", seq: msg.seq, checksum, buf: u8.buffer }, [u8.buffer]);
    } else {
      reply({ type: "pong", seq: msg.seq, checksum });
    }
    return;
  }

  if (msg.type === "parallel-probe") {
    const tRecv = performance.timeOrigin + performance.now();
    const target = performance.now() + (msg.workMs || 4);
    let acc = 0;
    while (performance.now() < target) acc = (acc + 1) | 0;
    const tDone = performance.timeOrigin + performance.now();
    reply({
      type: "parallel-probe-ack",
      seq: msg.seq,
      acc,
      tRecv,
      tDone,
      originAgentCluster: typeof globalThis.originAgentCluster === "boolean" ? globalThis.originAgentCluster : null,
      crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
      checksum: globalThis.PostBenchProof.computeEchoTagChecksum(msg.seed >>> 0, "rw-isolation"),
    });
    return;
  }

  if (msg.type === "cache-read") {
    caches
      .open("postbench-cache-v1")
      .then((cache) => cache.match(msg.cacheUrl))
      .then((resp) => {
        if (!resp) throw new Error("Cache entry missing");
        return resp.arrayBuffer();
      })
      .then((ab) => {
        const checksum = globalThis.PostBenchProof.computePayloadChecksum(
          new Uint8Array(ab),
          msg.seed >>> 0,
        );
        reply({ type: "pong", seq: msg.seq, checksum });
      })
      .catch((err) => {
        reply({ type: "error", seq: msg.seq, error: String(err) });
      });
  }
}

self.addEventListener("message", (event) => {
  const msg = event.data;
  if (msg && msg.type === "attach-port" && event.ports[0]) {
    const port = event.ports[0];
    port.onmessage = (ev) => {
      handlePortMessage(ev.data, (res, xfer) => port.postMessage(res, xfer ?? []));
    };
    port.postMessage({ type: "port-attached" });
    return;
  }
  if (event.ports && event.ports[0]) {
    const replyPort = event.ports[0];
    handlePortMessage(msg, (res, xfer) => replyPort.postMessage(res, xfer ?? []));
  }
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (!url.pathname.startsWith("/__bench-sw__/")) {
    return;
  }

  if (url.pathname === "/__bench-sw__/echo") {
    event.respondWith(
      (async () => {
        const seed = Number.parseInt(event.request.headers.get("x-bench-seed") || "0", 10) >>> 0;
        const ab = await event.request.arrayBuffer();
        const u8 = new Uint8Array(ab);
        const checksum = globalThis.PostBenchProof.computePayloadChecksum(u8, seed);
        return new Response(u8, {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "cache-control": "no-store",
            "cross-origin-resource-policy": "same-origin",
            "x-bench-checksum": checksum,
          },
        });
      })(),
    );
    return;
  }

  if (url.pathname === "/__bench-sw__/stream") {
    const size = Math.min(8 * 1024 * 1024, Math.max(64, Number.parseInt(url.searchParams.get("size") || "1048576", 10)));
    const seed = Number.parseInt(url.searchParams.get("seed") || "1", 10) >>> 0;
    const chunkSize = 65536;
    const full = new Uint8Array(size);
    globalThis.PostBenchProof.fillDeterministicBytes(full, seed);

    let offset = 0;
    const stream = new ReadableStream({
      pull(controller) {
        if (offset >= size) {
          controller.close();
          return;
        }
        const end = Math.min(size, offset + chunkSize);
        controller.enqueue(full.slice(offset, end));
        offset = end;
      },
    });

    event.respondWith(
      new Response(stream, {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "cache-control": "no-store",
          "cross-origin-resource-policy": "same-origin",
        },
      }),
    );
    return;
  }

  if (url.pathname === "/__bench-sw__/rpc") {
    event.respondWith(
      (async () => {
        const ab = await event.request.arrayBuffer();
        const u8 = new Uint8Array(ab);
        const seed = Number.parseInt(event.request.headers.get("x-bench-seed") || "0", 10) >>> 0;
        const checksum = globalThis.PostBenchProof.computePayloadChecksum(u8, seed);
        return new Response(JSON.stringify({ ok: true, checksum, byteLength: u8.byteLength }), {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            "cross-origin-resource-policy": "same-origin",
          },
        });
      })(),
    );
  }
});
