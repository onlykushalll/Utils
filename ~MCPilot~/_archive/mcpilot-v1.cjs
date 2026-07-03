#!/usr/bin/env node
/**
 * MCPilot — Zero-dependency MCP server (pure Node.js)
 *
 * No npm install needed. Just: node mcpilot.js --http --port 7878
 *
 * Implements MCP protocol (JSON-RPC 2.0) over HTTP.
 * 33 tools: file ops, search, process, system, git, archive, utility.
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn, exec } = require("child_process");
const http = require("http");
const { createHash, randomUUID } = require("crypto");

// ─── Process Manager ─────────────────────────────
const processes = new Map();

function startManagedProcess(command, cwd) {
  const isWindows = process.platform === "win32";
  const shell = isWindows ? "powershell.exe" : "/bin/bash";
  const child = spawn(command, { shell, cwd });
  const pid = child.pid || Date.now();
  const managed = { pid, process: child, command, output: [], startedAt: Date.now() };
  child.stdout?.on("data", (d) => { managed.output.push(d.toString()); if (managed.output.length > 10000) managed.output.shift(); });
  child.stderr?.on("data", (d) => { managed.output.push("[stderr] " + d.toString()); if (managed.output.length > 10000) managed.output.shift(); });
  processes.set(pid, managed);
  return managed;
}

// ─── Helpers ─────────────────────────────────────
const ok = (text) => ({ content: [{ type: "text", text }], isError: false });
const err = (text) => ({ content: [{ type: "text", text }], isError: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function execAsync(cmd, opts = {}) {
  return new Promise((resolve) => {
    exec(cmd, { maxBuffer: 1024 * 1024 * 10, ...opts }, (e, stdout, stderr) => {
      resolve({ stdout: stdout || "", stderr: stderr || "", error: e });
    });
  });
}

// ─── Tool Implementations ────────────────────────
const tools = {
  // ── File Operations ──
  read_file: async (a) => {
    try {
      const stat = fs.statSync(a.path);
      if (stat.isDirectory()) return err("Directory, not file. Use list_directory.");
      const content = fs.readFileSync(a.path, "utf-8");
      const lines = content.split("\n");
      const offset = a.offset || 0;
      const length = a.length || 1000;
      let start, end;
      if (offset < 0) { start = Math.max(0, lines.length + offset); end = lines.length; }
      else { start = offset; end = Math.min(lines.length, start + length); }
      const selected = lines.slice(start, end);
      return ok(`[Reading ${selected.length} lines (total: ${lines.length})]\n\n${selected.join("\n")}`);
    } catch (e) { return err(e.message); }
  },

  read_files: async (a) => {
    const results = await Promise.all(a.paths.map(async (p) => {
      try { return { path: p, ok: true, content: fs.readFileSync(p, "utf-8").split("\n").slice(0, a.maxLines || 100).join("\n") }; }
      catch (e) { return { path: p, ok: false, error: e.message }; }
    }));
    const okCount = results.filter((r) => r.ok).length;
    let out = `[Batch: ${okCount}/${results.length} succeeded]\n\n`;
    for (const r of results) out += `--- ${r.path} ---\n${r.ok ? r.content : "FAILED: " + r.error}\n\n`;
    return ok(out);
  },

  write_file: async (a) => {
    try {
      fs.mkdirSync(path.dirname(a.path), { recursive: true });
      if (a.mode === "append") fs.appendFileSync(a.path, a.content);
      else fs.writeFileSync(a.path, a.content);
      return ok(`Wrote ${a.path} (${a.content.split("\n").length} lines)`);
    } catch (e) { return err(e.message); }
  },

  create_directory: async (a) => { try { fs.mkdirSync(a.path, { recursive: true }); return ok(`Created ${a.path}`); } catch (e) { return err(e.message); } },

  list_directory: async (a) => {
    try {
      const entries = [];
      const depth = a.depth || 1;
      function scan(dir, prefix, depthLeft) {
        if (depthLeft < 0) return;
        for (const name of fs.readdirSync(dir)) {
          if (name === ".git" || name === "node_modules" || name === "__pycache__") continue;
          const full = path.join(dir, name);
          const rel = prefix ? prefix + "\\" + name : name;
          try {
            const stat = fs.statSync(full);
            if (stat.isDirectory()) { entries.push("[DIR]  " + rel); if (depthLeft > 0) scan(full, rel, depthLeft - 1); }
            else entries.push("[FILE] " + rel);
          } catch { /* skip */ }
        }
      }
      scan(a.path, "", depth - 1);
      return ok(entries.join("\n"));
    } catch (e) { return err(e.message); }
  },

  move_file: async (a) => { try { fs.mkdirSync(path.dirname(a.destination), { recursive: true }); fs.renameSync(a.source, a.destination); return ok(`Moved ${a.source} → ${a.destination}`); } catch (e) { return err(e.message); } },
  copy_file: async (a) => { try { fs.mkdirSync(path.dirname(a.destination), { recursive: true }); fs.copyFileSync(a.source, a.destination); return ok(`Copied ${a.source} → ${a.destination}`); } catch (e) { return err(e.message); } },
  delete_file: async (a) => { try { if (a.recursive) fs.rmSync(a.path, { recursive: true }); else fs.unlinkSync(a.path); return ok(`Deleted ${a.path}`); } catch (e) { return err(e.message); } },

  get_file_info: async (a) => {
    try {
      const s = fs.statSync(a.path);
      return ok(`size: ${s.size}\nisDirectory: ${s.isDirectory()}\nisFile: ${s.isFile()}\ncreated: ${s.birthtime.toISOString()}\nmodified: ${s.mtime.toISOString()}\npermissions: ${(s.mode & 0o777).toString(8)}`);
    } catch (e) { return err(e.message); }
  },

  edit_block: async (a) => {
    try {
      const content = fs.readFileSync(a.file_path, "utf-8");
      const count = content.split(a.old_string).length - 1;
      if (count === 0) return err("old_string not found");
      if (count !== (a.expected_replacements || 1)) return err(`Expected ${a.expected_replacements} but found ${count}`);
      fs.writeFileSync(a.file_path, content.split(a.old_string).join(a.new_string));
      return ok(`Replaced ${count} occurrence(s) in ${a.file_path}`);
    } catch (e) { return err(e.message); }
  },

  // ── Search ──
  search_files: async (a) => {
    try {
      const results = [];
      const pattern = a.ignoreCase ? new RegExp(a.pattern, "i") : new RegExp(a.pattern);
      const max = a.maxResults || 100;
      function scan(dir) {
        if (results.length >= max) return;
        for (const name of fs.readdirSync(dir)) {
          if (name.startsWith(".") || name === "node_modules") continue;
          const full = path.join(dir, name);
          try {
            const stat = fs.statSync(full);
            if (stat.isDirectory()) scan(full);
            else if (a.searchType === "files") { if (pattern.test(name)) results.push(full); }
            else { try { const c = fs.readFileSync(full, "utf-8"); c.split("\n").forEach((line, i) => { if (pattern.test(line)) results.push(`${full}:${i+1}: ${line.trim().substring(0,100)}`); }); } catch {} }
          } catch {}
        }
      }
      scan(a.path);
      return ok(`[${results.length} results]\n${results.join("\n")}`);
    } catch (e) { return err(e.message); }
  },

  // ── Process ──
  start_process: async (a) => {
    try {
      const m = startManagedProcess(a.command, a.cwd);
      await sleep(Math.min(a.timeout_ms || 5000, 5000));
      return ok(`PID ${m.pid}\nOutput:\n${m.output.join("").substring(0, 2000)}`);
    } catch (e) { return err(e.message); }
  },

  read_process_output: async (a) => { const m = processes.get(a.pid); if (!m) return err("No such PID"); await sleep(a.timeout_ms || 5000); return ok(`[PID ${a.pid}]\n${m.output.join("").substring(0, 5000)}`); },
  interact_with_process: async (a) => { const m = processes.get(a.pid); if (!m) return err("No such PID"); const before = m.output.length; m.process.stdin?.write(a.input + "\n"); await sleep(a.timeout_ms || 5000); return ok(m.output.slice(before).join("").substring(0, 3000)); },
  force_terminate: async (a) => { const m = processes.get(a.pid); if (!m) return err("No such PID"); m.process.kill("SIGTERM"); processes.delete(a.pid); return ok(`Terminated ${a.pid}`); },
  list_sessions: async () => { const s = [...processes.values()].map((p) => `PID ${p.pid}: "${p.command.substring(0,50)}" (${Math.round((Date.now()-p.startedAt)/1000)}s)`); return ok(s.length ? s.join("\n") : "No active sessions."); },
  list_processes: async () => { const cmd = process.platform === "win32" ? "tasklist /fo csv /nh" : "ps aux"; const r = await execAsync(cmd); return ok(r.stdout.split("\n").slice(0, 50).join("\n")); },
  kill_process: async (a) => { const cmd = process.platform === "win32" ? `taskkill /PID ${a.pid} /F` : `kill -9 ${a.pid}`; const r = await execAsync(cmd); return ok(r.error ? err(r.error.message) : ok(`Killed ${a.pid}`)); },

  // ── System ──
  system_info: async () => ok(JSON.stringify({ platform: process.platform, arch: process.arch, hostname: os.hostname(), os: os.type() + " " + os.release(), cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model, totalMemory: Math.round(os.totalmem()/1073741824) + " GB", freeMemory: Math.round(os.freemem()/1073741824) + " GB", uptime: Math.round(os.uptime()/3600) + "h", user: os.userInfo().username, homedir: os.homedir() }, null, 2)),
  network_info: async () => { const nets = os.networkInterfaces(); const r = []; for (const [name, addrs] of Object.entries(nets)) if (addrs) for (const a of addrs) r.push(`${name}: ${a.address} (${a.family})`); return ok(r.join("\n")); },
  clipboard_read: async () => { const cmd = process.platform === "win32" ? "powershell -command Get-Clipboard" : process.platform === "darwin" ? "pbpaste" : "xclip -selection clipboard -o"; const r = await execAsync(cmd); return ok(r.stdout || "(empty)"); },
  clipboard_write: async (a) => { const cmd = process.platform === "win32" ? `powershell -command "Set-Clipboard -Value '${a.text.replace(/'/g,"''")}'"` : process.platform === "darwin" ? `echo '${a.text}' | pbcopy` : `echo '${a.text}' | xclip -selection clipboard`; await execAsync(cmd); return ok("Clipboard updated"); },
  open_url: async (a) => { const cmd = process.platform === "win32" ? `start "" "${a.url}"` : process.platform === "darwin" ? `open "${a.url}"` : `xdg-open "${a.url}"`; await execAsync(cmd); return ok(`Opened ${a.url}`); },
  open_file: async (a) => { const cmd = process.platform === "win32" ? `start "" "${a.path}"` : process.platform === "darwin" ? `open "${a.path}"` : `xdg-open "${a.path}"`; await execAsync(cmd); return ok(`Opened ${a.path}`); },
  notification: async (a) => { let cmd; if (process.platform === "win32") cmd = `powershell -command "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.MessageBox]::Show('${a.message}', '${a.title}')"`; else if (process.platform === "darwin") cmd = `osascript -e 'display notification "${a.message}" with title "${a.title}"'`; else cmd = `notify-send "${a.title}" "${a.message}"`; await execAsync(cmd); return ok(`Notified: ${a.title}`); },
  screenshot: async (a) => { const out = a.output_path || path.join(os.tmpdir(), `screenshot-${Date.now()}.png`); let cmd; if (process.platform === "win32") cmd = `powershell -command "Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $bmp=New-Object System.Drawing.Bitmap($b.Width,$b.Height); $g=[System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size); $bmp.Save('${out}'); $g.Dispose(); $bmp.Dispose()"`; else if (process.platform === "darwin") cmd = `screencapture "${out}"`; else cmd = `scrot "${out}"`; await execAsync(cmd, { maxBuffer: 104857600 }); return ok(`Screenshot: ${out}`); },

  // ── Git ──
  git_status: async (a) => { const r1 = await execAsync("git status --porcelain=v1", { cwd: a.path }); const r2 = await execAsync("git branch --show-current", { cwd: a.path }); return ok(`Branch: ${r2.stdout.trim()}\n\n${r1.stdout || "(clean)"}`); },
  git_log: async (a) => { const r = await execAsync(`git log --oneline -${a.limit || 10}`, { cwd: a.path }); return ok(r.stdout); },

  // ── Archive ──
  zip_create: async (a) => { const cmd = process.platform === "win32" ? `powershell -command "Compress-Archive -Path '${a.source}\\*' -DestinationPath '${a.destination}' -Force"` : `cd "${a.source}" && zip -r "${a.destination}" .`; await execAsync(cmd, { maxBuffer: 52428800 }); return ok(`Created ${a.destination}`); },
  zip_extract: async (a) => { fs.mkdirSync(a.destination, { recursive: true }); const cmd = process.platform === "win32" ? `powershell -command "Expand-Archive -Path '${a.source}' -DestinationPath '${a.destination}' -Force"` : `unzip -o "${a.source}" -d "${a.destination}"`; await execAsync(cmd, { maxBuffer: 52428800 }); return ok(`Extracted to ${a.destination}`); },

  // ── Utility ──
  http_request: async (a) => { try { const controller = new AbortController(); const t = setTimeout(() => controller.abort(), a.timeout_ms || 30000); const res = await fetch(a.url, { method: a.method || "GET", headers: a.headers, body: a.body, signal: controller.signal }); clearTimeout(t); const text = await res.text(); return ok(`HTTP ${res.status}\n\n${text.substring(0, 5000)}`); } catch (e) { return err(e.message); } },
  download_file: async (a) => { try { fs.mkdirSync(path.dirname(a.destination), { recursive: true }); const controller = new AbortController(); const t = setTimeout(() => controller.abort(), a.timeout_ms || 60000); const res = await fetch(a.url, { signal: controller.signal }); clearTimeout(t); if (!res.ok) throw new Error(`HTTP ${res.status}`); const buf = Buffer.from(await res.arrayBuffer()); fs.writeFileSync(a.destination, buf); return ok(`Downloaded ${a.url} → ${a.destination} (${(buf.length/1024).toFixed(1)} KB)`); } catch (e) { return err(e.message); } },
  ping: async () => ok(`pong ${new Date().toISOString()}`),
};

