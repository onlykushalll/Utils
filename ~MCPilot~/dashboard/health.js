(() => {
  const $ = id => document.getElementById(id);
  const SVG_NS = "http://www.w3.org/2000/svg";

  const state = {
    uptimeAnchor: null,
    lastData: null,
    lastLanesKey: "",
    lastSeenSeq: 0,
    initializedFeed: false,
    reducedMotion: window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches
  };

  function formatUptime(value) {
    const seconds = Math.max(0, Number(value) || 0);
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);
    if (days) return `${days}d ${hours}h ${minutes}m`;
    if (hours) return `${hours}h ${minutes}m ${secs}s`;
    return `${minutes}m ${secs}s`;
  }

  function formatBytes(bytes) {
    const b = Number(bytes) || 0;
    if (b < 1024) return `${b} B`;
    if (b < 1048576) return `${(b / 1024).toFixed(1)} KB`;
    return `${(b / 1048576).toFixed(2)} MB`;
  }

  function formatAgo(iso) {
    const t = Date.parse(iso || "");
    if (!Number.isFinite(t)) return "";
    const diff = Math.max(0, Math.floor((Date.now() - t) / 1000));
    if (diff < 2) return "just now";
    if (diff < 60) return `${diff}s ago`;
    const m = Math.floor(diff / 60);
    return m < 60 ? `${m}m ago` : `${Math.floor(m / 60)}h ago`;
  }

  function tickUptime() {
    if (!state.uptimeAnchor || !$("uptimeValue")) return;
    const elapsed = Math.floor((Date.now() - state.uptimeAnchor.atMs) / 1000);
    $("uptimeValue").textContent = formatUptime(state.uptimeAnchor.baseSec + Math.max(0, elapsed));
  }

  function renderConduits(lanesCount, connected, busy) {
    const lanes = Math.max(1, Math.min(6, lanesCount || 1));
    const key = `${lanes}:${connected ? 1 : 0}:${busy ? 1 : 0}`;
    if (state.lastLanesKey === key) return;
    state.lastLanesKey = key;

    const group = $("conduitGroup");
    if (!group) return;
    group.textContent = "";

    const addCurve = (x1, x2, offset) => {
      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("d", `M ${x1} 78 Q ${(x1 + x2) / 2} ${78 + offset} ${x2} 78`);
      const cls = "conduit-line" + (!connected ? " is-down" : (busy ? " is-active" : ""));
      path.setAttribute("class", cls);
      group.appendChild(path);
    };

    // Clients -> Edge
    addCurve(164, 336, 0);

    // Edge -> MCPilot Origin (matching exact active tunnel connection count)
    const spread = lanes === 1 ? [0] : Array.from({ length: lanes }, (_, i) => -36 + (i * 72) / (lanes - 1));
    spread.forEach(off => addCurve(484, 654, off));
  }

  function pulseHalo(id) {
    const el = $(id);
    if (!el || state.reducedMotion) return;
    el.classList.remove("pulse");
    void el.getBoundingClientRect();
    el.classList.add("pulse");
  }

  function launchRealToolCapsule(item, laneIdx) {
    const layer = $("flightLayer");
    if (!layer || state.reducedMotion) return;

    const label = String(item.tool || "tool").slice(0, 18);
    const width = Math.max(58, Math.min(132, label.length * 6.2 + 18));
    const g = document.createElementNS(SVG_NS, "g");
    g.setAttribute("class", "flight-group");

    const rect = document.createElementNS(SVG_NS, "rect");
    rect.setAttribute("x", String(-width / 2));
    rect.setAttribute("y", "-11");
    rect.setAttribute("width", String(width));
    rect.setAttribute("height", "22");
    rect.setAttribute("rx", "11");
    rect.setAttribute("class", "flight-pill" + (item.status === "error" ? " is-error" : ""));

    const txt = document.createElementNS(SVG_NS, "text");
    txt.setAttribute("class", "flight-text");
    txt.textContent = label;

    g.append(rect, txt);
    layer.appendChild(g);

    const offsets = [-36, -12, 12, 36];
    const yOff = offsets[laneIdx % offsets.length];
    const dur = 820;
    const t0 = performance.now();

    pulseHalo("clientHalo");
    setTimeout(() => pulseHalo("edgeHalo"), 380);
    setTimeout(() => pulseHalo("originHalo"), 760);

    function frame(now) {
      const p = Math.min(1, (now - t0) / dur);
      let x = 140;
      let y = 78;
      if (p < 0.48) {
        const k = p / 0.48;
        x = 150 + k * 255;
        y = 78 - Math.sin(k * Math.PI) * 14;
      } else {
        const k = (p - 0.48) / 0.52;
        const x1 = 415;
        const x2 = 665;
        const cx = (x1 + x2) / 2;
        const cy = 78 + yOff;
        x = (1 - k) * (1 - k) * x1 + 2 * (1 - k) * k * cx + k * k * x2;
        y = (1 - k) * (1 - k) * 78 + 2 * (1 - k) * k * cy + k * k * 78;
      }
      g.setAttribute("transform", `translate(${x.toFixed(1)},${y.toFixed(1)})`);
      g.style.opacity = p > 0.85 ? String((1 - p) / 0.15) : "1";
      if (p < 1) {
        requestAnimationFrame(frame);
      } else {
        g.remove();
      }
    }
    requestAnimationFrame(frame);
  }

  function renderTransferFeed(activity, newSeqSet) {
    const feed = $("transferFeed");
    if (!feed) return;
    const active = (activity && Array.isArray(activity.active)) ? activity.active : [];
    const recent = (activity && Array.isArray(activity.recent)) ? activity.recent : [];

    if (active.length === 0 && recent.length === 0) {
      feed.innerHTML = '<div class="feed-empty">Listening for real tool calls from connected AIs or Control Room…</div>';
      return;
    }

    feed.textContent = "";
    const addRow = (item, running) => {
      const row = document.createElement("div");
      const isNew = newSeqSet.has(item.seq);
      row.className = "feed-row" + (running ? " is-running" : "") + (isNew ? " is-new" : "");

      const badge = document.createElement("span");
      const status = running ? "running" : (item.status === "error" ? "error" : "ok");
      badge.className = "feed-badge is-" + status;
      badge.textContent = running ? "LIVE" : status.toUpperCase();

      const main = document.createElement("div");
      main.className = "feed-main";
      const toolEl = document.createElement("strong");
      toolEl.className = "feed-tool";
      toolEl.textContent = item.tool || "tool";
      const metaEl = document.createElement("span");
      metaEl.className = "feed-meta";
      metaEl.textContent = `${item.category || "Tools"} · via ${item.transport || "http"}${running ? "" : " · " + formatAgo(item.ts)}`;
      main.append(toolEl, metaEl);

      const right = document.createElement("span");
      right.className = "feed-right";
      right.textContent = running
        ? `${Math.max(0, item.elapsedMs || 0)} ms`
        : `${item.ms || 0} ms · ${formatBytes(item.bytes)}`;

      row.append(badge, main, right);
      feed.appendChild(row);
    };

    active.forEach(item => addRow(item, true));
    recent.forEach(item => addRow(item, false));
  }

  async function runProbe() {
    const t0 = performance.now();
    try {
      const res = await fetch("/health?format=json&live=1", {
        cache: "no-store",
        headers: { Accept: "application/json" }
      });
      const rtt = Math.max(1, Math.round(performance.now() - t0));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();

      const isOk = data && data.status === "ok";
      const tun = data && data.tunnel ? data.tunnel : null;
      const connected = tun ? !!tun.connected : true;
      const act = data && data.activity ? data.activity : { totalCalls: 0, activeCount: 0, active: [], recent: [] };
      const degraded = !isOk || (tun && !tun.connected) || rtt > 900;

      state.lastData = data;
      if (isOk && typeof data.uptimeSeconds === "number") {
        state.uptimeAnchor = { baseSec: data.uptimeSeconds, atMs: Date.now() };
        tickUptime();
      }

      if ($("brandDot")) $("brandDot").className = "brand-pulse" + (degraded ? " is-degraded" : "");
      if ($("liveDot")) $("liveDot").className = "live-dot" + (degraded ? " is-degraded" : "");
      if ($("liveChipText")) $("liveChipText").textContent = degraded ? "Degraded" : "Online";
      if ($("edgeNodeDot")) $("edgeNodeDot").setAttribute("class", "edge-status-dot" + (degraded ? " is-degraded" : ""));

      const badge = $("overallBadge");
      if (badge) {
        badge.textContent = degraded
          ? (tun && !tun.connected ? "Tunnel Reconnecting" : `Degraded (${rtt} ms)`)
          : "All Systems Operational";
        badge.className = "pill pill-status" + (degraded ? " is-degraded" : "");
      }
      if ($("routeBadge")) {
        $("routeBadge").textContent = data.transport === "cloudflare-tunnel"
          ? "Route: Cloudflare Tunnel"
          : (data.transport === "lan" ? "Route: Private LAN" : "Route: Loopback Direct");
      }
      if ($("tunnelProtoBadge")) {
        $("tunnelProtoBadge").textContent = tun
          ? `Tunnel: ${String(tun.protocol || "http2").toUpperCase()} · ${tun.connections || 0} conduits`
          : "Tunnel: local direct";
      }
      if ($("buildBadge")) $("buildBadge").textContent = `v${data.version || "4.0.0"} · Build ${data.build || "--"}`;
      if ($("toolsBadge")) $("toolsBadge").textContent = data.tools ? `${data.tools} tools` : "MCPilot";
      if ($("originMeta")) $("originMeta").textContent = `${data.tools || "--"} tools · v${data.build || "--"}`;

      if ($("headlineText")) {
        $("headlineText").textContent = tun && tun.connected
          ? `Cloudflare tunnel is healthy over ${String(tun.protocol || "http2").toUpperCase()} (${tun.connections} conduits) with real-time call monitoring.`
          : "MCPilot server is healthy and ready for incoming MCP tool calls.";
      }
      if ($("middleNodeLabel")) {
        $("middleNodeLabel").textContent = data.transport === "cloudflare-tunnel" || tun ? "CLOUDFLARE EDGE" : "LOCAL ROUTER";
      }
      if ($("conduitLabel")) {
        $("conduitLabel").textContent = tun
          ? `${tun.connections || 0} ${String(tun.protocol || "").toUpperCase()} links`
          : "Direct loopback";
      }

      if ($("rttValue")) $("rttValue").textContent = `${rtt} ms`;
      if ($("canaryValue")) $("canaryValue").textContent = tun && typeof tun.canaryMs === "number" ? `Edge canary: ${tun.canaryMs} ms` : "Edge canary: direct";
      if ($("conduitsMetric")) $("conduitsMetric").textContent = tun ? `${tun.connections || 0} links` : "Local";
      if ($("protocolMetric")) $("protocolMetric").textContent = tun ? `Protocol: ${String(tun.protocol || "auto").toUpperCase()}` : `Protocol: ${data.protocol || "http"}`;
      if ($("transfersMetric")) $("transfersMetric").textContent = String(act.totalCalls || 0);
      if ($("activeCallsMetric")) $("activeCallsMetric").textContent = `${act.activeCount || 0} active in flight`;
      if ($("lastProbeTime")) $("lastProbeTime").textContent = `Last probe: ${new Date().toLocaleTimeString([], { hour12: false })}`;

      // Track newly observed real tool calls and animate them flying across the tunnel!
      const combined = [...(act.active || []), ...(act.recent || [])];
      const maxSeq = combined.reduce((m, x) => Math.max(m, Number(x.seq) || 0), state.lastSeenSeq);
      const newSeqSet = new Set();

      if (state.initializedFeed) {
        const newlyArrived = combined
          .filter(x => Number(x.seq) > state.lastSeenSeq)
          .sort((a, b) => a.seq - b.seq);
        newlyArrived.forEach((item, idx) => {
          newSeqSet.add(item.seq);
          setTimeout(() => launchRealToolCapsule(item, idx), idx * 140);
        });
      }
      state.lastSeenSeq = maxSeq;
      state.initializedFeed = true;

      const busy = (act.activeCount || 0) > 0 || newSeqSet.size > 0;
      renderConduits(tun ? (tun.connections || 1) : 1, connected, busy);

      if ($("activityDot")) $("activityDot").className = "idle-pulse" + (act.activeCount > 0 ? " is-busy" : "");
      if ($("activityText")) {
        if (act.activeCount > 0) {
          $("activityText").textContent = `Transferring ${act.activeCount} live tool call${act.activeCount > 1 ? "s" : ""}: ${act.active.map(x => x.tool).join(", ")}`;
        } else if (newSeqSet.size > 0) {
          $("activityText").textContent = `Transferred ${newSeqSet.size} tool call${newSeqSet.size > 1 ? "s" : ""}`;
        } else {
          $("activityText").textContent = tun && tun.connected
            ? `Tunnel ready (${tun.connections} ${String(tun.protocol || "").toUpperCase()} links) · Watching live traffic`
            : "Origin ready · Watching live tool traffic";
        }
      }

      renderTransferFeed(act, newSeqSet);
      if ($("jsonPreview")) $("jsonPreview").textContent = JSON.stringify(data, null, 2);
    } catch (err) {
      if ($("brandDot")) $("brandDot").className = "brand-pulse is-down";
      if ($("liveDot")) $("liveDot").className = "live-dot is-down";
      if ($("liveChipText")) $("liveChipText").textContent = "Offline";
      if ($("edgeNodeDot")) $("edgeNodeDot").setAttribute("class", "edge-status-dot is-down");
      if ($("overallBadge")) {
        $("overallBadge").textContent = "Origin Unreachable";
        $("overallBadge").className = "pill pill-status is-down";
      }
      if ($("headlineText")) $("headlineText").textContent = `Health probe failed: ${err.message}`;
      renderConduits(1, false, false);
    }
  }

  async function copyTextValue(text) {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const tmp = document.createElement("textarea");
    tmp.value = text;
    tmp.setAttribute("readonly", "");
    tmp.style.position = "fixed";
    tmp.style.opacity = "0";
    document.body.appendChild(tmp);
    tmp.select();
    const ok = document.execCommand("copy");
    tmp.remove();
    if (!ok) throw new Error("Clipboard unavailable");
  }

  $("copyJsonBtn")?.addEventListener("click", async () => {
    if (!state.lastData) return;
    try {
      await copyTextValue(JSON.stringify(state.lastData, null, 2));
      $("copyJsonBtn").textContent = "Copied!";
      setTimeout(() => { $("copyJsonBtn").textContent = "Copy JSON"; }, 1200);
    } catch {}
  });
  $("copyCurlBtn")?.addEventListener("click", async () => {
    try {
      await copyTextValue(`curl -s ${window.location.origin}/health`);
      $("copyCurlBtn").textContent = "Copied!";
      setTimeout(() => { $("copyCurlBtn").textContent = "Copy curl"; }, 1200);
    } catch {}
  });

  setInterval(tickUptime, 1000);
  renderConduits(1, true, false);
  runProbe();
  setInterval(runProbe, 1000);
})();
