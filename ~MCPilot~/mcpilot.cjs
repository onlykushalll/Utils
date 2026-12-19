#!/usr/bin/env node
/**
 * MCPilot v4.0.0 (Runtime Build 4.4.0) — Cross-Platform MCP Server & Control Room
 * Authored and maintained by Kushal (Copyright (c) 2026 Kushal). MIT License.
 * Modular architecture under src/:
 *   catalog.cjs, security.cjs, health.cjs, peer.cjs, web.cjs, http.cjs, tools/{files,system,utils,index}.cjs
 */
"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const readline = require("readline");

const rt = require("./mcpilot-runtime.cjs");
const shared = require("./src/shared.cjs");
const catalog = require("./src/catalog.cjs");
const { createSecurity } = require("./src/security.cjs");
const { createHealthService } = require("./src/health.cjs");
const { createPeerService } = require("./src/peer.cjs");
const { createToolRegistry } = require("./src/tools/index.cjs");
const { createShortcutsService } = require("./src/shortcuts.cjs");
const { createHttpServerApp } = require("./src/http.cjs");

const VERSION = "4.0.0";

let sec = null;
const { LOG_DIR, LOG_FILE, logMessage } = shared.createLogger(
  process.env.MCPILOT_LOG_DIR || path.join(__dirname, "logs"),
  () => (sec ? sec.getAppConfig().logMaxBytes : 5 * 1024 * 1024)
);

// 4.1: log and keep serving; exit only on a crash loop (5 errors in 60s) so the watchdog restarts a clean process.
let crashTimes = [];
function onProcessError(kind, error) {
  logMessage(kind, error && error.message ? error.message : String(error), { stack: error && error.stack });
  const now = Date.now();
  crashTimes = crashTimes.filter(t => now - t < 60000);
  crashTimes.push(now);
  if (crashTimes.length >= 5) {
    logMessage("FATAL_CRASH_LOOP", "5 uncaught errors within 60s; exiting for a clean restart");
    process.exit(1);
  }
}
process.on("uncaughtException", err => onProcessError("UNCAUGHT_EXCEPTION", err));
process.on("unhandledRejection", reason => onProcessError("UNHANDLED_REJECTION", reason));

sec = createSecurity({
  baseDir: __dirname,
  rt,
  safeEqual: shared.safeEqual,
  replaceFileAtomically: shared.replaceFileAtomically,
  logMessage
});

const health = createHealthService({
  catalog,
  authToken: sec.AUTH_TOKEN,
  watchdogPort: Number(process.env.MCPILOT_WATCHDOG_PORT) || 27878
});

const peer = createPeerService({
  peerProfileFile: process.env.MCPILOT_PEER_FILE || path.join(os.homedir(), ".mcpilot", "peer.json"),
  isPrivateNetworkIp: sec.isPrivateNetworkIp,
  safeEqual: shared.safeEqual,
  hashFile: shared.hashFile,
  replaceFileAtomically: shared.replaceFileAtomically,
  expandHostPath: rt.expandHostPath,
  getKnownFolders: rt.getKnownFolders,
  ok: shared.ok,
  err: shared.err
});

const shortcuts = createShortcutsService({
  shortcutsFile: process.env.MCPILOT_SHORTCUTS_FILE || path.join(__dirname, ".mcpilot-shortcuts.json"),
  rt,
  catalog,
  replaceFileAtomically: shared.replaceFileAtomically
});

const registry = createToolRegistry({
  baseDir: __dirname,
  logDir: LOG_DIR,
  logFile: LOG_FILE,
  rt,
  catalog,
  sec,
  health,
  peer,
  shared
});
const tools = registry.tools;

