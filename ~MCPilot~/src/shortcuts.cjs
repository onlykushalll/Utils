"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const MAX_SHORTCUTS = 200;
const VALID_KINDS = new Set(["code", "file", "tool", "automation"]);
const VALID_RUNTIMES = new Set(["auto", "powershell", "python", "node", "cmd", "bash"]);
const VALID_TARGETS = new Set(["here", "pc2", "both"]);
const SECRET_KEY_RE = /^(password|admin_password|token|remote_token|client_secret|oauth_access_key|access_key|secret|api_key)$/i;

function createShortcutsService({ shortcutsFile, rt, catalog, replaceFileAtomically }) {
  function hasSecretField(obj) {
    if (!obj || typeof obj !== "object") return false;
    if (Array.isArray(obj)) return obj.some(hasSecretField);
    for (const [k, v] of Object.entries(obj)) {
      if (SECRET_KEY_RE.test(k) && v !== undefined && v !== "") return true;
      if (hasSecretField(v)) return true;
    }
    return false;
  }

  function readAll() {
    try {
      if (!fs.existsSync(shortcutsFile)) return [];
      const raw = JSON.parse(fs.readFileSync(shortcutsFile, "utf8"));
      const items = Array.isArray(raw) ? raw : (Array.isArray(raw && raw.shortcuts) ? raw.shortcuts : []);
      return items.filter(item => item && typeof item === "object" && typeof item.id === "string" && typeof item.name === "string");
    } catch {
      return [];
    }
  }

  function writeAll(items) {
    const dir = path.dirname(shortcutsFile);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = shortcutsFile + "." + crypto.randomBytes(8).toString("hex") + ".tmp";
    try {
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, shortcuts: items }, null, 2) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
      if (process.platform !== "win32") { try { fs.chmodSync(tmp, 0o600); } catch {} }
      replaceFileAtomically(tmp, shortcutsFile);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch {}
      throw e;
    }
  }

  function validateAndNormalize(input, existing) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("Shortcut payload must be a JSON object.");
    }
    const name = String(input.name || "").trim();
    if (!name || name.length > 80) throw new Error("Shortcut name must be 1–80 characters.");
    const description = String(input.description || "").trim().slice(0, 280);
    const kind = String(input.kind || "code").trim().toLowerCase();
    if (!VALID_KINDS.has(kind)) throw new Error("Shortcut kind must be 'code', 'file', 'tool', or 'automation'.");

    const defaultTargetRaw = String(input.defaultTarget || "here").trim().toLowerCase();
    const defaultTarget = VALID_TARGETS.has(defaultTargetRaw) ? defaultTargetRaw : "here";
    const elevated = input.elevated === true;
    const timeoutRaw = Number(input.timeoutMs);
    const timeoutMs = Number.isFinite(timeoutRaw) ? Math.min(600000, Math.max(1000, Math.round(timeoutRaw))) : 60000;

    let runtime = "powershell";
    let code = "";
    let filePath = "";
    let args = "";
    let cwd = "";
    let tool = "";
    let toolArgs = {};
    let steps = [];
    let stopOnError = input.stopOnError !== false;
    let parallel = input.parallel === true;

    function validateToolStepArgs(rawArgs, toolName) {
      if (hasSecretField(rawArgs)) {
        throw new Error("Refused: passwords, tokens, and secrets cannot be saved inside shortcuts.");
      }
      if (typeof rawArgs.command === "string") {
        const why = rt.commandPolicy(rawArgs.command);
        if (why) throw new Error(why);
      }
      if (typeof rawArgs.code === "string") {
        const why = rt.commandPolicy(rawArgs.code);
        if (why) throw new Error(why);
      }
      const fp = rawArgs.file_path || rawArgs.path;
      if (typeof fp === "string" && fp.trim()) {
        const expanded = rt.expandHostPath ? rt.expandHostPath(fp.trim()) : fp.trim();
        const secWhy = rt.secretReadPolicy("execute", fp) || rt.secretReadPolicy("execute", expanded);
        if (secWhy) throw new Error(secWhy);
        const cmdWhy = rt.commandPolicy(fp + " " + expanded);
        if (cmdWhy) throw new Error(cmdWhy);
      }
      if (toolName === "batch_execute") {
        throw new Error("Nested batch_execute inside automation shortcuts is not allowed.");
      }
    }

    if (kind === "code" || kind === "file") {
      runtime = String(input.runtime || "auto").trim().toLowerCase();
      if (!VALID_RUNTIMES.has(runtime)) throw new Error("Unsupported shortcut runtime.");
      args = String(input.args || "").slice(0, 2000);
      cwd = String(input.cwd || "").trim().slice(0, 500);
      if (kind === "code") {
        code = typeof input.code === "string" ? input.code : "";
        if (!code.trim() || code.length > 65536) throw new Error("Codeblock must be 1–65,536 characters.");
        const why = rt.commandPolicy(code + (args ? " " + args : ""));
        if (why) throw new Error(why);
      } else {
        filePath = String(input.filePath || input.file_path || "").trim();
        if (!filePath || filePath.length > 500) throw new Error("Script file path must be 1–500 characters.");
        const expanded = rt.expandHostPath ? rt.expandHostPath(filePath) : filePath;
        const secWhy = rt.secretReadPolicy("execute", filePath) || rt.secretReadPolicy("execute", expanded);
        if (secWhy) throw new Error(secWhy);
        const cmdWhy = rt.commandPolicy(filePath + " " + expanded + " " + args);
        if (cmdWhy) throw new Error(cmdWhy);
      }
    } else if (kind === "automation") {
      const rawSteps = Array.isArray(input.steps) ? input.steps : (Array.isArray(input.calls) ? input.calls : []);
      if (!rawSteps.length || rawSteps.length > 50) {
        throw new Error("Automation shortcuts must contain 1–50 steps.");
      }
      steps = rawSteps.map((st, idx) => {
        if (!st || typeof st !== "object" || Array.isArray(st)) {
          throw new Error("Step " + (idx + 1) + " must be an object.");
        }
        const sTool = String(st.tool || "").trim();
        const def = catalog.findToolDefinition(sTool);
        if (!def) throw new Error("Unknown tool in step " + (idx + 1) + ": '" + sTool + "'.");
        const sArgs = st.args && typeof st.args === "object" && !Array.isArray(st.args) ? st.args : {};
        validateToolStepArgs(sArgs, def.name);
        const sLabel = String(st.label || "").trim().slice(0, 120);
        return sLabel ? { tool: def.name, args: sArgs, label: sLabel } : { tool: def.name, args: sArgs };
      });
    } else {
      tool = String(input.tool || "").trim();
      const def = catalog.findToolDefinition(tool);
      if (!def) throw new Error("Unknown tool '" + tool + "'.");
      tool = def.name;
      const rawArgs = input.toolArgs && typeof input.toolArgs === "object" && !Array.isArray(input.toolArgs)
        ? input.toolArgs
        : (input.args && typeof input.args === "object" && !Array.isArray(input.args) ? input.args : {});
      validateToolStepArgs(rawArgs, tool);
      toolArgs = rawArgs;
    }

    const rawId = typeof input.id === "string" ? input.id.trim() : "";
    let id = rawId;
    if (id && !/^[a-z0-9_-]{3,48}$/i.test(id)) {
      throw new Error("Invalid shortcut ID format.");
    }
    if (!id) {
      id = "sc-" + crypto.randomBytes(6).toString("hex");
    }

    const nowIso = new Date().toISOString();
    return {
      id,
      name,
      description,
      kind,
      runtime,
      code,
      filePath,
      args,
      cwd,
      timeoutMs,
      elevated,
      tool,
      toolArgs,
      steps,
      stopOnError,
      parallel,
      defaultTarget,
      createdAt: (existing && existing.createdAt) || nowIso,
      updatedAt: nowIso
    };
  }

  function list() {
    return readAll();
  }

  function save(input) {
    const items = readAll();
    const rawId = typeof input?.id === "string" ? input.id.trim() : "";
    const idx = rawId ? items.findIndex(x => x.id === rawId) : -1;
    const normalized = validateAndNormalize(input, idx >= 0 ? items[idx] : null);
    if (idx >= 0) {
      items[idx] = normalized;
    } else {
      if (items.length >= MAX_SHORTCUTS) {
        throw new Error("Maximum of " + MAX_SHORTCUTS + " saved shortcuts reached.");
      }
      items.unshift(normalized);
    }
    writeAll(items);
    return normalized;
  }

  function remove(id) {
    const cleanId = String(id || "").trim();
    if (!cleanId) return false;
    const items = readAll();
    const next = items.filter(x => x.id !== cleanId);
    if (next.length === items.length) return false;
    writeAll(next);
    return true;
  }

  return { shortcutsFile, list, save, remove };
}

module.exports = { createShortcutsService };
