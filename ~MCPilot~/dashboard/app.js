(() => {
  "use strict";

  const state = {
    authenticated: false,
    tools: [],
    peerTools: [],
    peer: null,
    selectedTool: null,
    page: "overview",
    peerJsonMode: false,
    status: null,
    logs: [],
    logPaused: false,
    jsonMode: false,
    lastResultText: "",
    statusTimer: null,
    logTimer: null,
    clockTimer: null
  };

  const byId = (id) => document.getElementById(id);
  const loginScreen = byId("loginScreen");
  const appShell = byId("appShell");
  const toastRegion = byId("toastRegion");
  const pageNames = {
    overview: "Home",
    tools: "Tools",
    activity: "Activity",
    pc2: "PC2"
  };

  function escapeText(value) {
    return String(value == null ? "" : value);
  }

  function toast(message, type) {
    const item = document.createElement("div");
    item.className = "toast" + (type === "error" ? " error" : "");
    item.textContent = message;
    toastRegion.appendChild(item);
    window.setTimeout(() => item.remove(), 3800);
  }

  async function api(path, options) {
    const config = Object.assign({ method: "GET", credentials: "same-origin", headers: {} }, options || {});
    if (config.body && typeof config.body !== "string" && !(config.body instanceof FormData)) {
      config.headers["Content-Type"] = "application/json";
      config.body = JSON.stringify(config.body);
    }
    const response = await fetch(path, config);
    const contentType = response.headers.get("content-type") || "";
    const result = contentType.includes("application/json") ? await response.json() : await response.text();
    if (response.status === 401 && path !== "/api/session") {
      showLogin("Your session expired. Sign in again.");
      throw new Error("Your session has expired.");
    }
    if (!response.ok) {
      const message = result && typeof result === "object" ? (result.error || result.message) : result;
      throw new Error(message || ("Request failed (" + response.status + ")."));
    }
    return result;
  }

  function setAuthenticated(isAuthenticated) {
    state.authenticated = isAuthenticated;
    loginScreen.hidden = isAuthenticated;
    appShell.hidden = !isAuthenticated;
    if (isAuthenticated) {
      byId("loginToken").value = "";
      byId("loginToken").classList.remove("revealed");
      byId("revealToken").textContent = "Show";
      byId("loginError").hidden = true;
      bootApp();
    } else {
      stopTimers();
      byId("loginToken").value = "";
      byId("loginToken").classList.remove("revealed");
      byId("revealToken").textContent = "Show";
      byId("loginToken").focus();
    }
  }

  function isLocalDashboard() {
    const hostname = String(window.location.hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
    if (["localhost", "127.0.0.1", "::1"].includes(hostname)) return true;
    if (/^(fc|fd)[0-9a-f:]*$/.test(hostname) || /^fe[89ab][0-9a-f:]*$/.test(hostname)) return true;
    const parts = hostname.split(".").map(Number);
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
    return parts[0] === 10 || parts[0] === 192 && parts[1] === 168 ||
      parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31 || parts[0] === 169 && parts[1] === 254;
  }

  function showLogin(message) {
    setAuthenticated(false);
    if (message) {
      byId("loginError").textContent = message;
      byId("loginError").hidden = false;
    }
  }

  function stopTimers() {
    if (state.statusTimer) window.clearInterval(state.statusTimer);
    if (state.logTimer) window.clearInterval(state.logTimer);
    if (state.clockTimer) window.clearInterval(state.clockTimer);
    if (state.uptimeTimer) window.clearInterval(state.uptimeTimer);
    state.statusTimer = null;
    state.logTimer = null;
    state.clockTimer = null;
    state.uptimeTimer = null;
    state.uptimeAnchor = null;
  }

  async function login(event) {
    event.preventDefault();
    const input = byId("loginToken");
    const submit = byId("loginForm").querySelector('button[type="submit"]');
    const token = input.value;
    input.value = "";
    submit.disabled = true;
    byId("loginError").hidden = true;
    try {
      await api("/api/session", { method: "POST", body: { token } });
      setAuthenticated(true);
    } catch (error) {
      byId("loginError").textContent = "Sign-in failed. Check the key and try again.";
      byId("loginError").hidden = false;
      input.focus();
    } finally {
      submit.disabled = false;
    }
  }

  async function logout() {
    try {
      await api("/api/session", { method: "DELETE" });
    } catch {}
    setAuthenticated(false);
    toast("Signed out from this browser.");
  }

  function setPage(name) {
    if (!pageNames[name]) return;
    state.page = name;
    document.querySelectorAll(".page").forEach((page) => {
      page.classList.toggle("active-page", page.id === "page-" + name);
    });
    document.querySelectorAll(".nav-item").forEach((item) => {
      item.classList.toggle("active", item.dataset.page === name);
    });
    byId("topPageName").textContent = pageNames[name];
    if (name === "activity") loadLogs();
    if (name === "overview") loadStatus();
    if (name === "pc2") {
      loadStatus();
      loadPeerProfile();
    }
  }

  function uptime(value) {
    const seconds = Math.max(0, Number(value) || 0);
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);
    if (days) return days + "d " + hours + "h " + minutes + "m";
    if (hours) return hours + "h " + minutes + "m " + secs + "s";
    return minutes + "m " + secs + "s";
  }

  function tickLiveUptime() {
    if (!state.uptimeAnchor) return;
    const elapsed = Math.floor((Date.now() - state.uptimeAnchor.atMs) / 1000);
    const txt = uptime(state.uptimeAnchor.baseSec + Math.max(0, elapsed));
    byId("sideUptime").textContent = txt;
    byId("metricUptime").textContent = txt;
  }

  function setDot(id, kind) {
    const element = byId(id);
    if (!element) return;
    element.classList.remove("good", "bad");
    if (kind === "good") element.classList.add("good");
    if (kind === "bad") element.classList.add("bad");
  }

  function setStateText(id, value, kind) {
    const element = byId(id);
    if (!element) return;
    element.textContent = value;
    element.classList.remove("good", "bad");
    if (kind === "good") element.classList.add("good");
    if (kind === "bad") element.classList.add("bad");
  }

  async function loadStatus() {
    try {
      const data = await api("/api/status");
      state.status = data;
      renderStatus(data);
    } catch (error) {
      if (state.authenticated) toast(error.message, "error");
    }
  }

  function renderStatus(data) {
    const serverOk = data.status === "ok";
    const watchdog = data.watchdog || {};
    const tunnel = data.tunnel || {};
    const watchdogOk = watchdog.reachable === true && watchdog.mcpilotHealthy !== false;
    const tunnelOk = tunnel.running === true;
    const now = new Date();
    const checkTime = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const nodeText = serverOk ? "MCPilot is online" : "MCPilot needs attention";
    byId("heroStatus").textContent = nodeText;
    byId("heroStatusDetail").textContent = serverOk ? "Authenticated service responding normally" : "The service did not report a healthy state";
    byId("heroVersion").textContent = data.version || "—";
    byId("stopServicesButton").hidden = data.canStopServices !== true;
    byId("lastCheck").textContent = checkTime;
    byId("footerTimestamp").textContent = checkTime;
    byId("sideVersion").textContent = "v" + (data.version || "—");
    byId("metricTools").textContent = data.tools == null ? "—" : String(data.tools);
    if (serverOk && data.uptimeSeconds != null) {
      state.uptimeAnchor = { baseSec: Number(data.uptimeSeconds) || 0, atMs: Date.now() };
      tickLiveUptime();
    } else {
      state.uptimeAnchor = null;
      byId("sideUptime").textContent = "—";
      byId("metricUptime").textContent = "—";
    }
    byId("metricMemory").textContent = data.memoryMb == null ? "—" : Number(data.memoryMb).toFixed(1) + " MB";
    byId("navToolCount").textContent = data.tools == null ? "—" : String(data.tools);
    byId("toolCountLarge").textContent = data.tools == null ? "—" : String(data.tools);
    byId("sideStatusText").textContent = serverOk ? "Service online" : "Service issue";
    byId("topStatusText").textContent = serverOk ? "Online" : "Attention";
    byId("mapServerMeta").textContent = "HTTP · :" + (data.port || 7878);
    byId("mapServerState").textContent = serverOk ? "Healthy" : "Unavailable";
    byId("mapWatchdogMeta").textContent = watchdog.pid ? "PID " + watchdog.pid : "Health monitor";
    byId("mapWatchdogState").textContent = watchdog.reachable ? "Reachable" : "Not reachable";
    byId("mapTunnelMeta").textContent = tunnel.processName || "Process status";
    const tunnelState = tunnel.running ? "Running" : (tunnel.external ? "Unmanaged process" : (tunnel.known === false ? "Not configured" : "Stopped"));
    byId("mapTunnelState").textContent = tunnelState;
    byId("mapFooterText").textContent = "Checked " + checkTime;
    byId("connectionServerState").textContent = serverOk ? "Responding" : "Unavailable";
    byId("connectionWatchdogState").textContent = watchdog.reachable ? "Reachable" : "Unavailable";
    byId("connectionTunnelState").textContent = tunnelState;
    byId("connectionTunnelId").textContent = tunnel.id || "Tunnel ID unavailable";
    byId("topologyCheckTime").textContent = "CHECKED " + checkTime;
    byId("detailHealth").textContent = serverOk ? "Healthy" : "Unavailable";
    byId("detailWatchdog").textContent = watchdog.reachable ? "Reachable" : "Unavailable";
    byId("detailCloudflared").textContent = tunnelState;
    byId("detailLastCheck").textContent = checkTime;
    byId("detailSupervisorNote").textContent = watchdog.lastError || (tunnel.external ? "Existing process left untouched" : "No supervisor errors");
    const ttlMin = data.adminSessionExpiresInSec > 0 ? Math.max(1, Math.ceil(data.adminSessionExpiresInSec / 60)) : 0;
    const brokerNote = data.brokerElevated
      ? (data.adminModeEnabled ? "Broker High · headless" : "Medium IL · Broker ready")
      : (data.processElevated ? "Admin OS token" : "Standard OS token");
    byId("adminStatus").textContent = (data.adminModeEnabled ? `Unlocked${ttlMin ? ` (${ttlMin}m idle left)` : ""}` : "Locked") + " · " + brokerNote;
    byId("adminBadge").textContent = data.adminModeEnabled ? "ELEVATED" : (data.brokerElevated ? "LOCKED" : "STANDARD");
    byId("adminBadge").classList.toggle("enabled", !!data.adminModeEnabled);
    byId("adminToggleButton").textContent = data.adminModeEnabled ? "Disable admin mode" : "Enable admin mode";
    if (byId("sideBuild")) byId("sideBuild").textContent = data.build || data.version || "4.4";
    byId("sideNodeAddress").textContent = window.location.host || "Local node";
    ["sideStatusDot", "topStatusDot", "mapServerDot"].forEach((id) => setDot(id, serverOk ? "good" : "bad"));
    setDot("mapWatchdogDot", watchdog.reachable ? "good" : "bad");
    setDot("mapTunnelDot", tunnel.running ? "good" : (tunnel.external || tunnel.known === false ? "" : "bad"));
    setStateText("mapServerState", serverOk ? "Healthy" : "Unavailable", serverOk ? "good" : "bad");
    setStateText("mapWatchdogState", watchdog.reachable ? "Reachable" : "Unavailable", watchdog.reachable ? "good" : "bad");
    setStateText("mapTunnelState", tunnelState, tunnel.running ? "good" : (tunnel.external || tunnel.known === false ? "" : "bad"));
    setStateText("connectionServerState", serverOk ? "Responding" : "Unavailable", serverOk ? "good" : "bad");
    setStateText("connectionWatchdogState", watchdog.reachable ? "Reachable" : "Unavailable", watchdog.reachable ? "good" : "bad");
    setStateText("connectionTunnelState", tunnelState, tunnel.running ? "good" : (tunnel.external || tunnel.known === false ? "" : "bad"));
    byId("sideStatusText").style.color = serverOk ? "#a8b8bd" : "#edaaa5";
    byId("topStatusText").style.color = serverOk ? "#5f7c79" : "#b84844";
    byId("heroStatus").style.color = serverOk ? "" : "var(--red)";
  }

  function categoryName(tool) {
    if (tool.category) return tool.category;
    const text = (tool.description || "").toLowerCase();
    if (text.includes("admin")) return "Admin";
    if (text.includes("web scraping")) return "Web";
    if (text.includes("file system")) return "Files";
    if (text.includes("terminal")) return "Terminal";
    if (text.includes("system")) return "System";
    if (text.includes("utils")) return "Utilities";
    return "Other";
  }

  async function loadTools() {
    try {
      const response = await api("/api/tools");
      state.tools = Array.isArray(response.tools) ? response.tools : [];
      byId("navToolCount").textContent = String(state.tools.length);
      byId("toolCountLarge").textContent = String(state.tools.length);
      fillCategories();
      renderToolList();
    } catch (error) {
      byId("toolList").textContent = "Tool catalog unavailable.";
      toast(error.message, "error");
    }
  }

  function setPeerControls(connected) {
    byId("peerToolSelect").disabled = !connected || state.peerTools.length === 0;
    byId("peerToolSearch").disabled = !connected || state.peerTools.length === 0;
    byId("peerArgs").disabled = !connected || state.peerTools.length === 0;
    byId("peerCallButton").disabled = !connected || state.peerTools.length === 0;
    byId("peerTransferButton").disabled = !connected;
    byId("peerLoadTools").disabled = !connected;
    byId("peerToolForm").querySelectorAll("input,select,textarea").forEach(input => { input.disabled = !connected; });
    byId("navPeerDot").classList.toggle("good", !!connected);
    byId("navPeerDot").classList.toggle("bad", !!state.peer && !connected);
  }

  async function loadPeerProfile() {
    try {
      const data = await api("/api/peer");
      state.peer = data;
      byId("peerUrl").value = data.url || "";
      byId("peerToken").value = "";
      byId("peerToken").placeholder = data.configured ? "Saved on this PC; paste a new key only to change it" : "Paste PC2’s key once; never stored in this page";
      byId("peerRemoveButton").hidden = !data.configured;
      byId("peerConnectionTitle").textContent = data.configured ? "PC2 is configured" : "Set up PC2";
      byId("peerStateBadge").textContent = data.configured ? "CHECKING" : "NOT CONNECTED";
      byId("peerStateBadge").className = "peer-state-badge";
      byId("peerConnectionMessage").textContent = data.configured
        ? "The PC2 key is saved in this machine’s protected local profile. It is never returned to the browser."
        : "Enter PC2’s MCPilot address and key once. The key is sent to this server and kept in a protected local profile, never in browser storage.";
      setPeerControls(false);
      if (data.configured) await loadPeerStatus(true);
      else {
        state.peerTools = [];
        renderPeerTools();
      }
    } catch (error) {
      byId("peerStateBadge").textContent = "UNAVAILABLE";
      byId("peerConnectionMessage").textContent = error.message;
      setPeerControls(false);
    }
  }

  async function loadPeerStatus(loadCatalog) {
    try {
      const status = await api("/api/peer/status");
      if (state.peer) state.peer.online = status.online === true;
      byId("peerStateBadge").textContent = status.online ? "ONLINE · " + (status.latencyMs || 0) + " MS" : (status.configured ? "OFFLINE" : "NOT CONNECTED");
      byId("peerStateBadge").className = "peer-state-badge" + (status.online ? " online" : " offline");
      byId("peerConnectionTitle").textContent = status.online ? "PC2 is online" : (status.configured ? "PC2 is not responding" : "Set up PC2");
      byId("peerConnectionMessage").textContent = status.online
        ? "Connected to " + (status.url || "PC2") + (status.version ? " · MCPilot " + status.version : "") + "."
        : (status.error || "PC2 did not respond. Check its address, server, and tunnel.");
      setPeerControls(status.online === true);
      if (status.online && loadCatalog) await loadPeerTools();
      return status;
    } catch (error) {
      byId("peerStateBadge").textContent = "OFFLINE";
      byId("peerStateBadge").className = "peer-state-badge offline";
      byId("peerConnectionMessage").textContent = error.message;
      setPeerControls(false);
      return null;
    }
  }

  function renderPeerTools() {
    const select = byId("peerToolSelect");
    const filter = byId("peerToolSearch").value.trim().toLowerCase();
    const previous = select.value;
    const visible = state.peerTools.filter(tool => (tool.name + " " + (tool.description || "") + " " + (tool.category || "")).toLowerCase().includes(filter));
    select.textContent = "";
    if (!visible.length) {
      const option = document.createElement("option");
      option.textContent = state.peerTools.length ? "No matching tools" : "Connect to PC2 to load tools";
      select.appendChild(option);
      select.disabled = true;
      return;
    }
    visible.forEach(tool => {
      const option = document.createElement("option");
      option.value = tool.name;
      option.textContent = tool.name;
      select.appendChild(option);
    });
    select.value = visible.some(tool => tool.name === previous) ? previous : visible[0].name;
    select.disabled = false;
    updatePeerToolDetails();
  }

  function updatePeerToolDetails() {
    const tool = state.peerTools.find(item => item.name === byId("peerToolSelect").value);
    if (!tool) return;
    byId("peerToolDescription").textContent = tool.description || "No description supplied by PC2.";
    const high = tool.riskLevel === "high-impact";
    const readOnly = tool.readOnly === true;
    const badge = byId("peerToolRisk");
    badge.textContent = readOnly ? "READ ONLY" : high ? "HIGH IMPACT" : "CHANGES STATE";
    badge.className = "risk-badge" + (high ? " high" : readOnly ? "" : " standard");
    const props = (tool.inputSchema && tool.inputSchema.properties) || {};
    const required = new Set((tool.inputSchema && tool.inputSchema.required) || []);
    const args = {};
    Object.entries(props).forEach(([name, field]) => {
      if (!required.has(name)) return;
      args[name] = field.type === "array" ? [] : field.type === "object" ? {} : field.type === "boolean" ? false : field.type === "number" || field.type === "integer" ? 0 : "";
    });
    byId("peerArgs").value = JSON.stringify(args, null, 2);
    state.peerJsonMode = false;
    byId("peerJsonToggle").textContent = "Advanced JSON";
    byId("peerArgs").hidden = true;
    byId("peerToolForm").hidden = false;
    buildPeerToolForm(tool);
  }

  function buildPeerToolForm(tool) {
    const form = byId("peerToolForm");
    form.textContent = "";
    const properties = (tool.inputSchema && tool.inputSchema.properties) || {};
    const required = new Set((tool.inputSchema && tool.inputSchema.required) || []);
    Object.entries(properties).forEach(([name, field]) => {
      const wrapper = document.createElement("div");
      wrapper.className = "peer-schema-field" + (["array", "object"].includes(field.type) ? " full-width" : "");
      const label = document.createElement("label");
      label.htmlFor = "peer-arg-" + name;
      label.textContent = name + (required.has(name) ? " *" : "");
      wrapper.appendChild(label);
      if (field.description) {
        const hint = document.createElement("small");
        hint.textContent = field.description;
        wrapper.appendChild(hint);
      }
      let input;
      if (field.type === "boolean") {
        const row = document.createElement("label");
        row.className = "checkbox-row";
        input = document.createElement("input");
        input.type = "checkbox";
        const text = document.createElement("span");
        text.textContent = "Enable";
        row.append(input, text);
        wrapper.appendChild(row);
      } else if (Array.isArray(field.enum)) {
        input = document.createElement("select");
        field.enum.forEach(value => {
          const option = document.createElement("option");
          option.value = String(value);
          option.textContent = String(value);
          input.appendChild(option);
        });
        wrapper.appendChild(input);
      } else {
        input = document.createElement(["array", "object"].includes(field.type) ? "textarea" : "input");
        if (input.tagName === "INPUT") input.type = ["number", "integer"].includes(field.type) ? "number" : "text";
        else { input.placeholder = field.type === "array" ? "[]" : "{}"; input.spellcheck = false; }
        if (input.type === "number") input.step = field.type === "integer" ? "1" : "any";
        if (required.has(name)) input.required = true;
        wrapper.appendChild(input);
      }
      input.id = "peer-arg-" + name;
      input.dataset.schemaType = field.type || "string";
      input.dataset.required = required.has(name) ? "true" : "false";
      if (field.default != null) {
        if (input.type === "checkbox") input.checked = Boolean(field.default);
        else input.value = ["array", "object"].includes(field.type) ? JSON.stringify(field.default, null, 2) : String(field.default);
      }
      form.appendChild(wrapper);
    });
    if (!Object.keys(properties).length) {
      const note = document.createElement("small");
      note.className = "peer-form-note";
      note.textContent = "This tool takes no inputs.";
      form.appendChild(note);
    }
  }

  function collectPeerArguments() {
    if (state.peerJsonMode) {
      const args = JSON.parse(byId("peerArgs").value || "{}");
      if (!args || Array.isArray(args) || typeof args !== "object") throw new Error("Inputs must be a JSON object.");
      return args;
    }
    const args = {};
    const tool = state.peerTools.find(item => item.name === byId("peerToolSelect").value);
    const props = (tool && tool.inputSchema && tool.inputSchema.properties) || {};
    Object.entries(props).forEach(([name, field]) => {
      const input = byId("peer-arg-" + name);
      if (!input) return;
      if (field.type === "boolean") { args[name] = input.checked; return; }
      const value = input.value.trim();
      if (!value) { if (input.dataset.required === "true") throw new Error(name + " is required."); return; }
      if (["number", "integer"].includes(field.type)) {
        const number = Number(value);
        if (!Number.isFinite(number) || (field.type === "integer" && !Number.isInteger(number))) throw new Error(name + " must be a valid number.");
        args[name] = number;
      } else if (["array", "object"].includes(field.type)) {
        const parsed = JSON.parse(value);
        if (field.type === "array" && !Array.isArray(parsed)) throw new Error(name + " must be a JSON array.");
        if (field.type === "object" && (!parsed || Array.isArray(parsed) || typeof parsed !== "object")) throw new Error(name + " must be a JSON object.");
        args[name] = parsed;
      } else args[name] = value;
    });
    return args;
  }

  async function loadPeerTools() {
    const button = byId("peerLoadTools");
    button.disabled = true;
    try {
      const data = await api("/api/peer/tools");
      state.peerTools = Array.isArray(data.tools) ? data.tools : [];
      renderPeerTools();
      byId("peerToolSearch").disabled = !state.peerTools.length;
      byId("peerArgs").disabled = !state.peerTools.length;
      byId("peerCallButton").disabled = !state.peerTools.length;
      toast("Loaded " + state.peerTools.length + " tools from PC2.");
    } catch (error) { toast(error.message, "error"); }
    finally { button.disabled = !(state.peer && state.peer.online); }
  }

  async function runPeerTool() {
    const tool = state.peerTools.find(item => item.name === byId("peerToolSelect").value);
    if (!tool) return;
    let args;
    try { args = collectPeerArguments(); }
    catch (error) { toast("PC2 inputs: " + error.message, "error"); return; }
    const high = tool.riskLevel === "high-impact";
    const mutating = tool.readOnly !== true;
    if (mutating && !await askConfirmation("Run " + tool.name + " on PC2?", (tool.description || "This action changes PC2.") + "\n\nPC2: " + state.peer.url, "Run on PC2", high)) return;
    const button = byId("peerCallButton");
    const start = performance.now();
    const output = byId("peerToolResult");
    button.disabled = true;
    output.hidden = false;
    output.textContent = "Waiting for PC2…";
    try {
      const result = await api("/api/peer/call", { method: "POST", body: { tool: tool.name, args } });
      output.textContent = (result.content != null ? String(result.content) : JSON.stringify(result, null, 2)) + "\n\nCompleted in " + Math.round(performance.now() - start) + " ms";
      toast(result.isError || result.ok === false ? "PC2 tool returned an error." : "PC2 tool completed.", result.isError || result.ok === false ? "error" : "success");
      loadLogs();
    } catch (error) { output.textContent = error.message; toast(error.message, "error"); }
    finally { button.disabled = !(state.peer && state.peer.online); }
  }

  async function transferPeerFile(event) {
    event.preventDefault();
    const action = byId("peerTransferDirection").value;
    const localPath = byId("peerLocalPath").value.trim();
    const remotePath = byId("peerRemotePath").value.trim();
    if (!localPath || !remotePath) { toast("Enter both file paths.", "error"); return; }
    if (!state.peer || !state.peer.online) { toast("Connect to PC2 before transferring files.", "error"); return; }
    const overwrite = byId("peerOverwrite").checked;
    const direction = action === "push" ? "this PC to PC2" : "PC2 to this PC";
    if (!await askConfirmation("Transfer file?", "Move " + direction + "?\n\nThis PC: " + localPath + "\nPC2: " + remotePath + (overwrite ? "\n\nThe destination can be replaced." : ""), "Start transfer", overwrite)) return;
    const button = byId("peerTransferButton"), result = byId("peerTransferResult");
    button.disabled = true;
    result.hidden = false;
    result.textContent = "Streaming file " + direction + "…";
    try {
      const response = await api("/api/peer/transfer", { method: "POST", body: { action, local_path: localPath, remote_path: remotePath, overwrite } });
      result.textContent = response.content || "Transfer completed.";
      if (response.isError || response.ok === false) toast("File transfer failed.", "error");
      else toast("File transfer completed.");
      loadLogs();
    } catch (error) { result.textContent = error.message; toast(error.message, "error"); }
    finally { button.disabled = !(state.peer && state.peer.online); }
  }

  function updatePeerTransferLabels() {
    const sending = byId("peerTransferDirection").value === "push";
    byId("peerLocalPathLabel").textContent = sending ? "SOURCE FILE ON THIS PC" : "DESTINATION FILE ON THIS PC";
    byId("peerRemotePathLabel").textContent = sending ? "DESTINATION FILE ON PC2" : "SOURCE FILE ON PC2";
  }

  function fillCategories() {
    const select = byId("toolCategory");
    const existing = select.value || "all";
    select.textContent = "";
    const all = document.createElement("option");
    all.value = "all";
    all.textContent = "All categories";
    select.appendChild(all);
    const categories = Array.from(new Set(state.tools.map(categoryName))).sort();
    categories.forEach((category) => {
      const option = document.createElement("option");
      option.value = category;
      option.textContent = category;
      select.appendChild(option);
    });
    select.value = categories.includes(existing) ? existing : "all";
  }

  function riskClass(tool) {
    if (tool.riskLevel === "high-impact" || tool.risk === "high" || categoryName(tool) === "Admin") return "high";
    if (tool.readOnly || tool.ro) return "low";
    return "standard";
  }

  function renderToolList() {
    const search = byId("toolSearch").value.trim().toLowerCase();
    const category = byId("toolCategory").value;
    const filtered = state.tools.filter((tool) => {
      const text = (tool.name + " " + (tool.mcpName || "") + " " + tool.description + " " + categoryName(tool)).toLowerCase();
      return (!search || text.includes(search)) && (category === "all" || categoryName(tool) === category);
    });
    const list = byId("toolList");
    list.textContent = "";
    byId("filteredToolCount").textContent = String(filtered.length);
    if (!filtered.length) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "No tools match this search.";
      list.appendChild(empty);
      return;
    }
    filtered.forEach((tool) => {
      const button = document.createElement("button");
      button.className = "tool-list-item" + (state.selectedTool && state.selectedTool.name === tool.name ? " selected" : "");
      button.type = "button";
      button.setAttribute("aria-pressed", state.selectedTool && state.selectedTool.name === tool.name ? "true" : "false");
      const mark = document.createElement("span");
      mark.className = "tool-list-mark";
      mark.textContent = tool.readOnly || tool.ro ? "⌕" : (categoryName(tool) === "Admin" ? "⚑" : "⌘");
      const copy = document.createElement("span");
      copy.className = "tool-list-copy";
      const name = document.createElement("strong");
      name.textContent = tool.name;
      const desc = document.createElement("small");
      desc.textContent = tool.description || "No description supplied.";
      copy.append(name, desc);
      const risk = document.createElement("span");
      risk.className = "mini-risk" + (riskClass(tool) === "standard" ? " standard" : riskClass(tool) === "high" ? " high" : "");
      risk.title = riskClass(tool) === "low" ? "Read-only" : riskClass(tool) === "high" ? "High impact" : "Changes state";
      button.append(mark, copy, risk);
      button.addEventListener("click", () => selectTool(tool));
      list.appendChild(button);
    });
  }

  function selectTool(tool) {
    state.selectedTool = tool;
    state.jsonMode = false;
    renderToolList();
    byId("toolEmpty").hidden = true;
    byId("toolPanel").hidden = false;
    byId("toolResultWrap").hidden = true;
    byId("toolName").textContent = tool.name;
    byId("toolCategoryTag").textContent = categoryName(tool).toUpperCase();
    byId("toolDescription").textContent = tool.description || "No description supplied by the server.";
    const risk = riskClass(tool);
    const badge = byId("toolRiskBadge");
    badge.className = "risk-badge" + (risk === "standard" ? " standard" : risk === "high" ? " high" : "");
    badge.textContent = risk === "low" ? "READ ONLY" : risk === "high" ? "HIGH IMPACT" : "CHANGES STATE";
    const effects = Array.isArray(tool.effects) ? tool.effects.join(" · ") : (tool.effects || "");
    byId("toolEffects").hidden = risk === "low" && !effects;
    byId("toolEffectsText").textContent = effects || (risk === "high" ? "This tool can change system privileges or machine state. Review the arguments before continuing." : "This tool may change files, settings, or external state.");
    buildForm(tool);
    byId("toolJson").value = "{}";
    byId("toolJson").hidden = true;
    byId("toolForm").hidden = false;
    byId("toggleJsonButton").textContent = "Advanced JSON";
    byId("toolRunHint").textContent = risk === "low" ? "Read-only action · arguments are validated before execution." : "A confirmation is required before this action runs.";
  }

  function buildForm(tool) {
    const form = byId("toolForm");
    form.textContent = "";
    const schema = tool.inputSchema || {};
    const properties = schema.properties || {};
    const required = new Set(schema.required || []);
    const entries = Object.entries(properties);
    if (!entries.length) {
      const note = document.createElement("div");
      note.className = "empty-state inline-empty";
      note.textContent = "This tool takes no inputs.";
      form.appendChild(note);
      return;
    }
    entries.forEach(([name, field]) => {
      const wrapper = document.createElement("div");
      const isComplex = field.type === "object" || field.type === "array";
      wrapper.className = "schema-field" + (isComplex ? " full-width" : "");
      const label = document.createElement("label");
      label.htmlFor = "arg-" + name;
      label.textContent = name.toUpperCase();
      if (required.has(name)) {
        const star = document.createElement("span");
        star.textContent = " *";
        label.appendChild(star);
      }
      wrapper.appendChild(label);
      if (field.description) {
        const hint = document.createElement("small");
        hint.className = "field-hint";
        hint.textContent = field.description;
        wrapper.appendChild(hint);
      }
      if (field.type === "boolean") {
        const row = document.createElement("label");
        row.className = "checkbox-row";
        const input = document.createElement("input");
        input.id = "arg-" + name;
        input.name = name;
        input.type = "checkbox";
        input.checked = Boolean(field.default);
        const text = document.createElement("span");
        text.textContent = field.default ? "Enabled" : "Enable";
        input.addEventListener("change", () => { text.textContent = input.checked ? "Enabled" : "Disabled"; });
        row.append(input, text);
        wrapper.appendChild(row);
      } else if (Array.isArray(field.enum)) {
        const input = document.createElement("select");
        input.id = "arg-" + name;
        input.name = name;
        field.enum.forEach((value) => {
          const option = document.createElement("option");
          option.value = String(value);
          option.textContent = String(value);
          input.appendChild(option);
        });
        if (field.default != null) input.value = String(field.default);
        wrapper.appendChild(input);
      } else {
        const input = document.createElement(isComplex ? "textarea" : "input");
        input.id = "arg-" + name;
        input.name = name;
        const isPw = field.format === "password" || name === "password" || name === "admin_password";
        if (!isComplex) {
          input.type = field.type === "integer" || field.type === "number" ? "number" : "text";
          if (isPw) {
            input.className = "secret-entry";
            input.autocomplete = "one-time-code";
            input.spellcheck = false;
            input.setAttribute("autocapitalize", "none");
            input.setAttribute("autocorrect", "off");
          } else {
            input.autocomplete = "off";
          }
          if (input.type === "number" && field.type === "integer") input.step = "1";
          if (field.minimum != null) input.min = String(field.minimum);
          if (field.maximum != null) input.max = String(field.maximum);
        } else {
          input.spellcheck = false;
          input.placeholder = field.type === "array" ? "[]" : "{}";
        }
        if (required.has(name)) input.required = true;
        if (field.default != null) input.value = isComplex ? JSON.stringify(field.default, null, 2) : String(field.default);
        wrapper.appendChild(input);
      }
      form.appendChild(wrapper);
    });
  }

  function collectArguments() {
    if (state.jsonMode) {
      let args;
      try { args = JSON.parse(byId("toolJson").value || "{}"); } catch { throw new Error("The advanced JSON is not valid."); }
      if (!args || Array.isArray(args) || typeof args !== "object") throw new Error("Arguments must be a JSON object.");
      return args;
    }
    const args = {};
    const schema = state.selectedTool.inputSchema || {};
    const properties = schema.properties || {};
    const required = new Set(schema.required || []);
    Object.entries(properties).forEach(([name, field]) => {
      const input = byId("arg-" + name);
      if (!input) return;
      if (field.type === "boolean") {
        args[name] = input.checked;
        return;
      }
      const value = input.value.trim();
      if (!value) {
        if (required.has(name)) throw new Error(name + " is required.");
        return;
      }
      if (field.type === "integer" || field.type === "number") {
        const number = Number(value);
        if (!Number.isFinite(number) || (field.type === "integer" && !Number.isInteger(number))) throw new Error(name + " must be a valid " + field.type + ".");
        if (field.minimum != null && number < field.minimum) throw new Error(name + " is below the minimum value.");
        if (field.maximum != null && number > field.maximum) throw new Error(name + " is above the maximum value.");
        args[name] = number;
      } else if (field.type === "object" || field.type === "array") {
        let parsed;
        try { parsed = JSON.parse(value); } catch { throw new Error(name + " must contain valid JSON."); }
        if (field.type === "array" && !Array.isArray(parsed)) throw new Error(name + " must be a JSON array.");
        if (field.type === "object" && (!parsed || Array.isArray(parsed) || typeof parsed !== "object")) throw new Error(name + " must be a JSON object.");
        args[name] = parsed;
      } else {
        args[name] = value;
      }
    });
    return args;
  }

  function askConfirmation(title, message, acceptLabel, danger) {
    return new Promise((resolve) => {
      const dialog = byId("confirmDialog");
      if (dialog.open) dialog.close("cancel");
      byId("confirmTitle").textContent = title;
      byId("confirmMessage").textContent = message;
      byId("confirmEyebrow").textContent = danger ? "HIGH IMPACT · REVIEW CAREFULLY" : "ACTION REVIEW";
      const accept = byId("confirmAccept");
      accept.textContent = acceptLabel || "Continue";
      accept.className = danger ? "danger-button" : "primary-button";
      dialog.returnValue = "cancel";
      const finish = () => resolve(dialog.returnValue === "confirm");
      dialog.addEventListener("close", finish, { once: true });
      dialog.showModal();
    });
  }

  async function runSelectedTool(allowAdminRetry = true) {
    if (!state.selectedTool) return;
    let args;
    try { args = collectArguments(); } catch (error) { toast(error.message, "error"); return; }
    const tool = state.selectedTool;
    const risk = riskClass(tool);
    if (allowAdminRetry && risk !== "low") {
      const effects = Array.isArray(tool.effects) ? tool.effects.join("\n") : "";
      const summary = "Tool: " + tool.name + "\n\n" + (effects || tool.description || "This action may modify the system, files, or external state.") + "\n\nReview the inputs in the tool panel before continuing.";
      const ok = await askConfirmation("Run " + tool.name + "?", summary, "Run tool", risk === "high");
      if (!ok) return;
    }
    const button = byId("runToolButton");
    const started = performance.now();
    button.disabled = true;
    button.firstElementChild.textContent = "Running…";
    byId("toolResultWrap").hidden = false;
    byId("toolResult").textContent = "Waiting for MCPilot…";
    try {
      const result = await api("/api/call", { method: "POST", body: { tool: tool.name, args } });
      const output = result.content != null ? String(result.content) : JSON.stringify(result, null, 2);
      state.lastResultText = output;
      byId("toolResult").textContent = output;
      byId("resultDuration").textContent = Math.round(performance.now() - started) + " ms";
      if (tool.name === "toggle_admin_mode" || tool.name === "check_admin_status") loadStatus();
      if (allowAdminRetry && tool.name !== "toggle_admin_mode" && (result.isError || result.ok === false) && /ADMIN_MODE_REQUIRED/i.test(output)) {
        const wantUnlock = await askConfirmation("Admin Mode required", "This action requires Admin Mode for your Control Room session. Unlock Admin Mode now and retry " + tool.name + "?", "Unlock & run", true);
        if (wantUnlock) {
          const unlocked = await adminToggle(true);
          if (unlocked) return await runSelectedTool(false);
        }
        toast("Admin Mode unlock is required.", "error");
      } else if (result.isError || result.ok === false) {
        toast("Tool returned an error.", "error");
      } else {
        toast("Tool completed.");
      }
    } catch (error) {
      state.lastResultText = error.message;
      byId("toolResult").textContent = error.message;
      byId("resultDuration").textContent = Math.round(performance.now() - started) + " ms";
      toast(error.message, "error");
    } finally {
      button.disabled = false;
      button.firstElementChild.textContent = "Run tool";
      if (state.page === "activity") loadLogs();
    }
  }

  function parseLog(line) {
    const text = escapeText(line);
    const date = text.match(/^\[([^\]]+)\]/);
    const rest = date ? text.slice(date[0].length).trim() : text;
    const eventMatch = rest.match(/^\[([A-Z][A-Z0-9_]*)\]\s*(.*)$/);
    const event = eventMatch ? eventMatch[1] : "SERVER";
    const detail = eventMatch ? eventMatch[2] : rest;
    let level = "info";
    if (/FATAL|_ERR$|ERROR|CRASH|EXCEPTION/i.test(event) || /\b(error|fatal|crash|exception)\b/i.test(detail)) level = "error";
    else if (/WARN|THROTTLE/i.test(event) || /\b(warn|warning|throttle)\b/i.test(detail)) level = "warn";
    else if (/SECURITY|AUTH|LOCKOUT/i.test(event) || event === "FILE_UPLOAD_REJECTED" || (event === "HTTP_REQ" && /\b(401|403)\b/.test(detail))) level = "security";
    return {
      time: date ? date[1] : "",
      level,
      event,
      detail
    };
  }

  async function loadLogs() {
    if (state.logPaused) return;
    try {
      const response = await api("/api/logs?lines=" + encodeURIComponent(byId("logLines").value || "250"));
      state.logs = Array.isArray(response.lines) ? response.lines : [];
      renderLogs();
      byId("logUpdated").textContent = "Updated " + new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    } catch (error) {
      if (state.authenticated) toast(error.message, "error");
    }
  }

  function renderLogs() {
    const search = byId("logSearch").value.trim().toLowerCase();
    const severity = byId("logSeverity").value;
    const rows = state.logs.map(parseLog).filter((entry) => {
      const text = (entry.time + " " + entry.event + " " + entry.detail + " " + entry.level).toLowerCase();
      return (!search || text.includes(search)) && (severity === "all" || entry.level === severity);
    });
    const tbody = byId("logRows");
    tbody.textContent = "";
    byId("logCount").textContent = String(rows.length);
    if (!rows.length) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 4;
      td.className = "empty-table";
      td.textContent = state.logs.length ? "No events match these filters." : "No log lines are available.";
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }
    rows.slice().reverse().forEach((entry) => {
      const row = document.createElement("tr");
      const time = document.createElement("td");
      time.className = "log-time";
      time.textContent = entry.time;
      const levelCell = document.createElement("td");
      const level = document.createElement("span");
      level.className = "log-level " + entry.level;
      level.textContent = entry.level;
      levelCell.appendChild(level);
      const event = document.createElement("td");
      event.className = "log-event";
      event.textContent = entry.event;
      const detail = document.createElement("td");
      detail.className = "log-detail";
      detail.textContent = entry.detail;
      row.append(time, levelCell, event, detail);
      tbody.appendChild(row);
    });
    const recent = byId("recentActivity");
    recent.textContent = "";
    rows.slice(0, 4).forEach((entry) => {
      const row = document.createElement("div");
      row.className = "recent-row";
      const time = document.createElement("span");
      time.className = "recent-time";
      time.textContent = entry.time.replace(/^\d{4}-\d\d-\d\d[T ]?/, "").slice(0, 8) || "recent";
      const chip = document.createElement("span");
      chip.className = "event-chip " + entry.level;
      chip.textContent = entry.level;
      const event = document.createElement("span");
      event.className = "recent-event";
      event.textContent = entry.event;
      const detail = document.createElement("span");
      detail.className = "recent-detail";
      detail.textContent = entry.detail || "Event recorded.";
      row.append(time, chip, event, detail);
      recent.appendChild(row);
    });
  }

  function startLogPolling() {
    if (state.logTimer) window.clearInterval(state.logTimer);
    state.logTimer = window.setInterval(() => {
      if (state.authenticated && !state.logPaused && state.page === "activity") loadLogs();
    }, 8000);
  }

  function askAdminPassword() {
    return new Promise((resolve) => {
      const dialog = byId("adminPassDialog");
      const form = byId("adminPassForm");
      const input = byId("adminPassInput");
      const reveal = byId("revealAdminPass");
      const cancelBtn = byId("adminPassCancel");
      if (!dialog || !form || !input) return resolve(null);
      input.value = "";
      input.classList.remove("revealed");
      if (reveal) reveal.textContent = "Show";
      let settled = false;
      const cleanup = (val) => {
        if (settled) return;
        settled = true;
        input.value = "";
        input.classList.remove("revealed");
        if (reveal) reveal.textContent = "Show";
        form.removeEventListener("submit", onSubmit);
        cancelBtn.removeEventListener("click", onCancel);
        dialog.removeEventListener("cancel", onCancel);
        if (dialog.open) dialog.close();
        resolve(val);
      };
      const onSubmit = (e) => {
        e.preventDefault();
        const val = input.value;
        cleanup(val);
      };
      const onCancel = () => cleanup(null);
      form.addEventListener("submit", onSubmit);
      cancelBtn.addEventListener("click", onCancel);
      dialog.addEventListener("cancel", onCancel);
      dialog.showModal();
      input.focus();
    });
  }

  async function adminToggle(forceEnable) {
    const button = byId("adminToggleButton");
    if (!state.status) await loadStatus();
    const current = state.status && state.status.adminModeEnabled;
    const enable = forceEnable === true ? true : !current;
    let password;
    if (enable && state.status && state.status.adminPasswordRequired) {
      password = await askAdminPassword();
      if (password === null) return false;
    } else {
      const message = enable
        ? "Admin mode raises the impact of system tools for this MCPilot process. Continue only if you need it for a specific operation."
        : "Disable elevated mode for this MCPilot process?";
      const ok = await askConfirmation(enable ? "Enable admin mode?" : "Disable admin mode?", message, enable ? "Enable" : "Disable", enable);
      if (!ok) return false;
    }
    if (button) button.disabled = true;
    try {
      const args = password !== undefined ? { enable, password } : { enable };
      const result = await api("/api/call", { method: "POST", body: { tool: "toggle_admin_mode", args } });
      if (result.ok === false || result.isError) throw new Error(result.error || result.content || "The operation failed.");
      toast(enable ? "Admin mode enabled." : "Admin mode disabled.");
      await loadStatus();
      return true;
    } catch (error) {
      toast(error.message, "error");
      return false;
    }
    finally { if (button) button.disabled = false; }
  }

  async function restartServer() {
    const ok = await askConfirmation("Restart MCPilot?", "The watchdog will start a restart cycle. Active MCP clients may briefly reconnect.", "Restart service", true);
    if (!ok) return;
    try {
      await api("/api/admin/restart", { method: "POST", body: {} });
      toast("Restart request sent to the local watchdog.");
      window.setTimeout(loadStatus, 2500);
      window.setTimeout(loadStatus, 5500);
    } catch (error) { toast(error.message, "error"); }
  }

  async function stopServices() {
    const ok = await askConfirmation(
      "Stop MCPilot services?",
      "This stops MCPilot, its watchdog, and the tunnel process managed by that watchdog. The control room and connected MCP clients will disconnect. Start again with StartMCPilot.vbs in the parent Utils~ folder.",
      "Stop services",
      true
    );
    if (!ok) return;
    try {
      await api("/api/admin/stop", { method: "POST", body: {} });
      toast("Stopping MCPilot, watchdog, and managed tunnel…");
    } catch (error) { toast(error.message, "error"); }
  }

  function infoText(kind) {
    const endpoint = window.location.origin + "/mcp";
    if (kind === "setup") {
      return [
        "MCPilot connection notes",
        "Local control room: " + window.location.origin + "/app",
        "MCP endpoint: " + endpoint,
        "This MCP server uses Streamable HTTP at /mcp. On the same PC, MCPilot can also be launched in stdio mode using the local mcpilot.cjs file.",
        "For a remote/public endpoint, connect with an MCP client that supports OAuth 2.1 discovery and browser sign-in. Do not paste or store the MCPilot server key in prompts, browser storage, or shared config.",
        "PC2 is configured separately in the PC2 area; remote calls and file transfers require PC2 to be online.",
        "Start MCPilot and its watchdog: run StartMCPilot.vbs from the parent Utils~ folder. Stop from this local control room, or run kill-mcpilot.vbs from that folder. The public remote control room cannot stop services."
      ].join("\n");
    }
    if (kind === "prompt") {
      return [
        "Use the connected MCPilot server when a task benefits from local files, system information, or its registered tools.",
        "Before changing or deleting data, inspect the relevant paths and explain the intended change. Ask before destructive or elevated operations.",
        "If Admin Mode is needed (toggle_admin_mode with enable:true), always ask the user for the admin password first and pass it in arguments.password — never guess it.",
        "Use the tool's declared input schema, report the actual result, and do not claim an action succeeded unless MCPilot returned success.",
        "Never request, print, or expose MCPilot or PC2 server keys. For remote work, use the MCP client's normal OAuth sign-in.",
        "Use PC2 tools or file transfer only when PC2 reports online; verify the destination and checksum result."
      ].join("\n");
    }
    const tools = state.tools.map(tool => ({
      name: tool.name,
      description: tool.description || "",
      inputSchema: tool.inputSchema || { type: "object", properties: {} },
      impact: riskClass(tool)
    }));
    return JSON.stringify({ server: "MCPilot", endpoint, transport: "MCP Streamable HTTP", tools }, null, 2);
  }

  async function copyTextValue(text) {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const temporary = document.createElement("textarea");
    temporary.value = text;
    temporary.setAttribute("readonly", "");
    temporary.style.position = "fixed";
    temporary.style.opacity = "0";
    document.body.appendChild(temporary);
    temporary.select();
    const copied = document.execCommand("copy");
    temporary.remove();
    if (!copied) throw new Error("Clipboard is unavailable in this browser.");
  }

  async function copyInfo(kind) {
    const text = infoText(kind);
    try {
      await copyTextValue(text);
      const size = kind === "catalog" ? "Live tool catalog copied." : "AI reference copied.";
      byId("infoPreview").textContent = text.length > 1100 ? text.slice(0, 1100) + "\n… preview shortened; clipboard has the full text." : text;
      toast(size);
    } catch (error) { toast(error.message || "Clipboard is unavailable in this browser.", "error"); }
  }

  async function loadSettings() {
    try {
      const data = await api("/api/settings");
      byId("settingsPort").textContent = String(data.port || "—");
      byId("settingsKeySource").textContent = data.tokenSource || "Protected local key file";
      byId("settingsSession").textContent = (data.sessionLifetimeHours || "—") + " hours";
      byId("settingsOrigins").value = (data.allowedOrigins || []).join("\n");
      byId("settingsOriginsOverride").hidden = !data.allowedOriginsEnvironmentOverride;
      byId("settingsMaxUpload").value = (Number(data.maxUploadBytes || 0) / (1024 ** 3)).toFixed(1).replace(/\.0$/, "");
      byId("settingsMaxUpload").disabled = !!data.maxUploadEnvironmentOverride;
      byId("settingsUploadOverride").hidden = !data.maxUploadEnvironmentOverride;
      byId("settingsLogMax").value = Math.max(1, Math.round(Number(data.logMaxBytes || 0) / (1024 ** 2)));
      byId("settingsRequestLogging").checked = data.requestLogging !== false;
      byId("settingsLogPath").textContent = data.logFile || "logs/mcpilot.log";
      byId("settingsSaveState").textContent = "LOADED";
      byId("settingsMessage").textContent = data.maxUploadEnvironmentOverride || data.allowedOriginsEnvironmentOverride
        ? "Values marked as environment overrides are read-only here."
        : "Settings are stored locally and take effect immediately.";
    } catch (error) {
      byId("settingsSaveState").textContent = "UNAVAILABLE";
      byId("settingsMessage").textContent = error.message;
      toast(error.message, "error");
    }
  }

  async function saveSettings(event) {
    event.preventDefault();
    const origins = byId("settingsOrigins").value.split(/[\r\n,]+/).map(value => value.trim()).filter(Boolean);
    const maxUpload = Number(byId("settingsMaxUpload").value);
    const logMax = Number(byId("settingsLogMax").value);
    const uploadOverridden = byId("settingsMaxUpload").disabled;
    if ((!uploadOverridden && (maxUpload < 1 || maxUpload > 20)) || logMax < 1 || logMax > 50) {
      toast("Choose an upload limit from 1–20 GiB and a log limit from 1–50 MiB.", "error");
      return;
    }
    const button = byId("saveSettingsButton");
    button.disabled = true;
    byId("settingsSaveState").textContent = "SAVING";
    byId("settingsMessage").textContent = "Checking and saving settings…";
    try {
      const changes = {
        allowedOrigins: origins,
        logMaxBytes: Math.round(logMax * (1024 ** 2)),
        requestLogging: byId("settingsRequestLogging").checked
      };
      if (!uploadOverridden) changes.maxUploadBytes = Math.round(maxUpload * (1024 ** 3));
      await api("/api/settings", {
        method: "POST",
        body: changes
      });
      await loadSettings();
      byId("settingsMessage").textContent = "Saved. New settings are active now.";
      toast("Settings saved.");
    } catch (error) {
      byId("settingsSaveState").textContent = "NOT SAVED";
      byId("settingsMessage").textContent = error.message;
      toast(error.message, "error");
    } finally {
      button.disabled = false;
    }
  }

  async function loadOAuthClients() {
    const container = byId("oauthClientsList");
    container.textContent = "";
    try {
      const data = await api("/api/oauth/clients");
      const clients = Array.isArray(data.clients) ? data.clients : [];
      if (!clients.length) {
        const empty = document.createElement("div");
        empty.className = "oauth-client-empty";
        empty.textContent = "No OAuth clients are registered.";
        container.appendChild(empty);
        return;
      }
      clients.forEach(client => {
        const card = document.createElement("article");
        card.className = "oauth-client-row";
        const details = document.createElement("div");
        details.className = "oauth-client-row-details";
        const name = document.createElement("strong");
        name.textContent = client.name || "Unnamed client";
        const id = document.createElement("code");
        id.textContent = client.clientId;
        const redirect = document.createElement("span");
        redirect.textContent = (client.redirectUris || []).join(" · ") || "No redirect listed";
        const created = document.createElement("small");
        created.textContent = "Registered " + new Date(client.createdAt).toLocaleString();
        details.append(name, id, redirect, created);
        const revoke = document.createElement("button");
        revoke.className = "danger-button oauth-revoke";
        revoke.type = "button";
        revoke.textContent = "Revoke";
        revoke.addEventListener("click", async () => {
          const approved = await askConfirmation("Revoke this client?", "This immediately blocks this client and invalidates its access and refresh tokens.", "Revoke client", true);
          if (!approved) return;
          revoke.disabled = true;
          try {
            await api("/api/oauth/clients/" + encodeURIComponent(client.clientId), { method: "DELETE" });
            toast("OAuth client revoked.");
            await loadOAuthClients();
            loadLogs();
          } catch (error) {
            revoke.disabled = false;
            toast(error.message, "error");
          }
        });
        card.append(details, revoke);
        container.appendChild(card);
      });
    } catch (error) {
      const empty = document.createElement("div");
      empty.className = "oauth-client-empty error-text";
      empty.textContent = error.message;
      container.appendChild(empty);
    }
  }

  async function digestBlob(blob) {
    if (!window.crypto || !window.crypto.subtle) return "";
    const digest = await window.crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
    return Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, "0")).join("");
  }

  function sendUploadChunk(blob, target, transferId, offset, totalSize, mode, finalChunk, overwrite) {
    return new Promise(async (resolve, reject) => {
      const chunkSha = await digestBlob(blob).catch(() => "");
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/upload?mode=" + encodeURIComponent(mode) + "&offset=" + offset);
      xhr.withCredentials = true;
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.setRequestHeader("X-Target-Path", target);
      xhr.setRequestHeader("X-Transfer-Id", transferId);
      xhr.setRequestHeader("X-Transfer-Final", finalChunk ? "true" : "false");
      xhr.setRequestHeader("X-Confirm-Overwrite", overwrite ? "true" : "false");
      if (chunkSha) xhr.setRequestHeader("X-Chunk-SHA256", chunkSha);
      xhr.upload.onprogress = event => {
        const loaded = event.lengthComputable ? event.loaded : 0;
        const percent = Math.min(99, Math.floor(((offset + loaded) / totalSize) * 100));
        byId("uploadPercent").textContent = percent + "%";
        byId("uploadBar").style.width = percent + "%";
      };
      xhr.onload = () => {
        let result = {};
        try { result = JSON.parse(xhr.responseText || "{}"); } catch {}
        if (xhr.status < 200 || xhr.status >= 300 || result.ok === false) {
          reject(new Error(result.error || ("Upload request failed (" + xhr.status + ").")));
          return;
        }
        resolve(result);
      };
      xhr.onerror = () => reject(new Error("The upload connection was interrupted."));
      xhr.send(blob);
    });
  }

  async function uploadFile(event) {
    event.preventDefault();
    const file = byId("uploadFile").files[0];
    const target = byId("uploadPath").value.trim();
    if (!file || !target) return;
    let overwrite = false;
    try {
      const info = await api("/api/file-info?path=" + encodeURIComponent(target));
      if (info.isDirectory) { toast("Choose a file path, not a directory.", "error"); return; }
      overwrite = info.exists === true;
    } catch (error) {
      if (!/not found/i.test(error.message)) { toast(error.message, "error"); return; }
    }
    const message = "File: " + file.name + " (" + formatBytes(file.size) + ")\nDestination: " + target + (overwrite ? "\n\nA file already exists at this path and may be overwritten." : "\n\nThe server will create the destination file.");
    if (!await askConfirmation(overwrite ? "Overwrite destination file?" : "Start file upload?", message, "Upload file", overwrite)) return;
    const progress = byId("uploadProgress");
    progress.hidden = false;
    byId("uploadStatus").textContent = "Preparing " + file.name;
    byId("uploadPercent").textContent = "0%";
    byId("uploadBar").style.width = "0%";
    byId("uploadResult").textContent = "";
    const transferId = window.crypto && crypto.randomUUID ? crypto.randomUUID() : (Date.now().toString(36) + Math.random().toString(36).slice(2));
    const chunkSize = 32 * 1024 * 1024;
    let offset = 0;
    let finalResult = null;
    try {
      while (offset < file.size || (file.size === 0 && offset === 0)) {
        const end = Math.min(offset + chunkSize, file.size);
        const chunk = file.slice(offset, end);
        const finalChunk = end >= file.size;
        byId("uploadStatus").textContent = "Uploading " + file.name + " · " + formatBytes(offset) + " of " + formatBytes(file.size);
        finalResult = await sendUploadChunk(chunk, target, transferId, offset, Math.max(file.size, 1), offset === 0 ? "write" : "append", finalChunk, overwrite);
        offset = end;
        if (file.size === 0) break;
      }
      byId("uploadStatus").textContent = "Upload complete";
      byId("uploadPercent").textContent = "100%";
      byId("uploadBar").style.width = "100%";
      byId("uploadResult").textContent = formatBytes(finalResult.bytesUploaded || file.size) + " sent · SHA-256 " + (finalResult.sha256 || "verified by server");
      toast("File upload completed.");
      loadLogs();
    } catch (error) {
      byId("uploadStatus").textContent = "Upload failed";
      byId("uploadResult").textContent = error.message;
      toast(error.message, "error");
    }
  }

  async function downloadFile(event) {
    event.preventDefault();
    const target = byId("downloadPath").value.trim();
    if (!target) return;
    if (!await askConfirmation("Download this host file?", "MCPilot will read this path and send its contents to your browser:\n\n" + target, "Download file", true)) return;
    const result = byId("downloadResult");
    result.hidden = false;
    result.textContent = "Preparing authenticated download…";
    try {
      const response = await fetch("/api/download?path=" + encodeURIComponent(target), { credentials: "same-origin" });
      if (!response.ok) {
        let message = "Download failed (" + response.status + ").";
        try { message = (await response.json()).error || message; } catch {}
        throw new Error(message);
      }
      const blob = await response.blob();
      const link = document.createElement("a");
      const url = URL.createObjectURL(blob);
      link.href = url;
      link.download = target.split(/[\\/]/).pop() || "mcpilot-download";
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 15000);
      result.textContent = "Download ready · " + formatBytes(blob.size) + " · " + link.download;
      toast("Download started.");
    } catch (error) {
      result.textContent = error.message;
      toast(error.message, "error");
    }
  }

  function formatBytes(value) {
    const size = Number(value) || 0;
    if (size >= 1024 * 1024 * 1024) return (size / 1024 / 1024 / 1024).toFixed(2) + " GB";
    if (size >= 1024 * 1024) return (size / 1024 / 1024).toFixed(2) + " MB";
    if (size >= 1024) return (size / 1024).toFixed(1) + " KB";
    return size + " B";
  }

  async function probeConnections() {
    await loadStatus();
    toast("Connection checks refreshed.");
  }

  function updateClock() {
    const now = new Date();
    byId("localClock").textContent = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    byId("todayLabel").textContent = now.toLocaleDateString([], { month: "short", day: "2-digit" }).toUpperCase();
  }

  async function bootApp() {
    stopTimers();
    updateClock();
    state.clockTimer = window.setInterval(updateClock, 30000);
    state.uptimeTimer = window.setInterval(tickLiveUptime, 1000);
    await Promise.allSettled([loadStatus(), loadTools(), loadLogs()]);
    state.statusTimer = window.setInterval(() => {
      if (state.authenticated) loadStatus();
    }, 20000);
    startLogPolling();
    setPage(state.page);
  }

  function bindEvents() {
    byId("loginForm").addEventListener("submit", login);
    byId("revealToken").addEventListener("click", () => {
      const input = byId("loginToken");
      const show = !input.classList.contains("revealed");
      input.classList.toggle("revealed", show);
      byId("revealToken").textContent = show ? "Hide" : "Show";
    });
    if (byId("revealAdminPass")) {
      byId("revealAdminPass").addEventListener("click", () => {
        const input = byId("adminPassInput");
        const show = !input.classList.contains("revealed");
        input.classList.toggle("revealed", show);
        byId("revealAdminPass").textContent = show ? "Hide" : "Show";
      });
    }
    byId("logoutButton").addEventListener("click", logout);
    byId("refreshButton").addEventListener("click", () => { loadStatus(); if (state.page === "activity") loadLogs(); });
    byId("restartButton").addEventListener("click", restartServer);
    byId("stopServicesButton").addEventListener("click", stopServices);
    byId("infoButton").addEventListener("click", () => {
      byId("infoCatalogCount").textContent = state.tools.length + " live tools · schemas and impact levels";
      byId("infoDialog").showModal();
    });
    byId("closeInfo").addEventListener("click", () => byId("infoDialog").close());
    document.querySelectorAll("[data-copy-info]").forEach(button => button.addEventListener("click", () => copyInfo(button.dataset.copyInfo)));
    byId("probeButton").addEventListener("click", probeConnections);
    byId("adminToggleButton").addEventListener("click", () => adminToggle());
    byId("preferencesButton").addEventListener("click", () => {
      byId("preferencesDialog").showModal();
      loadSettings();
      loadOAuthClients();
      loadStatus();
    });
    byId("closePreferences").addEventListener("click", () => byId("preferencesDialog").close());
    byId("peerConfigForm").addEventListener("submit", async event => {
      event.preventDefault();
      const url = byId("peerUrl").value.trim();
      const token = byId("peerToken").value;
      if (!state.peer?.configured && !token) { toast("Enter PC2’s key to save the first connection.", "error"); return; }
      byId("peerToken").value = "";
      byId("peerConfigMessage").textContent = "Saving protected PC2 profile…";
      try {
        await api("/api/peer", { method: "PUT", body: { url, token } });
        byId("peerConfigMessage").textContent = "Saved on this PC. Checking connection…";
        await loadPeerProfile();
        toast("PC2 connection saved.");
      } catch (error) {
        byId("peerConfigMessage").textContent = error.message;
        toast(error.message, "error");
      }
    });
    byId("peerRemoveButton").addEventListener("click", async () => {
      if (!await askConfirmation("Remove PC2?", "This removes the locally saved PC2 address and key. It does not change PC2 itself.", "Remove PC2", true)) return;
      try {
        await api("/api/peer", { method: "DELETE" });
        state.peer = null;
        state.peerTools = [];
        byId("peerConfigMessage").textContent = "PC2 profile removed.";
        await loadPeerProfile();
        toast("PC2 profile removed.");
      } catch (error) { toast(error.message, "error"); }
    });
    byId("peerProbeButton").addEventListener("click", async () => {
      const status = await loadPeerStatus(true);
      if (status && status.online) toast("PC2 is online · " + status.latencyMs + " ms");
      else toast((status && status.error) || "PC2 is offline.", "error");
    });
    byId("peerLoadTools").addEventListener("click", loadPeerTools);
    byId("peerToolSearch").addEventListener("input", renderPeerTools);
    byId("peerToolSelect").addEventListener("change", updatePeerToolDetails);
    byId("peerToolForm").addEventListener("submit", event => event.preventDefault());
    byId("peerJsonToggle").addEventListener("click", () => {
      if (!state.peerJsonMode) {
        try { byId("peerArgs").value = JSON.stringify(collectPeerArguments(), null, 2); }
        catch (error) { toast(error.message, "error"); return; }
        state.peerJsonMode = true;
      } else {
        let values;
        try { values = JSON.parse(byId("peerArgs").value || "{}"); }
        catch { toast("Advanced JSON is invalid; keeping it open.", "error"); return; }
        if (!values || Array.isArray(values) || typeof values !== "object") { toast("Inputs must be a JSON object.", "error"); return; }
        const selected = state.peerTools.find(item => item.name === byId("peerToolSelect").value);
        buildPeerToolForm(selected);
        Object.entries(values).forEach(([name, value]) => {
          const input = byId("peer-arg-" + name);
          if (!input) return;
          if (input.type === "checkbox") input.checked = Boolean(value);
          else input.value = value != null && typeof value === "object" ? JSON.stringify(value, null, 2) : String(value);
        });
        state.peerJsonMode = false;
      }
      byId("peerArgs").hidden = !state.peerJsonMode;
      byId("peerToolForm").hidden = state.peerJsonMode;
      byId("peerJsonToggle").textContent = state.peerJsonMode ? "Use simple fields" : "Advanced JSON";
    });
    byId("peerCallButton").addEventListener("click", runPeerTool);
    byId("peerTransferDirection").addEventListener("change", updatePeerTransferLabels);
    byId("peerTransferForm").addEventListener("submit", transferPeerFile);
    byId("toolForm").addEventListener("submit", event => { event.preventDefault(); runSelectedTool(); });
    byId("runToolButton").addEventListener("click", () => runSelectedTool());
    byId("toggleJsonButton").addEventListener("click", () => {
      state.jsonMode = !state.jsonMode;
      if (state.jsonMode) {
        try { byId("toolJson").value = JSON.stringify(collectArguments(), null, 2); } catch { byId("toolJson").value = "{}"; }
      } else {
        try {
          const data = JSON.parse(byId("toolJson").value || "{}");
          buildForm(state.selectedTool);
          Object.entries(data).forEach(([key, value]) => {
            const input = byId("arg-" + key);
            if (!input) return;
            if (input.type === "checkbox") input.checked = Boolean(value);
            else input.value = value != null && typeof value === "object" ? JSON.stringify(value, null, 2) : String(value);
          });
        } catch (error) { toast("Advanced JSON is invalid; keeping the editor open.", "error"); state.jsonMode = true; return; }
      }
      byId("toolJson").hidden = !state.jsonMode;
      byId("toolForm").hidden = state.jsonMode;
      byId("toggleJsonButton").textContent = state.jsonMode ? "Use form" : "Advanced JSON";
    });
    byId("copyResult").addEventListener("click", async () => {
      try { await copyTextValue(state.lastResultText); toast("Result copied."); }
      catch { toast("Clipboard access is unavailable in this browser.", "error"); }
    });
    byId("toolSearch").addEventListener("input", renderToolList);
    byId("toolCategory").addEventListener("change", renderToolList);
    byId("logSearch").addEventListener("input", renderLogs);
    byId("logSeverity").addEventListener("change", renderLogs);
    byId("logLines").addEventListener("change", loadLogs);
    byId("pauseLogs").addEventListener("click", () => {
      state.logPaused = !state.logPaused;
      byId("pauseLogs").innerHTML = state.logPaused ? "<span>▶</span> Resume updates" : "<span>Ⅱ</span> Pause updates";
      byId("logPollingState").textContent = state.logPaused ? "PAUSED" : "LIVE · 8 SEC";
      if (!state.logPaused) loadLogs();
    });
    byId("exportLogs").addEventListener("click", () => {
      const text = state.logs.join("\n");
      const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
      const link = document.createElement("a");
      const url = URL.createObjectURL(blob);
      link.href = url;
      link.download = "mcpilot-activity-" + new Date().toISOString().slice(0, 10) + ".txt";
      link.click();
      URL.revokeObjectURL(url);
    });
    byId("uploadForm").addEventListener("submit", uploadFile);
    byId("downloadForm").addEventListener("submit", downloadFile);
    byId("settingsForm").addEventListener("submit", saveSettings);
    byId("refreshOAuthClients").addEventListener("click", loadOAuthClients);
    document.querySelectorAll("[data-page]").forEach((button) => button.addEventListener("click", () => setPage(button.dataset.page)));
    document.querySelectorAll("[data-navigate]").forEach((button) => button.addEventListener("click", () => setPage(button.dataset.navigate)));
    document.addEventListener("keydown", (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPage("tools");
        byId("toolSearch").focus();
      }
      if (event.key === "Escape" && byId("confirmDialog").open) byId("confirmDialog").close("cancel");
    });
  }

  async function initialize() {
    bindEvents();
    updateClock();
    let existingSession = false;
    try {
      const session = await api("/api/session");
      existingSession = !!session.authenticated;
    } catch {}
    if (existingSession) {
      setAuthenticated(true);
      return;
    }
    if (isLocalDashboard()) {
      try {
        const localSession = await api("/api/session", { method: "POST", body: { local: true } });
        setAuthenticated(!!localSession.authenticated);
        return;
      } catch {}
    }
    setAuthenticated(false);
  }

  initialize();
})();