// ─── Tool Definitions (for tools/list) ───────────
const toolDefs = [
  { name: "read_file", description: "Read file contents (offset/length pagination, negative offset = tail)", inputSchema: { type: "object", properties: { path: { type: "string" }, offset: { type: "number" }, length: { type: "number" } }, required: ["path"] }, readOnly: true },
  { name: "read_files", description: "BATCH read multiple files in PARALLEL", inputSchema: { type: "object", properties: { paths: { type: "array", items: { type: "string" } }, maxLines: { type: "number" } }, required: ["paths"] }, readOnly: true },
  { name: "write_file", description: "Write or append to a file", inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" }, mode: { type: "string", enum: ["rewrite", "append"] } }, required: ["path", "content"] }, readOnly: false },
  { name: "create_directory", description: "Create a directory (recursive)", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] }, readOnly: false },
  { name: "list_directory", description: "List directory contents with depth", inputSchema: { type: "object", properties: { path: { type: "string" }, depth: { type: "number" } }, required: ["path"] }, readOnly: true },
  { name: "move_file", description: "Move/rename a file", inputSchema: { type: "object", properties: { source: { type: "string" }, destination: { type: "string" } }, required: ["source", "destination"] }, readOnly: false },
  { name: "copy_file", description: "Copy a file", inputSchema: { type: "object", properties: { source: { type: "string" }, destination: { type: "string" } }, required: ["source", "destination"] }, readOnly: false },
  { name: "delete_file", description: "Delete a file or directory", inputSchema: { type: "object", properties: { path: { type: "string" }, recursive: { type: "boolean" } }, required: ["path"] }, readOnly: false },
  { name: "get_file_info", description: "Get file metadata", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] }, readOnly: true },
  { name: "edit_block", description: "Surgical find-and-replace in a file", inputSchema: { type: "object", properties: { file_path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" }, expected_replacements: { type: "number" } }, required: ["file_path", "old_string", "new_string"] }, readOnly: false },
  { name: "search_files", description: "Search files by name or content (regex)", inputSchema: { type: "object", properties: { path: { type: "string" }, pattern: { type: "string" }, searchType: { type: "string", enum: ["files", "content"] }, ignoreCase: { type: "boolean" }, maxResults: { type: "number" } }, required: ["path", "pattern"] }, readOnly: true },
  { name: "start_process", description: "Start a terminal process", inputSchema: { type: "object", properties: { command: { type: "string" }, timeout_ms: { type: "number" }, cwd: { type: "string" } }, required: ["command"] }, readOnly: false },
  { name: "read_process_output", description: "Read output from a running process", inputSchema: { type: "object", properties: { pid: { type: "number" }, timeout_ms: { type: "number" } }, required: ["pid"] }, readOnly: true },
  { name: "interact_with_process", description: "Send input to a running process", inputSchema: { type: "object", properties: { pid: { type: "number" }, input: { type: "string" }, timeout_ms: { type: "number" } }, required: ["pid", "input"] }, readOnly: false },
  { name: "force_terminate", description: "Terminate a managed process", inputSchema: { type: "object", properties: { pid: { type: "number" } }, required: ["pid"] }, readOnly: false },
  { name: "list_sessions", description: "List active terminal sessions", inputSchema: { type: "object", properties: {} }, readOnly: true },
  { name: "list_processes", description: "List system processes (top 50)", inputSchema: { type: "object", properties: {} }, readOnly: true },
  { name: "kill_process", description: "Kill a system process by PID", inputSchema: { type: "object", properties: { pid: { type: "number" } }, required: ["pid"] }, readOnly: false },
  { name: "system_info", description: "Get system info (OS, CPU, RAM)", inputSchema: { type: "object", properties: {} }, readOnly: true },
  { name: "network_info", description: "Get network interfaces", inputSchema: { type: "object", properties: {} }, readOnly: true },
  { name: "clipboard_read", description: "Read from clipboard", inputSchema: { type: "object", properties: {} }, readOnly: true },
  { name: "clipboard_write", description: "Write to clipboard", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }, readOnly: false },
  { name: "open_url", description: "Open URL in browser", inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] }, readOnly: false },
  { name: "open_file", description: "Open file with default app", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] }, readOnly: false },
  { name: "notification", description: "Show OS notification", inputSchema: { type: "object", properties: { title: { type: "string" }, message: { type: "string" } }, required: ["title", "message"] }, readOnly: false },
  { name: "screenshot", description: "Capture screenshot", inputSchema: { type: "object", properties: { output_path: { type: "string" } } }, readOnly: true },
  { name: "git_status", description: "Git status", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] }, readOnly: true },
  { name: "git_log", description: "Git log", inputSchema: { type: "object", properties: { path: { type: "string" }, limit: { type: "number" } }, required: ["path"] }, readOnly: true },
  { name: "zip_create", description: "Create zip archive", inputSchema: { type: "object", properties: { source: { type: "string" }, destination: { type: "string" } }, required: ["source", "destination"] }, readOnly: false },
  { name: "zip_extract", description: "Extract zip archive", inputSchema: { type: "object", properties: { source: { type: "string" }, destination: { type: "string" } }, required: ["source", "destination"] }, readOnly: false },
  { name: "http_request", description: "Make HTTP request from this PC", inputSchema: { type: "object", properties: { url: { type: "string" }, method: { type: "string" }, headers: { type: "object" }, body: { type: "string" }, timeout_ms: { type: "number" } }, required: ["url"] }, readOnly: true },
  { name: "download_file", description: "Download a file from URL", inputSchema: { type: "object", properties: { url: { type: "string" }, destination: { type: "string" }, timeout_ms: { type: "number" } }, required: ["url", "destination"] }, readOnly: false },
  { name: "ping", description: "Health check", inputSchema: { type: "object", properties: {} }, readOnly: true },
];

