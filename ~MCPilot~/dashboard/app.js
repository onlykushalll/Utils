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
    opsLogSource: "incidents",
    opsSessions: [],
    jsonMode: false,
    lastResultText: "",
    toolsTab: "library",
    peerTab: "tools",
    shortcuts: [],
    peerShortcuts: [],
    scSource: "local",
    peerScSource: "local",
    scFilter: "all",
    peerScFilter: "all",
    scToolJsonMode: false,
    autoSource: "local",
    peerAutoSource: "local",
    editingShortcutId: null,
    editingAutoId: null,
    statusTimer: null,
    opsTimer: null,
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
    pc2: "PC2",
    ops: "Operations"
  };

  function escapeText(value) {
    return String(value == null ? "" : value);
  }

  const MULTILINE_FIELD_RE = /^(command|code|content|script|old_string|new_string|target|replacement|body|text)$/;
  function isMultilineSchemaField(name, field) {
    return !!(field && (field.type === "object" || field.type === "array" || field.multiline === true)) || MULTILINE_FIELD_RE.test(String(name || ""));
  }
  const PATH_FIELD_RE = /^(path|file_path|local_path|remote_path|directory|dir|cwd|source|destination|target_path|output_path)$/i;
  function isPathSchemaField(name, field) {
    if (!field || ["boolean", "integer", "number", "array", "object"].includes(field.type) || Array.isArray(field.enum) || isMultilineSchemaField(name, field)) return false;
    return PATH_FIELD_RE.test(String(name || ""));
  }
  function detectPathSep(p, fallback) {
    if (String(p || "").includes("\\") || /^[a-z]:/i.test(String(p || ""))) return "\\";
    if (String(p || "").includes("/")) return "/";
    return fallback || "\\";
  }
  function joinHostDirAndName(dirPath, fileName) {
    const cleanDir = String(dirPath || "").trim().replace(/[\\/]+$/, "");
    if (!cleanDir || !fileName) return cleanDir;
    const sep = detectPathSep(dirPath, "\\");
    return cleanDir + sep + String(fileName).split(/[\\/]/).pop();
  }
  function fileBaseFromPath(p) {
    const parts = String(p || "").trim().replace(/[\\/]+$/, "").split(/[\\/]/);
    return parts.pop() || "";
  }
  const cachedHostRoots = { local: null, peer: null };
  async function fetchHostRoots(side) {
    const key = side === "peer" ? "peer" : "local";
    if (cachedHostRoots[key] && Date.now() - cachedHostRoots[key].at < 30000) return cachedHostRoots[key].data;
    const data = await api(key === "peer" ? "/api/peer/roots" : "/api/fs/roots");
    cachedHostRoots[key] = { at: Date.now(), data };
    return data;
  }
  function attachBrowseWrapper(input, opts = {}) {
    if (!input || input.parentElement?.classList.contains("path-input-row")) return;
    const resolveSide = () => (typeof opts.getSide === "function" ? opts.getSide() : (opts.side || "local"));
    const row = document.createElement("div");
    row.className = "path-input-row";
    input.parentNode.insertBefore(row, input);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "browse-inline-btn";
    const refreshBtnLabel = () => { btn.textContent = resolveSide() === "peer" ? "Browse PC2…" : "Browse…"; };
    refreshBtnLabel();
    btn._refreshBrowseSide = refreshBtnLabel;
    btn.addEventListener("click", () => {
      openFsPicker({
        side: resolveSide(),
        mode: opts.mode || "any",
        initialPath: input.value.trim(),
        pairedFileName: typeof opts.getPairedFileName === "function" ? opts.getPairedFileName() : "",
        onPick: (pickedPath) => {
          input.value = pickedPath;
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }
      });
    });
    row.append(input, btn);
  }

  function renderSchemaFields(container, tool, opts = {}) {
    if (!container) return;
    container.textContent = "";
    const pickerSide = opts.pickerSide || "local";
    const getPickerSide = typeof opts.getPickerSide === "function" ? opts.getPickerSide : () => pickerSide;
    if (!opts.hideGuidance && tool && tool.name === "transfer_file_tunnel") {
      const tip = document.createElement("div");
      tip.className = "tool-guidance-note";
      tip.textContent = pickerSide === "peer"
        ? "Tip: Leave remote_url & remote_token blank to use your paired PC2 automatically, and @desktop / @downloads work on both PCs — or use 'Send or receive a file' below for visual Browse."
        : "Tip: remote_url & remote_token default to your connected PC2 automatically, and @desktop / @downloads work cleanly — or open PC2 → 'Send or receive a file' for visual Browse.";
      container.appendChild(tip);
    }
    const schema = (tool && tool.inputSchema) || {};
    const properties = schema.properties || {};
    const required = new Set(schema.required || []);
    const entries = Object.entries(properties);
    if (!entries.length) {
      const note = document.createElement(opts.emptyTag || "div");
      note.className = opts.emptyClass || "empty-state inline-empty";
      note.textContent = opts.emptyText || "This tool takes no inputs.";
      container.appendChild(note);
      return;
    }
    const values = opts.values && typeof opts.values === "object" ? opts.values : {};
    const idPrefix = opts.idPrefix || "";
    const fieldClass = opts.fieldClass || "schema-field";
    const notifyChange = typeof opts.onChange === "function" ? opts.onChange : null;

    entries.forEach(([name, field]) => {
      const wrapper = document.createElement("div");
      const isComplex = field.type === "object" || field.type === "array";
      const isMultiline = isMultilineSchemaField(name, field);
      wrapper.className = fieldClass + (isMultiline ? " full-width" : "");

      const label = document.createElement("label");
      if (idPrefix) label.htmlFor = idPrefix + name;
      label.textContent = opts.labelUpper === false ? name : name.toUpperCase();
      if (required.has(name)) {
        const star = document.createElement("span");
        star.textContent = " *";
        label.appendChild(star);
      }
      wrapper.appendChild(label);

      if (field.description) {
        const hint = document.createElement("small");
        if (fieldClass === "schema-field") hint.className = "field-hint";
        hint.textContent = field.description;
        wrapper.appendChild(hint);
      }

      const hasVal = Object.prototype.hasOwnProperty.call(values, name) && values[name] !== undefined;
      const initialVal = hasVal ? values[name] : field.default;
      let input;

      if (field.type === "boolean") {
        const row = document.createElement("label");
        row.className = "checkbox-row";
        input = document.createElement("input");
        input.type = "checkbox";
        input.checked = Boolean(initialVal);
        const text = document.createElement("span");
        text.textContent = opts.checkboxDynamicLabel === false ? "Enable" : (input.checked ? "Enabled" : "Enable");
        if (opts.checkboxDynamicLabel !== false) {
          input.addEventListener("change", () => { text.textContent = input.checked ? "Enabled" : "Disabled"; });
        }
        row.append(input, text);
        wrapper.appendChild(row);
      } else if (Array.isArray(field.enum)) {
        input = document.createElement("select");
        field.enum.forEach((value) => {
          const option = document.createElement("option");
          option.value = String(value);
          option.textContent = String(value);
          input.appendChild(option);
        });
        if (initialVal != null) input.value = String(initialVal);
        wrapper.appendChild(input);
      } else {
        input = document.createElement(isMultiline ? "textarea" : "input");
        const isPw = field.format === "password" || name === "password" || name === "admin_password";
        if (!isMultiline) {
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
          if (input.type === "number") input.step = field.type === "integer" ? "1" : "any";
          if (field.minimum != null) input.min = String(field.minimum);
          if (field.maximum != null) input.max = String(field.maximum);
        } else {
          input.rows = opts.multilineRows || (isComplex ? 4 : 5);
          input.spellcheck = false;
          input.placeholder = isComplex ? (field.type === "array" ? "[]" : "{}") : (field.description || "");
          bindCodeEditorKeys(input);
        }
        if (required.has(name)) input.required = true;
        if (initialVal != null) input.value = isComplex && typeof initialVal !== "string" ? JSON.stringify(initialVal, null, 2) : String(initialVal);
        wrapper.appendChild(input);
      }

      if (idPrefix) input.id = idPrefix + name;
      input.name = name;
      input.dataset.fieldName = name;
      input.dataset.schemaType = field.type || "string";
      input.dataset.required = required.has(name) ? "true" : "false";
      if (opts.disabled) input.disabled = true;
      if (notifyChange) {
        input.addEventListener("input", notifyChange);
        input.addEventListener("change", notifyChange);
      }

      if (isPathSchemaField(name, field) && input.tagName === "INPUT" && input.type === "text") {
        const mode = /dir|cwd/i.test(name) ? "dir" : "any";
        attachBrowseWrapper(input, {
          mode,
          getSide: () => {
            const base = getPickerSide();
            if (tool && tool.name === "transfer_file_tunnel" && name === "remote_path") {
              return base === "peer" ? "local" : "peer";
            }
            return base;
          }
        });
      }
      container.appendChild(wrapper);
    });
  }

  function collectSchemaFields(tool, opts = {}) {
    if (opts.jsonMode && opts.jsonEl) {
      let args;
      try { args = JSON.parse(opts.jsonEl.value || "{}"); }
      catch { throw new Error(opts.jsonErrorText || "Invalid JSON arguments."); }
      if (!args || Array.isArray(args) || typeof args !== "object") throw new Error("Arguments must be a JSON object.");
      return args;
    }
    const args = {};
    const schema = (tool && tool.inputSchema) || {};
    const properties = schema.properties || {};
    const required = new Set(schema.required || []);
    const container = opts.container || null;
    const idPrefix = opts.idPrefix || "";
    const skipUnsetDefaults = Boolean(opts.omitUnmodifiedEmpty);

    Object.entries(properties).forEach(([name, field]) => {
      const input = container
        ? Array.from(container.querySelectorAll("[data-field-name]")).find(el => el.dataset.fieldName === name)
        : (idPrefix ? byId(idPrefix + name) : null);
      if (!input) return;
      if (field.type === "boolean") {
        if (skipUnsetDefaults && field.default !== undefined && input.checked === Boolean(field.default)) return;
        args[name] = input.checked;
        return;
      }
      const rawValue = input.value;
      const value = input.tagName === "TEXTAREA" && field.type !== "object" && field.type !== "array" ? rawValue : rawValue.trim();
      if (!rawValue.trim()) {
        if (required.has(name) || input.dataset.required === "true") throw new Error(name + " is required.");
        return;
      }
      if (field.type === "integer" || field.type === "number") {
        const number = Number(value);
        if (!Number.isFinite(number) || (field.type === "integer" && !Number.isInteger(number))) {
          throw new Error(name + " must be a valid " + field.type + ".");
        }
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

  function bindCodeEditorKeys(textarea, onSubmitRun) {
    if (!textarea || textarea.dataset.editorBound === "1") return;
    textarea.dataset.editorBound = "1";
    textarea.addEventListener("keydown", (event) => {
      if (event.key === "Tab" && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        const start = textarea.selectionStart || 0;
        const end = textarea.selectionEnd || 0;
        const val = textarea.value;
        textarea.value = val.slice(0, start) + "  " + val.slice(end);
        textarea.selectionStart = textarea.selectionEnd = start + 2;
      } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && typeof onSubmitRun === "function") {
        event.preventDefault();
        onSubmitRun();
      }
    });
  }

  function addExecPane(parent, title, text, isErr) {
    const pane = document.createElement("div");
    pane.className = "exec-pane " + (isErr ? "err" : "out");
    const head = document.createElement("div");
    head.className = "exec-pane-head";
    const label = document.createElement("span");
    label.textContent = title;
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "text-button";
    copyBtn.textContent = "Copy";
    copyBtn.addEventListener("click", async () => {
      try { await copyTextValue(text); toast(title + " copied."); }
      catch { toast("Clipboard is unavailable.", "error"); }
    });
    head.append(label, copyBtn);
    const pre = document.createElement("pre");
    pre.textContent = text;
    pane.append(head, pre);
    parent.appendChild(pane);
  }

  function renderExecutionOutput({ structuredEl, rawEl, text, isError }) {
    const content = String(text == null ? "" : text);
    if (structuredEl) structuredEl.textContent = "";
    let parsed = null;
    let batchParsed = null;
    try {
      const candidate = JSON.parse(content);
      if (candidate && typeof candidate === "object" && "stdout" in candidate && "stderr" in candidate &&
          ("exitCode" in candidate || "runtime" in candidate || "spawnError" in candidate)) {
        parsed = candidate;
      } else if (candidate && typeof candidate === "object" && candidate.batchSummary && Array.isArray(candidate.results)) {
        batchParsed = candidate;
      }
    } catch {}

    if (batchParsed && structuredEl) {
      const sum = batchParsed.batchSummary;
      const failedCount = Number(sum.failed || 0);
      const hasFail = failedCount > 0 || isError;
      const banner = document.createElement("div");
      banner.className = "exec-banner" + (hasFail ? " err" : "");
      const badge = document.createElement("span");
      badge.className = "exec-badge";
      badge.textContent = hasFail
        ? `${failedCount} FAILED · ${sum.succeeded || 0}/${sum.totalRequested || batchParsed.results.length} OK`
        : `${sum.succeeded || batchParsed.results.length}/${sum.totalRequested || batchParsed.results.length} STEPS OK`;
      const msg = document.createElement("span");
      msg.className = "exec-banner-msg";
      msg.textContent = sum.abortedEarly ? "Automation stopped early on error." : "Multi-step automation completed.";
      const rawToggle = document.createElement("button");
      rawToggle.type = "button";
      rawToggle.className = "text-button";
      rawToggle.textContent = "Raw JSON";
      rawToggle.addEventListener("click", () => {
        rawEl.hidden = !rawEl.hidden;
        rawToggle.textContent = rawEl.hidden ? "Raw JSON" : "Hide JSON";
      });
      banner.append(badge, msg, rawToggle);
      structuredEl.appendChild(banner);

      batchParsed.results.forEach((stepRes, idx) => {
        const sNum = stepRes.step || (idx + 1);
        const sLabel = stepRes.label ? ` · ${stepRes.label}` : "";
        const sName = stepRes.tool || "step";
        const sDur = stepRes.durationMs != null ? ` · ${stepRes.durationMs}ms` : "";
        const sErr = Boolean(stepRes.isError || stepRes.ok === false);
        const body = sErr ? (stepRes.error || stepRes.output || "Step failed.") : (stepRes.output || "(no output)");
        addExecPane(structuredEl, `STEP ${sNum}${sLabel} (${sName})${sDur}${sErr ? " · ERROR" : " · OK"}`, body, sErr);
      });

      rawEl.textContent = content;
      rawEl.hidden = true;
      structuredEl.hidden = false;
      return;
    }

    if (parsed && structuredEl) {
      const hasStderr = Boolean(parsed.stderr && String(parsed.stderr).trim());
      const failed = parsed.ok === false || parsed.timedOut === true || Boolean(parsed.spawnError) || (parsed.exitCode !== null && parsed.exitCode !== 0);
      const banner = document.createElement("div");
      banner.className = "exec-banner" + (failed ? " err" : (hasStderr ? " warn" : ""));
      const badge = document.createElement("span");
      badge.className = "exec-badge";
      if (parsed.timedOut) badge.textContent = "TIMED OUT";
      else if (parsed.spawnError) badge.textContent = String(parsed.spawnError);
      else if (parsed.exitCode !== null && parsed.exitCode !== undefined) badge.textContent = "EXIT " + parsed.exitCode + (failed ? " · ERROR" : (hasStderr ? " · STDERR" : " · OK"));
      else badge.textContent = failed ? "SYSTEM ERROR" : "OK";

      const msg = document.createElement("span");
      msg.className = "exec-banner-msg";
      if (failed) msg.textContent = parsed.error || "Execution failed.";
      else if (hasStderr) msg.textContent = "Process exited 0 with stderr output.";
      else msg.textContent = (parsed.targetType === "file" ? "Script file" : "Codeblock") + " completed cleanly.";

      const rawToggle = document.createElement("button");
      rawToggle.type = "button";
      rawToggle.className = "text-button";
      rawToggle.textContent = "Raw JSON";
      rawToggle.addEventListener("click", () => {
        rawEl.hidden = !rawEl.hidden;
        rawToggle.textContent = rawEl.hidden ? "Raw JSON" : "Hide JSON";
      });
      banner.append(badge, msg, rawToggle);
      structuredEl.appendChild(banner);

      const chips = document.createElement("div");
      chips.className = "exec-chips";
      const chipVals = [
        parsed.runtime ? "runtime: " + parsed.runtime : "",
        parsed.durationMs != null ? parsed.durationMs + " ms" : "",
        parsed.elevated ? "ADMIN" : "",
        parsed.signal ? "signal: " + parsed.signal : "",
        parsed.filePath ? "file: " + parsed.filePath : "",
        parsed.executable ? "bin: " + parsed.executable : ""
      ].filter(Boolean);
      chipVals.forEach(txt => {
        const chip = document.createElement("span");
        chip.className = "exec-chip";
        chip.textContent = txt;
        chips.appendChild(chip);
      });
      if (chipVals.length) structuredEl.appendChild(chips);

      if (hasStderr) addExecPane(structuredEl, "STDERR / SYSTEM ERRORS", parsed.stderr, true);
      else if (failed && parsed.error) addExecPane(structuredEl, "SYSTEM ERROR", parsed.error, true);

      if (parsed.stdout && String(parsed.stdout).length) addExecPane(structuredEl, "STDOUT", parsed.stdout, false);
      else if (!hasStderr && !failed) addExecPane(structuredEl, "STDOUT", "(no output)", false);

      rawEl.textContent = content;
      rawEl.hidden = true;
      structuredEl.hidden = false;
      return;
    }

    if (structuredEl && isError) {
      const banner = document.createElement("div");
      banner.className = "exec-banner err";
      const badge = document.createElement("span");
      badge.className = "exec-badge";
      const exitMatch = /\[exit code ([^\]]+)\]/i.exec(content);
      badge.textContent = exitMatch ? ("EXIT " + exitMatch[1] + " · ERROR") : "TOOL ERROR";
      const msg = document.createElement("span");
      msg.className = "exec-banner-msg";
      msg.textContent = content.split(/\r?\n/).find(l => l.trim()) || "Command or tool failed.";
      banner.append(badge, msg);
      structuredEl.appendChild(banner);
      structuredEl.hidden = false;
    } else if (structuredEl) {
      structuredEl.hidden = true;
    }
    rawEl.textContent = content;
    rawEl.hidden = false;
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
      const message = result && typeof result === "object" ? (result.error || result.message || result.content) : result;
      const errObj = new Error(message || ("Request failed (" + response.status + ")."));
      errObj.status = response.status;
      if (result && typeof result === "object") errObj.data = result;
      throw errObj;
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
    if (state.opsTimer) window.clearInterval(state.opsTimer);
    if (state.logTimer) window.clearInterval(state.logTimer);
    if (state.clockTimer) window.clearInterval(state.clockTimer);
    if (state.uptimeTimer) window.clearInterval(state.uptimeTimer);
    state.statusTimer = null;
    state.opsTimer = null;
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
    if (name === "ops") {
      loadStatus();
      loadOpsSessions();
      loadOpsPc2Capabilities();
      loadOAuthClients();
      loadOpsLogs();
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
    byId("mapTunnelMeta").textContent = (tunnel.publicHost || tunnel.processName || "Process status")
      + (tunnel.protocol ? " · " + String(tunnel.protocol).toUpperCase() : "")
      + (tunnel.ready && tunnel.ready.connections != null ? " · " + tunnel.ready.connections + "/4" : "");
    const tunnelState = tunnel.running ? "Running" : (tunnel.external ? "Unmanaged process" : (tunnel.known === false || tunnel.mode === "none" ? "Not configured" : "Stopped"));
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
    renderOpsStatus(data);
  }

  function renderOpsStatus(data) {
    if (!byId("page-ops")) return;
    const serverOk = data.status === "ok";
    const wd = data.watchdog || {};
    const t = data.tunnel || {};
    const stats = data.stats || {};
    const tunnelHealthy = t.running === true && !!(t.ready && t.ready.ok && t.ready.connections > 0);
    const opsHealthy = serverOk && wd.reachable === true && wd.mcpilotHealthy !== false && (t.enabled === false || tunnelHealthy);
    setDot("navOpsDot", opsHealthy ? "good" : (wd.reachable ? "bad" : ""));

    const tPill = byId("opsTunnelPill");
    if (t.enabled === false || t.mode === "none") {
      tPill.textContent = "LOCAL ONLY";
      tPill.className = "ops-pill";
    } else if (tunnelHealthy) {
      tPill.textContent = "CONNECTED";
      tPill.className = "ops-pill good";
    } else if (t.running) {
      tPill.textContent = "CONNECTING";
      tPill.className = "ops-pill";
    } else {
      tPill.textContent = t.external ? "EXTERNAL" : "DOWN";
      tPill.className = "ops-pill bad";
    }

    byId("opsPublicUrl").textContent = t.tunnelUrl || (t.mode === "quick" ? "Waiting for quick tunnel URL…" : "No public tunnel hostname active");
    byId("opsProtoValue").textContent = t.protocol ? String(t.protocol).toUpperCase() : "—";
    const readyConns = t.ready && typeof t.ready.connections === "number" ? t.ready.connections : null;
    byId("opsReadyConns").textContent = readyConns == null ? (t.running ? "Pending" : "0/4") : `${readyConns}/4`;
    byId("opsReqCounts").textContent = t.totalRequests == null ? "—" : `${t.totalRequests} / ${t.requestErrors ?? 0}`;
    const ewma = t.canary && t.canary.ewmaMs > 0 ? t.canary.ewmaMs : t.canary && t.canary.lastMs;
    byId("opsCanaryMs").textContent = ewma != null ? `${Number(ewma).toFixed(1)} ms` : "—";

    const quicBtn = byId("opsProtoQuic");
    const h2Btn = byId("opsProtoHttp2");
    if (quicBtn && h2Btn) {
      quicBtn.classList.toggle("active", t.protocol === "quic");
      h2Btn.classList.toggle("active", t.protocol === "http2");
    }

    const chips = byId("opsEdgeChips");
    chips.textContent = "";
    const edges = Array.isArray(t.edges) ? t.edges : [];
    if (!edges.length) {
      const empty = document.createElement("span");
      empty.className = "ops-edge-empty";
      empty.textContent = t.running ? "No active POP metrics reported yet" : "Tunnel not connected";
      chips.appendChild(empty);
    } else {
      edges.forEach((edge) => {
        const chip = document.createElement("span");
        chip.className = "ops-edge-chip";
        const dot = document.createElement("i");
        const label = document.createElement("span");
        label.textContent = `#${edge.connIndex} · ${edge.location}`;
        chip.append(dot, label);
        chips.appendChild(chip);
      });
    }

    const modeLabels = { config: "Named Config (config.yml)", token: "Connector Token", quick: "Quick Tunnel (trycloudflare.com)", none: "Disabled (Local-only)" };
    byId("opsTunnelMode").textContent = modeLabels[t.mode] || t.mode || "—";
    const lp = t.lastPublicProbe;
    byId("opsPublicProbe").textContent = lp
      ? `${lp.ok ? "HTTP 200 OK" : "HTTP " + (lp.status || "error")}${lp.latencyMs != null ? " · " + lp.latencyMs + " ms" : ""}`
      : "Not probed yet";
    byId("opsNetworkState").textContent = t.networkUp === true ? "Reachable" : (t.networkUp === false ? "Down" : "Unknown");
    byId("opsMetricsAddr").textContent = t.activeMetrics || "—";

    const canMode = data.canControlTunnelMode === true;
    const modeForm = byId("opsTunnelModeForm");
    if (modeForm) {
      modeForm.hidden = !canMode;
      byId("opsModeRemoteNote").hidden = canMode;
      if (canMode && !modeForm.contains(document.activeElement)) {
        const sel = byId("opsTunnelModeSelect");
        const uiMode = t.mode === "none" || !t.mode ? "off" : t.mode;
        if (["config", "quick", "token", "off"].includes(uiMode)) sel.value = uiMode;
        byId("opsTunnelHostInput").value = t.tunnelHostOverride || "";
        byId("opsTunnelTokenRow").hidden = sel.value !== "token";
      }
    }

    const dPill = byId("opsDaemonPill");
    dPill.textContent = serverOk && wd.reachable ? "HEALTHY" : (serverOk ? "WATCHDOG OFFLINE" : "ATTENTION");
    dPill.className = "ops-pill " + (serverOk && wd.reachable ? "good" : "bad");
    const mcpPid = wd.managedPids && wd.managedPids.mcpilot ? wd.managedPids.mcpilot : "—";
    const ilLabel = data.processElevated ? "High IL (Elevated)" : (data.brokerElevated ? "Medium IL · High Broker" : (data.integrityLevel || "Standard"));
    byId("opsMcpPid").textContent = `PID ${mcpPid} · ${ilLabel}`;
    byId("opsWdPid").textContent = wd.pid ? `PID ${wd.pid} · v${wd.build || data.build || "4.4.0"}` : "Not reachable";
    const cfPid = wd.managedPids && wd.managedPids.tunnel ? `PID ${wd.managedPids.tunnel}` : (t.external ? "Unmanaged" : "None");
    byId("opsCfPid").textContent = `${cfPid} · ${(wd.restarts && wd.restarts.tunnel) ?? 0} restarts`;
    byId("opsPsPool").textContent = stats.psWorkers != null ? `${stats.psBusy ?? 0}/${stats.psWorkers} busy · q ${stats.psQueueDepth ?? 0}` : "Loopback/local telemetry";
    byId("opsNativeState").textContent = data.nativeAccelerated || stats.nativeAlive ? "Accelerated (Rust helper)" : "JS fallback";
    byId("opsEventLoopLag").textContent = stats.lagP99ms != null ? `${stats.lagP99ms} ms / ${stats.lagMaxMs ?? 0} ms` : "—";
    byId("opsSseSessions").textContent = `${data.sseClients ?? 0} SSE · ${stats.running ?? 0}/${stats.sessions ?? 0} cmds`;
    const heal = wd.healing;
    if (byId("opsSelfHealState")) {
      if (heal) {
        const parts = [String(heal.mode || "steady").toUpperCase()];
        if (heal.nextCheckMs) parts.push(`${Math.round(heal.nextCheckMs / 1000)}s tick`);
        if (heal.resumesDetected) parts.push(`${heal.resumesDetected} wakes`);
        if (heal.originDownSkips) parts.push(`${heal.originDownSkips} origin-holds`);
        byId("opsSelfHealState").textContent = parts.join(" · ");
      } else {
        byId("opsSelfHealState").textContent = wd.reachable ? "Active (Watchdog)" : "—";
      }
    }
    byId("opsSupervisorErr").textContent = (heal && heal.reason) || wd.lastError || "None";
    byId("opsStopBtn").hidden = data.canStopServices !== true;
  }

  async function loadOpsSessions() {
    const list = byId("opsSessionsList");
    if (!list) return;
    try {
      const data = await api("/api/admin/sessions");
      const sessions = Array.isArray(data.sessions) ? data.sessions : [];
      state.opsSessions = sessions;
      const runningCount = sessions.filter((s) => s.running).length;
      byId("opsSessionsCount").textContent = runningCount ? `${runningCount} active / ${sessions.length}` : String(sessions.length);
      list.textContent = "";
      if (!sessions.length) {
        const empty = document.createElement("div");
        empty.className = "oauth-client-empty";
        empty.textContent = "No active or recent command sessions.";
        list.appendChild(empty);
        return;
      }
      sessions.forEach((sess) => {
        const row = document.createElement("article");
        row.className = "ops-session-row";
        const info = document.createElement("div");
        info.className = "ops-session-info";
        const top = document.createElement("div");
        top.className = "ops-session-top";
        const badge = document.createElement("span");
        badge.className = "ops-session-badge" + (sess.running ? " running" : "");
        badge.textContent = sess.running ? "RUNNING" : (sess.exitCode === 0 ? "EXITED 0" : `EXITED ${sess.exitCode ?? sess.signal ?? ""}`);
        const pidStrong = document.createElement("strong");
        pidStrong.textContent = `PID ${sess.pid}`;
        const meta = document.createElement("small");
        meta.textContent = `${sess.shell || "shell"} · ${uptime(sess.elapsedSec)} · ${sess.owner || "shared"}`;
        top.append(badge, pidStrong, meta);
        const cmd = document.createElement("p");
        cmd.className = "ops-session-cmd";
        cmd.textContent = sess.command || "(no command summary)";
        info.append(top, cmd);

        const killBtn = document.createElement("button");
        killBtn.className = "danger-button ops-kill-btn";
        killBtn.type = "button";
        killBtn.textContent = sess.running ? "Terminate" : "Ended";
        killBtn.disabled = !sess.running;
        if (sess.running) {
          killBtn.addEventListener("click", async () => {
            const approved = await askConfirmation("Terminate command session?", `Force-stop managed ${sess.shell || "shell"} process tree PID ${sess.pid}?\n\n${sess.command || ""}`, "Terminate process", true);
            if (!approved) return;
            killBtn.disabled = true;
            try {
              await api("/api/admin/sessions/" + encodeURIComponent(String(sess.pid)), { method: "DELETE" });
              toast(`Session PID ${sess.pid} terminated.`);
              await loadOpsSessions();
              loadStatus();
            } catch (error) {
              killBtn.disabled = false;
              toast(error.message, "error");
            }
          });
        }
        row.append(info, killBtn);
        list.appendChild(row);
      });
    } catch (error) {
      list.textContent = "";
      const err = document.createElement("div");
      err.className = "oauth-client-empty error-text";
      err.textContent = error.message;
      list.appendChild(err);
    }
  }

  async function loadOpsPc2Capabilities() {
    if (!byId("opsGenerateInviteBtn")) return;
    try {
      const data = await api("/api/admin/pc2-invite");
      const cap = data.capabilities || {};
      const tunChk = byId("opsInviteTunnel");
      const tunHost = byId("opsInviteTunnelHost");
      if (cap.hasTunnel && cap.tunnelHost) {
        tunChk.disabled = false;
        tunHost.textContent = cap.tunnelHost;
      } else {
        tunChk.checked = false;
        tunChk.disabled = true;
        tunHost.textContent = "none bundled";
      }
      const hashChk = byId("opsInviteAdminHash");
      const hashHint = byId("opsInviteHashHint");
      if (cap.hasAdminHash) {
        hashChk.disabled = false;
        hashHint.textContent = "matches PC1";
      } else {
        hashChk.checked = false;
        hashChk.disabled = true;
        hashHint.textContent = "not set on PC1";
      }
      const count = Number(data.activeCount) || 0;
      const pill = byId("opsPc2InvitePill");
      pill.textContent = count > 0 ? `${count} ACTIVE` : "READY";
      pill.className = "ops-pill" + (count > 0 ? " good" : "");
      byId("opsRevokeInvitesBtn").hidden = count <= 0;
    } catch {}
  }

  async function generateOpsPc2Invite() {
    const btn = byId("opsGenerateInviteBtn");
    btn.disabled = true;
    try {
      const res = await api("/api/admin/pc2-invite", {
        method: "POST",
        body: {
          includeTunnel: !!byId("opsInviteTunnel")?.checked,
          includeConfig: !!byId("opsInviteConfig")?.checked,
          includeAdminHash: !!byId("opsInviteAdminHash")?.checked,
          hardenPower: !!byId("opsInvitePower")?.checked,
          ttlMinutes: 30,
          maxClaims: 3
        }
      });
      if (byId("opsInviteUrl")) byId("opsInviteUrl").textContent = res.portalUrl || "";
      byId("opsInviteCmd").textContent = res.command || "";
      const bits = [];
      if (res.included?.tunnelHost) bits.push(res.included.tunnelHost);
      if (res.included?.appConfig) bits.push("settings");
      if (res.included?.adminHash) bits.push("admin gate");
      if (res.included?.hardenPower) bits.push("AC wake");
      byId("opsInviteMeta").textContent = `Expires in ${res.ttlMinutes || 30} min · Single-use · Includes ${bits.join(" + ") || "base installer"}`;
      byId("opsInviteOutputBox").hidden = false;
      byId("opsRevokeInvitesBtn").hidden = false;
      const pill = byId("opsPc2InvitePill");
      pill.textContent = `${res.activeCount || 1} ACTIVE`;
      pill.className = "ops-pill good";
      toast("Private PC2 URL generated.");
    } catch (error) {
      toast(error.message, "error");
    } finally {
      btn.disabled = false;
    }
  }

  async function revokeOpsPc2Invites() {
    try {
      const res = await api("/api/admin/pc2-invite", { method: "DELETE" });
      byId("opsInviteOutputBox").hidden = true;
      if (byId("opsInviteUrl")) byId("opsInviteUrl").textContent = "";
      byId("opsInviteCmd").textContent = "";
      byId("opsRevokeInvitesBtn").hidden = true;
      const pill = byId("opsPc2InvitePill");
      pill.textContent = "REVOKED";
      pill.className = "ops-pill";
      toast(`Revoked ${res.cleared || 0} unused PC2 setup invite(s).`);
    } catch (error) {
      toast(error.message, "error");
    }
  }

  async function loadOpsLogs() {
    const output = byId("opsLogOutput");
    if (!output) return;
    const source = state.opsLogSource || "incidents";
    const lines = Number(byId("opsLogLines")?.value || 150) || 150;
    try {
      const data = await api(`/api/admin/ops-logs?source=${encodeURIComponent(source)}&lines=${encodeURIComponent(String(lines))}`);
      if (source === "incidents" && Array.isArray(data.incidents)) {
        if (!data.incidents.length) {
          output.textContent = "No tunnel or daemon incidents recorded yet.";
          return;
        }
        output.textContent = data.incidents.slice().reverse().map((inc) => {
          const ts = String(inc.t || "").replace("T", " ").replace(/\.\d+Z$/, "Z");
          const { t, kind, ...rest } = inc;
          const extra = Object.keys(rest).length ? " · " + JSON.stringify(rest) : "";
          return `[${ts}] ${kind || "event"}${extra}`;
        }).join("\n");
        output.scrollTop = 0;
        return;
      }
      const rawLines = Array.isArray(data.lines) ? data.lines : [];
      output.textContent = rawLines.length ? rawLines.join("\n") : `No lines in ${source} log yet.`;
      output.scrollTop = output.scrollHeight;
    } catch (error) {
      output.textContent = `Could not load ${source} logs: ${error.message}`;
    }
  }

  async function switchOpsProtocol(proto) {
    const current = state.status?.tunnel?.protocol;
    if (current === proto) { toast(`Tunnel is already running on ${proto.toUpperCase()}.`); return; }
    const ok = await askConfirmation(
      `Switch tunnel to ${proto.toUpperCase()}?`,
      `Watchdog will perform a zero-gap handover using ${proto.toUpperCase()} and persist that preference across restarts.`,
      `Switch to ${proto.toUpperCase()}`,
      false
    );
    if (!ok) return;
    byId("opsProtoQuic").disabled = true;
    byId("opsProtoHttp2").disabled = true;
    toast(`Handing over Cloudflare tunnel to ${proto.toUpperCase()}…`);
    try {
      const res = await api("/api/admin/tunnel/protocol", { method: "POST", body: { protocol: proto } });
      toast(`Tunnel active on ${String(res.protocol || proto).toUpperCase()} (PID ${res.pid || "—"}).`);
      await loadStatus();
      if (state.page === "ops") loadOpsLogs();
    } catch (error) {
      toast(error.message, "error");
    } finally {
      byId("opsProtoQuic").disabled = false;
      byId("opsProtoHttp2").disabled = false;
    }
  }

  async function rolloverOpsTunnel() {
    const ok = await askConfirmation(
      "Reconnect Cloudflare tunnel?",
      "Spawns a fresh cloudflared conduit set on the alternate metrics port and swaps seamlessly without dropping active traffic.",
      "Reconnect tunnel",
      false
    );
    if (!ok) return;
    const btn = byId("opsRolloverButton");
    btn.disabled = true;
    try {
      const res = await api("/api/admin/tunnel/rollover", { method: "POST", body: {} });
      toast(`Tunnel reconnected (PID ${res.pid || "—"} · ${String(res.protocol || "").toUpperCase()}).`);
      await loadStatus();
      if (state.page === "ops") loadOpsLogs();
    } catch (error) {
      toast(error.message, "error");
    } finally {
      btn.disabled = false;
    }
  }

  async function probeOpsTunnel() {
    const btn = byId("opsProbeButton");
    btn.disabled = true;
    try {
      const res = await api("/api/admin/tunnel/probe", { method: "POST", body: {} });
      const pubTxt = res.publicProbe ? `Edge ${res.publicProbe.statusCode || "err"} (${res.publicProbe.latencyMs ?? "—"} ms)` : "Local probe";
      const canaryTxt = res.canary && res.canary.lastMs != null ? `Canary ${res.canary.lastMs} ms` : "Canary skipped";
      const connsTxt = `${res.ready?.connections ?? 0}/4 conduits`;
      toast(`${pubTxt} · ${canaryTxt} · ${connsTxt}`);
      await loadStatus();
      if (state.page === "ops") loadOpsLogs();
    } catch (error) {
      toast(error.message, "error");
    } finally {
      btn.disabled = false;
    }
  }

  async function runOpsSelfCheck() {
    const btn = byId("opsSelfCheckButton");
    const box = byId("opsSelfCheckResult");
    btn.disabled = true;
    box.hidden = false;
    box.className = "ops-selfcheck";
    box.textContent = "Running runtime self-check…";
    try {
      const res = await api("/api/admin/self-check", { method: "POST", body: {} });
      const missing = Array.isArray(res.missingTools) && res.missingTools.length ? ` · Missing: ${res.missingTools.join(", ")}` : "";
      box.className = "ops-selfcheck" + (res.ok ? "" : " bad");
      box.textContent = `${res.ok ? "✓ PASS" : "! FAIL"} · ${res.resolvedTools}/${res.toolCount} tools resolved · ${res.runtime?.psWorkers ?? 0} PS workers · ${res.runtime?.nativeAlive ? "Native active" : "JS fallback"} · ${res.oauthClients ?? 0} OAuth clients${missing}`;
      toast(res.ok ? "Runtime self-check passed." : "Self-check reported missing tools.", res.ok ? "success" : "error");
    } catch (error) {
      box.className = "ops-selfcheck bad";
      box.textContent = error.message;
      toast(error.message, "error");
    } finally {
      btn.disabled = false;
    }
  }

  async function submitOpsTunnelMode(event) {
    event.preventDefault();
    const mode = byId("opsTunnelModeSelect").value;
    const hostname = byId("opsTunnelHostInput").value.trim();
    const token = byId("opsTunnelTokenInput").value.trim();
    if (mode === "off") {
      const ok = await askConfirmation("Turn off Cloudflare tunnel?", "MCPilot will stop cloudflared and remain reachable on localhost only until you re-enable a tunnel mode.", "Disable tunnel", true);
      if (!ok) return;
    } else if (!await askConfirmation("Apply Cloudflare tunnel mode?", `Switch tunnel mode to '${mode}'${hostname ? " with hostname '" + hostname + "'" : ""}? The managed cloudflared process will restart cleanly.`, "Apply mode", false)) {
      return;
    }
    const submitBtn = byId("opsTunnelModeSubmit");
    submitBtn.disabled = true;
    byId("opsTunnelTokenInput").value = "";
    try {
      const payload = { mode, hostname };
      if (mode === "token" && token) payload.token = token;
      const res = await api("/api/admin/tunnel/mode", { method: "POST", body: payload });
      toast(`Tunnel mode active: ${res.mode}${res.tunnelUrl ? " (" + res.tunnelUrl + ")" : ""}.`);
      window.setTimeout(loadStatus, 1000);
      if (state.page === "ops") {
        window.setTimeout(loadOpsLogs, 1200);
      }
    } catch (error) {
      toast(error.message, "error");
    } finally {
      submitBtn.disabled = false;
    }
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
      if (typeof populateShortcutToolsSelect === "function") populateShortcutToolsSelect();
      if (typeof refreshOpenAutomationStepCatalogs === "function") refreshOpenAutomationStepCatalogs();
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
    byId("peerRunnerSubmit").disabled = !connected;
    byId("peerInspectFileButton").disabled = !connected;
    if (byId("scSourcePeer")) byId("scSourcePeer").disabled = !connected;
    if (byId("peerScSourcePeer")) byId("peerScSourcePeer").disabled = !connected;
    if (byId("autoSourcePeer")) byId("autoSourcePeer").disabled = !connected;
    if (byId("peerAutoSourcePeer")) byId("peerAutoSourcePeer").disabled = !connected;
    if (byId("autoTestPeerBtn")) byId("autoTestPeerBtn").disabled = !connected;
    if (byId("scTestPeerBtn")) byId("scTestPeerBtn").disabled = !connected;
    document.querySelectorAll("[data-peer-auto-run]").forEach(btn => { btn.disabled = !connected; });
    if (!connected) {
      if (state.scSource === "peer" && typeof setScSource === "function") setScSource("local");
      if (state.peerScSource === "peer" && typeof setPeerScSource === "function") setPeerScSource("local");
      if (state.autoSource === "peer" && typeof setAutoSource === "function") setAutoSource("local");
      if (state.peerAutoSource === "peer" && typeof setPeerAutoSource === "function") setPeerAutoSource("local");
    }
    byId("peerTransferButton").disabled = !connected;
    byId("peerLoadTools").disabled = !connected;
    if (byId("peerBrowseRemoteBtn")) byId("peerBrowseRemoteBtn").disabled = !connected;
    document.querySelectorAll('[data-chip-side="peer"] button').forEach(btn => { btn.disabled = !connected; });
    byId("peerToolForm").querySelectorAll("input,select,textarea,button").forEach(input => { input.disabled = !connected; });
    byId("peerRunnerForm").querySelectorAll("input,select,textarea,button").forEach(input => { input.disabled = !connected; });
    byId("navPeerDot").classList.toggle("good", !!connected);
    byId("navPeerDot").classList.toggle("bad", !!state.peer && !connected);
    if (typeof syncAutoTargetSelect === "function") syncAutoTargetSelect();
    if (typeof syncShortcutTargetSelect === "function") syncShortcutTargetSelect();
    if (typeof renderShortcutsViews === "function") renderShortcutsViews();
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
      if (status.online && loadCatalog) {
        await Promise.allSettled([loadPeerTools(), typeof loadPeerShortcuts === "function" ? loadPeerShortcuts() : Promise.resolve()]);
      }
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
    byId("peerCallButton").disabled = state.peerTools.length === 0;
    byId("peerJsonToggle").textContent = "Advanced JSON";
    byId("peerArgs").hidden = true;
    byId("peerToolForm").hidden = false;
    buildPeerToolForm(tool);
  }

  function buildPeerToolForm(tool, values) {
    renderSchemaFields(byId("peerToolForm"), tool, {
      idPrefix: "peer-arg-",
      fieldClass: "peer-schema-field",
      pickerSide: "peer",
      values: values || {},
      labelUpper: false,
      checkboxDynamicLabel: false,
      emptyTag: "small",
      emptyClass: "peer-form-note",
      multilineRows: 5
    });
  }

  function collectPeerArguments() {
    const tool = state.peerTools.find(item => item.name === byId("peerToolSelect").value);
    return collectSchemaFields(tool, {
      container: byId("peerToolForm"),
      idPrefix: "peer-arg-",
      jsonEl: byId("peerArgs"),
      jsonMode: state.peerJsonMode,
      jsonErrorText: "Inputs must be a valid JSON object."
    });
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
    const structured = byId("peerStructuredResult");
    button.disabled = true;
    if (structured) structured.hidden = true;
    output.hidden = false;
    output.textContent = "Waiting for PC2…";
    try {
      const result = await api("/api/peer/call", { method: "POST", body: { tool: tool.name, args } });
      const text = result.content != null ? String(result.content) : JSON.stringify(result, null, 2);
      const isErr = Boolean(result.isError || result.ok === false);
      renderExecutionOutput({ structuredEl: structured, rawEl: output, text, isError: isErr });
      if (structured && !structured.hidden && output.hidden) {
        // Keep raw JSON in #peerToolResult toggleable while showing structured exit/stderr/stdout
      } else if (!output.hidden) {
        output.textContent = text + "\n\nCompleted in " + Math.round(performance.now() - start) + " ms";
      }
      toast(isErr ? "PC2 tool returned an error." : "PC2 tool completed.", isErr ? "error" : "success");
      loadLogs();
    } catch (error) {
      renderExecutionOutput({ structuredEl: structured, rawEl: output, text: error.message, isError: true });
      toast(error.message, "error");
    }
    finally { button.disabled = !(state.peer && state.peer.online); }
  }

  let lastPeerSavedLocalPath = "";
  let lastPeerSavedDisplayPath = "";
  let lastPeerVerifySide = "peer";
  let lastPeerVerifyPath = "";
  async function triggerBrowserDownload(targetPath, resultEl) {
    if (!targetPath) return;
    const response = await fetch("/api/download?path=" + encodeURIComponent(targetPath), { credentials: "same-origin" });
    if (!response.ok) {
      let message = "Download failed (" + response.status + ").";
      try { message = (await response.json()).error || message; } catch {}
      throw new Error(message);
    }
    const blob = await response.blob();
    const link = document.createElement("a");
    const url = URL.createObjectURL(blob);
    link.href = url;
    link.download = targetPath.split(/[\\/]/).pop() || "mcpilot-download";
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 15000);
    if (resultEl) resultEl.textContent = "Download ready · " + formatBytes(blob.size) + " · " + link.download;
    return blob.size;
  }

  async function transferPeerFile(event) {
    event.preventDefault();
    const action = byId("peerTransferDirection").value;
    const localPath = byId("peerLocalPath").value.trim();
    const remotePath = byId("peerRemotePath").value.trim();
    if (!localPath || !remotePath) { toast("Pick both source file and destination path.", "error"); return; }
    if (!state.peer || !state.peer.online) { toast("Connect to PC2 before transferring files.", "error"); return; }
    let overwrite = byId("peerOverwrite").checked;
    const direction = action === "push" ? "this PC to PC2" : "PC2 to this PC";
    if (!await askConfirmation("Transfer file?", "Move " + direction + "?\n\nThis PC: " + localPath + "\nPC2: " + remotePath + (overwrite ? "\n\nExisting destination file will be replaced." : ""), "Start transfer", overwrite)) return;
    const button = byId("peerTransferButton"), result = byId("peerTransferResult"), actionsBox = byId("peerTransferActions");
    button.disabled = true;
    result.hidden = false;
    if (actionsBox) actionsBox.hidden = true;
    const runTransfer = async (allowOverwrite) => api("/api/peer/transfer", { method: "POST", body: { action, local_path: localPath, remote_path: remotePath, overwrite: allowOverwrite } });
    result.textContent = "Streaming file " + direction + "…";
    try {
      let response;
      try {
        response = await runTransfer(overwrite);
      } catch (error) {
        const isConflict = error.status === 409 || error.data?.code === "EEXIST" || /already exists|Destination exists|Confirm overwrite/i.test(error.message || "");
        if (isConflict && !overwrite) {
          const existingTarget = (action === "push" ? error.data?.remotePath : error.data?.localPath) || (action === "push" ? remotePath : localPath);
          if (await askConfirmation("Destination file already exists", "A file already exists at:\n\n" + existingTarget + "\n\nReplace it and finish the transfer?", "Replace & transfer", true)) {
            overwrite = true;
            byId("peerOverwrite").checked = true;
            result.textContent = "Replacing existing file " + direction + "…";
            response = await runTransfer(true);
          } else {
            throw error;
          }
        } else {
          throw error;
        }
      }
      result.textContent = response.content || "Transfer completed.";
      if (response.isError || response.ok === false) {
        toast("File transfer failed.", "error");
      } else {
        toast("File transfer completed.");
        if (response.localPath) byId("peerLocalPath").value = response.localPath;
        if (response.remotePath) byId("peerRemotePath").value = response.remotePath;
        lastPeerSavedLocalPath = action === "pull" ? (response.localPath || localPath) : "";
        lastPeerSavedDisplayPath = action === "pull" ? (response.localPath || localPath) : (response.remotePath || remotePath);
        lastPeerVerifySide = action === "push" ? "peer" : "local";
        lastPeerVerifyPath = lastPeerSavedDisplayPath;
        if (actionsBox && lastPeerSavedDisplayPath) {
          actionsBox.hidden = false;
          byId("peerDownloadLocalBtn").hidden = !lastPeerSavedLocalPath;
        }
      }
      loadLogs();
    } catch (error) { result.textContent = error.message; toast(error.message, "error"); }
    finally { button.disabled = !(state.peer && state.peer.online); }
  }

  function updatePeerTransferLabels() {
    const sending = byId("peerTransferDirection").value === "push";
    const grid = byId("peerTransferFieldsGrid");
    if (grid) grid.classList.toggle("dir-pull", !sending);
    if (byId("peerDirPushBtn")) byId("peerDirPushBtn").classList.toggle("active", sending);
    if (byId("peerDirPullBtn")) byId("peerDirPullBtn").classList.toggle("active", !sending);
    byId("peerLocalPathLabel").textContent = sending ? "1. SOURCE FILE ON THIS PC" : "2. SAVE TO THIS PC (FOLDER OR FILE)";
    byId("peerRemotePathLabel").textContent = sending ? "2. SAVE TO PC2 (FOLDER OR FILE)" : "1. SOURCE FILE ON PC2";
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

  function buildForm(tool, values) {
    renderSchemaFields(byId("toolForm"), tool, {
      idPrefix: "arg-",
      fieldClass: "schema-field",
      pickerSide: "local",
      values: values || {},
      labelUpper: true,
      multilineRows: 6
    });
  }

  function collectArguments() {
    return collectSchemaFields(state.selectedTool, {
      container: byId("toolForm"),
      idPrefix: "arg-",
      jsonEl: byId("toolJson"),
      jsonMode: state.jsonMode,
      jsonErrorText: "The advanced JSON is not valid."
    });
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
    const structuredEl = byId("toolStructuredResult");
    const rawEl = byId("toolResult");
    button.disabled = true;
    button.firstElementChild.textContent = "Running…";
    byId("toolResultWrap").hidden = false;
    if (structuredEl) structuredEl.hidden = true;
    rawEl.hidden = false;
    rawEl.textContent = "Waiting for MCPilot…";
    try {
      const result = await api("/api/call", { method: "POST", body: { tool: tool.name, args } });
      const output = result.content != null ? String(result.content) : JSON.stringify(result, null, 2);
      const isErr = Boolean(result.isError || result.ok === false);
      state.lastResultText = output;
      renderExecutionOutput({ structuredEl, rawEl, text: output, isError: isErr });
      byId("resultDuration").textContent = Math.round(performance.now() - started) + " ms";
      if (tool.name === "toggle_admin_mode" || tool.name === "check_admin_status") loadStatus();
      if (allowAdminRetry && tool.name !== "toggle_admin_mode" && isErr && /ADMIN_MODE_REQUIRED/i.test(output)) {
        const wantUnlock = await askConfirmation("Admin Mode required", "This action requires Admin Mode for your Control Room session. Unlock Admin Mode now and retry " + tool.name + "?", "Unlock & run", true);
        if (wantUnlock) {
          const unlocked = await adminToggle(true);
          if (unlocked) return await runSelectedTool(false);
        }
        toast("Admin Mode unlock is required.", "error");
      } else if (isErr) {
        toast("Tool returned an error.", "error");
      } else {
        toast("Tool completed.");
      }
    } catch (error) {
      state.lastResultText = error.message;
      renderExecutionOutput({ structuredEl, rawEl, text: error.message, isError: true });
      byId("resultDuration").textContent = Math.round(performance.now() - started) + " ms";
      toast(error.message, "error");
    } finally {
      button.disabled = false;
      button.firstElementChild.textContent = "Run tool";
      if (state.page === "activity") loadLogs();
    }
  }

  const RUNNER_QUICK_SNIPPETS = {
    ps_sys: {
      runtime: "powershell",
      code: "[PSCustomObject]@{\n  Host = $env:COMPUTERNAME\n  User = $env:USERNAME\n  FreeRAM_GB = [math]::Round((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1MB, 2)\n  Drives = @(Get-PSDrive -PSProvider FileSystem | Select-Object Name,@{N='FreeGB';E={[math]::Round($_.Free/1GB,1)}})\n} | ConvertTo-Json -Depth 3"
    },
    py_ver: {
      runtime: "python",
      code: "import json, os, platform, sys\nprint(json.dumps({\"host\": platform.node(), \"python\": sys.version.split()[0], \"platform\": platform.platform(), \"cwd\": os.getcwd()}, indent=2))"
    },
    node_env: {
      runtime: "node",
      code: "const os = require('os');\nconsole.log(JSON.stringify({ host: os.hostname(), node: process.version, arch: process.arch, uptimeMin: Math.round(os.uptime() / 60) }, null, 2));"
    },
    ports: {
      runtime: "powershell",
      code: "Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Select-Object -First 20 LocalAddress,LocalPort,OwningProcess | Sort-Object LocalPort | Format-Table -AutoSize"
    }
  };

  function detectRuntimeHintFromPath(filePath) {
    const ext = (String(filePath || "").trim().toLowerCase().match(/\.[a-z0-9]+$/) || [""])[0];
    if (ext === ".ps1") return "Detected PowerShell script (.ps1)";
    if (ext === ".py") return "Detected Python script (.py)";
    if (ext === ".js" || ext === ".cjs" || ext === ".mjs") return "Detected Node.js script (" + ext + ")";
    if (ext === ".bat" || ext === ".cmd") return "Detected CMD batch script (" + ext + ")";
    if (ext === ".sh") return "Detected Bash shell script (.sh)";
    return "Supports .ps1, .py, .js, .bat, .cmd, .sh, @desktop, ~";
  }

  function createRunnerController(cfg) {
    let targetKind = "code";
    let lastOutputText = "";
    let lastInspectedRaw = "";
    const kindCodeBtn = byId(cfg.prefix + "KindCode");
    const kindFileBtn = byId(cfg.prefix + "KindFile");
    const codeBox = byId(cfg.prefix + "CodeBox");
    const fileBox = byId(cfg.prefix + "FileBox");
    const form = byId(cfg.prefix + "RunnerForm");
    const runtimeEl = byId(cfg.prefix + "RunnerRuntime");
    const argsEl = byId(cfg.prefix + "RunnerArgs");
    const cwdEl = byId(cfg.prefix + "RunnerCwd");
    const timeoutEl = byId(cfg.prefix + "RunnerTimeout");
    const codeEl = byId(cfg.prefix + "RunnerCode");
    const fileEl = byId(cfg.prefix + "RunnerFile");
    const fileHintEl = byId(cfg.prefix + "RunnerFileHint");
    const previewBarEl = byId(cfg.prefix + "FilePreviewBar");
    const previewEl = byId(cfg.prefix + "FilePreview");
    const loadToCodeBtn = byId(cfg.prefix + "LoadToCodeBtn");
    const hidePreviewBtn = byId(cfg.prefix + "HidePreviewBtn");
    const inspectBtn = byId(cfg.prefix + "InspectFileButton");
    const clearCodeBtn = byId(cfg.prefix + "ClearCodeBtn");
    const elevEl = byId(cfg.prefix + "RunnerElevated");
    const submitBtn = byId(cfg.prefix + "RunnerSubmit");
    const wrapEl = byId(cfg.prefix + "RunnerResultWrap");
    const durationEl = byId(cfg.prefix + "RunnerDuration");
    const structuredEl = byId(cfg.prefix + "RunnerStructured");
    const rawEl = byId(cfg.prefix + "RunnerRaw");
    const copyBtn = byId(cfg.prefix + "RunnerCopy");
    const clearResBtn = byId(cfg.prefix + "RunnerClear");

    const setKind = (next) => {
      targetKind = next === "file" ? "file" : "code";
      kindCodeBtn.classList.toggle("active", targetKind === "code");
      kindFileBtn.classList.toggle("active", targetKind === "file");
      kindCodeBtn.setAttribute("aria-selected", targetKind === "code" ? "true" : "false");
      kindFileBtn.setAttribute("aria-selected", targetKind === "file" ? "true" : "false");
      codeBox.hidden = targetKind !== "code";
      fileBox.hidden = targetKind !== "file";
    };

    const updateFileHint = () => {
      if (fileHintEl) fileHintEl.textContent = detectRuntimeHintFromPath(fileEl.value);
    };

    const run = async (allowRetry = true) => {
      if (typeof cfg.canRun === "function" && !cfg.canRun()) {
        toast(cfg.targetLabel + " is not connected.", "error");
        return;
      }
      const args = { runtime: runtimeEl.value || "auto", elevated: !!elevEl.checked };
      const timeoutVal = Number(timeoutEl.value);
      if (Number.isFinite(timeoutVal) && timeoutVal >= 1000) args.timeout_ms = Math.min(600000, Math.round(timeoutVal));
      if (argsEl.value.trim()) args.args = argsEl.value.trim();
      if (cwdEl.value.trim()) args.cwd = cwdEl.value.trim();
      if (targetKind === "file") {
        const fp = fileEl.value.trim();
        if (!fp) { toast("Enter a script file path first.", "error"); fileEl.focus(); return; }
        args.file_path = fp;
      } else {
        if (!codeEl.value.trim()) { toast("Enter a codeblock first.", "error"); codeEl.focus(); return; }
        args.code = codeEl.value;
      }

      if (allowRetry) {
        const summary = (targetKind === "file" ? "File: " + args.file_path : "Codeblock (" + args.runtime + ")") +
          (args.elevated ? "\nPrivilege: Elevated Administrator" : "") +
          "\nTarget: " + cfg.targetLabel;
        const ok = await askConfirmation("Execute on " + cfg.targetLabel + "?", summary, "Run now", args.elevated);
        if (!ok) return;
      }

      const started = performance.now();
      const submitLabel = submitBtn.firstElementChild;
      const origLabel = submitLabel ? submitLabel.textContent : "Run";
      submitBtn.disabled = true;
      if (submitLabel) submitLabel.textContent = "Running…";
      wrapEl.hidden = false;
      structuredEl.hidden = true;
      rawEl.hidden = false;
      rawEl.textContent = "Executing on " + cfg.targetLabel + "…";

      try {
        const result = await api(cfg.endpoint, { method: "POST", body: { tool: "run_code", args } });
        const output = result.content != null ? String(result.content) : JSON.stringify(result, null, 2);
        const isErr = Boolean(result.isError || result.ok === false);
        lastOutputText = output;
        durationEl.textContent = Math.round(performance.now() - started) + " ms";
        renderExecutionOutput({ structuredEl, rawEl, text: output, isError: isErr });

        if (allowRetry && isErr && /ADMIN_MODE_REQUIRED/i.test(output) && typeof cfg.onAdminRequired === "function") {
          const retry = await cfg.onAdminRequired();
          if (retry) return await run(false);
        }
        toast(isErr ? "Execution returned system errors." : "Execution completed.", isErr ? "error" : "success");
        loadLogs();
      } catch (error) {
        lastOutputText = error.message;
        durationEl.textContent = Math.round(performance.now() - started) + " ms";
        renderExecutionOutput({ structuredEl, rawEl, text: error.message, isError: true });
        toast(error.message, "error");
      } finally {
        if (submitLabel) submitLabel.textContent = origLabel;
        submitBtn.disabled = typeof cfg.canRun === "function" ? !cfg.canRun() : false;
      }
    };

    const inspectFile = async () => {
      if (typeof cfg.canRun === "function" && !cfg.canRun()) {
        toast(cfg.targetLabel + " is not connected.", "error");
        return;
      }
      const fp = fileEl.value.trim();
      if (!fp) { toast("Enter a file path to inspect.", "error"); fileEl.focus(); return; }
      inspectBtn.disabled = true;
      lastInspectedRaw = "";
      if (previewBarEl) previewBarEl.hidden = false;
      if (loadToCodeBtn) loadToCodeBtn.disabled = true;
      previewEl.hidden = false;
      previewEl.className = "runner-file-preview";
      previewEl.textContent = "Reading " + fp + "…";
      try {
        const res = await api(cfg.endpoint, { method: "POST", body: { tool: "read_files", args: { path: fp, max_bytes: 24000 } } });
        const txt = res.content != null ? String(res.content) : JSON.stringify(res, null, 2);
        const bad = Boolean(res.isError || res.ok === false || /^FAILED:/m.test(txt));
        previewEl.className = "runner-file-preview" + (bad ? " error" : "");
        previewEl.textContent = txt;
        if (!bad) {
          lastInspectedRaw = txt
            .replace(/^\[Batch:[^\r\n]*\]\s*(?:\r?\n)+/, "")
            .replace(/^---\s+[^\r\n]+?\s+---\r?\n/, "")
            .replace(/^File:\s+[^\r\n]+\r?\n(?:[-=]+\r?\n)?/, "")
            .replace(/\r?\n\r?\n$/, "\n");
          if (loadToCodeBtn) loadToCodeBtn.disabled = false;
        }
      } catch (error) {
        previewEl.className = "runner-file-preview error";
        previewEl.textContent = error.message;
      } finally {
        inspectBtn.disabled = typeof cfg.canRun === "function" ? !cfg.canRun() : false;
      }
    };

    const saveBtn = byId(cfg.prefix + "RunnerSaveShortcut");
    kindCodeBtn.addEventListener("click", () => setKind("code"));
    kindFileBtn.addEventListener("click", () => setKind("file"));
    fileEl.addEventListener("input", updateFileHint);
    form.addEventListener("submit", (event) => { event.preventDefault(); run(true); });
    inspectBtn.addEventListener("click", inspectFile);
    if (clearCodeBtn) {
      clearCodeBtn.addEventListener("click", () => {
        codeEl.value = "";
        codeEl.focus();
      });
    }
    if (hidePreviewBtn) {
      hidePreviewBtn.addEventListener("click", () => {
        previewEl.hidden = true;
        if (previewBarEl) previewBarEl.hidden = true;
      });
    }
    if (loadToCodeBtn) {
      loadToCodeBtn.addEventListener("click", () => {
        if (!lastInspectedRaw) return;
        codeEl.value = lastInspectedRaw;
        const fp = fileEl.value.trim().toLowerCase();
        if (fp.endsWith(".ps1")) runtimeEl.value = "powershell";
        else if (fp.endsWith(".py")) runtimeEl.value = "python";
        else if (fp.endsWith(".js") || fp.endsWith(".cjs") || fp.endsWith(".mjs")) runtimeEl.value = "node";
        else if (fp.endsWith(".bat") || fp.endsWith(".cmd")) runtimeEl.value = "cmd";
        else if (fp.endsWith(".sh")) runtimeEl.value = "bash";
        setKind("code");
        codeEl.focus();
        toast("Loaded file contents into codeblock editor.");
      });
    }
    document.querySelectorAll(`[data-runner-prefix="${cfg.prefix}"]`).forEach(btn => {
      btn.addEventListener("click", () => {
        const snip = RUNNER_QUICK_SNIPPETS[btn.dataset.snippet];
        if (!snip) return;
        setKind("code");
        runtimeEl.value = snip.runtime;
        codeEl.value = snip.code;
        codeEl.focus();
      });
    });
    if (clearResBtn) {
      clearResBtn.addEventListener("click", () => {
        wrapEl.hidden = true;
        structuredEl.textContent = "";
        rawEl.textContent = "";
        lastOutputText = "";
      });
    }
    if (saveBtn) {
      saveBtn.addEventListener("click", () => {
        if (typeof openShortcutComposer !== "function") return;
        const prefill = {
          name: targetKind === "file" && fileEl.value.trim()
            ? fileEl.value.trim().split(/[\\/]/).pop()
            : "",
          kind: targetKind,
          runtime: runtimeEl.value || "auto",
          code: targetKind === "code" ? codeEl.value : "",
          filePath: targetKind === "file" ? fileEl.value.trim() : "",
          args: argsEl.value.trim(),
          cwd: cwdEl.value.trim(),
          timeoutMs: Number(timeoutEl.value) || 60000,
          elevated: !!elevEl.checked,
          saveTarget: cfg.prefix === "peer" ? "both" : "here"
        };
        setToolsTab("shortcuts");
        setPage("tools");
        openShortcutComposer(prefill);
      });
    }
    copyBtn.addEventListener("click", async () => {
      try { await copyTextValue(lastOutputText); toast("Execution output copied."); }
      catch { toast("Clipboard is unavailable in this browser.", "error"); }
    });
    bindCodeEditorKeys(codeEl, () => run(true));
    updateFileHint();
    setKind("code");
  }

  const STARTER_AUTOMATION_RECIPES = {
    full_audit: {
      name: "Full PC & Tunnel Checkup",
      description: "Runs system_info, disk_usage, port_owners, and tunnel_diagnostics in parallel.",
      kind: "automation",
      stopOnError: false,
      parallel: true,
      steps: [
        { label: "Hardware & OS", tool: "system_info", args: {} },
        { label: "C: Drive Space", tool: "disk_usage", args: { drive: "C" } },
        { label: "Listening Ports", tool: "port_owners", args: {} },
        { label: "Tunnel & Watchdog", tool: "tunnel_diagnostics", args: {} }
      ]
    },
    desktop_audit: {
      name: "Desktop Files + Disk Check",
      description: "Lists your real Desktop folder (including OneDrive Desktop), checks C: space, and shows host health.",
      kind: "automation",
      stopOnError: false,
      parallel: false,
      steps: [
        { label: "List Desktop", tool: "list_directory", args: { path: "@desktop", depth: 2 } },
        { label: "Check Drive C", tool: "disk_usage", args: { drive: "C" } },
        { label: "System Snapshot", tool: "system_info", args: {} }
      ]
    },
    ps_notify: {
      name: "PowerShell Snapshot + Notify",
      description: "Gathers live system + RAM telemetry via PowerShell and pops a desktop notification.",
      kind: "automation",
      stopOnError: true,
      parallel: false,
      steps: [
        { label: "Host Details", tool: "system_info", args: {} },
        { label: "RAM & Drives PS", tool: "run_code", args: { runtime: "powershell", code: "[PSCustomObject]@{\n  Host = $env:COMPUTERNAME\n  User = $env:USERNAME\n  FreeRAM_GB = [math]::Round((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1MB, 2)\n} | ConvertTo-Json" } },
        { label: "Desktop Alert", tool: "notification", args: { title: "MCPilot Automation", message: "System & RAM snapshot finished." } }
      ]
    },
    proc_net_audit: {
      name: "Processes, Network & Services",
      description: "Checks running processes, network adapters, and Windows services side by side.",
      kind: "automation",
      stopOnError: false,
      parallel: true,
      steps: [
        { label: "Running Processes", tool: "list_processes", args: {} },
        { label: "Network Info", tool: "network_info", args: {} },
        { label: "Services", tool: "service_list", args: {} }
      ]
    },
    screen_notify: {
      name: "Screenshot + Desktop Alert",
      description: "Captures a screenshot on the target PC and fires a desktop notification.",
      kind: "automation",
      stopOnError: true,
      parallel: false,
      steps: [
        { label: "Capture Screen", tool: "screenshot", args: {} },
        { label: "Send Alert", tool: "notification", args: { title: "MCPilot", message: "Screenshot captured cleanly." } }
      ]
    }
  };

  const STARTER_SHORTCUT_TEMPLATES = {
    full_audit: STARTER_AUTOMATION_RECIPES.full_audit,
    sys_health: {
      name: "System & Disk Snapshot",
      description: "Host, OS version, RAM, and drive free space.",
      kind: "code",
      runtime: "powershell",
      code: "[PSCustomObject]@{\n  Host = $env:COMPUTERNAME\n  User = $env:USERNAME\n  FreeRAM_GB = [math]::Round((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1MB, 2)\n  Drives = @(Get-PSDrive -PSProvider FileSystem | Select-Object Name,@{N='FreeGB';E={[math]::Round($_.Free/1GB,1)}})\n} | ConvertTo-Json -Depth 3"
    },
    open_ports: {
      name: "Listening Ports Check",
      description: "Show active local TCP listening ports via MCPilot tool.",
      kind: "tool",
      tool: "port_owners",
      toolArgs: {}
    },
    tunnel_diag: {
      name: "MCPilot & Tunnel Diagnostics",
      description: "Inspect live tunnel protocol, canary latency, and watchdog state.",
      kind: "tool",
      tool: "tunnel_diagnostics",
      toolArgs: {}
    },
    py_env: {
      name: "Python & Node Toolchain Check",
      description: "Check Node.js and Python availability and versions.",
      kind: "code",
      runtime: "node",
      code: "const os = require('os');\nconsole.log(JSON.stringify({ host: os.hostname(), node: process.version, platform: process.platform, arch: process.arch }, null, 2));"
    }
  };

  const lastExecOutputs = { sc: "", peerSc: "", auto: "", peerAuto: "" };

  function syncAutoTargetSelect() {
    const peerReady = Boolean(state.peer && state.peer.online);
    const sel = byId("autoSaveTarget");
    if (sel) {
      sel.options[1].disabled = !peerReady;
      sel.options[2].disabled = !peerReady;
      if (!peerReady && sel.value !== "here") sel.value = "here";
    }
    if (byId("autoTestPeerBtn")) byId("autoTestPeerBtn").disabled = !peerReady;
    refreshAutoStepBrowseSides();
  }

  function getAutoStudioPickerSide() {
    const saveVal = byId("autoSaveTarget") ? byId("autoSaveTarget").value : "here";
    if (saveVal === "pc2" || state.autoSource === "peer") return state.peer?.online ? "peer" : "local";
    return "local";
  }

  function refreshAutoStepBrowseSides() {
    document.querySelectorAll("#autoStepsList .browse-inline-btn").forEach(btn => {
      if (typeof btn._refreshBrowseSide === "function") btn._refreshBrowseSide();
    });
  }

  function setToolsTab(tab) {
    state.toolsTab = ["runner", "shortcuts", "automations"].includes(tab) ? tab : "library";
    const isRunner = state.toolsTab === "runner";
    const isSc = state.toolsTab === "shortcuts";
    const isAuto = state.toolsTab === "automations";
    const isLib = state.toolsTab === "library";
    byId("toolsViewLibrary").classList.toggle("active", isLib);
    byId("toolsViewRunner").classList.toggle("active", isRunner);
    byId("toolsViewShortcuts").classList.toggle("active", isSc);
    if (byId("toolsViewAutomations")) byId("toolsViewAutomations").classList.toggle("active", isAuto);
    byId("toolsViewLibrary").setAttribute("aria-selected", isLib ? "true" : "false");
    byId("toolsViewRunner").setAttribute("aria-selected", isRunner ? "true" : "false");
    byId("toolsViewShortcuts").setAttribute("aria-selected", isSc ? "true" : "false");
    if (byId("toolsViewAutomations")) byId("toolsViewAutomations").setAttribute("aria-selected", isAuto ? "true" : "false");
    byId("toolsLibraryView").hidden = !isLib;
    byId("localRunnerView").hidden = !isRunner;
    byId("localShortcutsView").hidden = !isSc;
    if (byId("localAutomationsView")) byId("localAutomationsView").hidden = !isAuto;
    if (isSc || isAuto) {
      loadLocalShortcuts();
      if (isAuto) {
        ensureDefaultAutoStep();
        renderAutomationsViews();
      }
    }
  }

  function setPeerTab(tab) {
    state.peerTab = ["runner", "shortcuts", "automations"].includes(tab) ? tab : "tools";
    const isRunner = state.peerTab === "runner";
    const isSc = state.peerTab === "shortcuts";
    const isAuto = state.peerTab === "automations";
    const isTools = state.peerTab === "tools";
    byId("peerViewTools").classList.toggle("active", isTools);
    byId("peerViewRunner").classList.toggle("active", isRunner);
    byId("peerViewShortcuts").classList.toggle("active", isSc);
    if (byId("peerViewAutomations")) byId("peerViewAutomations").classList.toggle("active", isAuto);
    byId("peerViewTools").setAttribute("aria-selected", isTools ? "true" : "false");
    byId("peerViewRunner").setAttribute("aria-selected", isRunner ? "true" : "false");
    byId("peerViewShortcuts").setAttribute("aria-selected", isSc ? "true" : "false");
    if (byId("peerViewAutomations")) byId("peerViewAutomations").setAttribute("aria-selected", isAuto ? "true" : "false");
    byId("peerToolsPane").hidden = !isTools;
    byId("peerRunnerPane").hidden = !isRunner;
    byId("peerShortcutsPane").hidden = !isSc;
    if (byId("peerAutomationsPane")) byId("peerAutomationsPane").hidden = !isAuto;
    if (isSc || isAuto) renderShortcutsViews();
  }

  function setScSource(source) {
    state.scSource = source === "peer" && state.peer && state.peer.online ? "peer" : "local";
    byId("scSourceLocal").classList.toggle("active", state.scSource === "local");
    byId("scSourcePeer").classList.toggle("active", state.scSource === "peer");
    if (state.scSource === "peer") loadPeerShortcuts();
    else renderShortcutsViews();
  }

  function setPeerScSource(source) {
    state.peerScSource = source === "peer" && state.peer && state.peer.online ? "peer" : "local";
    byId("peerScSourceLocal").classList.toggle("active", state.peerScSource === "local");
    byId("peerScSourcePeer").classList.toggle("active", state.peerScSource === "peer");
    if (state.peerScSource === "peer") loadPeerShortcuts();
    else renderShortcutsViews();
  }

  function setAutoSource(source) {
    state.autoSource = source === "peer" && state.peer && state.peer.online ? "peer" : "local";
    if (byId("autoSourceLocal")) byId("autoSourceLocal").classList.toggle("active", state.autoSource === "local");
    if (byId("autoSourcePeer")) byId("autoSourcePeer").classList.toggle("active", state.autoSource === "peer");
    refreshAutoStepBrowseSides();
    if (state.autoSource === "peer") loadPeerShortcuts();
    else renderAutomationsViews();
  }

  function setPeerAutoSource(source) {
    state.peerAutoSource = source === "peer" && state.peer && state.peer.online ? "peer" : "local";
    if (byId("peerAutoSourceLocal")) byId("peerAutoSourceLocal").classList.toggle("active", state.peerAutoSource === "local");
    if (byId("peerAutoSourcePeer")) byId("peerAutoSourcePeer").classList.toggle("active", state.peerAutoSource === "peer");
    if (state.peerAutoSource === "peer") loadPeerShortcuts();
    else renderAutomationsViews();
  }

  function getScPickerSide() {
    const saveVal = byId("scSaveTarget")?.value;
    if ((saveVal === "pc2" || state.scSource === "peer") && state.peer?.online) return "peer";
    return "local";
  }

  function syncShortcutTargetSelect() {
    const peerReady = Boolean(state.peer && state.peer.online);
    const sel = byId("scSaveTarget");
    if (sel) {
      sel.options[1].disabled = !peerReady;
      sel.options[2].disabled = !peerReady;
      if (!peerReady && sel.value !== "here") sel.value = "here";
    }
    if (byId("scTestPeerBtn")) byId("scTestPeerBtn").disabled = !peerReady;
    const isPeer = getScPickerSide() === "peer";
    if (byId("scFileBrowseBtn")) byId("scFileBrowseBtn").textContent = isPeer ? "Browse PC2…" : "Browse…";
    if (byId("scCwdBrowseBtn")) byId("scCwdBrowseBtn").textContent = isPeer ? "Browse PC2…" : "Browse…";
    document.querySelectorAll("#scAutoStepsList .browse-inline-btn").forEach(btn => {
      if (typeof btn._refreshBrowseSide === "function") btn._refreshBrowseSide();
    });
  }

  function renderShortcutToolForm(valuesObj) {
    const toolName = byId("scToolSelect")?.value;
    const tool = getAutomationCatalog().find(t => t.name === toolName) || { name: toolName || "ping", description: "", inputSchema: { properties: {}, required: [] } };
    if (byId("scToolDesc")) byId("scToolDesc").textContent = tool.description || "Configure this tool's inputs below.";
    renderSchemaFields(byId("scToolForm"), tool, {
      fieldClass: "schema-field",
      getPickerSide: getScPickerSide,
      values: valuesObj || {},
      hideGuidance: true,
      labelUpper: true,
      emptyTag: "div",
      emptyClass: "empty-state inline-empty",
      emptyText: "This tool takes no inputs — ready to run cleanly.",
      multilineRows: 4
    });
    if (byId("scToolArgs")) byId("scToolArgs").value = JSON.stringify(valuesObj || {}, null, 2);
  }

  function populateShortcutToolsSelect(query) {
    const sel = byId("scToolSelect");
    if (!sel) return;
    const prev = sel.value;
    const q = query !== undefined ? query : (byId("scToolSearch")?.value || "");
    populateGroupedToolSelect(sel, q, prev);
    if (!state.scToolJsonMode) renderShortcutToolForm(defaultStepArgsObj(sel.value));
  }

  function updateShortcutComposerKind() {
    const kind = byId("scKind").value;
    byId("scCodeWrap").hidden = kind !== "code";
    byId("scFileWrap").hidden = kind !== "file";
    byId("scToolWrap").hidden = kind !== "tool";
    byId("scAutoWrap").hidden = kind !== "automation";
    byId("scRuntimeWrap").hidden = kind === "tool" || kind === "automation";
    byId("scExecMetaRow").hidden = kind === "tool" || kind === "automation";
  }

  function defaultStepArgsObj(toolName) {
    const presets = {
      run_code: { runtime: "powershell", code: "Write-Output $env:COMPUTERNAME" },
      execute_command: { command: "hostname" },
      powershell_run: { command: "Get-Date" },
      list_directory: { path: "@desktop", depth: 1 },
      tree_view: { path: "@desktop", depth: 2 },
      search_files: { path: "@desktop", pattern: "*", maxResults: 30 },
      read_files: { path: "" },
      write_file: { path: "@desktop\\note.txt", content: "{{prev}}" },
      copy_file: { source: "", destination: "" },
      move_file: { source: "", destination: "" },
      delete_file: { path: "" },
      fast_compress: { source: "@desktop", destination: "@downloads\\backup.zip" },
      zip_create: { source: "@desktop", destination: "@downloads\\archive.zip" },
      disk_usage: { drive: "C" },
      port_owners: {},
      list_processes: {},
      http_request: { url: "https://mcp.kushalneedsmcp.online/health", method: "GET" },
      download_file: { url: "", destination: "@downloads" },
      open_url: { url: "https://" },
      clipboard_control: { action: "write", text: "{{prev}}" },
      notification: { title: "MCPilot Automation", message: "{{prev}}" },
      screenshot: {},
      transfer_file_tunnel: { action: "pull", overwrite: false }
    };
    return presets[toolName] ? { ...presets[toolName] } : {};
  }

  function getAutomationCatalog() {
    const src = state.tools.length ? state.tools : state.peerTools;
    return src.filter(t => t && !["batch_execute", "batch_call"].includes(t.name));
  }

  function renumberStepList(listEl) {
    if (!listEl) return;
    const rows = Array.from(listEl.children);
    rows.forEach((row, idx) => {
      const numEl = row.querySelector(".sc-step-num");
      if (numEl) numEl.textContent = "STEP " + (idx + 1);
      const upBtn = row.querySelector("[data-step-act='up']");
      const downBtn = row.querySelector("[data-step-act='down']");
      if (upBtn) upBtn.disabled = idx === 0;
      if (downBtn) downBtn.disabled = idx === rows.length - 1;
    });
  }

  function populateGroupedToolSelect(sel, query, currentValue) {
    const catalog = getAutomationCatalog();
    const q = String(query || "").trim().toLowerCase();
    const groups = new Map();
    const matched = catalog.filter(t => !q || `${t.name} ${categoryName(t)} ${t.description || ""}`.toLowerCase().includes(q));
    if (currentValue && !matched.some(t => t.name === currentValue)) {
      const cur = catalog.find(t => t.name === currentValue);
      if (cur) matched.unshift(cur);
    }
    matched.forEach(t => {
      const cat = categoryName(t);
      if (!groups.has(cat)) groups.set(cat, []);
      groups.get(cat).push(t);
    });
    sel.textContent = "";
    Array.from(groups.keys()).sort().forEach(cat => {
      const og = document.createElement("optgroup");
      og.label = cat.toUpperCase();
      groups.get(cat).forEach(t => {
        const opt = document.createElement("option");
        opt.value = t.name;
        const shortDesc = (t.description || "").replace(/\s+/g, " ").trim().slice(0, 52);
        opt.textContent = shortDesc ? `${t.name} — ${shortDesc}${t.description.length > 52 ? "…" : ""}` : t.name;
        og.appendChild(opt);
      });
      sel.appendChild(og);
    });
    if (currentValue && Array.from(sel.options).some(o => o.value === currentValue)) sel.value = currentValue;
    else if (sel.options.length) sel.value = sel.options[0].value;
  }

  function addStepRowToList(listEl, stepData, opts = {}) {
    if (!listEl) return null;
    const getPickerSide = typeof opts.getPickerSide === "function" ? opts.getPickerSide : () => "local";
    const row = document.createElement("div");
    row.className = "auto-step-card";

    const top = document.createElement("div");
    top.className = "auto-step-top";

    const badge = document.createElement("span");
    badge.className = "sc-step-num";
    badge.textContent = "STEP " + (listEl.children.length + 1);

    const labelInput = document.createElement("input");
    labelInput.type = "text";
    labelInput.className = "auto-step-label-input";
    labelInput.maxLength = 120;
    labelInput.placeholder = "Step note (optional)";
    labelInput.value = stepData && typeof stepData.label === "string" ? stepData.label : "";

    const searchInput = document.createElement("input");
    searchInput.type = "search";
    searchInput.className = "auto-step-search";
    searchInput.placeholder = "Search 104 tools…";
    searchInput.setAttribute("aria-label", "Filter tools for this step");

    const sel = document.createElement("select");
    sel.className = "auto-step-select";
    sel.setAttribute("aria-label", "Tool for this step");

    const wantedTool = stepData && stepData.tool ? stepData.tool : (getAutomationCatalog().some(t => t.name === "system_info") ? "system_info" : "ping");
    populateGroupedToolSelect(sel, "", wantedTool);

    const riskBadge = document.createElement("span");
    riskBadge.className = "risk-badge";

    const actions = document.createElement("div");
    actions.className = "auto-step-actions";

    const makeActBtn = (text, title, act, extraCls) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "auto-step-btn" + (extraCls ? " " + extraCls : "");
      b.textContent = text;
      b.title = title;
      b.dataset.stepAct = act;
      return b;
    };
    const upBtn = makeActBtn("↑", "Move step up", "up");
    const downBtn = makeActBtn("↓", "Move step down", "down");
    const dupBtn = makeActBtn("⧉", "Duplicate step", "dup");
    const jsonToggleBtn = makeActBtn("{}", "Toggle form / JSON mode", "json");
    const rmBtn = makeActBtn("✕", "Remove step", "rm", "danger");
    actions.append(upBtn, downBtn, dupBtn, jsonToggleBtn, rmBtn);

    top.append(badge, labelInput, searchInput, sel, riskBadge, actions);

    const descEl = document.createElement("p");
    descEl.className = "auto-step-desc";

    const fieldsWrap = document.createElement("div");
    fieldsWrap.className = "auto-step-fields";

    const jsonArea = document.createElement("textarea");
    jsonArea.className = "json-editor sc-step-args auto-step-json";
    jsonArea.spellcheck = false;
    jsonArea.hidden = true;
    bindCodeEditorKeys(jsonArea);

    let jsonMode = false;
    let cachedArgs = stepData && stepData.args && typeof stepData.args === "object"
      ? stepData.args
      : defaultStepArgsObj(sel.value || wantedTool);

    const findCurrentTool = () => {
      const tName = sel.value || wantedTool;
      return getAutomationCatalog().find(t => t.name === tName) || { name: tName, description: "", inputSchema: { properties: {}, required: [] } };
    };

    const renderStepBody = (valuesObj) => {
      const tool = findCurrentTool();
      const risk = riskClass(tool);
      riskBadge.className = "risk-badge" + (risk === "standard" ? " standard" : risk === "high" ? " high" : "");
      riskBadge.textContent = risk === "low" ? "READ ONLY" : risk === "high" ? "HIGH IMPACT" : "CHANGES STATE";
      descEl.textContent = tool.description || "Configure this tool's inputs below.";
      renderSchemaFields(fieldsWrap, tool, {
        fieldClass: "schema-field",
        getPickerSide,
        values: valuesObj || {},
        hideGuidance: true,
        labelUpper: true,
        emptyTag: "div",
        emptyClass: "empty-state inline-empty",
        emptyText: "No inputs needed — ready to run cleanly.",
        multilineRows: 4
      });
      jsonArea.value = JSON.stringify(valuesObj || {}, null, 2);
    };

    row._readArgs = () => {
      const tool = findCurrentTool();
      return collectSchemaFields(tool, {
        container: fieldsWrap,
        jsonEl: jsonArea,
        jsonMode,
        jsonErrorText: "Invalid JSON arguments."
      });
    };

    row._readStep = () => {
      const toolName = sel.value || wantedTool;
      const args = row._readArgs();
      const lbl = labelInput.value.trim();
      return lbl ? { tool: toolName, args, label: lbl } : { tool: toolName, args };
    };

    row._refreshCatalog = () => {
      const curTool = sel.value || wantedTool;
      let curVals = cachedArgs;
      try { curVals = row._readArgs(); } catch {}
      populateGroupedToolSelect(sel, searchInput.value, curTool);
      if (!jsonMode) renderStepBody(curVals);
    };

    searchInput.addEventListener("input", () => {
      populateGroupedToolSelect(sel, searchInput.value, sel.value);
    });

    sel.addEventListener("change", () => {
      const nextDefaults = defaultStepArgsObj(sel.value);
      jsonMode = false;
      fieldsWrap.hidden = false;
      jsonArea.hidden = true;
      jsonToggleBtn.textContent = "{}";
      cachedArgs = nextDefaults;
      renderStepBody(cachedArgs);
    });

    jsonToggleBtn.addEventListener("click", () => {
      if (!jsonMode) {
        try { jsonArea.value = JSON.stringify(row._readArgs(), null, 2); }
        catch { jsonArea.value = JSON.stringify(cachedArgs || {}, null, 2); }
        jsonMode = true;
        fieldsWrap.hidden = true;
        jsonArea.hidden = false;
        jsonToggleBtn.textContent = "Form";
      } else {
        let parsed;
        try { parsed = JSON.parse(jsonArea.value || "{}"); }
        catch { toast("Fix invalid JSON before switching back to Form view.", "error"); return; }
        if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") {
          toast("Step arguments must be a JSON object.", "error");
          return;
        }
        cachedArgs = parsed;
        jsonMode = false;
        fieldsWrap.hidden = false;
        jsonArea.hidden = true;
        jsonToggleBtn.textContent = "{}";
        renderStepBody(cachedArgs);
      }
    });

    upBtn.addEventListener("click", () => {
      const prev = row.previousElementSibling;
      if (prev) { listEl.insertBefore(row, prev); renumberStepList(listEl); }
    });
    downBtn.addEventListener("click", () => {
      const next = row.nextElementSibling;
      if (next) { listEl.insertBefore(next, row); renumberStepList(listEl); }
    });
    dupBtn.addEventListener("click", () => {
      let snapArgs = {};
      try { snapArgs = row._readArgs(); } catch {}
      const clone = addStepRowToList(listEl, { tool: sel.value, args: snapArgs, label: labelInput.value.trim() }, opts);
      if (clone && row.nextSibling) listEl.insertBefore(clone, row.nextSibling);
      renumberStepList(listEl);
    });
    rmBtn.addEventListener("click", () => {
      row.remove();
      renumberStepList(listEl);
    });

    renderStepBody(cachedArgs);
    row.append(top, descEl, fieldsWrap, jsonArea);
    listEl.appendChild(row);
    renumberStepList(listEl);
    return row;
  }

  function addAutomationStepRow(stepData) {
    return addStepRowToList(byId("scAutoStepsList"), stepData, {
      getPickerSide: () => (byId("scSaveTarget")?.value === "pc2" || state.scSource === "peer") && state.peer?.online ? "peer" : "local"
    });
  }

  function addStudioStepRow(stepData) {
    return addStepRowToList(byId("autoStepsList"), stepData, { getPickerSide: getAutoStudioPickerSide });
  }

  function ensureDefaultAutoStep() {
    const list = byId("autoStepsList");
    if (list && !list.children.length) addStudioStepRow({ tool: "system_info", args: {} });
  }

  function refreshOpenAutomationStepCatalogs() {
    ["autoStepsList", "scAutoStepsList"].forEach(id => {
      const list = byId(id);
      if (!list) return;
      Array.from(list.children).forEach(row => {
        if (typeof row._refreshCatalog === "function") row._refreshCatalog();
      });
    });
  }

  function collectAutomationStepsFrom(listEl) {
    const rows = Array.from(listEl ? listEl.children : []);
    if (!rows.length) throw new Error("Add at least one step to the automation.");
    return rows.map((row, idx) => {
      try {
        if (typeof row._readStep === "function") return row._readStep();
        throw new Error("Step row is invalid.");
      } catch (err) {
        throw new Error(`Step ${idx + 1}: ${err.message}`);
      }
    });
  }

  function collectAutomationSteps() {
    return collectAutomationStepsFrom(byId("scAutoStepsList"));
  }

  function openShortcutComposer(prefill) {
    const data = prefill || {};
    state.editingShortcutId = data.id || null;
    byId("scComposerTitle").textContent = data.id ? `Edit shortcut: ${data.name || ""}` : "New shortcut";
    byId("scName").value = data.name || "";
    byId("scDescription").value = data.description || "";
    byId("scKind").value = ["code", "file", "tool", "automation"].includes(data.kind) ? data.kind : "code";
    byId("scRuntime").value = data.runtime || "auto";
    byId("scCode").value = data.code || "";
    byId("scFilePath").value = data.filePath || "";
    byId("scArgs").value = typeof data.args === "string" ? data.args : "";
    byId("scCwd").value = data.cwd || "";
    byId("scTimeout").value = String(data.timeoutMs || 60000);
    byId("scElevated").checked = Boolean(data.elevated);
    if (byId("scToolSearch")) byId("scToolSearch").value = "";
    populateGroupedToolSelect(byId("scToolSelect"), "", data.tool || byId("scToolSelect").value);
    const toolVals = data.toolArgs && typeof data.toolArgs === "object" ? data.toolArgs : {};
    state.scToolJsonMode = false;
    if (byId("scToolForm")) byId("scToolForm").hidden = false;
    if (byId("scToolArgs")) byId("scToolArgs").hidden = true;
    if (byId("scToolJsonToggle")) byId("scToolJsonToggle").textContent = "{} JSON";
    renderShortcutToolForm(toolVals);

    byId("scAutoStop").checked = data.stopOnError !== false;
    byId("scAutoParallel").checked = data.parallel === true;
    byId("scAutoStepsList").textContent = "";
    const stepItems = Array.isArray(data.steps) && data.steps.length ? data.steps : [{ tool: "system_info", args: {} }];
    stepItems.forEach(s => addAutomationStepRow(s));

    const peerReady = Boolean(state.peer && state.peer.online);
    const saveTargetSel = byId("scSaveTarget");
    const desiredTarget = data.saveTarget || (state.scSource === "peer" && peerReady ? "pc2" : "here");
    saveTargetSel.value = (!peerReady && desiredTarget !== "here") ? "here" : desiredTarget;
    syncShortcutTargetSelect();
    updateShortcutComposerKind();
    byId("scComposerCard").hidden = false;
    byId("scComposerCard").scrollIntoView({ behavior: "smooth", block: "nearest" });
    byId("scName").focus();
  }

  function openAutomationStudio(prefill) {
    const data = prefill || {};
    state.editingAutoId = data.id || null;
    if (byId("autoBuilderTitle")) {
      byId("autoBuilderTitle").textContent = data.id ? `Edit automation: ${data.name || ""}` : "Visual Automation Builder";
    }
    byId("autoName").value = data.name || "";
    byId("autoDescription").value = data.description || "";
    byId("autoStop").checked = data.stopOnError !== false;
    byId("autoParallel").checked = data.parallel === true;
    byId("autoElevated").checked = Boolean(data.elevated);
    byId("autoStepsList").textContent = "";
    const stepItems = Array.isArray(data.steps) && data.steps.length ? data.steps : [{ tool: "system_info", args: {} }];
    stepItems.forEach(s => addStudioStepRow(s));

    syncAutoTargetSelect();
    const peerReady = Boolean(state.peer && state.peer.online);
    const desiredTarget = data.saveTarget || (state.autoSource === "peer" && peerReady ? "pc2" : "here");
    byId("autoSaveTarget").value = (!peerReady && desiredTarget !== "here") ? "here" : desiredTarget;
    refreshAutoStepBrowseSides();
    byId("autoBuilderCard").hidden = false;
    if (byId("autoCancelButton")) byId("autoCancelButton").textContent = "Hide studio";
    byId("autoBuilderCard").scrollIntoView({ behavior: "smooth", block: "nearest" });
    byId("autoName").focus();
  }

  function buildAutomationPayloadFromStudio(requireName) {
    const name = byId("autoName").value.trim() || (requireName ? "" : "Quick Unsaved Automation");
    if (requireName && !name) throw new Error("Enter an automation name before saving.");
    const steps = collectAutomationStepsFrom(byId("autoStepsList"));
    return {
      ...(state.editingAutoId ? { id: state.editingAutoId } : {}),
      name,
      description: byId("autoDescription").value.trim(),
      kind: "automation",
      steps,
      stopOnError: !!byId("autoStop").checked,
      parallel: !!byId("autoParallel").checked,
      elevated: !!byId("autoElevated").checked
    };
  }

  async function runStudioAutomation(targetHost) {
    let payload;
    try {
      payload = buildAutomationPayloadFromStudio(false);
    } catch (err) {
      toast(err.message, "error");
      return;
    }
    const outCfg = { wrapId: "autoResultWrap", labelId: "autoResultLabel", durId: "autoResultDuration", structId: "autoStructuredResult", rawId: "autoRawResult", outKey: "auto" };
    await executeShortcut(payload, targetHost, outCfg);
  }

  async function saveAutomationFromStudio(event) {
    event.preventDefault();
    let payload;
    try {
      payload = buildAutomationPayloadFromStudio(true);
    } catch (err) {
      toast(err.message, "error");
      return;
    }
    const saveTarget = byId("autoSaveTarget").value;
    const btn = byId("autoSaveButton");
    btn.disabled = true;
    try {
      if (saveTarget === "here" || saveTarget === "both") {
        const res = await saveShortcutToEndpoint("/api/shortcuts", payload);
        if (Array.isArray(res.shortcuts)) state.shortcuts = res.shortcuts;
      }
      if (saveTarget === "pc2" || saveTarget === "both") {
        if (!state.peer || !state.peer.online) throw new Error("PC2 is offline.");
        const res = await saveShortcutToEndpoint("/api/peer/shortcuts", payload);
        if (Array.isArray(res.shortcuts)) state.peerShortcuts = res.shortcuts;
      }
      state.editingAutoId = null;
      if (byId("autoBuilderTitle")) byId("autoBuilderTitle").textContent = "Visual Automation Builder";
      renderShortcutsViews();
      toast(saveTarget === "both" ? "Automation saved on both PC1 and PC2." : (saveTarget === "pc2" ? "Automation saved on PC2." : "Automation saved on this PC."));
    } catch (error) {
      toast(error.message, "error");
    } finally {
      btn.disabled = false;
    }
  }

  async function loadLocalShortcuts() {
    try {
      const res = await api("/api/shortcuts");
      state.shortcuts = Array.isArray(res.shortcuts) ? res.shortcuts : [];
      renderShortcutsViews();
    } catch (error) {
      if (state.authenticated) toast(error.message, "error");
    }
  }

  async function loadPeerShortcuts() {
    if (!state.peer || !state.peer.online) return;
    try {
      const res = await api("/api/peer/shortcuts");
      state.peerShortcuts = Array.isArray(res.shortcuts) ? res.shortcuts : [];
      renderShortcutsViews();
    } catch (error) {
      toast("PC2 shortcuts: " + error.message, "error");
    }
  }

  async function saveShortcutToEndpoint(endpoint, payload) {
    return await api(endpoint, { method: "POST", body: payload });
  }

  function collectShortcutToolArgs() {
    const toolName = byId("scToolSelect")?.value;
    const tool = getAutomationCatalog().find(t => t.name === toolName) || { name: toolName || "ping", inputSchema: { properties: {}, required: [] } };
    return collectSchemaFields(tool, {
      container: byId("scToolForm"),
      jsonEl: byId("scToolArgs"),
      jsonMode: state.scToolJsonMode,
      jsonErrorText: "Tool arguments must be a valid JSON object."
    });
  }

  function buildShortcutPayloadFromForm(requireName) {
    const kind = byId("scKind").value;
    const name = byId("scName").value.trim() || (requireName ? "" : "Quick Unsaved Shortcut");
    if (requireName && !name) throw new Error("Enter a shortcut name.");
    const payload = {
      ...(state.editingShortcutId ? { id: state.editingShortcutId } : {}),
      name,
      description: byId("scDescription").value.trim(),
      kind,
      elevated: !!byId("scElevated").checked
    };
    if (kind === "automation") {
      payload.steps = collectAutomationSteps();
      payload.stopOnError = !!byId("scAutoStop").checked;
      payload.parallel = !!byId("scAutoParallel").checked;
    } else if (kind === "tool") {
      payload.tool = byId("scToolSelect").value;
      payload.toolArgs = collectShortcutToolArgs();
    } else {
      payload.runtime = byId("scRuntime").value || "auto";
      payload.args = byId("scArgs").value.trim();
      payload.cwd = byId("scCwd").value.trim();
      payload.timeoutMs = Number(byId("scTimeout").value) || 60000;
      if (kind === "code") {
        payload.code = byId("scCode").value;
        if (!payload.code.trim()) throw new Error("Enter codeblock contents.");
      } else {
        payload.filePath = byId("scFilePath").value.trim();
        if (!payload.filePath) throw new Error("Enter a script file path.");
      }
    }
    return payload;
  }

  async function testShortcutFromComposer(targetHost) {
    let payload;
    try { payload = buildShortcutPayloadFromForm(false); }
    catch (err) { toast(err.message, "error"); return; }
    const outCfg = { wrapId: "scResultWrap", labelId: "scResultLabel", durId: "scResultDuration", structId: "scStructuredResult", rawId: "scRawResult", outKey: "sc" };
    await executeShortcut(payload, targetHost, outCfg);
  }

  async function saveShortcutFromForm(event) {
    event.preventDefault();
    let payload;
    try { payload = buildShortcutPayloadFromForm(true); }
    catch (err) { toast(err.message, "error"); return; }

    const saveTarget = byId("scSaveTarget").value;
    const btn = byId("scSaveButton");
    btn.disabled = true;
    try {
      if (saveTarget === "here" || saveTarget === "both") {
        const res = await saveShortcutToEndpoint("/api/shortcuts", payload);
        if (Array.isArray(res.shortcuts)) state.shortcuts = res.shortcuts;
      }
      if (saveTarget === "pc2" || saveTarget === "both") {
        if (!state.peer || !state.peer.online) throw new Error("PC2 is offline.");
        const res = await saveShortcutToEndpoint("/api/peer/shortcuts", payload);
        if (Array.isArray(res.shortcuts)) state.peerShortcuts = res.shortcuts;
      }
      byId("scComposerCard").hidden = true;
      state.editingShortcutId = null;
      renderShortcutsViews();
      toast(saveTarget === "both" ? "Shortcut saved on both PC1 and PC2." : (saveTarget === "pc2" ? "Shortcut saved on PC2." : "Shortcut saved on this PC."));
    } catch (error) {
      toast(error.message, "error");
    } finally {
      btn.disabled = false;
    }
  }

  async function deleteShortcutItem(sc, source) {
    const label = source === "peer" ? "PC2" : "this PC";
    if (!await askConfirmation("Delete shortcut?", `Remove "${sc.name}" from ${label}?`, "Delete", true)) return;
    try {
      const endpoint = (source === "peer" ? "/api/peer/shortcuts/" : "/api/shortcuts/") + encodeURIComponent(sc.id);
      const res = await api(endpoint, { method: "DELETE" });
      if (source === "peer") state.peerShortcuts = Array.isArray(res.shortcuts) ? res.shortcuts : state.peerShortcuts.filter(x => x.id !== sc.id);
      else state.shortcuts = Array.isArray(res.shortcuts) ? res.shortcuts : state.shortcuts.filter(x => x.id !== sc.id);
      renderShortcutsViews();
      toast(`Removed "${sc.name}".`);
    } catch (error) {
      toast(error.message, "error");
    }
  }

  async function syncShortcutCopy(sc, direction) {
    try {
      const copyPayload = Object.assign({}, sc);
      if (direction === "to_peer") {
        const res = await saveShortcutToEndpoint("/api/peer/shortcuts", copyPayload);
        if (Array.isArray(res.shortcuts)) state.peerShortcuts = res.shortcuts;
        toast(`Synced "${sc.name}" to PC2.`);
      } else {
        const res = await saveShortcutToEndpoint("/api/shortcuts", copyPayload);
        if (Array.isArray(res.shortcuts)) state.shortcuts = res.shortcuts;
        toast(`Saved "${sc.name}" onto this PC.`);
      }
      renderShortcutsViews();
    } catch (error) {
      toast(error.message, "error");
    }
  }

  function shortcutToCallPayload(sc) {
    if (sc.kind === "automation") {
      const calls = (Array.isArray(sc.steps) ? sc.steps : []).map(s => {
        const lbl = typeof s.label === "string" && s.label.trim() ? { label: s.label.trim() } : {};
        if (sc.elevated && s.tool === "run_code" && s.args && s.args.elevated === undefined) {
          return { ...lbl, tool: s.tool, args: { ...s.args, elevated: true } };
        }
        return { ...lbl, tool: s.tool, args: s.args || {} };
      });
      return {
        tool: "batch_execute",
        args: {
          calls,
          stop_on_error: sc.stopOnError !== false,
          parallel: sc.parallel === true
        }
      };
    }
    if (sc.kind === "tool") {
      return { tool: sc.tool, args: sc.toolArgs && typeof sc.toolArgs === "object" ? sc.toolArgs : {} };
    }
    const args = {
      runtime: sc.runtime || "auto",
      elevated: !!sc.elevated,
      timeout_ms: Number(sc.timeoutMs) || 60000
    };
    if (sc.args) args.args = sc.args;
    if (sc.cwd) args.cwd = sc.cwd;
    if (sc.kind === "file") args.file_path = sc.filePath;
    else args.code = sc.code;
    return { tool: "run_code", args };
  }

  async function executeShortcut(sc, targetHost, outputCfg, allowRetry = true) {
    const isPeer = targetHost === "pc2";
    if (isPeer && (!state.peer || !state.peer.online)) {
      toast("PC2 is not connected.", "error");
      return;
    }
    const callPayload = shortcutToCallPayload(sc);
    if (allowRetry) {
      const targetLabel = isPeer ? "PC2" : "This PC";
      const ok = await askConfirmation(
        `Run "${sc.name}" on ${targetLabel}?`,
        `${sc.description || sc.name}\n\nTarget: ${targetLabel} · Action: ${callPayload.tool}${sc.elevated ? " (Elevated)" : ""}`,
        `Run on ${targetLabel}`,
        !!sc.elevated || sc.kind !== "tool"
      );
      if (!ok) return;
    }

    const wrap = byId(outputCfg.wrapId);
    const labelEl = byId(outputCfg.labelId);
    const durEl = byId(outputCfg.durId);
    const structEl = byId(outputCfg.structId);
    const rawEl = byId(outputCfg.rawId);
    const outKey = outputCfg.outKey || (outputCfg.wrapId === "scResultWrap" ? "sc" : "peerSc");
    const started = performance.now();
    wrap.hidden = false;
    labelEl.textContent = `${sc.name} · ${isPeer ? "PC2" : "THIS PC"}`;
    structEl.hidden = true;
    rawEl.hidden = false;
    rawEl.textContent = `Running "${sc.name}" on ${isPeer ? "PC2" : "this PC"}…`;

    try {
      const endpoint = isPeer ? "/api/peer/call" : "/api/call";
      const res = await api(endpoint, { method: "POST", body: callPayload });
      const text = res.content != null ? String(res.content) : JSON.stringify(res, null, 2);
      let batchHasFail = false;
      try {
        const b = JSON.parse(text);
        if (b && b.batchSummary && Number(b.batchSummary.failed || 0) > 0) batchHasFail = true;
      } catch {}
      const isErr = Boolean(res.isError || res.ok === false || batchHasFail);
      durEl.textContent = Math.round(performance.now() - started) + " ms";
      lastExecOutputs[outKey] = text;
      renderExecutionOutput({ structuredEl: structEl, rawEl, text, isError: isErr });

      if (allowRetry && isErr && /ADMIN_MODE_REQUIRED/i.test(text) && !isPeer) {
        const unlock = await askConfirmation("Admin Mode required", "This workflow requires Admin Mode on this PC. Unlock Admin Mode and retry?", "Unlock & run", true);
        if (unlock && await adminToggle(true)) {
          return await executeShortcut(sc, targetHost, outputCfg, false);
        }
      }
      toast(isErr ? `"${sc.name}" returned errors.` : `"${sc.name}" completed on ${isPeer ? "PC2" : "this PC"}.`, isErr ? "error" : "success");
      loadLogs();
    } catch (error) {
      durEl.textContent = Math.round(performance.now() - started) + " ms";
      lastExecOutputs[outKey] = error.message;
      renderExecutionOutput({ structuredEl: structEl, rawEl, text: error.message, isError: true });
      toast(error.message, "error");
    }
  }

  function renderShortcutsListInto(containerEl, list, source, isPeerCard, opts = {}) {
    containerEl.textContent = "";
    const queryEl = byId(opts.searchInputId || (isPeerCard ? "peerScSearch" : "scSearch"));
    const q = (queryEl ? queryEl.value : "").trim().toLowerCase();
    const baseList = typeof opts.filterFn === "function" ? (list || []).filter(opts.filterFn) : (list || []);
    const filtered = baseList.filter(sc => {
      if (!q) return true;
      const stepText = Array.isArray(sc.steps) ? sc.steps.map(s => `${s.tool} ${s.label || ""}`).join(" ") : "";
      return `${sc.name} ${sc.description || ""} ${sc.kind} ${sc.runtime || ""} ${sc.tool || ""} ${sc.filePath || ""} ${stepText}`.toLowerCase().includes(q);
    });
    if (!filtered.length) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = baseList.length
        ? (opts.noMatchText || "No saved items match this search.")
        : (opts.emptyText || "No saved shortcuts yet. Create one or load a template above.");
      containerEl.appendChild(empty);
      return;
    }

    const peerOnline = Boolean(state.peer && state.peer.online);
    const outCfg = opts.outCfg || (isPeerCard
      ? { wrapId: "peerScResultWrap", labelId: "peerScResultLabel", durId: "peerScResultDuration", structId: "peerScStructuredResult", rawId: "peerScRawResult", outKey: "peerSc" }
      : { wrapId: "scResultWrap", labelId: "scResultLabel", durId: "scResultDuration", structId: "scStructuredResult", rawId: "scRawResult", outKey: "sc" });

    filtered.forEach(sc => {
      const card = document.createElement("article");
      card.className = "sc-card";

      const head = document.createElement("div");
      head.className = "sc-card-head";
      const title = document.createElement("h3");
      title.className = "sc-card-title";
      title.textContent = sc.name;
      const badges = document.createElement("div");
      badges.className = "sc-card-badges";
      const kindB = document.createElement("span");
      kindB.className = "sc-badge";
      kindB.textContent = sc.kind === "automation"
        ? `AUTO · ${(sc.steps || []).length} STEPS`
        : (sc.kind === "tool" ? "TOOL" : (sc.kind === "file" ? "FILE" : (sc.runtime || "CODE").toUpperCase()));
      badges.appendChild(kindB);
      if (sc.elevated) {
        const adm = document.createElement("span");
        adm.className = "sc-badge admin";
        adm.textContent = "ADMIN";
        badges.appendChild(adm);
      }
      head.append(title, badges);
      card.appendChild(head);

      if (sc.description) {
        const desc = document.createElement("p");
        desc.className = "sc-card-desc";
        desc.textContent = sc.description;
        card.appendChild(desc);
      }

      const snip = document.createElement("pre");
      snip.className = "sc-card-snippet";
      snip.textContent = sc.kind === "automation"
        ? (sc.steps || []).map((s, idx) => `${idx + 1}. ${s.label || s.tool}`).join(sc.parallel ? "  ||  " : "  →  ")
        : (sc.kind === "tool"
          ? `${sc.tool}(${JSON.stringify(sc.toolArgs || {})})`
          : (sc.kind === "file" ? sc.filePath + (sc.args ? " " + sc.args : "") : sc.code));
      card.appendChild(snip);

      const actions = document.createElement("div");
      actions.className = "sc-card-actions";

      if (!isPeerCard) {
        const runHereBtn = document.createElement("button");
        runHereBtn.type = "button";
        runHereBtn.className = "primary-button";
        runHereBtn.textContent = "▶ Run here";
        runHereBtn.addEventListener("click", () => executeShortcut(sc, "local", outCfg));
        actions.appendChild(runHereBtn);
      }

      const runPeerBtn = document.createElement("button");
      runPeerBtn.type = "button";
      runPeerBtn.className = isPeerCard ? "primary-button" : "secondary-button";
      runPeerBtn.textContent = "⇄ Run on PC2";
      runPeerBtn.disabled = !peerOnline;
      runPeerBtn.addEventListener("click", () => executeShortcut(sc, "pc2", outCfg));
      actions.appendChild(runPeerBtn);

      if (peerOnline) {
        const syncBtn = document.createElement("button");
        syncBtn.type = "button";
        syncBtn.className = "secondary-button";
        syncBtn.textContent = source === "local" ? "⇅ Sync → PC2" : "⬇ Save local";
        syncBtn.addEventListener("click", () => syncShortcutCopy(sc, source === "local" ? "to_peer" : "to_local"));
        actions.appendChild(syncBtn);
      }

      const spacer = document.createElement("span");
      spacer.className = "sc-card-spacer";
      actions.appendChild(spacer);

      const dupBtn = document.createElement("button");
      dupBtn.type = "button";
      dupBtn.className = "text-button";
      dupBtn.title = "Clone into composer";
      dupBtn.textContent = "⧉ Clone";
      dupBtn.addEventListener("click", () => {
        const clone = { ...sc, name: `${sc.name} (Copy)`, saveTarget: source === "peer" ? "pc2" : "here" };
        delete clone.id;
        setPage("tools");
        if (sc.kind === "automation") {
          setToolsTab("automations");
          openAutomationStudio(clone);
        } else {
          setToolsTab("shortcuts");
          openShortcutComposer(clone);
        }
      });

      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "text-button";
      editBtn.textContent = sc.kind === "automation" ? "Edit flow" : "Edit";
      editBtn.addEventListener("click", () => {
        if (sc.kind === "automation") {
          setToolsTab("automations");
          setPage("tools");
          openAutomationStudio({ ...sc, saveTarget: source === "peer" ? "pc2" : "here" });
        } else {
          setToolsTab("shortcuts");
          setPage("tools");
          openShortcutComposer({ ...sc, saveTarget: source === "peer" ? "pc2" : "here" });
        }
      });

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "text-button";
      delBtn.textContent = "Delete";
      delBtn.addEventListener("click", () => deleteShortcutItem(sc, source));

      actions.append(dupBtn, editBtn, delBtn);
      card.appendChild(actions);
      containerEl.appendChild(card);
    });
  }

  function renderAutomationsViews() {
    const autoListEl = byId("autoList");
    if (autoListEl) {
      const src = state.autoSource === "peer" && state.peer?.online ? state.peerShortcuts : state.shortcuts;
      renderShortcutsListInto(autoListEl, src, state.autoSource, false, {
        filterFn: item => item.kind === "automation",
        searchInputId: "autoSearch",
        emptyText: "No saved automations yet. Build your steps visually above and click Save automation (or Test right away).",
        noMatchText: "No saved automations match your filter.",
        outCfg: { wrapId: "autoResultWrap", labelId: "autoResultLabel", durId: "autoResultDuration", structId: "autoStructuredResult", rawId: "autoRawResult", outKey: "auto" }
      });
    }
    const peerAutoListEl = byId("peerAutoList");
    if (peerAutoListEl) {
      const pSrc = state.peerAutoSource === "peer" && state.peer?.online ? state.peerShortcuts : state.shortcuts;
      renderShortcutsListInto(peerAutoListEl, pSrc, state.peerAutoSource, true, {
        filterFn: item => item.kind === "automation",
        searchInputId: "peerAutoSearch",
        emptyText: "No saved automations yet. Click '+ Build Automation for PC2' to chain tools visually.",
        noMatchText: "No automations match your search.",
        outCfg: { wrapId: "peerAutoResultWrap", labelId: "peerAutoResultLabel", durId: "peerAutoResultDuration", structId: "peerAutoStructuredResult", rawId: "peerAutoRawResult", outKey: "peerAuto" }
      });
    }
  }

  function renderShortcutsViews() {
    const localListEl = byId("scList");
    if (localListEl) {
      const src = state.scSource === "peer" && state.peer?.online ? state.peerShortcuts : state.shortcuts;
      renderShortcutsListInto(localListEl, src, state.scSource, false, {
        filterFn: state.scFilter === "all" ? null : (item => item.kind === state.scFilter)
      });
    }
    const peerListEl = byId("peerScList");
    if (peerListEl) {
      const pSrc = state.peerScSource === "peer" && state.peer?.online ? state.peerShortcuts : state.shortcuts;
      renderShortcutsListInto(peerListEl, pSrc, state.peerScSource, true, {
        filterFn: state.peerScFilter === "all" ? null : (item => item.kind === state.peerScFilter)
      });
    }
    renderAutomationsViews();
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
    const remoteBase = (state.status && state.status.tunnel && state.status.tunnel.tunnelUrl) || "https://mcp.kushalneedsmcp.online";
    const endpoint = window.location.origin + "/mcp";
    const remoteEndpoint = remoteBase + "/mcp";
    if (kind === "setup") {
      return [
        "MCPilot connection notes",
        "Control room (this browser): " + window.location.origin + "/app",
        "MCP endpoint (this browser): " + endpoint,
        "Public MCP subdomain endpoint: " + remoteEndpoint,
        "Public portal / installer: " + remoteBase + "/download",
        "This MCP server uses Streamable HTTP at /mcp. On the same PC, MCPilot can also be launched in stdio mode using the local mcpilot.cjs file.",
        "For a remote/public endpoint, connect with an MCP client that supports OAuth 2.1 discovery and browser sign-in. Do not paste or store the MCPilot server key in prompts, browser storage, or shared config.",
        "PC2 is configured separately in the PC2 area; remote calls and file transfers require PC2 to be online.",
        "Start MCPilot and its watchdog: run StartMCPilot.vbs from the parent Utils~ folder. Stop from this local control room (or Ops desk), or run kill-mcpilot.vbs from that folder. The public remote control room cannot stop services or switch tunnel mode."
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

  function renderOAuthClientsInto(container, clients, errorMessage) {
    if (!container) return;
    container.textContent = "";
    if (errorMessage) {
      const empty = document.createElement("div");
      empty.className = "oauth-client-empty error-text";
      empty.textContent = errorMessage;
      container.appendChild(empty);
      return;
    }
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
  }

  async function loadOAuthClients() {
    const modalList = byId("oauthClientsList");
    const opsList = byId("opsOAuthClientsList");
    try {
      const data = await api("/api/oauth/clients");
      const clients = Array.isArray(data.clients) ? data.clients : [];
      renderOAuthClientsInto(modalList, clients, null);
      renderOAuthClientsInto(opsList, clients, null);
    } catch (error) {
      renderOAuthClientsInto(modalList, [], error.message);
      renderOAuthClientsInto(opsList, [], error.message);
    }
  }

  async function digestBlob(blob) {
    if (!window.crypto || !window.crypto.subtle) return "";
    const digest = await window.crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
    return Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, "0")).join("");
  }

  function sendUploadChunk(blob, target, transferId, offset, totalSize, mode, finalChunk, overwrite, sourceFileName) {
    return new Promise(async (resolve, reject) => {
      const chunkSha = await digestBlob(blob).catch(() => "");
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/upload?mode=" + encodeURIComponent(mode) + "&offset=" + offset);
      xhr.withCredentials = true;
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.setRequestHeader("X-Target-Path", target);
      if (sourceFileName) xhr.setRequestHeader("X-Source-Name", encodeURIComponent(sourceFileName));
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
    let target = byId("uploadPath").value.trim();
    if (!file || !target) return;
    let overwrite = false;
    try {
      const info = await api("/api/file-info?path=" + encodeURIComponent(target));
      if (info.isDirectory) {
        target = joinHostDirAndName(info.path || target, file.name);
        byId("uploadPath").value = target;
        try {
          const joinedInfo = await api("/api/file-info?path=" + encodeURIComponent(target));
          overwrite = joinedInfo.exists === true;
        } catch (err2) {
          if (!/not found/i.test(err2.message)) { toast(err2.message, "error"); return; }
        }
      } else {
        target = info.path || target;
        overwrite = info.exists === true;
      }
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
        finalResult = await sendUploadChunk(chunk, target, transferId, offset, Math.max(file.size, 1), offset === 0 ? "write" : "append", finalChunk, overwrite, file.name);
        offset = end;
        if (file.size === 0) break;
      }
      const savedAt = (finalResult && finalResult.path) || target;
      byId("uploadPath").value = savedAt;
      byId("uploadStatus").textContent = "Upload complete";
      byId("uploadPercent").textContent = "100%";
      byId("uploadBar").style.width = "100%";
      byId("uploadResult").textContent = formatBytes((finalResult && finalResult.totalFileSize) || file.size) + " saved to " + savedAt + " · SHA-256 " + ((finalResult && finalResult.sha256) || "verified");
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
      await triggerBrowserDownload(target, result);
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
    await Promise.allSettled([loadStatus(), loadTools(), loadLogs(), loadLocalShortcuts()]);
    state.statusTimer = window.setInterval(() => {
      if (state.authenticated) loadStatus();
    }, 20000);
    state.opsTimer = window.setInterval(() => {
      if (state.authenticated && state.page === "ops") {
        loadOpsSessions();
        loadOpsLogs();
      }
    }, 12000);
    startLogPolling();
    setPage(state.page);
  }

  const fsPickerState = {
    side: "local",
    mode: "any",
    pairedFileName: "",
    onPick: null,
    currentPath: "",
    parentPath: null,
    separator: "\\",
    items: [],
    selectedItem: null
  };

  function resolvePickerOutputPath(rawPath) {
    if (!rawPath) return "";
    if (fsPickerState.pairedFileName && fsPickerState.mode !== "file") {
      return joinHostDirAndName(rawPath, fsPickerState.pairedFileName);
    }
    return rawPath;
  }

  function renderFsPickerEntries() {
    const list = byId("fsPickerList");
    if (!list) return;
    list.textContent = "";
    const filter = (byId("fsPickerFilter")?.value || "").trim().toLowerCase();
    const visible = fsPickerState.items.filter(it => !filter || it.name.toLowerCase().includes(filter));
    if (!visible.length) {
      const empty = document.createElement("div");
      empty.className = "empty-state inline-empty";
      empty.textContent = filter ? "No items match this filter." : "This folder is empty.";
      list.appendChild(empty);
      return;
    }
    visible.forEach(item => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "fs-entry" + (fsPickerState.selectedItem?.path === item.path ? " selected" : "");
      const icon = document.createElement("span");
      icon.className = "fs-entry-icon";
      icon.textContent = item.isDirectory ? "📁" : (/\.(jpg|jpeg|png|gif|webp|bmp)$/i.test(item.name) ? "🖼" : "📄");
      const name = document.createElement("span");
      name.className = "fs-entry-name";
      name.textContent = item.name;
      const size = document.createElement("span");
      size.className = "fs-entry-size";
      size.textContent = item.isDirectory ? "Folder" : (item.size != null ? formatBytes(item.size) : "");
      const time = document.createElement("span");
      time.className = "fs-entry-time";
      time.textContent = item.mtimeMs ? new Date(item.mtimeMs).toLocaleString([], { month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";
      btn.append(icon, name, size, time);
      btn.addEventListener("click", () => {
        if (item.isDirectory) {
          loadFsPickerDir(item.path);
          return;
        }
        fsPickerState.selectedItem = item;
        byId("fsPickerSelectedPath").textContent = item.path;
        byId("fsPickerChooseBtn").disabled = false;
        list.querySelectorAll(".fs-entry.selected").forEach(el => el.classList.remove("selected"));
        btn.classList.add("selected");
      });
      btn.addEventListener("dblclick", () => {
        if (item.isDirectory || !fsPickerState.onPick) return;
        const cb = fsPickerState.onPick;
        byId("fsPickerDialog").close();
        cb(item.path);
      });
      list.appendChild(btn);
    });
  }

  async function loadFsPickerDir(targetPath, fallbackToParent = true) {
    const status = byId("fsPickerStatus");
    const chooseBtn = byId("fsPickerChooseBtn");
    const useFolderBtn = byId("fsPickerUseFolderBtn");
    fsPickerState.selectedItem = null;
    if (chooseBtn) chooseBtn.disabled = true;
    if (status) status.textContent = "Loading folder…";
    const endpointBase = fsPickerState.side === "peer" ? "/api/peer/browse" : "/api/fs/browse";
    const qs = new URLSearchParams();
    if (targetPath) qs.set("path", targetPath);
    if (fsPickerState.mode === "dir") qs.set("mode", "dir");
    try {
      const data = await api(endpointBase + "?" + qs.toString());
      fsPickerState.currentPath = data.path || "";
      fsPickerState.parentPath = data.parentPath || null;
      fsPickerState.separator = data.separator || "\\";
      fsPickerState.items = Array.isArray(data.items) ? data.items : [];
      byId("fsPickerPathInput").value = fsPickerState.currentPath;
      byId("fsPickerUpBtn").disabled = !fsPickerState.parentPath;
      const folderPreview = resolvePickerOutputPath(fsPickerState.currentPath);
      const matchedItem = data.selectedPath
        ? fsPickerState.items.find(it => !it.isDirectory && it.path.toLowerCase() === String(data.selectedPath).toLowerCase())
        : null;
      fsPickerState.selectedItem = matchedItem || null;
      if (chooseBtn) {
        chooseBtn.hidden = fsPickerState.mode === "dir";
        chooseBtn.disabled = !matchedItem;
      }
      if (useFolderBtn) useFolderBtn.hidden = fsPickerState.mode === "file";
      byId("fsPickerSelectedPath").textContent = matchedItem
        ? matchedItem.path
        : (fsPickerState.mode === "file" ? "Click a file below" : folderPreview);
      if (status) status.textContent = `${fsPickerState.items.length} item${fsPickerState.items.length === 1 ? "" : "s"}${data.truncated ? " (showing first 500)" : ""} · Click a folder to open it`;
      document.querySelectorAll("#fsPickerRoots .fs-root-btn").forEach(b => {
        b.classList.toggle("active", (b.dataset.rootPath || "").toLowerCase() === fsPickerState.currentPath.toLowerCase());
      });
      renderFsPickerEntries();
    } catch (error) {
      if (fallbackToParent && targetPath && /[\\/][^\\/]+$/.test(targetPath)) {
        const parentGuess = targetPath.replace(/[\\/][^\\/]+$/, "") || "";
        return loadFsPickerDir(parentGuess, false);
      }
      if (fallbackToParent && targetPath) {
        return loadFsPickerDir("", false);
      }
      if (status) status.textContent = error.message || "Could not open folder.";
      byId("fsPickerList").textContent = "";
    }
  }

  async function openFsPicker({ side = "local", mode = "any", initialPath = "", pairedFileName = "", onPick }) {
    const dlg = byId("fsPickerDialog");
    if (!dlg) return;
    if (side === "peer" && !(state.peer && state.peer.online)) {
      toast("Connect PC2 first before browsing PC2.", "error");
      return;
    }
    fsPickerState.side = side === "peer" ? "peer" : "local";
    fsPickerState.mode = mode;
    fsPickerState.pairedFileName = pairedFileName || "";
    fsPickerState.onPick = onPick;
    byId("fsPickerHostLabel").textContent = fsPickerState.side === "peer" ? "REMOTE · PC2" : "LOCAL · THIS PC";
    byId("fsPickerTitle").textContent = mode === "file" ? "Pick a file" : mode === "dir" ? "Pick a folder" : "Pick a file or folder";
    byId("fsPickerFilter").value = "";
    const rootsBox = byId("fsPickerRoots");
    rootsBox.textContent = "";
    dlg.showModal();
    try {
      const rootsData = await fetchHostRoots(fsPickerState.side);
      (rootsData.roots || []).forEach(r => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "fs-root-btn";
        btn.textContent = r.label;
        btn.dataset.rootPath = r.path;
        btn.addEventListener("click", () => loadFsPickerDir(r.path, false));
        rootsBox.appendChild(btn);
      });
    } catch {}
    await loadFsPickerDir(initialPath || "", true);
  }

  function bindFsPickerEvents() {
    const dlg = byId("fsPickerDialog");
    if (!dlg || dlg.dataset.bound === "1") return;
    dlg.dataset.bound = "1";
    byId("fsPickerClose").addEventListener("click", () => dlg.close());
    byId("fsPickerCancelBtn").addEventListener("click", () => dlg.close());
    byId("fsPickerUpBtn").addEventListener("click", () => {
      if (fsPickerState.parentPath) loadFsPickerDir(fsPickerState.parentPath, false);
    });
    byId("fsPickerGoBtn").addEventListener("click", () => loadFsPickerDir(byId("fsPickerPathInput").value.trim(), false));
    if (byId("fsPickerRefreshBtn")) byId("fsPickerRefreshBtn").addEventListener("click", () => loadFsPickerDir(fsPickerState.currentPath || "", false));
    if (byId("fsPickerMkdirBtn")) byId("fsPickerMkdirBtn").addEventListener("click", () => {
      const row = byId("fsPickerMkdirRow");
      if (!row) return;
      row.hidden = !row.hidden;
      if (!row.hidden && byId("fsPickerMkdirInput")) {
        byId("fsPickerMkdirInput").value = "";
        byId("fsPickerMkdirInput").focus();
      }
    });
    if (byId("fsPickerMkdirCancelBtn")) byId("fsPickerMkdirCancelBtn").addEventListener("click", () => {
      if (byId("fsPickerMkdirRow")) byId("fsPickerMkdirRow").hidden = true;
    });
    if (byId("fsPickerMkdirCreateBtn")) byId("fsPickerMkdirCreateBtn").addEventListener("click", async () => {
      const name = (byId("fsPickerMkdirInput")?.value || "").trim().replace(/[\\/]+/g, "");
      if (!name || !fsPickerState.currentPath) { toast("Enter a valid folder name.", "error"); return; }
      const newPath = joinHostDirAndName(fsPickerState.currentPath, name);
      const endpoint = fsPickerState.side === "peer" ? "/api/peer/call" : "/api/call";
      try {
        const res = await api(endpoint, { method: "POST", body: { tool: "create_directory", args: { path: newPath } } });
        if (res.isError || res.ok === false) throw new Error(res.content || "Could not create folder.");
        if (byId("fsPickerMkdirRow")) byId("fsPickerMkdirRow").hidden = true;
        toast("Created folder: " + name);
        await loadFsPickerDir(newPath, false);
      } catch (err) { toast(err.message, "error"); }
    });
    if (byId("fsPickerMkdirInput")) byId("fsPickerMkdirInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); byId("fsPickerMkdirCreateBtn")?.click(); }
    });
    byId("fsPickerPathInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); loadFsPickerDir(byId("fsPickerPathInput").value.trim(), false); }
    });
    byId("fsPickerFilter").addEventListener("input", renderFsPickerEntries);
    byId("fsPickerUseFolderBtn").addEventListener("click", () => {
      if (!fsPickerState.currentPath || !fsPickerState.onPick) return;
      const out = resolvePickerOutputPath(fsPickerState.currentPath);
      const cb = fsPickerState.onPick;
      dlg.close();
      cb(out);
    });
    byId("fsPickerChooseBtn").addEventListener("click", () => {
      const chosen = fsPickerState.selectedItem ? fsPickerState.selectedItem.path : "";
      if (!chosen || !fsPickerState.onPick) return;
      const cb = fsPickerState.onPick;
      dlg.close();
      cb(chosen);
    });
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
    byId("refreshButton").addEventListener("click", () => {
      loadStatus();
      if (state.page === "activity") loadLogs();
      if (state.page === "ops") { loadOpsSessions(); loadOAuthClients(); loadOpsLogs(); }
    });
    byId("restartButton").addEventListener("click", restartServer);
    byId("stopServicesButton").addEventListener("click", stopServices);
    if (byId("opsRestartBtn")) byId("opsRestartBtn").addEventListener("click", restartServer);
    if (byId("opsStopBtn")) byId("opsStopBtn").addEventListener("click", stopServices);
    if (byId("opsProtoQuic")) byId("opsProtoQuic").addEventListener("click", () => switchOpsProtocol("quic"));
    if (byId("opsProtoHttp2")) byId("opsProtoHttp2").addEventListener("click", () => switchOpsProtocol("http2"));
    if (byId("opsRolloverButton")) byId("opsRolloverButton").addEventListener("click", rolloverOpsTunnel);
    if (byId("opsProbeButton")) byId("opsProbeButton").addEventListener("click", probeOpsTunnel);
    if (byId("opsSelfCheckButton")) byId("opsSelfCheckButton").addEventListener("click", runOpsSelfCheck);
    if (byId("opsTunnelModeSelect")) byId("opsTunnelModeSelect").addEventListener("change", () => {
      byId("opsTunnelTokenRow").hidden = byId("opsTunnelModeSelect").value !== "token";
    });
    if (byId("opsTunnelModeForm")) byId("opsTunnelModeForm").addEventListener("submit", submitOpsTunnelMode);
    if (byId("opsRefreshSessions")) byId("opsRefreshSessions").addEventListener("click", loadOpsSessions);
    if (byId("opsGenerateInviteBtn")) byId("opsGenerateInviteBtn").addEventListener("click", generateOpsPc2Invite);
    if (byId("opsRevokeInvitesBtn")) byId("opsRevokeInvitesBtn").addEventListener("click", revokeOpsPc2Invites);
    if (byId("opsCopyInviteUrlBtn")) byId("opsCopyInviteUrlBtn").addEventListener("click", async () => {
      const u = byId("opsInviteUrl")?.textContent || "";
      if (!u) return;
      try { await copyTextValue(u); toast("Copied Private PC2 URL."); } catch (e) { toast(e.message, "error"); }
    });
    if (byId("opsCopyInviteBtn")) byId("opsCopyInviteBtn").addEventListener("click", async () => {
      const cmd = byId("opsInviteCmd")?.textContent || "";
      if (!cmd) return;
      try { await copyTextValue(cmd); toast("Copied PC2 setup command."); } catch (e) { toast(e.message, "error"); }
    });
    if (byId("opsRefreshOAuth")) byId("opsRefreshOAuth").addEventListener("click", loadOAuthClients);
    if (byId("opsRefreshLogs")) byId("opsRefreshLogs").addEventListener("click", loadOpsLogs);
    if (byId("opsLogLines")) byId("opsLogLines").addEventListener("change", loadOpsLogs);
    document.querySelectorAll("[data-ops-log-source]").forEach((btn) => btn.addEventListener("click", () => {
      state.opsLogSource = btn.dataset.opsLogSource || "incidents";
      document.querySelectorAll("[data-ops-log-source]").forEach((b) => b.classList.toggle("active", b === btn));
      loadOpsLogs();
    }));
    if (byId("opsCopyMcpUrl")) byId("opsCopyMcpUrl").addEventListener("click", async () => {
      const base = state.status?.tunnel?.tunnelUrl || "https://mcp.kushalneedsmcp.online";
      try { await copyTextValue(base + "/mcp"); toast("Copied " + base + "/mcp"); } catch (e) { toast(e.message, "error"); }
    });
    if (byId("opsCopyDownloadUrl")) byId("opsCopyDownloadUrl").addEventListener("click", async () => {
      const base = state.status?.tunnel?.tunnelUrl || "https://mcp.kushalneedsmcp.online";
      try { await copyTextValue(base + "/download"); toast("Copied " + base + "/download"); } catch (e) { toast(e.message, "error"); }
    });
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
    if (byId("peerDirPullBtn")) byId("peerDirPullBtn").addEventListener("click", () => {
      byId("peerTransferDirection").value = "pull";
      updatePeerTransferLabels();
    });
    if (byId("peerDirPushBtn")) byId("peerDirPushBtn").addEventListener("click", () => {
      byId("peerTransferDirection").value = "push";
      updatePeerTransferLabels();
    });
    const getPeerOppositeFilename = (thisSide) => {
      const sending = byId("peerTransferDirection").value === "push";
      if (thisSide === "local" && !sending) return fileBaseFromPath(byId("peerRemotePath").value);
      if (thisSide === "peer" && sending) return fileBaseFromPath(byId("peerLocalPath").value);
      return "";
    };
    if (byId("peerBrowseLocalBtn")) byId("peerBrowseLocalBtn").addEventListener("click", () => {
      const sending = byId("peerTransferDirection").value === "push";
      openFsPicker({
        side: "local",
        mode: sending ? "file" : "any",
        initialPath: byId("peerLocalPath").value.trim(),
        pairedFileName: getPeerOppositeFilename("local"),
        onPick: (picked) => { byId("peerLocalPath").value = picked; }
      });
    });
    if (byId("peerBrowseRemoteBtn")) byId("peerBrowseRemoteBtn").addEventListener("click", () => {
      const sending = byId("peerTransferDirection").value === "push";
      openFsPicker({
        side: "peer",
        mode: sending ? "any" : "file",
        initialPath: byId("peerRemotePath").value.trim(),
        pairedFileName: getPeerOppositeFilename("peer"),
        onPick: (picked) => { byId("peerRemotePath").value = picked; }
      });
    });
    if (byId("uploadBrowseDestBtn")) byId("uploadBrowseDestBtn").addEventListener("click", () => {
      const chosen = byId("uploadFile").files[0];
      openFsPicker({
        side: "local",
        mode: "any",
        initialPath: byId("uploadPath").value.trim(),
        pairedFileName: chosen ? chosen.name : "",
        onPick: (picked) => { byId("uploadPath").value = picked; }
      });
    });
    if (byId("downloadBrowseSrcBtn")) byId("downloadBrowseSrcBtn").addEventListener("click", () => {
      openFsPicker({
        side: "local",
        mode: "file",
        initialPath: byId("downloadPath").value.trim(),
        onPick: (picked) => { byId("downloadPath").value = picked; }
      });
    });
    if (byId("uploadFile")) byId("uploadFile").addEventListener("change", async () => {
      const f = byId("uploadFile").files[0];
      if (!f) return;
      const cur = byId("uploadPath").value.trim();
      try {
        const rootsData = await fetchHostRoots("local");
        const desktop = rootsData.roots?.find(r => r.id === "desktop") || rootsData.roots?.[0];
        if (!cur && desktop) {
          byId("uploadPath").value = joinHostDirAndName(desktop.path, f.name);
        } else if (cur && /[\\/]$/.test(cur)) {
          byId("uploadPath").value = joinHostDirAndName(cur, f.name);
        }
      } catch {}
    });
    document.querySelectorAll(".folder-chips button").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const wrap = btn.closest(".folder-chips");
        const side = wrap?.dataset.chipSide || "local";
        const targetId = wrap?.dataset.chipTarget;
        const folderId = btn.dataset.folderId;
        const input = targetId ? byId(targetId) : null;
        if (!input || !folderId) return;
        try {
          const data = await fetchHostRoots(side);
          const match = (data.roots || []).find(r => r.id === folderId) || (data.roots || [])[0];
          if (!match) { toast("Folder not found on " + (side === "peer" ? "PC2" : "this PC") + ".", "error"); return; }
          let pairedName = "";
          if (targetId === "uploadPath" && byId("uploadFile")?.files[0]) pairedName = byId("uploadFile").files[0].name;
          else if (targetId === "peerLocalPath" || targetId === "peerRemotePath") pairedName = getPeerOppositeFilename(side);
          if (pairedName) {
            input.value = joinHostDirAndName(match.path, pairedName);
          } else {
            // If user clicked a source folder chip cleanly, open visual file picker inside that real folder!
            const isSourceBox = (wrap?.dataset.chipMode === "file") ||
              (targetId === "downloadPath") ||
              (targetId === "peerLocalPath" && byId("peerTransferDirection").value === "push") ||
              (targetId === "peerRemotePath" && byId("peerTransferDirection").value === "pull");
            if (isSourceBox) {
              openFsPicker({ side, mode: "file", initialPath: match.path, onPick: (picked) => {
                input.value = picked;
                input.dispatchEvent(new Event("input", { bubbles: true }));
              } });
            } else {
              input.value = match.path;
              input.dispatchEvent(new Event("input", { bubbles: true }));
            }
          }
        } catch (err) { toast(err.message, "error"); }
      });
    });
    if (byId("peerCopySavedPathBtn")) byId("peerCopySavedPathBtn").addEventListener("click", async () => {
      if (!lastPeerSavedDisplayPath) return;
      try { await copyTextValue(lastPeerSavedDisplayPath); toast("Copied " + lastPeerSavedDisplayPath); } catch (e) { toast(e.message, "error"); }
    });
    if (byId("peerVerifyDestBtn")) byId("peerVerifyDestBtn").addEventListener("click", () => {
      if (!lastPeerVerifyPath) return;
      openFsPicker({
        side: lastPeerVerifySide || "peer",
        mode: "any",
        initialPath: lastPeerVerifyPath,
        onPick: () => {}
      });
    });
    if (byId("peerDownloadLocalBtn")) byId("peerDownloadLocalBtn").addEventListener("click", async () => {
      if (!lastPeerSavedLocalPath) return;
      try { await triggerBrowserDownload(lastPeerSavedLocalPath, null); toast("Download started."); } catch (e) { toast(e.message, "error"); }
    });
    document.querySelectorAll("[data-browse-target]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const input = byId(btn.dataset.browseTarget);
        if (!input) return;
        openFsPicker({
          side: btn.dataset.browseSide || "local",
          mode: btn.dataset.browseMode || "any",
          initialPath: input.value.trim(),
          onPick: (picked) => {
            input.value = picked;
            input.dispatchEvent(new Event("input", { bubbles: true }));
          }
        });
      });
    });
    document.querySelectorAll("#toolsQuickStrip button").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (btn.dataset.quickNav) { setPage(btn.dataset.quickNav); return; }
        if (btn.dataset.quickTab) { setToolsTab(btn.dataset.quickTab); return; }
        const tName = btn.dataset.quickTool;
        if (!tName) return;
        setToolsTab("library");
        const found = state.tools.find(t => t.name === tName) || state.tools.find(t => (t.name || "").includes(tName));
        if (!found) { toast(`Tool '${tName}' is not enabled in this profile.`, "error"); return; }
        selectTool(found);
        if (btn.dataset.quickPath === "desktop" && byId("arg-path")) {
          try {
            const rootsData = await fetchHostRoots("local");
            const desk = (rootsData.roots || []).find(r => r.id === "desktop");
            if (desk) byId("arg-path").value = desk.path;
          } catch {}
        }
      });
    });
    bindFsPickerEvents();
    updatePeerTransferLabels();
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
    if (byId("clearToolResult")) byId("clearToolResult").addEventListener("click", () => {
      byId("toolResultWrap").hidden = true;
      byId("toolStructuredResult").textContent = "";
      byId("toolResult").textContent = "";
      state.lastResultText = "";
    });
    byId("toolsViewLibrary").addEventListener("click", () => setToolsTab("library"));
    byId("toolsViewRunner").addEventListener("click", () => setToolsTab("runner"));
    byId("toolsViewShortcuts").addEventListener("click", () => setToolsTab("shortcuts"));
    if (byId("toolsViewAutomations")) byId("toolsViewAutomations").addEventListener("click", () => setToolsTab("automations"));

    byId("peerViewTools").addEventListener("click", () => setPeerTab("tools"));
    byId("peerViewRunner").addEventListener("click", () => setPeerTab("runner"));
    byId("peerViewShortcuts").addEventListener("click", () => setPeerTab("shortcuts"));
    if (byId("peerViewAutomations")) byId("peerViewAutomations").addEventListener("click", () => setPeerTab("automations"));

    byId("scSourceLocal").addEventListener("click", () => setScSource("local"));
    byId("scSourcePeer").addEventListener("click", () => setScSource("peer"));
    byId("peerScSourceLocal").addEventListener("click", () => setPeerScSource("local"));
    byId("peerScSourcePeer").addEventListener("click", () => setPeerScSource("peer"));
    byId("scNewButton").addEventListener("click", () => openShortcutComposer({}));
    byId("peerScNewButton").addEventListener("click", () => {
      setToolsTab("shortcuts");
      setPage("tools");
      openShortcutComposer({ saveTarget: state.peer?.online ? "both" : "here" });
    });
    byId("scCancelButton").addEventListener("click", () => { byId("scComposerCard").hidden = true; state.editingShortcutId = null; });
    byId("scKind").addEventListener("change", updateShortcutComposerKind);
    byId("scAddStepBtn").addEventListener("click", () => addAutomationStepRow({ tool: "ping", args: {} }));
    byId("scComposerCard").addEventListener("submit", saveShortcutFromForm);
    bindCodeEditorKeys(byId("scCode"));
    byId("scSaveTarget").addEventListener("change", () => {
      syncShortcutTargetSelect();
      if (byId("scKind").value === "tool" && !state.scToolJsonMode) {
        let curVals = {};
        try { curVals = collectShortcutToolArgs(); } catch {}
        renderShortcutToolForm(curVals);
      }
    });
    if (byId("scFileBrowseBtn")) byId("scFileBrowseBtn").addEventListener("click", () => {
      openFsPicker({
        side: getScPickerSide(),
        mode: "file",
        initialPath: byId("scFilePath").value.trim(),
        onPick: (picked) => { byId("scFilePath").value = picked; }
      });
    });
    if (byId("scCwdBrowseBtn")) byId("scCwdBrowseBtn").addEventListener("click", () => {
      openFsPicker({
        side: getScPickerSide(),
        mode: "dir",
        initialPath: byId("scCwd").value.trim(),
        onPick: (picked) => { byId("scCwd").value = picked; }
      });
    });
    if (byId("scToolSearch")) byId("scToolSearch").addEventListener("input", () => populateShortcutToolsSelect(byId("scToolSearch").value));
    byId("scToolSelect").addEventListener("change", () => {
      state.scToolJsonMode = false;
      if (byId("scToolForm")) byId("scToolForm").hidden = false;
      if (byId("scToolArgs")) byId("scToolArgs").hidden = true;
      if (byId("scToolJsonToggle")) byId("scToolJsonToggle").textContent = "{} JSON";
      renderShortcutToolForm(defaultStepArgsObj(byId("scToolSelect").value));
    });
    if (byId("scToolJsonToggle")) byId("scToolJsonToggle").addEventListener("click", () => {
      if (!state.scToolJsonMode) {
        try { byId("scToolArgs").value = JSON.stringify(collectShortcutToolArgs(), null, 2); }
        catch { byId("scToolArgs").value = byId("scToolArgs").value || "{}"; }
        state.scToolJsonMode = true;
        if (byId("scToolForm")) byId("scToolForm").hidden = true;
        byId("scToolArgs").hidden = false;
        byId("scToolJsonToggle").textContent = "Visual fields";
      } else {
        let parsed;
        try { parsed = JSON.parse(byId("scToolArgs").value || "{}"); }
        catch { toast("Fix invalid JSON before switching to visual fields.", "error"); return; }
        if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") { toast("Arguments must be a JSON object.", "error"); return; }
        state.scToolJsonMode = false;
        if (byId("scToolForm")) byId("scToolForm").hidden = false;
        byId("scToolArgs").hidden = true;
        byId("scToolJsonToggle").textContent = "{} JSON";
        renderShortcutToolForm(parsed);
      }
    });
    if (byId("scTestLocalBtn")) byId("scTestLocalBtn").addEventListener("click", () => testShortcutFromComposer("local"));
    if (byId("scTestPeerBtn")) byId("scTestPeerBtn").addEventListener("click", () => testShortcutFromComposer("pc2"));
    document.querySelectorAll("[data-sc-filter]").forEach(btn => {
      btn.addEventListener("click", () => {
        state.scFilter = btn.dataset.scFilter || "all";
        document.querySelectorAll("[data-sc-filter]").forEach(b => b.classList.toggle("active", b === btn));
        renderShortcutsViews();
      });
    });
    document.querySelectorAll("[data-peer-sc-filter]").forEach(btn => {
      btn.addEventListener("click", () => {
        state.peerScFilter = btn.dataset.peerScFilter || "all";
        document.querySelectorAll("[data-peer-sc-filter]").forEach(b => b.classList.toggle("active", b === btn));
        renderShortcutsViews();
      });
    });
    document.querySelectorAll("[data-peer-auto-run]").forEach(btn => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.peerAutoRun;
        const recipe = key && STARTER_AUTOMATION_RECIPES[key];
        if (!recipe) return;
        executeShortcut(recipe, "pc2", { wrapId: "peerAutoResultWrap", labelId: "peerAutoResultLabel", durId: "peerAutoResultDuration", structId: "peerAutoStructuredResult", rawId: "peerAutoRawResult", outKey: "peerAuto" });
      });
    });
    [
      { btnId: "scClearResult", wrapId: "scResultWrap", structId: "scStructuredResult", rawId: "scRawResult", key: "sc" },
      { btnId: "peerScClearResult", wrapId: "peerScResultWrap", structId: "peerScStructuredResult", rawId: "peerScRawResult", key: "peerSc" },
      { btnId: "autoClearResult", wrapId: "autoResultWrap", structId: "autoStructuredResult", rawId: "autoRawResult", key: "auto" },
      { btnId: "peerAutoClearResult", wrapId: "peerAutoResultWrap", structId: "peerAutoStructuredResult", rawId: "peerAutoRawResult", key: "peerAuto" }
    ].forEach(c => {
      const btn = byId(c.btnId);
      if (!btn) return;
      btn.addEventListener("click", () => {
        if (byId(c.wrapId)) byId(c.wrapId).hidden = true;
        if (byId(c.structId)) byId(c.structId).textContent = "";
        if (byId(c.rawId)) byId(c.rawId).textContent = "";
        lastExecOutputs[c.key] = "";
      });
    });
    byId("scTemplateSelect").addEventListener("change", () => {
      const key = byId("scTemplateSelect").value;
      if (!key || !STARTER_SHORTCUT_TEMPLATES[key]) return;
      openShortcutComposer(STARTER_SHORTCUT_TEMPLATES[key]);
      byId("scTemplateSelect").value = "";
    });
    byId("scSearch").addEventListener("input", renderShortcutsViews);
    byId("peerScSearch").addEventListener("input", renderShortcutsViews);
    byId("scRefreshButton").addEventListener("click", () => {
      loadLocalShortcuts();
      if (state.peer?.online) loadPeerShortcuts();
    });
    byId("scCopyResult").addEventListener("click", async () => {
      try { await copyTextValue(lastExecOutputs.sc); toast("Shortcut output copied."); }
      catch { toast("Clipboard unavailable.", "error"); }
    });
    byId("peerScCopyResult").addEventListener("click", async () => {
      try { await copyTextValue(lastExecOutputs.peerSc); toast("Shortcut output copied."); }
      catch { toast("Clipboard unavailable.", "error"); }
    });

    if (byId("autoSourceLocal")) byId("autoSourceLocal").addEventListener("click", () => setAutoSource("local"));
    if (byId("autoSourcePeer")) byId("autoSourcePeer").addEventListener("click", () => setAutoSource("peer"));
    if (byId("peerAutoSourceLocal")) byId("peerAutoSourceLocal").addEventListener("click", () => setPeerAutoSource("local"));
    if (byId("peerAutoSourcePeer")) byId("peerAutoSourcePeer").addEventListener("click", () => setPeerAutoSource("peer"));
    if (byId("autoNewButton")) byId("autoNewButton").addEventListener("click", () => openAutomationStudio({}));
    if (byId("autoResetBtn")) byId("autoResetBtn").addEventListener("click", () => openAutomationStudio({}));
    if (byId("autoCancelButton")) byId("autoCancelButton").addEventListener("click", () => {
      const card = byId("autoBuilderCard");
      card.hidden = !card.hidden;
      byId("autoCancelButton").textContent = card.hidden ? "Show studio" : "Hide studio";
      if (!card.hidden) ensureDefaultAutoStep();
    });
    if (byId("autoSaveTarget")) byId("autoSaveTarget").addEventListener("change", refreshAutoStepBrowseSides);
    if (byId("autoAddStepBtn")) byId("autoAddStepBtn").addEventListener("click", () => addStudioStepRow({ tool: "system_info", args: {} }));
    document.querySelectorAll("[data-auto-add-tool]").forEach(btn => {
      btn.addEventListener("click", () => addStudioStepRow({ tool: btn.dataset.autoAddTool }));
    });
    document.querySelectorAll("[data-auto-recipe]").forEach(btn => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.autoRecipe;
        if (key && STARTER_AUTOMATION_RECIPES[key]) openAutomationStudio(STARTER_AUTOMATION_RECIPES[key]);
      });
    });
    if (byId("autoTemplateSelect")) byId("autoTemplateSelect").addEventListener("change", () => {
      const key = byId("autoTemplateSelect").value;
      if (key && STARTER_AUTOMATION_RECIPES[key]) openAutomationStudio(STARTER_AUTOMATION_RECIPES[key]);
      byId("autoTemplateSelect").value = "";
    });
    if (byId("autoBuilderCard")) byId("autoBuilderCard").addEventListener("submit", saveAutomationFromStudio);
    if (byId("autoTestLocalBtn")) byId("autoTestLocalBtn").addEventListener("click", () => runStudioAutomation("local"));
    if (byId("autoTestPeerBtn")) byId("autoTestPeerBtn").addEventListener("click", () => runStudioAutomation("pc2"));
    if (byId("autoSearch")) byId("autoSearch").addEventListener("input", renderAutomationsViews);
    if (byId("peerAutoSearch")) byId("peerAutoSearch").addEventListener("input", renderAutomationsViews);
    if (byId("autoRefreshButton")) byId("autoRefreshButton").addEventListener("click", () => {
      loadLocalShortcuts();
      if (state.peer?.online) loadPeerShortcuts();
    });
    if (byId("autoCopyResult")) byId("autoCopyResult").addEventListener("click", async () => {
      try { await copyTextValue(lastExecOutputs.auto); toast("Automation timeline copied."); }
      catch { toast("Clipboard unavailable.", "error"); }
    });
    if (byId("peerAutoCopyResult")) byId("peerAutoCopyResult").addEventListener("click", async () => {
      try { await copyTextValue(lastExecOutputs.peerAuto); toast("PC2 automation timeline copied."); }
      catch { toast("Clipboard unavailable.", "error"); }
    });
    if (byId("peerAutoNewButton")) byId("peerAutoNewButton").addEventListener("click", () => {
      setToolsTab("automations");
      setPage("tools");
      openAutomationStudio({ saveTarget: state.peer?.online ? "pc2" : "here" });
    });

    createRunnerController({
      prefix: "local",
      targetLabel: "this PC",
      endpoint: "/api/call",
      onAdminRequired: async () => {
        const want = await askConfirmation("Admin Mode required", "Elevated execution requires Admin Mode. Unlock Admin Mode for this browser session now?", "Unlock & run", true);
        if (!want) return false;
        return await adminToggle(true);
      }
    });
    createRunnerController({
      prefix: "peer",
      targetLabel: "PC2",
      endpoint: "/api/peer/call",
      canRun: () => Boolean(state.peer && state.peer.online),
      onAdminRequired: async () => {
        toast("Run toggle_admin_mode in PC2 Tools first (or uncheck elevation).", "error");
        return false;
      }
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