async function handleRpc(method, params, id) {
  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: { listChanged: false }, resources: {}, prompts: {} },
        serverInfo: { name: "mcpilot", version: VERSION },
        instructions: "MCPilot Windows MCP server (104 tools across Terminal, Files, Desktop, System, Web, Admin, and Utilities). Canonical tool names use category prefixes: use `terminal_powershell` (not legacy `terminal_powershell_run`), `terminal_execute_command`, `terminal_cmd`, `terminal_run_code` (runs codeblocks or script files with structured stdout/stderr/exitCode), `file_read_files`, `file_write_file`, `file_edit_block`, `toggle_admin_mode`. If tools are deferred in your client, run tool_search before invoking a tool by name, or connect with `/mcp?profile=core` or `/mcp?profile=dev` for a smaller un-deferred toolset."
      }
    };
  }
  if (String(method).startsWith("notifications/") || method === "cancelled") return null;
  if (method === "ping") return { jsonrpc: "2.0", id, result: {} };

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        tools: rt.filterToolDefs(catalog.toolDefs, catalog.describeToolCategory).map(catalog.formatToolForMcp)
      }
    };
  }

  if (method === "tools/call") {
    const { name, arguments: args } = params || {};
    const cleanName = name ? String(name).toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/^_+|_+$/g, "") : "";
    const resolvedName = catalog.resolveToolName(name);
    const handler = rt.pickTool(tools, resolvedName, name, cleanName);
    if (!handler) {
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${name}` } };
    }
    try {
      const result = rt.capResult(await handler(args || {}));
      return { jsonrpc: "2.0", id, result };
    } catch (e) {
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: e.message }], isError: true } };
    }
  }

  if (method === "resources/list") {
    return { jsonrpc: "2.0", id, result: { resources: catalog.resources } };
  }

  if (method === "resources/read") {
    const { uri: targetUri } = params || {};
    if (targetUri === "system://info") {
      const res = await tools.system_info();
      return { jsonrpc: "2.0", id, result: { contents: [{ uri: targetUri, mimeType: "application/json", text: res.content[0].text }] } };
    }
    if (targetUri === "system://logs") {
      const rawText = fs.existsSync(LOG_FILE) ? fs.readFileSync(LOG_FILE, "utf-8") : "No log file found.";
      return { jsonrpc: "2.0", id, result: { contents: [{ uri: targetUri, mimeType: "text/plain", text: sec.redactSecrets(rawText) }] } };
    }
    return { jsonrpc: "2.0", id, error: { code: -32602, message: `Resource not found: ${targetUri}` } };
  }

  if (method === "prompts/list") {
    return { jsonrpc: "2.0", id, result: { prompts: catalog.prompts } };
  }

  if (method === "prompts/get") {
    const { name: promptName, arguments: promptArgs } = params || {};
    if (promptName === "system_diagnostics") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          description: "Full system diagnostic check",
          messages: [
            { role: "user", content: { type: "text", text: "Please run system_info, check_admin_status, disk_usage, and list_processes to diagnose system state." } }
          ]
        }
      };
    }
    if (promptName === "code_review") {
      const p = promptArgs?.path || ".";
      return {
        jsonrpc: "2.0",
        id,
        result: {
          description: "Analyze code lines and structure",
          messages: [
            { role: "user", content: { type: "text", text: `Please scan path '${p}' using tree_view, count_lines, and get_dependencies.` } }
          ]
        }
      };
    }
    return { jsonrpc: "2.0", id, error: { code: -32602, message: `Prompt not found: ${promptName}` } };
  }

  return { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method: ${method}` } };
}

const httpApp = createHttpServerApp({
  version: VERSION,
  baseDir: __dirname,
  logFile: LOG_FILE,
  rt,
  catalog,
  sec,
  health,
  peer,
  shortcuts,
  tools,
  setActiveHttpPort: registry.setActiveHttpPort,
  handleRpc,
  shared,
  logMessage
});

const args = process.argv.slice(2);
if (args.includes("--self-check")) {
  const seen = new Set();
  const duplicateNames = [];
  const missingHandlers = [];
  const invalidSchemas = [];
  for (const definition of catalog.toolDefs) {
    if (seen.has(definition.name)) duplicateNames.push(definition.name);
    seen.add(definition.name);
    if (typeof tools[definition.name] !== "function") missingHandlers.push(definition.name);
    if (!definition.schema || typeof definition.schema !== "object" || Array.isArray(definition.schema)) {
      invalidSchemas.push(definition.name + ": schema must be an object");
      continue;
    }
    for (const key of definition.required || []) {
      if (!Object.prototype.hasOwnProperty.call(definition.schema, key)) {
        invalidSchemas.push(definition.name + ": missing required schema field " + key);
      }
    }
  }
  const result = {
    status: missingHandlers.length || duplicateNames.length || invalidSchemas.length ? "failed" : "ok",
    version: VERSION,
    registeredTools: catalog.toolDefs.length,
    implementedHandlers: catalog.toolDefs.length - missingHandlers.length,
    missingHandlers,
    duplicateNames,
    schemaIssues: invalidSchemas
  };
  process.stdout.write(JSON.stringify(result) + "\n");
  process.exit(result.status === "ok" ? 0 : 1);
} else if (args.includes("--http")) {
  const portIdx = args.indexOf("--port");
  const port = portIdx >= 0 ? parseInt(args[portIdx + 1], 10) : 7878;
  httpApp.startHttpServer(port);
} else {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on("line", async line => {
    if (!line.trim()) return;
    try {
      const rpc = JSON.parse(line);
      const response = await rt.withContext({ clientIp: "127.0.0.1", transport: "stdio", adminSessionKey: "stdio" }, () => handleRpc(rpc.method, rpc.params || {}, rpc.id));
      if (response) process.stdout.write(JSON.stringify(response) + "\n");
    } catch (e) {
      console.error("Stdio JSON-RPC error:", e.message);
    }
  });
  console.error(`MCPilot v${VERSION} Stdio MCP server running (${catalog.toolDefs.length} tools)`);
}
