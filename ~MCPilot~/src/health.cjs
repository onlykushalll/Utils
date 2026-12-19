"use strict";

const http = require("http");

function createHealthService({ catalog, authToken, watchdogPort = 27878 }) {
  const wdBase = `http://127.0.0.1:${watchdogPort}`;
  const _wdTunnelCache = { at: 0, inflight: null, data: null };

  const LIVE_TRANSFER_MAX = 24;
  let liveTransferSeq = 0;
  let liveOkCount = 0;
  let liveErrorCount = 0;
  let liveTunnelCount = 0;
  let liveLocalCount = 0;
  let liveLatencySumMs = 0;
  const liveActiveCalls = new Map();
  const liveRecentTransfers = [];

  function getWatchdogStatus(timeoutMs = 1200, withAuth = false) {
    return new Promise(resolve => {
      const headers = withAuth && authToken ? { Authorization: "Bearer " + authToken } : {};
      const request = http.get(`${wdBase}/status`, { timeout: timeoutMs, headers }, response => {
        let body = "";
        response.on("data", chunk => { if (body.length < 131072) body += chunk; });
        response.on("end", () => {
          try {
            if (response.statusCode !== 200) return resolve({ reachable: false });
            resolve(Object.assign({ reachable: true }, JSON.parse(body)));
          } catch { resolve({ reachable: false }); }
        });
      });
      request.on("error", () => resolve({ reachable: false }));
      request.on("timeout", () => { request.destroy(); resolve({ reachable: false }); });
    });
  }

  function sanitizeTunnelPublic(wd) {
    if (!wd || wd.reachable !== true || wd.tunnelEnabled !== true) return null;
    const ready = wd.tunnel && wd.tunnel.ready;
    const canary = wd.tunnel && wd.tunnel.canary;
    return {
      connected: !!(ready && ready.ok) && !!(wd.managedPids && wd.managedPids.tunnel),
      protocol: (wd.tunnel && wd.tunnel.protocol) || null,
      connections: ready && typeof ready.connections === "number" ? ready.connections : 0,
      networkUp: wd.tunnel ? wd.tunnel.networkUp === true : null,
      canaryOk: canary ? canary.ok === true : null,
      canaryMs: canary && typeof canary.lastMs === "number" ? Math.round(canary.lastMs * 10) / 10 : null
    };
  }

  function getPublicTunnelHealth(awaitFresh = false) {
    const fresh = Date.now() - _wdTunnelCache.at < 3000;
    if (fresh) return Promise.resolve(_wdTunnelCache.data);
    if (!_wdTunnelCache.inflight) {
      _wdTunnelCache.inflight = getWatchdogStatus(awaitFresh ? 350 : 120)
        .then(wd => {
          _wdTunnelCache.data = sanitizeTunnelPublic(wd);
          _wdTunnelCache.at = Date.now();
          return _wdTunnelCache.data;
        })
        .catch(() => _wdTunnelCache.data)
        .finally(() => { _wdTunnelCache.inflight = null; });
    }
    return awaitFresh ? _wdTunnelCache.inflight : Promise.resolve(_wdTunnelCache.data);
  }

  function beginLiveTransfer(toolName, transport, callerType) {
    const def = catalog.findToolDefinition(toolName);
    const resolved = def ? def.name : String(toolName || "unknown").slice(0, 64);
    const category = def ? catalog.describeToolCategory(def) : "Utilities";
    liveTransferSeq += 1;
    if (transport === "tunnel") liveTunnelCount += 1;
    else liveLocalCount += 1;
    const seq = liveTransferSeq;
    liveActiveCalls.set(seq, {
      seq,
      startedAt: Date.now(),
      ts: new Date().toISOString(),
      tool: resolved,
      category,
      transport: transport || "http",
      caller: callerType || "api"
    });
    return seq;
  }

  function endLiveTransfer(seq, okFlag, byteCount = 0, errorHint = "") {
    if (!seq) return;
    const entry = liveActiveCalls.get(seq);
    liveActiveCalls.delete(seq);
    if (!entry) return;
    const ms = Math.max(1, Date.now() - entry.startedAt);
    liveLatencySumMs += ms;
    if (okFlag) liveOkCount += 1;
    else liveErrorCount += 1;
    liveRecentTransfers.unshift({
      seq: entry.seq,
      ts: new Date().toISOString(),
      tool: entry.tool,
      category: entry.category,
      transport: entry.transport,
      caller: entry.caller,
      status: okFlag ? "ok" : "error",
      ...(okFlag || !errorHint ? {} : { errorHint: String(errorHint).slice(0, 48) }),
      ms,
      bytes: Math.max(0, Number(byteCount) || 0)
    });
    if (liveRecentTransfers.length > LIVE_TRANSFER_MAX) liveRecentTransfers.length = LIVE_TRANSFER_MAX;
  }

  function getLiveActivitySnapshot() {
    const now = Date.now();
    const completed = liveOkCount + liveErrorCount;
    return {
      totalCalls: liveTransferSeq,
      activeCount: liveActiveCalls.size,
      summary: {
        okCalls: liveOkCount,
        errorCalls: liveErrorCount,
        tunnelCalls: liveTunnelCount,
        localCalls: liveLocalCount,
        avgMs: completed ? Math.round((liveLatencySumMs / completed) * 10) / 10 : 0
      },
      active: Array.from(liveActiveCalls.values()).map(item => ({
        seq: item.seq,
        tool: item.tool,
        category: item.category,
        transport: item.transport,
        caller: item.caller,
        elapsedMs: Math.max(0, now - item.startedAt)
      })),
      recent: liveRecentTransfers.slice(0, LIVE_TRANSFER_MAX)
    };
  }

  function postWatchdogAction(action) {
    return new Promise(resolve => {
      const request = http.request(`${wdBase}/${action}`, {
        method: "POST",
        timeout: 1800,
        headers: { Authorization: "Bearer " + authToken, "Content-Length": "0" }
      }, response => {
        let body = "";
        response.on("data", chunk => { if (body.length < 4096) body += chunk; });
        response.on("end", () => resolve({ statusCode: response.statusCode, body }));
      });
      request.on("error", error => resolve({ error: error.message }));
      request.on("timeout", () => { request.destroy(); resolve({ error: "The local watchdog did not respond." }); });
      request.end();
    });
  }

  function getWatchdogJson(pathname, timeoutMs = 3000) {
    return new Promise(resolve => {
      const request = http.get(`${wdBase}/${pathname.replace(/^\/+/, "")}`, {
        timeout: timeoutMs,
        headers: { Authorization: "Bearer " + authToken }
      }, response => {
        let body = "";
        response.on("data", chunk => { if (body.length < 524288) body += chunk; });
        response.on("end", () => {
          try {
            const data = JSON.parse(body || "{}");
            resolve({ ok: response.statusCode >= 200 && response.statusCode < 300, statusCode: response.statusCode, data });
          } catch {
            resolve({ ok: false, statusCode: response.statusCode || 502, error: "Invalid JSON response from watchdog." });
          }
        });
      });
      request.on("error", error => resolve({ ok: false, statusCode: 503, error: error.message }));
      request.on("timeout", () => { request.destroy(); resolve({ ok: false, statusCode: 504, error: "The local watchdog timed out." }); });
    });
  }

  function postWatchdogJson(action, payload = {}, timeoutMs = 5000) {
    return new Promise(resolve => {
      const raw = JSON.stringify(payload || {});
      const request = http.request(`${wdBase}/${action.replace(/^\/+/, "")}`, {
        method: "POST",
        timeout: timeoutMs,
        headers: {
          Authorization: "Bearer " + authToken,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(raw)
        }
      }, response => {
        let body = "";
        response.on("data", chunk => { if (body.length < 65536) body += chunk; });
        response.on("end", () => {
          try {
            const data = JSON.parse(body || "{}");
            resolve({ ok: response.statusCode >= 200 && response.statusCode < 300, statusCode: response.statusCode, data });
          } catch {
            resolve({ ok: false, statusCode: response.statusCode || 502, error: "Invalid JSON response from watchdog." });
          }
        });
      });
      request.on("error", error => resolve({ ok: false, statusCode: 503, error: error.message }));
      request.on("timeout", () => { request.destroy(); resolve({ ok: false, statusCode: 504, error: "The local watchdog timed out." }); });
      request.end(raw);
    });
  }

  return {
    getWatchdogStatus,
    sanitizeTunnelPublic,
    getPublicTunnelHealth,
    beginLiveTransfer,
    endLiveTransfer,
    getLiveActivitySnapshot,
    restartManagedServer: () => postWatchdogAction("restart"),
    stopManagedServices: () => postWatchdogAction("stop"),
    switchTunnelProtocol: (protocol) => postWatchdogJson("tunnel/protocol", { protocol }, 22000),
    rolloverTunnel: () => postWatchdogJson("tunnel/rollover", {}, 22000),
    probeTunnelNow: () => postWatchdogJson("tunnel/probe", {}, 15000),
    setTunnelMode: (payload) => postWatchdogJson("tunnel/mode", payload, 5000),
    getWatchdogLogs: (source = "incidents", lines = 150) => getWatchdogJson(`logs?source=${encodeURIComponent(String(source))}&lines=${encodeURIComponent(String(lines))}`, 3000)
  };
}

module.exports = { createHealthService };