// ─── MCP JSON-RPC Handler ────────────────────────
async function handleRpc(method, params, id) {
  if (method === "initialize") {
    return { jsonrpc: "2.0", id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mcpilot", version: "1.0.0" } } };
  }
  if (method === "notifications/initialized") return null; // notification, no response
  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: toolDefs.map((t) => ({ ...t, annotations: { readOnlyHint: t.readOnly, destructiveHint: !t.readOnly } })) } };
  }
  if (method === "tools/call") {
    const { name, arguments: args } = params;
    const handler = tools[name];
    if (!handler) return { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${name}` } };
    try {
      const result = await handler(args || {});
      return { jsonrpc: "2.0", id, result };
    } catch (e) {
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: e.message }], isError: true } };
    }
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method: ${method}` } };
}

// ─── HTTP Server ──────────────────────────────────
function startHttpServer(port) {
  const server = http.createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", service: "mcpilot", version: "1.0.0", tools: toolDefs.length }));
      return;
    }

    if (req.url === "/api/tools" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ tools: toolDefs.map((t) => ({ name: t.name, description: t.description, readOnly: t.readOnly })) }));
      return;
    }

    if (req.url === "/api/call" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", async () => {
        try {
          const { tool, args } = JSON.parse(body);
          const handler = tools[tool];
          if (!handler) { res.writeHead(404); res.end(JSON.stringify({ ok: false, error: "Unknown tool" })); return; }
          const result = await handler(args || {});
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: !result.isError, content: result.content[0]?.text || "", isError: result.isError }));
        } catch (e) {
          res.writeHead(500); res.end(JSON.stringify({ ok: false, error: e.message }));
        }
      });
      return;
    }

    // MCP protocol endpoint
    if (req.url === "/mcp" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", async () => {
        try {
          const rpc = JSON.parse(body);
          const response = await handleRpc(rpc.method, rpc.params || {}, rpc.id);
          if (response) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(response));
          } else {
            res.writeHead(202); res.end(); // notification
          }
        } catch (e) {
          res.writeHead(400); res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error" } }));
        }
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found", endpoints: ["/health", "/api/tools", "/api/call", "/mcp"] }));
  });

  server.listen(port, () => {
    console.error(`MCPilot running on http://localhost:${port}`);
    console.error(`  Health:  http://localhost:${port}/health`);
    console.error(`  Tools:   http://localhost:${port}/api/tools`);
    console.error(`  Call:    POST http://localhost:${port}/api/call`);
    console.error(`  MCP:     POST http://localhost:${port}/mcp`);
    console.error(`  ${toolDefs.length} tools available`);
  });
}

// ─── Main ─────────────────────────────────────────
const args = process.argv.slice(2);
const httpMode = args.includes("--http");
const portIdx = args.indexOf("--port");
const port = portIdx >= 0 ? parseInt(args[portIdx + 1]) : 7878;

if (httpMode) {
  startHttpServer(port);
} else {
  // stdio mode — pump JSON-RPC over stdin/stdout
  const readline = require("readline");
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on("line", async (line) => {
    try {
      const rpc = JSON.parse(line);
      const response = await handleRpc(rpc.method, rpc.params || {}, rpc.id);
      if (response) process.stdout.write(JSON.stringify(response) + "\n");
    } catch {}
  });
  console.error("MCPilot stdio server running");
}
