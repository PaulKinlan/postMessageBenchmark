import { computePayloadChecksum, fillDeterministicBytes } from "/shared/proof.js";
import { resolveCrossOriginPeer, resolvePeerOrigins } from "/js/env.js";
import { buildStatusMetric, runSampleLoop, waitForMessage } from "/js/runner.js";

function openIframeContext(src, { sandbox = "", expectedSourceCheck = true } = {}) {
  return new Promise((resolve, reject) => {
    const iframe = document.createElement("iframe");
    iframe.hidden = true;
    if (sandbox) iframe.sandbox = sandbox;
    iframe.src = src;

    const timer = setTimeout(() => {
      window.removeEventListener("message", onMsg);
      iframe.remove();
      reject(new Error(`Iframe failed to become ready (${src})`));
    }, 8000);

    function onMsg(ev) {
      if (ev.data && ev.data.type === "bench-frame-ready") {
        if (!expectedSourceCheck || ev.source === iframe.contentWindow) {
          clearTimeout(timer);
          window.removeEventListener("message", onMsg);
          iframe.__readyInfo = {
            origin: ev.data.origin || null,
            originAgentCluster: ev.data.originAgentCluster ?? null,
            crossOriginIsolated: ev.data.crossOriginIsolated ?? null,
          };
          resolve(iframe);
        }
      }
    }

    window.addEventListener("message", onMsg);
    document.body.append(iframe);
  });
}

function waitPopupReady(popup) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      window.removeEventListener("message", onMsg);
      try {
        popup.close();
      } catch {
        // ignore
      }
      reject(new Error("Popup failed to respond with ready handshake."));
    }, 8000);

    function onMsg(ev) {
      if (ev.source === popup && ev.data && ev.data.type === "bench-frame-ready") {
        clearTimeout(timer);
        window.removeEventListener("message", onMsg);
        resolve(popup);
      }
    }

    window.addEventListener("message", onMsg);
  });
}

function openPopupContext(url) {
  const popup = window.open(url, "postbench_popup", "popup,width=420,height=260");
  if (!popup) {
    throw new Error("Popup blocked by browser popup blocker.");
  }
  return waitPopupReady(popup);
}

export async function runPopupSuiteWithWindow({
  caseId,
  popup,
  targetOrigin,
  sizes,
  warmup,
  iterations,
  workSeed,
  signal,
}) {
  let rpc = null;
  try {
    await waitPopupReady(popup);
    const mc = new MessageChannel();
    const ready = waitForMessage(mc.port1, (d) => d && d.type === "port-attached", 5000);
    popup.postMessage({ type: "attach-port" }, targetOrigin, [mc.port2]);
    await ready;
    rpc = createPortRpc(mc.port1);

    const results = [];
    for (const payloadBytes of sizes) {
      if (signal?.aborted) break;
      const metric = await runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: () => ({ buf: new Uint8Array(payloadBytes) }),
        step: async (ctx, _i, seed) => {
          fillDeterministicBytes(ctx.buf, seed);
          const t0 = performance.now();
          const { promise, sendBlockMs } = rpc.send({
            type: "ping",
            seed,
            buf: ctx.buf,
            transferBack: false,
          });
          const res = await promise;
          const t1 = performance.now();
          return { rttMs: t1 - t0, sendBlockMs, checksum: res.checksum };
        },
        metaExtra: { targetOrigin },
      });
      results.push(metric);
    }
    return results;
  } finally {
    if (rpc) rpc.close();
    try {
      popup.close();
    } catch {
      // ignore
    }
  }
}

function createWindowRpc(win, targetOrigin) {
  const pending = new Map();
  let seq = 0;

  function onMsg(ev) {
    if (ev.source !== win) return;
    const msg = ev.data;
    if (!msg || typeof msg !== "object" || msg.seq === undefined) return;
    const resolve = pending.get(msg.seq);
    if (resolve) {
      pending.delete(msg.seq);
      resolve(msg);
    }
  }
  window.addEventListener("message", onMsg);

  return {
    send(payload, transfer = []) {
      const id = ++seq;
      payload.seq = id;
      const promise = new Promise((resolve) => pending.set(id, resolve));
      const t0 = performance.now();
      win.postMessage(payload, targetOrigin, transfer);
      const t1 = performance.now();
      return { promise, sendBlockMs: t1 - t0 };
    },
    close() {
      pending.clear();
      window.removeEventListener("message", onMsg);
    },
  };
}

