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
    feedFilter: "all",
    activeSeqs: new Set(),
    completedSeqs: new Set(),
    inflightVisualCount: 0,
    probing: false,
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

  function renderConduits(lanesCount, connected, busy, hasError) {
    const lanes = Math.max(1, Math.min(6, lanesCount || 1));
    const key = `${lanes}:${connected ? 1 : 0}:${busy ? 1 : 0}:${hasError ? 1 : 0}`;
    if (state.lastLanesKey === key) return;
    state.lastLanesKey = key;

    const group = $("conduitGroup");
    if (!group) return;
    group.textContent = "";

    const addCurve = (x1, x2, offset) => {
      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("d", `M ${x1} 78 Q ${(x1 + x2) / 2} ${78 + offset} ${x2} 78`);
      const cls = "conduit-line" + (!connected ? " is-down" : (busy ? " is-active" + (hasError ? " is-error" : "") : ""));
      path.setAttribute("class", cls);
      group.appendChild(path);
    };

    [-26, 0, 26].forEach(off => addCurve(164, 328, off));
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

  function pulseHalo(id, isError) {
    const el = $(id);
    if (!el || state.reducedMotion) return;
    el.classList.remove("pulse", "is-error-halo");
    void el.getBoundingClientRect();
    if (isError) el.classList.add("is-error-halo");
    el.classList.add("pulse");
  }

  function refreshConduitActivity(isError) {
    const busy = state.inflightVisualCount > 0 || ((state.lastData?.activity?.activeCount || 0) > 0);
    const tun = state.lastData?.tunnel;
    const conn = tun ? !!tun.connected : true;
    renderConduits(tun ? (tun.connections || 1) : 1, conn, busy, !!isError);
  }

  function animatePacketHop({ label, pillCls, orbCls, fromRightToLeft, leftOff, rightOff, dur, onArrive }) {
    const layer = $("flightLayer");
    if (!layer || state.reducedMotion) {
      if (onArrive) onArrive();
      return;
    }
    state.inflightVisualCount += 1;
    refreshConduitActivity(orbCls.includes("is-error"));

    const g = document.createElementNS(SVG_NS, "g");
    g.setAttribute("class", "flight-group");

    // Bright glowing leading dot so every tool call & failure (red dot) is unmistakably clear
    const dot = document.createElementNS(SVG_NS, "circle");
    dot.setAttribute("r", "5.5");
    dot.setAttribute("class", "carrier-orb " + orbCls);

    if (label) {
      const width = Math.max(66, Math.min(148, label.length * 6.3 + 22));
      const rect = document.createElementNS(SVG_NS, "rect");
      rect.setAttribute("x", String(-width / 2));
      rect.setAttribute("y", "-25");
      rect.setAttribute("width", String(width));
      rect.setAttribute("height", "19");
      rect.setAttribute("rx", "9.5");
      rect.setAttribute("class", "flight-pill " + pillCls);

      const txt = document.createElementNS(SVG_NS, "text");
      txt.setAttribute("y", "-15.5");
      txt.setAttribute("class", "flight-text");
      txt.textContent = label;
      g.append(rect, txt);
    }
    g.append(dot);
    layer.appendChild(g);

    const isErr = orbCls.includes("is-error");
    const t0 = performance.now();
    let edgePulsed = false;
    pulseHalo(fromRightToLeft ? "originHalo" : "clientHalo", isErr);

    function frame(now) {
      const p = Math.min(1, (now - t0) / dur);
      let pt;
      if (!fromRightToLeft) {
        if (p < 0.43) pt = quadPoint(166, 328, leftOff, p / 0.43);
        else if (p < 0.54) {
          if (!edgePulsed) { edgePulsed = true; pulseHalo("edgeHalo", isErr); }
          pt = { x: 328 + ((p - 0.43) / 0.11) * 164, y: 78 };
        } else {
          pt = quadPoint(492, 654, rightOff, (p - 0.54) / 0.46);
        }
      } else {
        if (p < 0.43) pt = quadPoint(654, 492, rightOff, p / 0.43);
        else if (p < 0.54) {
          if (!edgePulsed) { edgePulsed = true; pulseHalo("edgeHalo", isErr); }
          pt = { x: 492 - ((p - 0.43) / 0.11) * 164, y: 78 };
        } else {
          pt = quadPoint(328, 166, leftOff, (p - 0.54) / 0.46);
        }
      }
      g.setAttribute("transform", `translate(${pt.x.toFixed(1)},${pt.y.toFixed(1)})`);
      g.style.opacity = p > 0.9 ? String((1 - p) / 0.1) : "1";
      if (p < 1) {
        requestAnimationFrame(frame);
      } else {
        g.remove();
        state.inflightVisualCount = Math.max(0, state.inflightVisualCount - 1);
        pulseHalo(fromRightToLeft ? "clientHalo" : "originHalo", isErr);
        refreshConduitActivity(false);
        if (onArrive) onArrive();
      }
    }
    requestAnimationFrame(frame);
  }

  function launchLiveCallInbound(item, laneIdx) {
    const seq = Number(item.seq);
    if (state.activeSeqs.has(seq) || state.completedSeqs.has(seq)) return;
    state.activeSeqs.add(seq);
    const leftOffsets = [-26, 0, 26];
    const rightOffsets = [-36, -12, 12, 36];
    const leftOff = leftOffsets[laneIdx % leftOffsets.length];
    const rightOff = rightOffsets[laneIdx % rightOffsets.length];
    const viaTag = item.transport === "tunnel" ? "" : " (local)";
    animatePacketHop({
      label: String(item.tool || "tool").slice(0, 16) + viaTag,
      pillCls: "is-running",
      orbCls: "is-running",
      fromRightToLeft: false,
      leftOff,
      rightOff,
      dur: 1500
    });
  }

  function launchCompletedCallFlow(item, laneIdx) {
    const seq = Number(item.seq);
    if (state.completedSeqs.has(seq)) return;
    state.completedSeqs.add(seq);
    if (state.completedSeqs.size > 400) state.completedSeqs.clear();

    const wasAlreadyInbound = state.activeSeqs.delete(seq);
    const isErr = item.status === "error";
    const isLocal = item.transport && item.transport !== "tunnel";
    const leftOffsets = [-26, 0, 26];
    const rightOffsets = [-36, -12, 12, 36];
    const leftOff = leftOffsets[laneIdx % leftOffsets.length];
    const rightOff = rightOffsets[laneIdx % rightOffsets.length];

    const viaLabel = isLocal ? " · local" : "";
    const returnLabel = isErr
      ? `ERR ${String(item.tool || "").slice(0, 12)}`
      : `${String(item.tool || "ok").slice(0, 13)} · ${item.ms || 1}ms`;

    const fireReturn = () => animatePacketHop({
      label: returnLabel,
      pillCls: isErr ? "is-error" : "is-return-ok",
      orbCls: isErr ? "is-error" : "is-return",
      fromRightToLeft: true,
      leftOff,
      rightOff,
      dur: 1650
    });

    if (wasAlreadyInbound) {
      fireReturn();
      return;
    }

    animatePacketHop({
      label: String(item.tool || "tool").slice(0, 16) + viaLabel,
      pillCls: isErr ? "is-error" : (isLocal ? "is-local" : ""),
      orbCls: isErr ? "is-error" : (isLocal ? "is-local" : ""),
      fromRightToLeft: false,
      leftOff,
      rightOff,
      dur: 1850,
      onArrive: () => setTimeout(fireReturn, 140)
    });
  }

  function renderTransferFeed(activity, newSeqSet) {
    const feed = $("transferFeed");
    if (!feed) return;
    const f = state.feedFilter || "all";
    const active = ((activity && Array.isArray(activity.active)) ? activity.active : []).filter(item =>
      f === "all" || (f === "tunnel" && item.transport === "tunnel")
    );
    const recent = ((activity && Array.isArray(activity.recent)) ? activity.recent : []).filter(item => {
      if (f === "ok") return item.status === "ok";
      if (f === "error") return item.status === "error";
      if (f === "tunnel") return item.transport === "tunnel";
      return true;
    });

    if (active.length === 0 && recent.length === 0) {
      feed.innerHTML = `<div class="feed-empty">${f === "all" ? "Listening for real tool calls from connected AIs or Control Room…" : "No matching tool calls for this filter yet."}</div>`;
      return;
    }

    feed.textContent = "";
    const addRow = (item, running) => {
      const row = document.createElement("div");
      const isNew = newSeqSet.has(item.seq);
      const isErr = !running && item.status === "error";
      row.className = "feed-row" + (running ? " is-running" : "") + (isErr ? " is-error-row" : "") + (isNew ? " is-new" : "");

      const badge = document.createElement("span");
      const status = running ? "running" : (isErr ? "error" : "ok");
      badge.className = "feed-badge is-" + status;
      badge.textContent = running ? "LIVE" : status.toUpperCase();

      const main = document.createElement("div");
      main.className = "feed-main";
      const toolEl = document.createElement("strong");
      toolEl.className = "feed-tool";
      toolEl.textContent = item.tool || "tool";
      const metaEl = document.createElement("span");
      metaEl.className = "feed-meta";
      const callerTxt = item.caller ? ` (${item.caller})` : "";
      const errTxt = isErr && item.errorHint ? ` · ${item.errorHint}` : "";
      metaEl.textContent = `${item.category || "Tools"} · via ${item.transport || "http"}${callerTxt}${running ? "" : " · " + formatAgo(item.ts)}${errTxt}`;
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
    if (state.probing) return;
    state.probing = true;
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
      const act = data && data.activity ? data.activity : { totalCalls: 0, activeCount: 0, summary: {}, active: [], recent: [] };
      const sum = act.summary || {};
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
          ? `Cloudflare tunnel is healthy over ${String(tun.protocol || "http2").toUpperCase()} (${tun.connections} conduits) with live request & failure visualization.`
          : "MCPilot server is healthy and watching for live incoming MCP tool calls.";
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
      if ($("activeCallsMetric")) $("activeCallsMetric").textContent = `${sum.okCalls || 0} ok · ${sum.errorCalls || 0} err · ${act.activeCount || 0} in flight`;
      if ($("routeSplitChip")) $("routeSplitChip").textContent = `Traffic: ${sum.tunnelCalls || 0} tunnel · ${sum.localCalls || 0} local`;
      if ($("avgLatencyChip")) $("avgLatencyChip").textContent = `Avg tool time: ${sum.avgMs ? sum.avgMs + " ms" : "—"}`;
      if ($("hostWorkersChip") && data.stats) {
        $("hostWorkersChip").hidden = false;
        $("hostWorkersChip").textContent = `PS pool: ${data.stats.psBusy || 0}/${data.stats.psWorkers || 0} · RAM: ${data.stats.rssMB || 0} MB · Lag p99: ${data.stats.lagP99ms || 0} ms · Native: ${data.stats.nativeAlive ? "up" : "off"}`;
      }
      if ($("lastProbeTime")) $("lastProbeTime").textContent = `Last probe: ${new Date().toLocaleTimeString([], { hour12: false })}`;

      const activeList = (act.active || []).slice().sort((a, b) => a.seq - b.seq);
      const recentList = (act.recent || []).slice().sort((a, b) => a.seq - b.seq);
      const combined = [...activeList, ...recentList];
      const maxSeq = combined.reduce((m, x) => Math.max(m, Number(x.seq) || 0), state.lastSeenSeq);
      const newSeqSet = new Set();

      if (state.initializedFeed) {
        activeList.forEach((item, idx) => {
          newSeqSet.add(item.seq);
          launchLiveCallInbound(item, idx);
        });
        const newlyFinished = recentList.filter(x => Number(x.seq) > state.lastSeenSeq || state.activeSeqs.has(Number(x.seq)));
        newlyFinished.forEach((item, idx) => {
          newSeqSet.add(item.seq);
          setTimeout(() => launchCompletedCallFlow(item, idx), idx * 260);
        });
      } else {
        activeList.forEach((item, idx) => {
          newSeqSet.add(item.seq);
          launchLiveCallInbound(item, idx);
        });
        const justFinished = recentList.slice(-1)[0];
        if (justFinished && justFinished.ts && (Date.now() - Date.parse(justFinished.ts)) < 4000) {
          newSeqSet.add(justFinished.seq);
          launchCompletedCallFlow(justFinished, 0);
        }
      }
      state.lastSeenSeq = maxSeq;
      state.initializedFeed = true;

      const hasRecentError = Array.from(newSeqSet).some(sq => recentList.some(r => r.seq === sq && r.status === "error"));
      const busy = (act.activeCount || 0) > 0 || state.inflightVisualCount > 0 || newSeqSet.size > 0;
      renderConduits(tun ? (tun.connections || 1) : 1, connected, busy, hasRecentError);

      if ($("activityDot")) $("activityDot").className = "idle-pulse" + (busy ? " is-busy" : "");
      if ($("activityText")) {
        if (act.activeCount > 0) {
          $("activityText").textContent = `Running ${act.activeCount} live call${act.activeCount > 1 ? "s" : ""}: ${act.active.map(x => x.tool).join(", ")}`;
        } else if (newSeqSet.size > 0 || state.inflightVisualCount > 0) {
          $("activityText").textContent = hasRecentError
            ? `Completed with failed call (${recentList.filter(r => newSeqSet.has(r.seq) && r.status === "error").map(r => r.tool).join(", ")})`
            : `Completed ${Math.max(1, newSeqSet.size)} live tool transfer${newSeqSet.size > 1 ? "s" : ""}`;
        } else {
          $("activityText").textContent = tun && tun.connected
            ? `Tunnel ready (${tun.connections} ${String(tun.protocol || "").toUpperCase()} links) · Idle (live calls only)`
            : "Origin ready · Idle (live calls only)";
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
      renderConduits(1, false, false, false);
    } finally {
      state.probing = false;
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

  $("feedFilters")?.addEventListener("click", e => {
    const btn = e.target.closest("[data-filter]");
    if (!btn) return;
    state.feedFilter = btn.dataset.filter || "all";
    document.querySelectorAll("#feedFilters .filter-btn").forEach(b => b.classList.toggle("is-active", b === btn));
    if (state.lastData?.activity) renderTransferFeed(state.lastData.activity, new Set());
  });

  setInterval(tickUptime, 1000);
  renderConduits(1, true, false, false);
  runProbe();
  setInterval(runProbe, 600);
})();
