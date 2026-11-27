#!/usr/bin/env node
/**
 * MCPilot v2 — Enhanced MCP server with 50 tools, auth, and retry logic.
 * Zero dependencies. Pure Node.js.
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn, exec } = require("child_process");
const http = require("http");
const crypto = require("crypto");

// ─── Auth (bearer token) ────────────────────────
const AUTH_TOKEN = process.env.MCPILOT_TOKEN || "[REDACTED_MCPILOT_KEY]";
function checkAuth(req) {
  const auth = req.headers["authorization"];
  if (!auth || auth !== `Bearer ${AUTH_TOKEN}`) return false;
  return true;
}

// ─── Process Manager ────────────────────────────
const processes = new Map();
function startManagedProcess(command, cwd) {
  const shell = process.platform === "win32" ? "powershell.exe" : "/bin/bash";
  const child = spawn(command, { shell, cwd });
  const pid = child.pid || Date.now();
  const m = { pid, process: child, command, output: [], startedAt: Date.now() };
  child.stdout?.on("data", d => { m.output.push(d.toString()); if (m.output.length > 10000) m.output.shift(); });
  child.stderr?.on("data", d => { m.output.push("[stderr] " + d.toString()); if (m.output.length > 10000) m.output.shift(); });
  processes.set(pid, m);
  return m;
}

// ─── Helpers ────────────────────────────────────
const ok = t => ({ content: [{ type: "text", text: t }], isError: false });
const err = t => ({ content: [{ type: "text", text: t }], isError: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
function execAsync(cmd, opts = {}) {
  return new Promise(resolve => {
    exec(cmd, { maxBuffer: 10485760, ...opts }, (e, stdout, stderr) => {
      resolve({ stdout: stdout || "", stderr: stderr || "", error: e });
    });
  });
}

// ─── Retry wrapper ──────────────────────────────
async function withRetry(fn, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try { return await fn(); }
    catch (e) { if (i === retries - 1) throw e; await sleep(500 * (i + 1)); }
  }
}

// ─── Tool Implementations ───────────────────────
const tools = {
  // ── File Operations (10) ──
  read_file: async a => {
    try {
      const stat = fs.statSync(a.path);
      if (stat.isDirectory()) return err("Directory. Use list_directory.");
      const content = fs.readFileSync(a.path, "utf-8");
      const lines = content.split("\n");
      const offset = a.offset || 0, length = a.length || 1000;
      let start, end;
      if (offset < 0) { start = Math.max(0, lines.length + offset); end = lines.length; }
      else { start = offset; end = Math.min(lines.length, start + length); }
      const sel = lines.slice(start, end);
      return ok(`[Reading ${sel.length} lines (total: ${lines.length})]\n\n${sel.join("\n")}`);
    } catch (e) { return err(e.message); }
  },
  read_files: async a => {
    const results = await Promise.all(a.paths.map(async p => {
      try { return { path: p, ok: true, content: fs.readFileSync(p, "utf-8").split("\n").slice(0, a.maxLines || 100).join("\n") }; }
      catch (e) { return { path: p, ok: false, error: e.message }; }
    }));
    const okCount = results.filter(r => r.ok).length;
    const totalChars = results.reduce((s, r) => s + (r.ok ? r.content.length : 0), 0);
    let out = `[Batch: ${okCount}/${results.length} succeeded, ${totalChars} chars total]\n\n`;
    for (const r of results) out += `--- ${r.path} ---\n${r.ok ? r.content : "FAILED: " + r.error}\n\n`;
    return ok(out);
  },
  write_file: async a => {
    try {
      fs.mkdirSync(path.dirname(a.path), { recursive: true });
      if (a.mode === "append") fs.appendFileSync(a.path, a.content);
      else fs.writeFileSync(a.path, a.content);
      return ok(`Wrote ${a.path} (${a.content.split("\n").length} lines)`);
    } catch (e) { return err(e.message); }
  },
  create_directory: async a => { try { fs.mkdirSync(a.path, { recursive: true }); return ok(`Created ${a.path}`); } catch (e) { return err(e.message); } },
  list_directory: async a => {
    try {
      const entries = [], depth = a.depth || 1;
      function scan(dir, prefix, dl) {
        if (dl < 0) return;
        for (const name of fs.readdirSync(dir)) {
          if ([".git","node_modules","__pycache__"].includes(name)) continue;
          const full = path.join(dir, name);
          const rel = prefix ? prefix + "\\" + name : name;
          try {
            const s = fs.statSync(full);
            if (s.isDirectory()) { entries.push("[DIR]  " + rel); if (dl > 0) scan(full, rel, dl - 1); }
            else entries.push("[FILE] " + rel);
          } catch {}
        }
      }
      scan(a.path, "", depth - 1);
      return ok(entries.join("\n"));
    } catch (e) { return err(e.message); }
  },
  move_file: async a => { try { fs.mkdirSync(path.dirname(a.destination), { recursive: true }); fs.renameSync(a.source, a.destination); return ok(`Moved ${a.source} → ${a.destination}`); } catch (e) { return err(e.message); } },
  copy_file: async a => { try { fs.mkdirSync(path.dirname(a.destination), { recursive: true }); fs.copyFileSync(a.source, a.destination); return ok(`Copied ${a.source} → ${a.destination}`); } catch (e) { return err(e.message); } },
  delete_file: async a => { try { if (a.recursive) fs.rmSync(a.path, { recursive: true }); else fs.unlinkSync(a.path); return ok(`Deleted ${a.path}`); } catch (e) { return err(e.message); } },
  get_file_info: async a => { try { const s = fs.statSync(a.path); return ok(`size: ${s.size}\nisDirectory: ${s.isDirectory()}\nisFile: ${s.isFile()}\ncreated: ${s.birthtime.toISOString()}\nmodified: ${s.mtime.toISOString()}\npermissions: ${(s.mode & 0o777).toString(8)}`); } catch (e) { return err(e.message); } },
  edit_block: async a => {
    try {
      const c = fs.readFileSync(a.file_path, "utf-8");
      const count = c.split(a.old_string).length - 1;
      if (count === 0) return err("old_string not found");
      if (count !== (a.expected_replacements || 1)) return err(`Expected ${a.expected_replacements} but found ${count}`);
      fs.writeFileSync(a.file_path, c.split(a.old_string).join(a.new_string));
      return ok(`Replaced ${count} occurrence(s) in ${a.file_path}`);
    } catch (e) { return err(e.message); }
  },

  // ── Search (1) ──
  search_files: async a => {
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
            const s = fs.statSync(full);
            if (s.isDirectory()) scan(full);
            else if (a.searchType === "files") { if (pattern.test(name)) results.push(full); }
            else { try { const c = fs.readFileSync(full, "utf-8"); c.split("\n").forEach((l, i) => { if (pattern.test(l)) results.push(`${full}:${i+1}: ${l.trim().substring(0,100)}`); }); } catch {} }
          } catch {}
        }
      }
      scan(a.path);
      return ok(`[${results.length} results]\n${results.join("\n")}`);
    } catch (e) { return err(e.message); }
  },

  // ── Process (7) ──
  start_process: async a => { try { const m = startManagedProcess(a.command, a.cwd); await sleep(Math.min(a.timeout_ms || 5000, 5000)); return ok(`PID ${m.pid}\nOutput:\n${m.output.join("").substring(0, 2000)}`); } catch (e) { return err(e.message); } },
  read_process_output: async a => { const m = processes.get(a.pid); if (!m) return err("No such PID"); await sleep(a.timeout_ms || 5000); return ok(`[PID ${a.pid}]\n${m.output.join("").substring(0, 5000)}`); },
  interact_with_process: async a => { const m = processes.get(a.pid); if (!m) return err("No such PID"); const b = m.output.length; m.process.stdin?.write(a.input + "\n"); await sleep(a.timeout_ms || 5000); return ok(m.output.slice(b).join("").substring(0, 3000)); },
  force_terminate: async a => { const m = processes.get(a.pid); if (!m) return err("No such PID"); m.process.kill("SIGTERM"); processes.delete(a.pid); return ok(`Terminated ${a.pid}`); },
  list_sessions: async () => { const s = [...processes.values()].map(p => `PID ${p.pid}: "${p.command.substring(0,50)}" (${Math.round((Date.now()-p.startedAt)/1000)}s)`); return ok(s.length ? s.join("\n") : "No active sessions."); },
  list_processes: async () => { const cmd = process.platform === "win32" ? "tasklist /fo csv /nh" : "ps aux"; const r = await execAsync(cmd); return ok(r.stdout.split("\n").slice(0, 50).join("\n")); },
  kill_process: async a => { const cmd = process.platform === "win32" ? `taskkill /PID ${a.pid} /F` : `kill -9 ${a.pid}`; const r = await execAsync(cmd); return ok(r.error ? r.error.message : `Killed ${a.pid}`); },

  // ── System (8) ──
  system_info: async () => ok(JSON.stringify({ platform: process.platform, arch: process.arch, hostname: os.hostname(), os: os.type() + " " + os.release(), cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model, totalMemory: Math.round(os.totalmem()/1073741824) + " GB", freeMemory: Math.round(os.freemem()/1073741824) + " GB", uptime: Math.round(os.uptime()/3600) + "h", user: os.userInfo().username, homedir: os.homedir() }, null, 2)),
  network_info: async () => { const nets = os.networkInterfaces(); const r = []; for (const [name, addrs] of Object.entries(nets)) if (addrs) for (const a of addrs) r.push(`${name}: ${a.address} (${a.family})`); return ok(r.join("\n")); },
  clipboard_read: async () => { const cmd = process.platform === "win32" ? "powershell -command Get-Clipboard" : process.platform === "darwin" ? "pbpaste" : "xclip -selection clipboard -o"; const r = await execAsync(cmd); return ok(r.stdout || "(empty)"); },
  clipboard_write: async a => { const cmd = process.platform === "win32" ? `powershell -command "Set-Clipboard -Value '${a.text.replace(/'/g,"''")}'"` : process.platform === "darwin" ? `echo '${a.text}' | pbcopy` : `echo '${a.text}' | xclip -selection clipboard`; await execAsync(cmd); return ok("Clipboard updated"); },
  open_url: async a => { const cmd = process.platform === "win32" ? `start "" "${a.url}"` : process.platform === "darwin" ? `open "${a.url}"` : `xdg-open "${a.url}"`; await execAsync(cmd); return ok(`Opened ${a.url}`); },
  open_file: async a => { const cmd = process.platform === "win32" ? `start "" "${a.path}"` : process.platform === "darwin" ? `open "${a.path}"` : `xdg-open "${a.path}"`; await execAsync(cmd); return ok(`Opened ${a.path}`); },
  notification: async a => { let cmd; if (process.platform === "win32") cmd = `powershell -command "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.MessageBox]::Show('${a.message}', '${a.title}')"`; else if (process.platform === "darwin") cmd = `osascript -e 'display notification "${a.message}" with title "${a.title}"'`; else cmd = `notify-send "${a.title}" "${a.message}"`; await execAsync(cmd); return ok(`Notified: ${a.title}`); },
  screenshot: async a => { const out = a.output_path || path.join(os.tmpdir(), `screenshot-${Date.now()}.png`); let cmd; if (process.platform === "win32") cmd = `powershell -command "Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $bmp=New-Object System.Drawing.Bitmap($b.Width,$b.Height); $g=[System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size); $bmp.Save('${out}'); $g.Dispose(); $bmp.Dispose()"`; else if (process.platform === "darwin") cmd = `screencapture "${out}"`; else cmd = `scrot "${out}"`; await execAsync(cmd, { maxBuffer: 104857600 }); return ok(`Screenshot: ${out}`); },

  // ── Git (2) ──
  git_status: async a => { const r1 = await execAsync("git status --porcelain=v1", { cwd: a.path }); const r2 = await execAsync("git branch --show-current", { cwd: a.path }); return ok(`Branch: ${r2.stdout.trim()}\n\n${r1.stdout || "(clean)"}`); },
  git_log: async a => { const r = await execAsync(`git log --oneline -${a.limit || 10}`, { cwd: a.path }); return ok(r.stdout); },

  // ── Archive (2) ──
  zip_create: async a => { const cmd = process.platform === "win32" ? `powershell -command "Compress-Archive -Path '${a.source}\\*' -DestinationPath '${a.destination}' -Force"` : `cd "${a.source}" && zip -r "${a.destination}" .`; await execAsync(cmd, { maxBuffer: 52428800 }); return ok(`Created ${a.destination}`); },
  zip_extract: async a => { fs.mkdirSync(a.destination, { recursive: true }); const cmd = process.platform === "win32" ? `powershell -command "Expand-Archive -Path '${a.source}' -DestinationPath '${a.destination}' -Force"` : `unzip -o "${a.source}" -d "${a.destination}"`; await execAsync(cmd, { maxBuffer: 52428800 }); return ok(`Extracted to ${a.destination}`); },

  // ── Utility (3) ──
  http_request: async a => { try { const c = new AbortController(); const t = setTimeout(() => c.abort(), a.timeout_ms || 30000); const res = await fetch(a.url, { method: a.method || "GET", headers: a.headers, body: a.body, signal: c.signal }); clearTimeout(t); const text = await res.text(); return ok(`HTTP ${res.status}\n\n${text.substring(0, 5000)}`); } catch (e) { return err(e.message); } },
  download_file: async a => { try { fs.mkdirSync(path.dirname(a.destination), { recursive: true }); const c = new AbortController(); const t = setTimeout(() => c.abort(), a.timeout_ms || 60000); const res = await fetch(a.url, { signal: c.signal }); clearTimeout(t); if (!res.ok) throw new Error(`HTTP ${res.status}`); const buf = Buffer.from(await res.arrayBuffer()); fs.writeFileSync(a.destination, buf); return ok(`Downloaded ${a.url} → ${a.destination} (${(buf.length/1024).toFixed(1)} KB)`); } catch (e) { return err(e.message); } },
  ping: async () => ok(`pong ${new Date().toISOString()}`),

  // ── NEW: Code Analysis (4) ──
  count_lines: async a => {
    try {
      const files = [];
      function scan(dir) {
        for (const name of fs.readdirSync(dir)) {
          if ([".git","node_modules","__pycache__",".venv","venv","bin","obj"].includes(name)) continue;
          const full = path.join(dir, name);
          try {
            const s = fs.statSync(full);
            if (s.isDirectory()) scan(full);
            else if (/\.(js|ts|py|cs|cpp|c|java|go|rs|rb|php|html|css|json|md|txt|sh|ps1|bat)$/i.test(name)) files.push(full);
          } catch {}
        }
      }
      scan(a.path);
      let total = 0, blank = 0, comment = 0;
      const byExt = {};
      for (const f of files) {
        try {
          const c = fs.readFileSync(f, "utf-8");
          const lines = c.split("\n");
          total += lines.length;
          for (const l of lines) {
            const t = l.trim();
            if (!t) blank++;
            else if (t.startsWith("//") || t.startsWith("#") || t.startsWith("/*") || t.startsWith("*")) comment++;
          }
          const ext = path.extname(f).toLowerCase();
          byExt[ext] = (byExt[ext] || 0) + lines.length;
        } catch {}
      }
      return ok(JSON.stringify({ files: files.length, totalLines: total, blankLines: blank, commentLines: comment, codeLines: total - blank - comment, byExtension: byExt }, null, 2));
    } catch (e) { return err(e.message); }
  },
  find_functions: async a => {
    try {
      const content = fs.readFileSync(a.path, "utf-8");
      const ext = path.extname(a.path).toLowerCase();
      let pattern;
      if (ext === ".py") pattern = /^(async\s+)?def\s+(\w+)/gm;
      else if (ext === ".js" || ext === ".ts") pattern = /^(export\s+)?(async\s+)?function\s+(\w+)|(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?\(/gm;
      else if (ext === ".cs" || ext === ".java") pattern = /(public|private|protected|static)\s+.*?\s+(\w+)\s*\(/g;
      else return err("Unsupported file type");
      const funcs = [];
      let m;
      const lines = content.split("\n");
      while ((m = pattern.exec(content)) !== null) {
        const lineNum = content.substring(0, m.index).split("\n").length;
        const name = m[2] || m[4] || m[5] || "anonymous";
        funcs.push(`Line ${lineNum}: ${name}`);
      }
      return ok(`Found ${funcs.length} functions in ${a.path}:\n${funcs.join("\n")}`);
    } catch (e) { return err(e.message); }
  },
  extract_imports: async a => {
    try {
      const content = fs.readFileSync(a.path, "utf-8");
      const ext = path.extname(a.path).toLowerCase();
      let pattern;
      if (ext === ".py") pattern = /^(?:from\s+(\S+)\s+)?import\s+(.+)/gm;
      else if (ext === ".js" || ext === ".ts") pattern = /^import\s+.+from\s+['"](.+)['"];?$/gm;
      else if (ext === ".cs") pattern = /^using\s+([^;]+);$/gm;
      else if (ext === ".java" || ext === ".go") pattern = /^import\s+([^;]+);?$/gm;
      else return err("Unsupported file type");
      const imports = [];
      let m;
      while ((m = pattern.exec(content)) !== null) imports.push(m[0]);
      return ok(`Found ${imports.length} imports:\n${imports.join("\n")}`);
    } catch (e) { return err(e.message); }
  },
  get_dependencies: async a => {
    try {
      const pkgPath = path.join(a.path, "package.json");
      const reqPath = path.join(a.path, "requirements.txt");
      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
        return ok(JSON.stringify({ type: "npm", dependencies: pkg.dependencies || {}, devDependencies: pkg.devDependencies || {} }, null, 2));
      }
      if (fs.existsSync(reqPath)) {
        const reqs = fs.readFileSync(reqPath, "utf-8").split("\n").filter(l => l.trim() && !l.startsWith("#"));
        return ok(JSON.stringify({ type: "pip", dependencies: reqs }, null, 2));
      }
      return err("No package.json or requirements.txt found");
    } catch (e) { return err(e.message); }
  },

  // ── NEW: System Extended (5) ──
  disk_usage: async a => {
    try {
      const targetPath = a.path || (process.platform === "win32" ? "C:\\" : "/");
      const cmd = process.platform === "win32"
        ? `powershell -command "Get-PSDrive -Name '${targetPath[0]}' | Select-Object Used,Free,@{N='Total';E={$_.Used+$_.Free}} | Format-List | Out-String"`
        : `df -h "${targetPath}"`;
      const r = await execAsync(cmd);
      return ok(`Disk usage for ${targetPath}:\n${r.stdout}`);
    } catch (e) { return err(e.message); }
  },
  list_services: async () => {
    try {
      const cmd = process.platform === "win32"
        ? "powershell -command \"Get-Service | Where-Object {$_.Status -eq 'Running'} | Select-Object Name,DisplayName | Format-Table -AutoSize | Out-String\""
        : "systemctl list-units --type=service --state=running";
      const r = await execAsync(cmd, { maxBuffer: 10485760 });
      return ok(r.stdout.substring(0, 5000));
    } catch (e) { return err(e.message); }
  },
  list_startup_items: async () => {
    try {
      const cmd = process.platform === "win32"
        ? "powershell -command \"Get-CimInstance Win32_StartupCommand | Select-Object Name,Command,Location | Format-Table -AutoSize | Out-String\""
        : "systemctl list-unit-files --state=enabled";
      const r = await execAsync(cmd, { maxBuffer: 10485760 });
      return ok(r.stdout.substring(0, 5000));
    } catch (e) { return err(e.message); }
  },
  list_installed_programs: async () => {
    try {
      const cmd = process.platform === "win32"
        ? "powershell -command \"Get-ItemProperty HKLM:\\\\Software\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\Uninstall\\\\* | Where-Object {$_.DisplayName} | Select-Object DisplayName,DisplayVersion | Format-Table -AutoSize | Out-String\""
        : process.platform === "darwin" ? "ls /Applications" : "dpkg -l | tail -50";
      const r = await execAsync(cmd, { maxBuffer: 10485760 });
      return ok(r.stdout.substring(0, 8000));
    } catch (e) { return err(e.message); }
  },
  wifi_info: async () => {
    try {
      const cmd = process.platform === "win32"
        ? "netsh wlan show interfaces"
        : process.platform === "darwin" ? "networksetup -getairportnetwork en0" : "iwconfig";
      const r = await execAsync(cmd);
      return ok(r.stdout.substring(0, 3000));
    } catch (e) { return err(e.message); }
  },

  // ── NEW: Dev Tools (4) ──
  port_scan: async a => {
    try {
      const target = a.host || "localhost";
      const ports = a.ports || [22, 80, 443, 3000, 3306, 5432, 6379, 7878, 8080, 27017];
      const results = await Promise.all(ports.map(async port => {
        return new Promise(resolve => {
          const net = require("net");
          const s = new net.Socket();
          s.setTimeout(2000);
          s.on("connect", () => { s.destroy(); resolve({ port, open: true }); });
          s.on("timeout", () => { s.destroy(); resolve({ port, open: false }); });
          s.on("error", () => { resolve({ port, open: false }); });
          s.connect(port, target);
        });
      }));
      const open = results.filter(r => r.open).map(r => r.port);
      return ok(`Open ports on ${target}: ${open.length ? open.join(", ") : "none"}\n\nScanned: ${ports.join(", ")}`);
    } catch (e) { return err(e.message); }
  },
  kill_port: async a => {
    try {
      const cmd = process.platform === "win32"
        ? `powershell -command "Get-Process -Id (Get-NetTCPConnection -LocalPort ${a.port}).OwningProcess -ErrorAction SilentlyContinue | Stop-Process -Force"`
        : `fuser -k ${a.port}/tcp`;
      await execAsync(cmd);
      return ok(`Killed process on port ${a.port}`);
    } catch (e) { return err(e.message); }
  },
  get_env_vars: async () => {
    const vars = Object.entries(process.env).map(([k, v]) => `${k}=${v}`);
    return ok(`Environment variables (${vars.length}):\n${vars.join("\n")}`);
  },
  powershell_run: async a => {
    try {
      const r = await execAsync(`powershell -command "${a.command.replace(/"/g, '\\"')}"`, { maxBuffer: 10485760 });
      return ok(r.stdout + (r.stderr ? `\n[stderr]\n${r.stderr}` : ""));
    } catch (e) { return err(e.message); }
  },

  // ── NEW: Utilities (5) ──
  base64_encode: async a => ok(Buffer.from(a.text).toString("base64")),
  base64_decode: async a => { try { return ok(Buffer.from(a.text, "base64").toString("utf-8")); } catch (e) { return err(e.message); } },
  json_format: async a => { try { return ok(JSON.stringify(JSON.parse(a.text), null, 2)); } catch (e) { return err("Invalid JSON: " + e.message); } },
  uuid_generate: async () => ok(crypto.randomUUID()),
  regex_test: async a => { try { const re = new RegExp(a.pattern, a.flags || ""); const matches = a.text.match(re); return ok(JSON.stringify({ matched: !!matches, matches: matches || [] }, null, 2)); } catch (e) { return err(e.message); } },

  // ── NEW: Windows-specific (2) ──
  registry_read: async a => {
    try {
      const cmd = `powershell -command "Get-ItemProperty -Path '${a.path}' | Select-Object * -ExcludeProperty PS* | Format-List | Out-String"`;
      const r = await execAsync(cmd);
      return ok(r.stdout || "(no data)");
    } catch (e) { return err(e.message); }
  },
  event_log_read: async a => {
    try {
      const logName = a.logName || "Application";
      const maxEvents = a.maxEvents || 10;
      const cmd = `powershell -command "Get-WinEvent -LogName '${logName}' -MaxEvents ${maxEvents} | Select-Object TimeCreated,Id,LevelDisplayName,Message | Format-List | Out-String"`;
      const r = await execAsync(cmd, { maxBuffer: 10485760 });
      return ok(r.stdout.substring(0, 8000));
    } catch (e) { return err(e.message); }
  },
};

// ─── Tool Definitions ───────────────────────────
const toolDefs = [
  { name: "read_file", desc: "Read file (offset/length, neg offset=tail)", schema: { path: "string", offset: "number", length: "number" }, required: ["path"], ro: true },
  { name: "read_files", desc: "BATCH read multiple files in PARALLEL", schema: { paths: "array", maxLines: "number" }, required: ["paths"], ro: true },
  { name: "write_file", desc: "Write/append file", schema: { path: "string", content: "string", mode: "string" }, required: ["path", "content"], ro: false },
  { name: "create_directory", desc: "Create directory (recursive)", schema: { path: "string" }, required: ["path"], ro: false },
  { name: "list_directory", desc: "List directory with depth", schema: { path: "string", depth: "number" }, required: ["path"], ro: true },
  { name: "move_file", desc: "Move/rename file", schema: { source: "string", destination: "string" }, required: ["source", "destination"], ro: false },
  { name: "copy_file", desc: "Copy file", schema: { source: "string", destination: "string" }, required: ["source", "destination"], ro: false },
  { name: "delete_file", desc: "Delete file/dir", schema: { path: "string", recursive: "boolean" }, required: ["path"], ro: false },
  { name: "get_file_info", desc: "File metadata", schema: { path: "string" }, required: ["path"], ro: true },
  { name: "edit_block", desc: "Surgical find-and-replace", schema: { file_path: "string", old_string: "string", new_string: "string", expected_replacements: "number" }, required: ["file_path", "old_string", "new_string"], ro: false },
  { name: "search_files", desc: "Search files by name or content", schema: { path: "string", pattern: "string", searchType: "string", ignoreCase: "boolean", maxResults: "number" }, required: ["path", "pattern"], ro: true },
  { name: "start_process", desc: "Start terminal process", schema: { command: "string", timeout_ms: "number", cwd: "string" }, required: ["command"], ro: false },
  { name: "read_process_output", desc: "Read process output", schema: { pid: "number", timeout_ms: "number" }, required: ["pid"], ro: true },
  { name: "interact_with_process", desc: "Send input to process", schema: { pid: "number", input: "string", timeout_ms: "number" }, required: ["pid", "input"], ro: false },
  { name: "force_terminate", desc: "Terminate managed process", schema: { pid: "number" }, required: ["pid"], ro: false },
  { name: "list_sessions", desc: "List active sessions", schema: {}, required: [], ro: true },
  { name: "list_processes", desc: "List system processes", schema: {}, required: [], ro: true },
  { name: "kill_process", desc: "Kill system process", schema: { pid: "number" }, required: ["pid"], ro: false },
  { name: "system_info", desc: "System info", schema: {}, required: [], ro: true },
  { name: "network_info", desc: "Network interfaces", schema: {}, required: [], ro: true },
  { name: "clipboard_read", desc: "Read clipboard", schema: {}, required: [], ro: true },
  { name: "clipboard_write", desc: "Write clipboard", schema: { text: "string" }, required: ["text"], ro: false },
  { name: "open_url", desc: "Open URL in browser", schema: { url: "string" }, required: ["url"], ro: false },
  { name: "open_file", desc: "Open file with default app", schema: { path: "string" }, required: ["path"], ro: false },
  { name: "notification", desc: "Show OS notification", schema: { title: "string", message: "string" }, required: ["title", "message"], ro: false },
  { name: "screenshot", desc: "Capture screenshot", schema: { output_path: "string" }, required: [], ro: true },
  { name: "git_status", desc: "Git status", schema: { path: "string" }, required: ["path"], ro: true },
  { name: "git_log", desc: "Git log", schema: { path: "string", limit: "number" }, required: ["path"], ro: true },
  { name: "zip_create", desc: "Create zip archive", schema: { source: "string", destination: "string" }, required: ["source", "destination"], ro: false },
  { name: "zip_extract", desc: "Extract zip archive", schema: { source: "string", destination: "string" }, required: ["source", "destination"], ro: false },
  { name: "http_request", desc: "HTTP request from PC", schema: { url: "string", method: "string", headers: "object", body: "string", timeout_ms: "number" }, required: ["url"], ro: true },
  { name: "download_file", desc: "Download file from URL", schema: { url: "string", destination: "string", timeout_ms: "number" }, required: ["url", "destination"], ro: false },
  { name: "ping", desc: "Health check", schema: {}, required: [], ro: true },
  // NEW tools
  { name: "count_lines", desc: "Count lines of code in directory (by extension)", schema: { path: "string" }, required: ["path"], ro: true },
  { name: "find_functions", desc: "Find functions in a source file", schema: { path: "string" }, required: ["path"], ro: true },
  { name: "extract_imports", desc: "Extract imports from a source file", schema: { path: "string" }, required: ["path"], ro: true },
  { name: "get_dependencies", desc: "Get project dependencies (package.json or requirements.txt)", schema: { path: "string" }, required: ["path"], ro: true },
  { name: "disk_usage", desc: "Get disk usage for a path", schema: { path: "string" }, required: [], ro: true },
  { name: "list_services", desc: "List running services", schema: {}, required: [], ro: true },
  { name: "list_startup_items", desc: "List startup items", schema: {}, required: [], ro: true },
  { name: "list_installed_programs", desc: "List installed programs", schema: {}, required: [], ro: true },
  { name: "wifi_info", desc: "Get WiFi/network info", schema: {}, required: [], ro: true },
  { name: "port_scan", desc: "Scan ports on a host", schema: { host: "string", ports: "array" }, required: [], ro: true },
  { name: "kill_port", desc: "Kill process on a port", schema: { port: "number" }, required: ["port"], ro: false },
  { name: "get_env_vars", desc: "Get environment variables", schema: {}, required: [], ro: true },
  { name: "powershell_run", desc: "Run raw PowerShell command (Windows)", schema: { command: "string" }, required: ["command"], ro: false },
  { name: "base64_encode", desc: "Base64 encode text", schema: { text: "string" }, required: ["text"], ro: true },
  { name: "base64_decode", desc: "Base64 decode text", schema: { text: "string" }, required: ["text"], ro: true },
  { name: "json_format", desc: "Format JSON", schema: { text: "string" }, required: ["text"], ro: true },
  { name: "uuid_generate", desc: "Generate UUID", schema: {}, required: [], ro: true },
  { name: "regex_test", desc: "Test regex against text", schema: { pattern: "string", text: "string", flags: "string" }, required: ["pattern", "text"], ro: true },
  { name: "registry_read", desc: "Read Windows registry (Windows only)", schema: { path: "string" }, required: ["path"], ro: true },
  { name: "event_log_read", desc: "Read Windows event log", schema: { logName: "string", maxEvents: "number" }, required: [], ro: true },
];

// ─── MCP JSON-RPC ───────────────────────────────
async function handleRpc(method, params, id) {
  if (method === "initialize") return { jsonrpc: "2.0", id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mcpilot", version: "2.0.0" } } };
  if (method === "notifications/initialized") return null;
  if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: toolDefs.map(t => ({ name: t.name, description: t.desc, inputSchema: { type: "object", properties: Object.fromEntries(Object.entries(t.schema).map(([k,v]) => [k, { type: v }])), required: t.required, additionalProperties: false }, annotations: { readOnlyHint: t.ro, destructiveHint: !t.ro } })) } };
  if (method === "tools/call") {
    const { name, arguments: args } = params;
    const handler = tools[name];
    if (!handler) return { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${name}` } };
    try {
      const result = await withRetry(() => handler(args || {}));
      return { jsonrpc: "2.0", id, result };
    } catch (e) {
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: e.message }], isError: true } };
    }
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method: ${method}` } };
}

// ─── HTTP Server ─────────────────────────────────
function startHttpServer(port) {
  const server = http.createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

    // Health (no auth)
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", service: "mcpilot", version: "2.0.0", tools: toolDefs.length }));
      return;
    }

    // Auth required for everything else
    if (!checkAuth(req)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Unauthorized. Set MCPILOT_TOKEN env var and send Authorization: Bearer <token>" }));
      return;
    }

    if (req.url === "/api/tools" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ tools: toolDefs.map(t => ({ name: t.name, description: t.desc, readOnly: t.ro })) }));
      return;
    }

    if (req.url === "/api/call" && req.method === "POST") {
      let body = "";
      req.on("data", c => body += c);
      req.on("end", async () => {
        try {
          const { tool, args } = JSON.parse(body);
          const handler = tools[tool];
          if (!handler) { res.writeHead(404); res.end(JSON.stringify({ ok: false, error: "Unknown tool" })); return; }
          const result = await withRetry(() => handler(args || {}));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: !result.isError, content: result.content[0]?.text || "", isError: result.isError }));
        } catch (e) { res.writeHead(500); res.end(JSON.stringify({ ok: false, error: e.message })); }
      });
      return;
    }

    if (req.url === "/mcp" && req.method === "POST") {
      let body = "";
      req.on("data", c => body += c);
      req.on("end", async () => {
        try {
          const rpc = JSON.parse(body);
          const response = await handleRpc(rpc.method, rpc.params || {}, rpc.id);
          if (response) { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(response)); }
          else { res.writeHead(202); res.end(); }
        } catch (e) { res.writeHead(400); res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error" } })); }
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  server.listen(port, () => {
    console.error(`MCPilot v2.0 running on http://localhost:${port}`);
    console.error(`  ${toolDefs.length} tools available`);
    console.error(`  Auth: Bearer token required (MCPILOT_TOKEN env var)`);
  });
}

const args = process.argv.slice(2);
if (args.includes("--http")) {
  const portIdx = args.indexOf("--port");
  const port = portIdx >= 0 ? parseInt(args[portIdx + 1]) : 7878;
  startHttpServer(port);
} else {
  const readline = require("readline");
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on("line", async line => {
    try {
      const rpc = JSON.parse(line);
      const response = await handleRpc(rpc.method, rpc.params || {}, rpc.id);
      if (response) process.stdout.write(JSON.stringify(response) + "\n");
    } catch {}
  });
  console.error("MCPilot v2.0 stdio server running");
}