function createPortRpc(port) {
  const pending = new Map();
  let seq = 0;
  port.addEventListener("message", (ev) => {
    const msg = ev.data;
    if (!msg || typeof msg !== "object" || msg.seq === undefined) return;
    const resolve = pending.get(msg.seq);
    if (resolve) {
      pending.delete(msg.seq);
      resolve(msg);
    }
  });
  port.start();
  return {
    send(payload, transfer = []) {
      const id = ++seq;
      payload.seq = id;
      const promise = new Promise((resolve) => pending.set(id, resolve));
      const t0 = performance.now();
      port.postMessage(payload, transfer);
      const t1 = performance.now();
      return { promise, sendBlockMs: t1 - t0 };
    },
    close() {
      pending.clear();
      port.close();
    },
  };
}

export async function runContextCase({
  caseId,
  payloadBytes,
  warmup,
  iterations,
  workSeed,
  capabilities,
  config,
  signal,
}) {
  const peerOrigin = resolveCrossOriginPeer(config?.peerOrigin || "");

  switch (caseId) {
    case "iframe.same-origin-postmessage":
    case "iframe.same-origin-transfer": {
      const isTransfer = caseId === "iframe.same-origin-transfer";
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: async () => {
          const iframe = await openIframeContext("/receivers/frame.html");
          return {
            iframe,
            rpc: createWindowRpc(iframe.contentWindow, location.origin),
            buf: new Uint8Array(payloadBytes),
          };
        },
        step: async (ctx, _i, seed) => {
          fillDeterministicBytes(ctx.buf, seed);
          if (isTransfer) {
            const ab = ctx.buf.buffer;
            const t0 = performance.now();
            const { promise, sendBlockMs } = ctx.rpc.send(
              { type: "ping", seed, buf: ab, transferBack: true },
              [ab],
            );
            const detached = ab.byteLength === 0;
            const res = await promise;
            const t1 = performance.now();
            ctx.buf = new Uint8Array(res.buf);
            return { rttMs: t1 - t0, sendBlockMs, detached, checksum: res.checksum };
          }
          const t0 = performance.now();
          const { promise, sendBlockMs } = ctx.rpc.send({
            type: "ping",
            seed,
            buf: ctx.buf,
            transferBack: false,
          });
          const res = await promise;
          const t1 = performance.now();
          return { rttMs: t1 - t0, sendBlockMs, checksum: res.checksum };
        },
        teardown: (ctx) => {
          ctx.rpc.close();
          ctx.iframe.remove();
        },
      });
    }

    case "iframe.same-origin-port":
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: async () => {
          const iframe = await openIframeContext("/receivers/frame.html");
          const mc = new MessageChannel();
          const ready = waitForMessage(mc.port1, (d) => d && d.type === "port-attached", 5000);
          iframe.contentWindow.postMessage({ type: "attach-port" }, location.origin, [mc.port2]);
          await ready;
          return {
            iframe,
            rpc: createPortRpc(mc.port1),
            buf: new Uint8Array(payloadBytes),
          };
        },
        step: async (ctx, _i, seed) => {
          fillDeterministicBytes(ctx.buf, seed);
          const t0 = performance.now();
          const { promise, sendBlockMs } = ctx.rpc.send({
            type: "ping",
            seed,
            buf: ctx.buf,
            transferBack: false,
          });
          const res = await promise;
          const t1 = performance.now();
          return { rttMs: t1 - t0, sendBlockMs, checksum: res.checksum };
        },
        teardown: (ctx) => {
          ctx.rpc.close();
          ctx.iframe.remove();
        },
      });

    case "iframe.sandbox-opaque":
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: async () => {
          const iframe = await openIframeContext("/receivers/frame.html", {
            sandbox: "allow-scripts",
          });
          const mc = new MessageChannel();
          const ready = waitForMessage(mc.port1, (d) => d && d.type === "port-attached", 5000);
          iframe.contentWindow.postMessage({ type: "attach-port" }, "*", [mc.port2]);
          await ready;
          return {
            iframe,
            rpc: createPortRpc(mc.port1),
            buf: new Uint8Array(payloadBytes),
          };
        },
        step: async (ctx, _i, seed) => {
          fillDeterministicBytes(ctx.buf, seed);
          const t0 = performance.now();
          const { promise, sendBlockMs } = ctx.rpc.send({
            type: "ping",
            seed,
            buf: ctx.buf,
            transferBack: false,
          });
          const res = await promise;
          const t1 = performance.now();
          return { rttMs: t1 - t0, sendBlockMs, checksum: res.checksum };
        },
        teardown: (ctx) => {
          ctx.rpc.close();
          ctx.iframe.remove();
        },
      });

    case "iframe.cross-origin-postmessage":
    case "iframe.cross-origin-port": {
      if (!peerOrigin) {
        return buildStatusMetric(
          caseId,
          payloadBytes,
          "skipped",
          "No cross-origin PEER_ORIGIN configured (available automatically when running on localhost/127.0.0.1).",
        );
      }
      const modeQuery = capabilities.crossOriginIsolated ? "" : "?mode=standard";
      const frameUrl = `${peerOrigin}/receivers/frame.html${modeQuery}`;
      const usePort = caseId === "iframe.cross-origin-port";

      try {
        return await runSampleLoop({
          caseId,
          payloadBytes,
          warmup,
          iterations,
          workSeed,
          signal,
          setup: async () => {
            const iframe = await openIframeContext(frameUrl);
            if (usePort) {
              const mc = new MessageChannel();
              const ready = waitForMessage(mc.port1, (d) => d && d.type === "port-attached", 5000);
              iframe.contentWindow.postMessage({ type: "attach-port" }, peerOrigin, [mc.port2]);
              await ready;
              return {
                iframe,
                rpc: createPortRpc(mc.port1),
                buf: new Uint8Array(payloadBytes),
                meta: { peerOrigin },
              };
            }
            return {
              iframe,
              rpc: createWindowRpc(iframe.contentWindow, peerOrigin),
              buf: new Uint8Array(payloadBytes),
              meta: { peerOrigin },
            };
          },
          step: async (ctx, _i, seed) => {
            fillDeterministicBytes(ctx.buf, seed);
            const t0 = performance.now();
            const { promise, sendBlockMs } = ctx.rpc.send({
              type: "ping",
              seed,
              buf: ctx.buf,
              transferBack: false,
            });
            const res = await promise;
            const t1 = performance.now();
            return { rttMs: t1 - t0, sendBlockMs, checksum: res.checksum };
          },
          teardown: (ctx) => {
            ctx.rpc.close();
            ctx.iframe.remove();
          },
        });
      } catch (err) {
        return buildStatusMetric(
          caseId,
          payloadBytes,
          "skipped",
          `Cross-origin peer unreachable (${peerOrigin}): ${err.message}`,
        );
      }
    }

    case "popup.same-origin-port":
    case "popup.cross-origin-port": {
      const isCross = caseId === "popup.cross-origin-port";
      if (isCross && capabilities.crossOriginIsolated) {
        return buildStatusMetric(
          caseId,
          payloadBytes,
          "skipped",
          "Cross-origin window.open() requires Standard (/standard/) mode because COOP: same-origin severs cross-origin openers.",
        );
      }
      if (isCross && !peerOrigin) {
        return buildStatusMetric(
          caseId,
          payloadBytes,
          "skipped",
          "No cross-origin PEER_ORIGIN configured for cross-origin popup.",
        );
      }
      const targetOrigin = isCross ? peerOrigin : location.origin;
      const modeQuery = capabilities.crossOriginIsolated ? "" : "?mode=standard";
      const popupUrl = `${targetOrigin}/receivers/popup.html${modeQuery}`;

      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: async () => {
          const popup = await openPopupContext(popupUrl);
          const mc = new MessageChannel();
          const ready = waitForMessage(mc.port1, (d) => d && d.type === "port-attached", 5000);
          popup.postMessage({ type: "attach-port" }, targetOrigin, [mc.port2]);
          await ready;
          return {
            popup,
            rpc: createPortRpc(mc.port1),
            buf: new Uint8Array(payloadBytes),
            meta: { targetOrigin },
          };
        },
        step: async (ctx, _i, seed) => {
          fillDeterministicBytes(ctx.buf, seed);
          const t0 = performance.now();
          const { promise, sendBlockMs } = ctx.rpc.send({
            type: "ping",
            seed,
            buf: ctx.buf,
            transferBack: false,
          });
          const res = await promise;
          const t1 = performance.now();
          return { rttMs: t1 - t0, sendBlockMs, checksum: res.checksum };
        },
        teardown: (ctx) => {
          ctx.rpc.close();
          try {
            ctx.popup.close();
          } catch {
            // ignore
          }
        },
      });
    }

    case "webrtc.loopback-datachannel": {
      if (!capabilities.webrtc) {
        return buildStatusMetric(caseId, payloadBytes, "unsupported", "RTCPeerConnection unavailable");
      }
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: async () => {
          const pc1 = new RTCPeerConnection();
          const pc2 = new RTCPeerConnection();
          const dc1 = pc1.createDataChannel("postbench", { ordered: true });
          dc1.binaryType = "arraybuffer";

          const openPromise = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("WebRTC loopback ICE timed out")), 8000);
            let open1 = false;
            let dc2 = null;
            pc1.onicecandidate = (e) => e.candidate && pc2.addIceCandidate(e.candidate).catch(() => {});
            pc2.onicecandidate = (e) => e.candidate && pc1.addIceCandidate(e.candidate).catch(() => {});
            dc1.onopen = () => {
              open1 = true;
              if (dc2 && dc2.readyState === "open") {
                clearTimeout(timer);
                resolve(dc2);
              }
            };
            pc2.ondatachannel = (ev) => {
              dc2 = ev.channel;
              dc2.binaryType = "arraybuffer";
              dc2.onmessage = (msgEv) => dc2.send(msgEv.data);
              dc2.onopen = () => {
                if (open1) {
                  clearTimeout(timer);
                  resolve(dc2);
                }
              };
            };
          });

          const offer = await pc1.createOffer();
          await pc1.setLocalDescription(offer);
          await pc2.setRemoteDescription(offer);
          const answer = await pc2.createAnswer();
          await pc2.setLocalDescription(answer);
          await pc1.setRemoteDescription(answer);
          await openPromise;

          return { pc1, pc2, dc1, buf: new Uint8Array(payloadBytes) };
        },
        step: async (ctx, _i, seed) => {
          fillDeterministicBytes(ctx.buf, seed);
          const reply = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("DataChannel echo timed out")), 5000);
            ctx.dc1.onmessage = (ev) => {
              clearTimeout(timer);
              ctx.dc1.onmessage = null;
              resolve(ev.data);
            };
          });
          const t0 = performance.now();
          ctx.dc1.send(ctx.buf);
          const tSend = performance.now();
          const echoed = await reply;
          const t1 = performance.now();
          const checksum = computePayloadChecksum(new Uint8Array(echoed), seed);
          return { rttMs: t1 - t0, sendBlockMs: tSend - t0, checksum };
        },
        teardown: (ctx) => {
          ctx.dc1.close();
          ctx.pc1.close();
          ctx.pc2.close();
        },
      });
    }

    case "iframe.samesite-oac-off":
    case "iframe.samesite-oac-on": {
      const peers = resolvePeerOrigins(config);
      const isOacOn = caseId === "iframe.samesite-oac-on";
      const targetOrigin = isOacOn ? peers.sameSiteOacOn : peers.sameSiteOacOff;
      if (!targetOrigin) {
        return buildStatusMetric(
          caseId,
          payloadBytes,
          "skipped",
          `No ${isOacOn ? "OAC_PEER_ORIGIN" : "PEER_ORIGIN"} configured for same-site Origin-Agent-Cluster test.`,
        );
      }
      const modeQuery = capabilities.crossOriginIsolated ? "" : "?mode=standard";
      const frameUrl = `${targetOrigin}/receivers/frame.html${modeQuery}`;
      try {
        return await runSampleLoop({
          caseId,
          payloadBytes,
          warmup,
          iterations,
          workSeed,
          signal,
          setup: async () => {
            const iframe = await openIframeContext(frameUrl);
            const mc = new MessageChannel();
            const ready = waitForMessage(mc.port1, (d) => d && d.type === "port-attached", 5000);
            iframe.contentWindow.postMessage({ type: "attach-port" }, targetOrigin, [mc.port2]);
            await ready;
            return {
              iframe,
              rpc: createPortRpc(mc.port1),
              buf: new Uint8Array(payloadBytes),
              meta: {
                peerOrigin: targetOrigin,
                requestedOac: isOacOn ? "?1" : "?0",
                receiverOriginAgentCluster: iframe.__readyInfo?.originAgentCluster ?? null,
                receiverCrossOriginIsolated: iframe.__readyInfo?.crossOriginIsolated ?? null,
              },
            };
          },
          step: async (ctx, _i, seed) => {
            fillDeterministicBytes(ctx.buf, seed);
            const t0 = performance.now();
            const { promise, sendBlockMs } = ctx.rpc.send({
              type: "ping",
              seed,
              buf: ctx.buf,
              transferBack: false,
            });
            const res = await promise;
            const t1 = performance.now();
            return { rttMs: t1 - t0, sendBlockMs, checksum: res.checksum };
          },
          teardown: (ctx) => {
            ctx.rpc.close();
            ctx.iframe.remove();
          },
        });
      } catch (err) {
        return buildStatusMetric(
          caseId,
          payloadBytes,
          "skipped",
          `Same-site OAC peer unreachable (${targetOrigin}): ${err.message}`,
        );
      }
    }

    case "iframe.cross-site-etld-postmessage":
    case "iframe.cross-site-etld-port": {
      const peers = resolvePeerOrigins(config);
      const targetOrigin = peers.crossSiteEtld;
      if (!targetOrigin) {
        return buildStatusMetric(
          caseId,
          payloadBytes,
          "skipped",
          "No CROSS_SITE_PEER_ORIGIN configured for different-eTLD+1 test.",
        );
      }
      const modeQuery = capabilities.crossOriginIsolated ? "" : "?mode=standard";
      const frameUrl = `${targetOrigin}/receivers/frame.html${modeQuery}`;
      const usePort = caseId === "iframe.cross-site-etld-port";
      try {
        return await runSampleLoop({
          caseId,
          payloadBytes,
          warmup,
          iterations,
          workSeed,
          signal,
          setup: async () => {
            const iframe = await openIframeContext(frameUrl);
            if (usePort) {
              const mc = new MessageChannel();
              const ready = waitForMessage(mc.port1, (d) => d && d.type === "port-attached", 5000);
              iframe.contentWindow.postMessage({ type: "attach-port" }, targetOrigin, [mc.port2]);
              await ready;
              return {
                iframe,
                rpc: createPortRpc(mc.port1),
                buf: new Uint8Array(payloadBytes),
                meta: {
                  peerOrigin: targetOrigin,
                  receiverOriginAgentCluster: iframe.__readyInfo?.originAgentCluster ?? null,
                  receiverCrossOriginIsolated: iframe.__readyInfo?.crossOriginIsolated ?? null,
                },
              };
            }
            return {
              iframe,
              rpc: createWindowRpc(iframe.contentWindow, targetOrigin),
              buf: new Uint8Array(payloadBytes),
              meta: {
                peerOrigin: targetOrigin,
                receiverOriginAgentCluster: iframe.__readyInfo?.originAgentCluster ?? null,
                receiverCrossOriginIsolated: iframe.__readyInfo?.crossOriginIsolated ?? null,
              },
            };
          },
          step: async (ctx, _i, seed) => {
            fillDeterministicBytes(ctx.buf, seed);
            const t0 = performance.now();
            const { promise, sendBlockMs } = ctx.rpc.send({
              type: "ping",
              seed,
              buf: ctx.buf,
              transferBack: false,
            });
            const res = await promise;
            const t1 = performance.now();
            return { rttMs: t1 - t0, sendBlockMs, checksum: res.checksum };
          },
          teardown: (ctx) => {
            ctx.rpc.close();
            ctx.iframe.remove();
          },
        });
      } catch (err) {
        return buildStatusMetric(
          caseId,
          payloadBytes,
          "skipped",
          `Cross-site eTLD+1 peer unreachable (${targetOrigin}): ${err.message}`,
        );
      }
    }

    case "popup.cross-site-etld-port": {
      const peers = resolvePeerOrigins(config);
      if (capabilities.crossOriginIsolated) {
        return buildStatusMetric(
          caseId,
          payloadBytes,
          "skipped",
          "Cross-site window.open() requires Standard (/standard/) mode because COOP: same-origin severs cross-origin openers.",
        );
      }
      if (!peers.crossSiteEtld) {
        return buildStatusMetric(caseId, payloadBytes, "skipped", "No CROSS_SITE_PEER_ORIGIN configured.");
      }
      const targetOrigin = peers.crossSiteEtld;
      const popupUrl = `${targetOrigin}/receivers/popup.html?mode=standard`;
      return runSampleLoop({
        caseId,
        payloadBytes,
        warmup,
        iterations,
        workSeed,
        signal,
        setup: async () => {
          const popup = await openPopupContext(popupUrl);
          const mc = new MessageChannel();
          const ready = waitForMessage(mc.port1, (d) => d && d.type === "port-attached", 5000);
          popup.postMessage({ type: "attach-port" }, targetOrigin, [mc.port2]);
          await ready;
          return {
            popup,
            rpc: createPortRpc(mc.port1),
            buf: new Uint8Array(payloadBytes),
            meta: { targetOrigin },
          };
        },
        step: async (ctx, _i, seed) => {
          fillDeterministicBytes(ctx.buf, seed);
          const t0 = performance.now();
          const { promise, sendBlockMs } = ctx.rpc.send({
            type: "ping",
            seed,
            buf: ctx.buf,
            transferBack: false,
          });
          const res = await promise;
          const t1 = performance.now();
          return { rttMs: t1 - t0, sendBlockMs, checksum: res.checksum };
        },
        teardown: (ctx) => {
          ctx.rpc.close();
          try {
            ctx.popup.close();
          } catch {
            // ignore
          }
        },
      });
    }

    default:
      return buildStatusMetric(caseId, payloadBytes, "unsupported", `Unhandled context case: ${caseId}`);
  }
}
