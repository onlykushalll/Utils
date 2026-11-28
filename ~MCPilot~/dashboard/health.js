(() => {
  const $ = id => document.getElementById(id);
  const SVG_NS = "http://www.w3.org/2000/svg";

  const state = {
    uptimeAnchor: null,
    lastData: null,
    lastLanesKey: "",
    lastSeenSeq: 0,
    initializedFeed: false,
    connected: true,
    carrierRaf: 0,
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

    // Clients -> Edge (3 symmetric client channels so left & right halves are visibly linked)
    [-26, 0, 26].forEach(off => addCurve(164, 328, off));

    // Edge -> MCPilot Origin (matching exact active tunnel connection count)
    const spread = lanes === 1 ? [0] : Array.from({ length: lanes }, (_, i) => -36 + (i * 72) / (lanes - 1));
    spread.forEach(off => addCurve(492, 654, off));
  }

  function quadPoint(x1, x2, offset, t) {
    const cx = (x1 + x2) / 2;
    const cy = 78 + offset;
    const mt = 1 - t;
    return {
      x: mt * mt * x1 + 2 * mt * t * cx + t * t * x2,
      y: mt * mt * 78 + 2 * mt * t * cy + t * t * 78
    };
  }

  function startAmbientCarrier() {
    if (state.reducedMotion || state.carrierRaf) return;
    const layer = $("carrierLayer");
    if (!layer) return;

    const makeOrb = cls => {
      const c = document.createElementNS(SVG_NS, "circle");
      c.setAttribute("r", "3.4");
      c.setAttribute("class", cls);
      layer.appendChild(c);
      return c;
    };
    const reqLeft = makeOrb("carrier-orb");
    const reqRight = makeOrb("carrier-orb");
    const ackOrb = makeOrb("carrier-orb is-return");
    const cycleMs = 4600;
    const t0 = performance.now();

    function step(now) {
      const hidden = !state.connected;
      [reqLeft, reqRight, ackOrb].forEach(el => { el.style.display = hidden ? "none" : ""; });
      if (!hidden) {
        const p1 = ((now - t0) % cycleMs) / cycleMs;
        const p2 = ((now - t0 + cycleMs * 0.5) % cycleMs) / cycleMs;
        const pRev = ((now - t0 + cycleMs * 0.25) % cycleMs) / cycleMs;

        // Smooth ambient carrier across Clients <-> Edge (left) and Edge <-> MCPilot (right)
        const lp = quadPoint(164, 328, -26, p1);
        reqLeft.setAttribute("cx", lp.x.toFixed(1));
        reqLeft.setAttribute("cy", lp.y.toFixed(1));

        const rp = quadPoint(492, 654, -12, p2);
        reqRight.setAttribute("cx", rp.x.toFixed(1));
        reqRight.setAttribute("cy", rp.y.toFixed(1));

        const ackSeg = pRev < 0.5
          ? quadPoint(654, 492, 12, pRev / 0.5)
          : quadPoint(328, 164, 26, (pRev - 0.5) / 0.5);
        ackOrb.setAttribute("cx", ackSeg.x.toFixed(1));
        ackOrb.setAttribute("cy", ackSeg.y.toFixed(1));
      }
      state.carrierRaf = requestAnimationFrame(step);
    }
    state.carrierRaf = requestAnimationFrame(step);
  }

  function pulseHalo(id) {
    const el = $(id);
    if (!el || state.reducedMotion) return;
    el.classList.remove("pulse");
    void el.getBoundingClientRect();
    el.classList.add("pulse");
  }

  function launchReturnPulse(isError, rightOff, leftOff) {
    const layer = $("flightLayer");
    if (!layer || state.reducedMotion) return;
    const orb = document.createElementNS(SVG_NS, "circle");
    orb.setAttribute("r", "5.5");
    orb.setAttribute("class", "carrier-orb " + (isError ? "is-error" : "is-return"));
    orb.style.opacity = "0.95";
    layer.appendChild(orb);

    const dur = 1500;
    const t0 = performance.now();
    pulseHalo("originHalo");
    let edgeTriggered = false;

    function frame(now) {
      const p = Math.min(1, (now - t0) / dur);
      let pt;
      if (p < 0.45) {
        pt = quadPoint(654, 492, rightOff, p / 0.45);
      } else if (p < 0.55) {
        if (!edgeTriggered) { edgeTriggered = true; pulseHalo("edgeHalo"); }
        const k = (p - 0.45) / 0.10;
        pt = { x: 492 - k * 164, y: 78 };
      } else {
        pt = quadPoint(328, 164, leftOff, (p - 0.55) / 0.45);
      }
      orb.setAttribute("cx", pt.x.toFixed(1));
      orb.setAttribute("cy", pt.y.toFixed(1));
      orb.style.opacity = p > 0.85 ? String((1 - p) / 0.15) : "0.95";
      if (p < 1) requestAnimationFrame(frame);
      else {
        pulseHalo("clientHalo");
        orb.remove();
      }
    }
    requestAnimationFrame(frame);
  }

  function launchRealToolCapsule(item, laneIdx) {
    const layer = $("flightLayer");
    if (!layer || state.reducedMotion) return;

    const label = String(item.tool || "tool").slice(0, 18);
    const width = Math.max(64, Math.min(140, label.length * 6.4 + 20));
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

    const leftOffsets = [-26, 0, 26];
    const rightOffsets = [-36, -12, 12, 36];
    const leftOff = leftOffsets[laneIdx % leftOffsets.length];
    const rightOff = rightOffsets[laneIdx % rightOffsets.length];
    const dur = 2600;
    const t0 = performance.now();

    let edgePulsed = false;
    pulseHalo("clientHalo");

    function frame(now) {
      const p = Math.min(1, (now - t0) / dur);
      let pt;
      if (p < 0.43) {
        // Phase 1: visibly glide across AI CLIENTS -> CLOUDFLARE EDGE (~1.12s)
        pt = quadPoint(166, 328, leftOff, p / 0.43);
      } else if (p < 0.54) {
        // Phase 2: brief smooth relay across EDGE (~0.29s)
        if (!edgePulsed) { edgePulsed = true; pulseHalo("edgeHalo"); }
        const k = (p - 0.43) / 0.11;
        pt = { x: 328 + k * 164, y: 78 };
      } else {
        // Phase 3: visibly glide across CLOUDFLARE EDGE -> MCPILOT (~1.19s)
        pt = quadPoint(492, 654, rightOff, (p - 0.54) / 0.46);
      }
      g.setAttribute("transform", `translate(${pt.x.toFixed(1)},${pt.y.toFixed(1)})`);
      g.style.opacity = p > 0.9 ? String((1 - p) / 0.1) : "1";
      if (p < 1) {
        requestAnimationFrame(frame);
      } else {
        g.remove();
        launchReturnPulse(item.status === "error", rightOff, leftOff);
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
      state.connected = isOk && connected;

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
          setTimeout(() => launchRealToolCapsule(item, idx), idx * 240);
        });
      } else {
        const justFinished = combined.find(x => x.ts && (Date.now() - Date.parse(x.ts)) < 4000);
        if (justFinished) {
          newSeqSet.add(justFinished.seq);
          launchRealToolCapsule(justFinished, 0);
        }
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
  startAmbientCarrier();
  runProbe();
  setInterval(runProbe, 750);
})();
