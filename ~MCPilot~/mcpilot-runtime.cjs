"use strict";
// MCPilot 4.1 runtime helpers. No dependencies.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, execFile } = require("child_process");
const { AsyncLocalStorage } = require("async_hooks");
const net = require("net");
const { monitorEventLoopDelay } = require("perf_hooks");

const IS_WIN = process.platform === "win32";
const als = new AsyncLocalStorage();
const SSE_KEEPALIVE_MS = Number(process.env.MCPILOT_SSE_KEEPALIVE_MS) || 15000;
const SSE_SWITCH_MS = Number(process.env.MCPILOT_SSE_SWITCH_MS) || 8000;
const MAX_RESULT_CHARS = 256000;
const MAX_BUFFER = 256 * 1024;
const RETAIN_MS = 15 * 60 * 1000;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// BOM => Windows PowerShell 5.1 reads the temp script as UTF-8 (without it: ANSI, which corrupts non-ASCII text).
// try-line => UTF-8 stdout (default is the OEM code page, which turns non-ASCII output into '?').
const PS_PRELUDE = "\uFEFFtry{[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)}catch{}; $ProgressPreference='SilentlyContinue'\r\n"; // kept for compatibility (4.1)
const PS_BOM = "\uFEFF";
function psArgs(file) { return ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "try{[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)}catch{}; $ProgressPreference='SilentlyContinue'; & '" + String(file).replace(/'/g, "''") + "'; if(-not $? -and -not $LASTEXITCODE){exit 1}; exit $LASTEXITCODE"]; }

function withContext(ctx, fn) { return als.run(ctx, fn); }
function getContext() { return als.getStore() || {}; }

function killProcessTree(pid) {
  if (!pid) return;
  try {
    if (IS_WIN) execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
    else process.kill(-pid, "SIGKILL");
  } catch { try { process.kill(pid, "SIGKILL"); } catch {} }
}

// ---- which shell? PowerShell unless the text is clearly cmd syntax ----
const PS_HINT = /\b(?:Get|Set|New|Remove|Select|Where|ForEach|Write|Out|Invoke|Test|Start|Stop|Add|Import|Export|Format|Measure|Sort|Group|Join|Split|Copy|Move|Rename|Clear|Compare|ConvertTo|ConvertFrom|Resolve|Read|Wait|Enter|Push|Pop)-[A-Za-z]+|\$[A-Za-z_{(]|^\s*&\s|\[[A-Za-z.]+\]::|\|\s*(?:[%?]|(?:select|where|foreach|sort|out-|format-|measure|group)\b)/im;
const CMD_HINT = /&&|\|\||%[A-Za-z_][A-Za-z0-9_]*%|^\s*(?:dir\s+\/|copy\s+\/|del\s+\/|rd\s+\/|md\s|set\s+[A-Za-z_]+=|cls\b|ver\b|findstr\b|taskkill\b|attrib\b|assoc\b|mklink\b)/im;
function pickShell(cmd, requested) {
  const r = String(requested || "auto").toLowerCase();
  if (r === "cmd" || r === "cmd.exe") return "cmd";
  if (r === "powershell" || r === "pwsh" || r === "ps") return "powershell";
  const c = String(cmd || "");
  if (PS_HINT.test(c)) return "powershell";
  if (CMD_HINT.test(c)) return "cmd";
  return "powershell";
}

// ---- background sessions (kept 15 min after exit so output is never lost) ----
const sessions = new Map();
let seq = 0;

function appendStreamSlice(current, chunk) {
  const next = current + chunk;
  return next.length > MAX_BUFFER ? next.slice(-MAX_BUFFER) : next;
}
function appendOutput(s, text, isErr = false) {
  if (!text) return;
  if (isErr) {
    s.stderr = appendStreamSlice(s.stderr, text);
    const tagged = String(text).split(/(\r?\n)/).map((part, idx) => {
      if (idx % 2 === 1 || !part) return part;
      const atLineStart = idx === 0 ? s._atErrLineStart : true;
      return atLineStart ? "[stderr] " + part : part;
    }).join("");
    s._atErrLineStart = /\r?\n$/.test(text);
    text = tagged;
  } else {
    s.stdout = appendStreamSlice(s.stdout, text);
  }
  s.total += text.length;
  s.all += text;
  s.unread += text;
  if (s.all.length > MAX_BUFFER) { s.all = s.all.slice(-MAX_BUFFER); s.truncated = true; }
  if (s.unread.length > MAX_BUFFER) { s.unread = s.unread.slice(-MAX_BUFFER); s.unreadCut = true; }
}

function startSession(command, opts = {}) {
  const runningNow = [...sessions.values()].filter(x => !x.exited).length;
  const maxRunning = Number(getPolicy().maxRunning) || 128;
  if (runningNow >= maxRunning) throw new Error("Too many running processes (" + runningNow + "/" + maxRunning + "). Use list_sessions and force_terminate to clean up.");
  const shell = IS_WIN ? pickShell(command, opts.shell) : "bash";
  const stdio = [opts.interactive ? "pipe" : "ignore", "pipe", "pipe"];
  const cwd = opts.cwd ? resolveHostPath(opts.cwd) : undefined;
  let child, scriptFile = null;
  if (!IS_WIN) {
    child = spawn("/bin/bash", ["-lc", command], { cwd, stdio, detached: true });
  } else if (shell === "cmd") {
    if (/[\r\n]/.test(command)) {
      scriptFile = path.join(os.tmpdir(), "mcpilot-cmd-" + Date.now() + "-" + Math.random().toString(36).slice(2) + ".cmd");
      fs.writeFileSync(scriptFile, "@echo off\r\nchcp 65001>nul\r\n" + String(command).replace(/\r?\n/g, "\r\n") + "\r\n", "utf8");
      child = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/c", scriptFile], { cwd, stdio, windowsHide: true });
    } else {
      child = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", '"chcp 65001>nul & ' + command + '"'], { cwd, stdio, windowsHide: true, windowsVerbatimArguments: true });
    }
  } else {
    scriptFile = path.join(os.tmpdir(), "mcpilot-run-" + Date.now() + "-" + Math.random().toString(36).slice(2) + ".ps1");
    fs.writeFileSync(scriptFile, PS_BOM + command, "utf8");
    child = spawn("powershell.exe", psArgs(scriptFile), { cwd, stdio, windowsHide: true });
  }
  const s = { pid: child.pid || -(++seq), child, command: String(command), shell, owner: opts.owner || getContext().adminSessionKey || "shared", startedAt: Date.now(), endedAt: null, exited: false, exitCode: null, signal: null, spawnError: null,
    all: "", unread: "", stdout: "", stderr: "", _atErrLineStart: true, total: 0, truncated: false, unreadCut: false, waiters: [], timers: [], hardTimedOut: false };
  const finish = (code, signal) => {
    if (s.exited) return;
    s.exited = true; s.exitCode = code; s.signal = signal; s.endedAt = Date.now();
    s.timers.forEach(clearTimeout);
    if (scriptFile) { try { fs.unlinkSync(scriptFile); } catch {} }
    const t = setTimeout(() => sessions.delete(s.pid), RETAIN_MS); if (t.unref) t.unref();
    s.waiters.splice(0).forEach(fn => fn());
  };
  if (child.stdout) { child.stdout.setEncoding("utf8"); child.stdout.on("data", t => appendOutput(s, t, false)); }
  if (child.stderr) { child.stderr.setEncoding("utf8"); child.stderr.on("data", t => appendOutput(s, t, true)); }
  child.on("error", e => { s.spawnError = (e.code ? e.code + ": " : "") + e.message; appendOutput(s, "[spawn error] " + e.message + "\n"); finish(null, null); });
  child.on("exit", (code, signal) => { s.exitCode = code; s.signal = signal; const t = setTimeout(() => finish(code, signal), 1500); if (t.unref) t.unref(); s.timers.push(t); });
  child.on("close", (code, signal) => finish(code, signal));
  if (opts.hardMs) {
    const t = setTimeout(() => { s.hardTimedOut = true; appendOutput(s, "\n[MCPilot: hard time limit " + Math.round(opts.hardMs / 1000) + "s reached - process tree killed]\n"); killProcessTree(s.pid); }, opts.hardMs);
    if (t.unref) t.unref();
    s.timers.push(t);
  }
  sessions.set(s.pid, s);
  return s;
}

// Resolves "exit" | "quiet" | "timeout". quietMs > 0 returns early once output has arrived and then stopped for quietMs.
function waitSession(s, maxMs, opts = {}) {
  const quietMs = opts.quietMs || 0;
  return new Promise(resolve => {
    if (s.exited) return resolve("exit");
    if (!(maxMs > 0)) return resolve("timeout");
    let last = s.total, lastChange = Date.now(), done = false, iv = null, to = null;
    const end = reason => {
      if (done) return;
      done = true; clearInterval(iv); clearTimeout(to);
      const i = s.waiters.indexOf(onExit); if (i >= 0) s.waiters.splice(i, 1);
      resolve(reason);
    };
    const onExit = () => end("exit");
    s.waiters.push(onExit);
    to = setTimeout(() => end("timeout"), maxMs);
    iv = setInterval(() => {
      if (s.total !== last) { last = s.total; lastChange = Date.now(); }
      else if (quietMs && s.total > 0 && Date.now() - lastChange >= quietMs) end("quiet");
    }, 40);
  });
}

function takeUnread(s) {
  const t = (s.unreadCut ? "[earlier output omitted]\n" : "") + s.unread;
  s.unread = ""; s.unreadCut = false;
  return t;
}
function getSession(pid) { return sessions.get(Number(pid)); }
function noSuchPid(pid) { return "No such PID " + pid + ". Sessions stay readable for 15 min after they exit; call list_sessions to see what exists."; }
function statusLine(s) {
  const secs = Math.round(((s.endedAt || Date.now()) - s.startedAt) / 1000);
  if (!s.exited) return "[PID " + s.pid + " running " + secs + "s]";
  return "[PID " + s.pid + " finished: " + (s.exitCode === null ? "signal " + s.signal : "exit code " + s.exitCode) + " after " + secs + "s]";
}
function listSessionsStructured() {
  const now = Date.now();
  return [...sessions.values()]
    .map(s => ({
      pid: s.pid,
      running: !s.exited,
      exited: !!s.exited,
      shell: s.shell || "powershell",
      owner: s.owner ? String(s.owner).slice(0, 24) : "shared",
      startedAt: new Date(s.startedAt).toISOString(),
      endedAt: s.endedAt ? new Date(s.endedAt).toISOString() : null,
      elapsedSec: Math.max(0, Math.round(((s.endedAt || now) - s.startedAt) / 1000)),
      exitCode: s.exitCode,
      signal: s.signal,
      hardTimedOut: !!s.hardTimedOut,
      command: String(s.command || "").replace(/\s+/g, " ").trim().slice(0, 140)
    }))
    .sort((a, b) => Number(b.running) - Number(a.running) || b.pid - a.pid);
}
async function readText(s, a = {}) {
  const wait = clamp(Number(a.timeout_ms) || 5000, 0, 30000);
  if (!s.exited && wait > 0) await waitSession(s, s.unread ? Math.min(wait, 300) : wait, { quietMs: s.unread ? 150 : 300 });
  let text;
  if (a.full === true) { text = (s.truncated ? "[earlier output omitted]\n" : "") + s.all; s.unread = ""; s.unreadCut = false; }
  else text = takeUnread(s);
  return statusLine(s) + "\n" + text;
}
async function interact(s, a = {}) {
  if (s.exited) return statusLine(s) + "\n(process already exited; nothing was sent)";
  if (!s.child.stdin || s.child.stdin.destroyed) return statusLine(s) + "\n(stdin is not available for this session)";
  s.child.stdin.write(String(a.input) + "\n");
  return readText(s, { timeout_ms: a.timeout_ms || 3000 });
}
function killSession(pid) { const s = getSession(pid); if (!s) return false; if (!s.exited) killProcessTree(s.pid); return true; }
function listSessions() {
  return [...sessions.values()].map(s => "PID " + s.pid + " " + (s.exited ? "finished(" + (s.exitCode === null ? s.signal : s.exitCode) + ")" : "running") + " " + Math.round(((s.endedAt || Date.now()) - s.startedAt) / 1000) + "s [" + s.shell + (s.owner ? " owner:" + String(s.owner).slice(0, 18) : "") + "] " + JSON.stringify(s.command.replace(/\s+/g, " ").slice(0, 60)));
}

// Run a command and return when it exits OR after softMs (then it keeps running as a session the caller can poll).
async function runCommand(command, opts = {}) {
  const sse = !!getContext().sse;
  const softMs = clamp(Number(opts.softMs) || (sse ? 150000 : 55000), 1000, sse ? 240000 : 85000);
  const hardMs = clamp(Number(opts.hardMs) || 600000, 1000, 3600000);
  const s = startSession(command, { cwd: opts.cwd, shell: opts.shell, hardMs });
  await waitSession(s, softMs);
  const out = takeUnread(s);
  const nl = out && !out.endsWith("\n") ? "\n" : "";
  if (!s.exited) return { done: false, isError: false, text: out + nl + "[Still running after " + Math.round(softMs / 1000) + "s - PID " + s.pid + ". Call read_process_output {pid:" + s.pid + "} for more output or force_terminate {pid:" + s.pid + "} to stop it. Output stays readable for 15 min after it exits.]" };
  sessions.delete(s.pid);
  const failed = s.exitCode !== 0;
  return { done: true, isError: failed || s.hardTimedOut, text: out + (failed ? nl + "[exit code " + (s.exitCode === null ? "signal " + s.signal : s.exitCode) + "]" : "") };
}

function raceTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve({ done: false }), ms);
    promise.then(v => { clearTimeout(t); resolve({ done: true, value: v }); }, e => { clearTimeout(t); reject(e); });
  });
}

// ---- EOL-safe text edits (Windows files are CRLF/mixed; models send LF) ----
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const anchorRe = needle => new RegExp(esc(String(needle).replace(/\r\n/g, "\n")).replace(/\n/g, "\\r?\\n"), "g");
function dominantEol(t) { const crlf = (t.match(/\r\n/g) || []).length; const lf = (t.match(/\n/g) || []).length - crlf; return crlf > lf ? "\r\n" : "\n"; }
function notFoundHint(body, oldStr) {
  const norm = String(oldStr).replace(/\r\n/g, "\n");
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const needleLines = norm.split("\n").map(l => l.trim()).filter(Boolean);
  const first = needleLines[0];
  if (!first) return "old_string is empty.";
  const idx = body.indexOf(first);
  if (idx >= 0) {
    const line = body.slice(0, idx).split("\n").length;
    return "old_string not found as a whole. Its first non-blank line matches near line " + line + ", so indentation, trailing spaces, or a later line differs. Re-read lines " + Math.max(1, line - 1) + "-" + (line + norm.split("\n").length + 1) + " and copy verbatim.";
  }
  const fuzzyIdx = lines.findIndex(l => l.trim() === first);
  if (fuzzyIdx >= 0) {
    const sample = lines.slice(Math.max(0, fuzzyIdx - 1), fuzzyIdx + 3).map((l, i) => (Math.max(1, fuzzyIdx) + i) + ": " + l).join("\n");
    return "old_string not found exactly; closest trimmed match near line " + (fuzzyIdx + 1) + ":\n" + sample;
  }
  return "old_string not found (even its first non-blank line is absent). Re-read the file or search_files first.";
}
function diffPreview(before, after, maxLines = 18) {
  const a = before.replace(/\r\n/g, "\n").split("\n");
  const b = after.replace(/\r\n/g, "\n").split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1, endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) { endA--; endB--; }
  const out = [`@@ lines ${start + 1}..${Math.max(start + 1, endA + 1)} @@`];
  for (let i = start; i <= endA && out.length < maxLines; i++) out.push("- " + a[i].slice(0, 200));
  for (let j = start; j <= endB && out.length < maxLines; j++) out.push("+ " + b[j].slice(0, 200));
  if (out.length >= maxLines) out.push("... (diff truncated)");
  return out.join("\n");
}
// expected: undefined => exactly 1 match required; number => exactly that many; "first" => replace first match only
function editText(text, oldStr, newStr, expected) {
  const bom = text.charCodeAt(0) === 0xFEFF;
  const body = bom ? text.slice(1) : text;
  if (!oldStr) return { ok: false, count: 0, error: "old_string is empty." };
  const re = anchorRe(oldStr);
  const found = [...body.matchAll(re)];
  if (!found.length) return { ok: false, count: 0, error: notFoundHint(body, oldStr) };
  if (expected !== "first") {
    const want = Number(expected) || 1;
    if (found.length !== want) return { ok: false, count: found.length, error: "Expected " + want + " match(es) but found " + found.length + ". Add surrounding context to old_string or pass expected_replacements." };
  }
  const eol = dominantEol(body);
  const repl = String(newStr).replace(/\r\n/g, "\n");
  let n = 0;
  const out = body.replace(re, m => (expected === "first" && n++ > 0) ? m : repl.replace(/\n/g, m.includes("\r\n") ? "\r\n" : eol));
  return { ok: true, count: expected === "first" ? 1 : found.length, text: (bom ? "\uFEFF" : "") + out, diff: diffPreview(body, out) };
}
function editFile(file, oldStr, newStr, expected) {
  const target = resolveHostPath(file) || path.resolve(String(file));
  const r = editText(fs.readFileSync(target, "utf8"), oldStr, newStr, expected);
  if (r.ok) { snapshot(target, "edit"); fs.writeFileSync(target, r.text, "utf8"); }
  return r;
}

function readFileCapped(p, { maxBytes = 60000, offset = 0 } = {}) {
  const target = resolveHostPath(p) || path.resolve(String(p));
  const secErr = secretReadPolicy("read", target);
  if (secErr) return { ok: false, error: secErr };
  const st = fs.statSync(target);
  if (st.isDirectory()) return { ok: false, error: "Is a directory" };
  const fd = fs.openSync(target, "r");
  try {
    const len = Math.min(maxBytes, Math.max(0, st.size - offset));
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, offset);
    if (buf.includes(0)) return { ok: false, error: "Binary file (" + st.size + " bytes). Use read_file_binary_chunk or get_file_hash." };
    let text = buf.toString("utf8");
    if (offset === 0 && text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return { ok: true, text, size: st.size, truncated: offset + len < st.size, nextOffset: offset + len };
  } finally { fs.closeSync(fd); }
}

function capResult(result) {
  try {
    if (!result || !Array.isArray(result.content)) return result;
    const ctx = getContext();
    const polCap = getPolicy().maxResultChars;
    if (ctx.unlimited === true || ctx.maxResultChars === 0 || polCap === 0) return result;
    const cap = Number(ctx.maxResultChars) || Number(polCap) || MAX_RESULT_CHARS;
    if (!(cap > 0)) return result;
    let total = 0;
    const content = result.content.map(c => {
      if (!c || c.type !== "text" || typeof c.text !== "string") return c;
      const room = Math.max(0, cap - total);
      if (c.text.length <= room) { total += c.text.length; return c; }
      total = cap;
      return { ...c, text: c.text.slice(0, room) + "\n[MCPilot: output cut at " + cap + " characters. Pass max_chars / offset or update .mcpilot-policy.json maxResultChars.]" };
    });
    return { ...result, content };
  } catch { return result; }
}

function pickTool(tools, ...names) {
  for (const n of names) if (typeof n === "string" && has(tools, n) && typeof tools[n] === "function") return tools[n];
  return null;
}

// c-ares (dns.resolve*) fails with ECONNREFUSED on some Windows setups; retry through public resolvers.
function dnsWithFallback(dns) {
  const out = {};
  for (const n of ["resolve4", "resolve6", "resolveMx", "resolveTxt", "resolveCname", "resolveNs", "resolve"]) {
    out[n] = async (...args) => {
      try { return await dns.promises[n](...args); }
      catch (e) {
        if (!["ECONNREFUSED", "ETIMEOUT", "ESERVFAIL", "ECONNRESET", "EAI_AGAIN"].includes(e.code)) throw e;
        const r = new dns.promises.Resolver();
        r.setServers(["1.1.1.1", "8.8.8.8"]);
        return await r[n](...args);
      }
    };
  }
  return out;
}

// Warm pooled PowerShell workers (scales 1 -> up to 5 under load, surplus workers auto-retire after 60s idle).
const MAX_PS_WORKERS = Math.min(5, Math.max(3, Math.floor(os.cpus().length / 2)));
const PS_BOOT = [
  "[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)",
  "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
  "$ProgressPreference = 'SilentlyContinue'",
  "$__mcpBaseLoc = (Get-Location).Path",
  "while ($null -ne ($line = [Console]::In.ReadLine())) {",
  "  $sep = $line.IndexOf(':'); if ($sep -lt 1) { continue }",
  "  $rid = $line.Substring(0, $sep); $b64 = $line.Substring($sep + 1)",
  "  $global:LASTEXITCODE = 0; $Error.Clear(); $ErrorActionPreference = 'Continue'; $ProgressPreference = 'SilentlyContinue'",
  "  $errText = ''; $outText = ''; $okFlag = $true",
  "  try {",
  "    $code = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($b64))",
  "    $sb = [scriptblock]::Create($code)",
  "    $res = & $sb *>&1",
  "    $sbErr = [System.Text.StringBuilder]::new()",
  "    $objs = [System.Collections.ArrayList]::new()",
  "    foreach ($item in @($res)) {",
  "      if ($item -is [System.Management.Automation.ErrorRecord]) { [void]$sbErr.AppendLine(($item | Out-String -Width 4096).TrimEnd()) }",
  "      elseif ($null -ne $item) { [void]$objs.Add($item) }",
  "    }",
  "    if ($objs.Count -gt 0) { $outText = ($objs | Out-String -Width 4096) }",
  "    $errText = $sbErr.ToString().Trim()",
  "    if ($global:LASTEXITCODE -and $global:LASTEXITCODE -ne 0) { $okFlag = $false }",
  "    if ($errText -and -not $outText.Trim()) { $okFlag = $false }",
  "  } catch { $okFlag = $false; $pos = if ($_.InvocationInfo -and $_.InvocationInfo.PositionMessage) { \"`n\" + $_.InvocationInfo.PositionMessage } else { '' }; $errText = ($_.Exception.Message + $pos).Trim() } finally { try { Set-Location -LiteralPath $__mcpBaseLoc } catch {}; $ErrorActionPreference = 'Continue' }",
  "  $payload = ([PSCustomObject]@{ ok = $okFlag; out = $outText; err = $errText; code = [int]$global:LASTEXITCODE } | ConvertTo-Json -Compress)",
  "  [Console]::Out.WriteLine('__MCPILOT_RES__' + $rid + ':' + $payload)",
  "  [Console]::Out.Flush()",
  "}"
].join("\n");

const PS_IDLE_RETIRE_MS = 60000;
const _psWorkers = [];
const _psQueue = [];
let _psReqSeq = 0;

function destroyPsWorker(w) {
  if (!w) return;
  if (w.idleTimer) { clearTimeout(w.idleTimer); w.idleTimer = null; }
  const idx = _psWorkers.indexOf(w);
  if (idx >= 0) _psWorkers.splice(idx, 1);
  if (w.active) {
    const cur = w.active;
    w.active = null;
    clearTimeout(cur.timer);
  }
  try { w.proc.stdin.destroy(); } catch {}
  if (w.proc.pid) killProcessTree(w.proc.pid);
}

function schedulePsIdleRetire(worker) {
  if (!worker) return;
  if (worker.idleTimer) { clearTimeout(worker.idleTimer); worker.idleTimer = null; }
  if (_psWorkers.length <= 1) return;
  worker.idleTimer = setTimeout(() => {
    worker.idleTimer = null;
    if (!worker.active && _psWorkers.length > 1) destroyPsWorker(worker);
  }, PS_IDLE_RETIRE_MS);
  if (worker.idleTimer.unref) worker.idleTimer.unref();
}

function resetPsPool() {
  for (const w of _psWorkers.slice()) destroyPsWorker(w);
}
process.once("exit", resetPsPool);

function spawnPsWorker() {
  const bootB64 = Buffer.from(PS_BOOT, "utf16le").toString("base64");
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", bootB64], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
  const worker = { proc: child, active: null, uses: 0, buf: "", noise: "", idleTimer: null };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", d => { if (worker.active) worker.active.rawErr += d; });
  child.stdout.on("data", chunk => {
    worker.buf += chunk;
    let idx;
    while ((idx = worker.buf.indexOf("\n")) >= 0) {
      const line = worker.buf.slice(0, idx).replace(/\r$/, "");
      worker.buf = worker.buf.slice(idx + 1);
      if (worker.active && line.startsWith("__MCPILOT_RES__" + worker.active.id + ":")) {
        const rawJson = line.slice(("__MCPILOT_RES__" + worker.active.id + ":").length);
        const cur = worker.active;
        worker.active = null;
        clearTimeout(cur.timer);
        const noise = worker.noise;
        worker.noise = "";
        try {
          const parsed = JSON.parse(rawJson);
          const stdout = (noise ? noise + "\n" : "") + (parsed.out || "");
          if (!parsed.ok) {
            const msg = parsed.err || stdout.trim() || ("PowerShell exit code " + parsed.code);
            cur.resolve({ stdout, stderr: parsed.err || "", error: Object.assign(new Error(msg), { code: parsed.code || 1 }) });
          } else {
            cur.resolve({ stdout, stderr: parsed.err || "", error: null });
          }
        } catch (e) {
          cur.resolve({ stdout: "", stderr: "", error: e });
        }
        drainPsPool();
        if (!worker.active) schedulePsIdleRetire(worker);
      } else if (line) {
        worker.noise += (worker.noise ? "\n" : "") + line;
      }
    }
  });
  child.on("exit", () => {
    const cur = worker.active;
    destroyPsWorker(worker);
    if (cur) cur.resolve({ stdout: "", stderr: cur.rawErr || "", error: new Error("Warm PowerShell worker exited unexpectedly.") });
    drainPsPool();
  });
  child.stdin.on("error", () => {});
  _psWorkers.push(worker);
  return worker;
}

function drainPsPool() {
  while (_psQueue.length > 0) {
    let worker = _psWorkers.find(w => !w.active && w.proc.exitCode === null && !w.proc.killed);
    if (worker && worker.uses >= 500) {
      destroyPsWorker(worker);
      worker = null;
    }
    if (!worker) {
      if (_psWorkers.length >= MAX_PS_WORKERS) return;
      worker = spawnPsWorker();
    }
    const item = _psQueue.shift();
    worker.uses += 1;
    drainPsPoolWith(worker, item);
  }
}

function drainPsPoolWith(worker, item) {
  if (worker.idleTimer) { clearTimeout(worker.idleTimer); worker.idleTimer = null; }
  worker.active = item;
  item.rawErr = "";
  item.timer = setTimeout(() => {
    if (worker.active === item) {
      destroyPsWorker(worker);
      item.resolve({ stdout: "[Execution timed out after " + item.timeoutMs / 1000 + "s]", stderr: "", error: new Error("Timed out") });
      drainPsPool();
    }
  }, item.timeoutMs);
  const b64 = Buffer.from(item.script, "utf16le").toString("base64");
  worker.proc.stdin.write(item.id + ":" + b64 + "\n");
}

function runPsPooled(script, timeoutMs = 120000) {
  if (!IS_WIN) return Promise.reject(new Error("PowerShell pool is Windows-only."));
  return new Promise(resolve => {
    const id = (++_psReqSeq).toString(36) + Math.random().toString(36).slice(2, 6);
    _psQueue.push({ id, script, timeoutMs, resolve });
    drainPsPool();
  });
}

// Persistent warm Rust native Win32 worker (sub-millisecond IPC for UI/Win32/clipboard/screenshot/processes).
let _nativeProc = null;
let _nativeSeq = 0;
let _nativeBuf = "";
let _nativeBlocked = false;
let _nativeOkCount = 0;
const _nativePending = new Map();

function nativeBinaryPath() {
  if (_nativeBlocked) return null;
  const candidate = process.env.MCPILOT_NATIVE_BIN || path.join(__dirname, "bin", "mcpilot-native.exe");
  return IS_WIN && fs.existsSync(candidate) ? candidate : null;
}

function hasNativeHelper() {
  return !!nativeBinaryPath();
}

function resetNativeWorker(reason = "Native worker restarted.") {
  if (_nativeProc) {
    const p = _nativeProc;
    _nativeProc = null;
    try { p.stdin.destroy(); } catch {}
    if (p.pid) killProcessTree(p.pid);
  }
  _nativeBuf = "";
  for (const [id, entry] of _nativePending) {
    clearTimeout(entry.timer);
    _nativePending.delete(id);
    entry.reject(new Error(reason));
  }
}
process.once("exit", () => resetNativeWorker("Process exiting."));

function ensureNativeWorker() {
  if (_nativeProc && _nativeProc.exitCode === null && !_nativeProc.killed) return _nativeProc;
  const bin = nativeBinaryPath();
  if (!bin) return null;
  let child;
  try {
    child = spawn(bin, [], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  } catch (e) {
    // Gracefully disable native binary if blocked by Smart App Control, WDAC, or architecture mismatch
    _nativeBlocked = true;
    return null;
  }
  child.on("error", () => {
    if (_nativeOkCount === 0) _nativeBlocked = true;
    if (_nativeProc === child) resetNativeWorker("Native Win32 worker failed to start.");
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    _nativeBuf += chunk;
    let idx;
    while ((idx = _nativeBuf.indexOf("\n")) >= 0) {
      const line = _nativeBuf.slice(0, idx).trim();
      _nativeBuf = _nativeBuf.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        _nativeOkCount += 1;
        const entry = _nativePending.get(msg.id);
        if (!entry) continue;
        _nativePending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.ok) entry.resolve(msg.data);
        else entry.reject(new Error(msg.error || "Native Win32 operation failed."));
      } catch {}
    }
  });
  child.on("exit", code => {
    if (_nativeOkCount === 0 && code !== 0) _nativeBlocked = true;
    if (_nativeProc === child) resetNativeWorker("Native Win32 worker exited unexpectedly.");
  });
  child.stdin.on("error", () => {});
  _nativeProc = child;
  return child;
}

function runNative(op, args = {}, timeoutMs = 15000) {
  const child = ensureNativeWorker();
  if (!child) return Promise.reject(new Error("mcpilot-native.exe unavailable"));
  return new Promise((resolve, reject) => {
    const id = ++_nativeSeq;
    const timer = setTimeout(() => {
      _nativePending.delete(id);
      reject(new Error("Native Win32 operation timed out."));
    }, Math.max(500, timeoutMs));
    if (timer.unref) timer.unref();
    _nativePending.set(id, { resolve, reject, timer });
    try {
      child.stdin.write(JSON.stringify({ id, op, args: args || {} }) + "\n");
    } catch (e) {
      clearTimeout(timer);
      _nativePending.delete(id);
      reject(e);
    }
  });
}

// powershell.exe -File with a tree-kill on timeout (execFile's own timeout only kills the parent).
function runPsFile(tmpFile, options, timeoutMs) {
  return new Promise(resolve => {
    let timedOut = false, timer = null;
    const cp = execFile("powershell.exe", psArgs(tmpFile), { ...options, timeout: 0 }, (e, stdout, stderr) => {
      clearTimeout(timer);
      if (e && timedOut) { resolve({ stdout: "[Execution timed out after " + timeoutMs / 1000 + "s]", stderr: "", error: e }); return; }
      resolve({ stdout: stdout || "", stderr: stderr || "", error: e });
    });
    timer = setTimeout(() => { timedOut = true; killProcessTree(cp.pid); }, timeoutMs);
  });
}

const SENSITIVE_ARG_KEYS = new Set(["password", "admin_password", "token", "remote_token", "client_secret", "oauth_access_key", "access_key", "secret"]);
function auditSummary(args) {
  try {
    const a = args || {}, out = {};
    for (const k of ["command", "path", "file_path", "url", "pid", "name", "tool", "host", "action", "pattern", "target"]) {
      if (a[k] !== undefined && !SENSITIVE_ARG_KEYS.has(k)) {
        out[k] = String(typeof a[k] === "string" ? a[k] : JSON.stringify(a[k])).replace(/\s+/g, " ").slice(0, 160);
      }
    }
    if (a.password !== undefined || a.admin_password !== undefined) out.hasPassword = true;
    if (Array.isArray(a.paths)) out.paths = a.paths.slice(0, 5).map(String);
    return out;
  } catch { return {}; }
}

// ================= 4.4 additions =================
const BUILD = "4.4.0";
const _lag = monitorEventLoopDelay({ resolution: 20 });
_lag.enable();
function stats() {
  const m = process.memoryUsage();
  const nativeAlive = !!(_nativeProc && _nativeProc.exitCode === null && !_nativeProc.killed);
  const s = {
    rssMB: Math.round(m.rss / 1048576),
    heapMB: Math.round(m.heapUsed / 1048576),
    lagP99ms: Math.round(_lag.percentile(99) / 1e6),
    lagMaxMs: Math.round(_lag.max / 1e6),
    sessions: sessions.size,
    running: [...sessions.values()].filter(x => !x.exited).length,
    freeRamMB: Math.round(os.freemem() / 1048576),
    psWorkers: _psWorkers.length,
    psBusy: _psWorkers.filter(w => !!w.active).length,
    psQueueDepth: _psQueue.length,
    activeLocks: _resourceLocks.size,
    nativeAlive
  };
  _lag.reset();
  return s;
}
function newId() { return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7); }

// ---- optional policy file (hot-reloaded every 5s; no file = defaults) ----
const POLICY_FILE = process.env.MCPILOT_POLICY_FILE || path.join(__dirname, ".mcpilot-policy.json");
let _pol = { t: 0, m: -1, d: {} };
function getPolicy() {
  const now = Date.now();
  if (now - _pol.t < 5000) return _pol.d;
  _pol.t = now;
  try {
    const st = fs.statSync(POLICY_FILE);
    if (st.mtimeMs !== _pol.m) { const d = JSON.parse(fs.readFileSync(POLICY_FILE, "utf8")); _pol.m = st.mtimeMs; _pol.d = d && typeof d === "object" ? d : {}; }
  } catch (e) { if (e.code === "ENOENT") { _pol.m = -1; _pol.d = {}; } } // an invalid/half-written file keeps the last good policy
  return _pol.d;
}

// ---- guards for destructive file operations ----
const normPath = p => path.resolve(expandHostPath(p) || String(p)).replace(/[\\/]+$/, "").toLowerCase();
const inside = (p, root) => p === root || p.startsWith(root + "\\");
function pathPolicy(op, target) {
  if (!target) return null;
  const pol = getPolicy();
  if (pol.protect === false) return null;
  const abs = path.resolve(expandHostPath(target) || String(target));
  const low = normPath(abs);
  for (const a of (pol.allowPaths || [])) if (inside(low, normPath(a))) return null;
  if (/^[a-z]:$/.test(low) || low === "") return "Refused: " + op + " on a drive root.";
  const home = os.homedir();
  const osDirs = [process.env.SystemRoot || "C:\\Windows", process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean);
  for (const r of osDirs) if (inside(low, normPath(r))) return "Refused: " + op + " inside " + r + ". The owner can allow it with allowPaths in .mcpilot-policy.json.";
  for (const s of [path.join(home, ".ssh"), path.join(home, ".cloudflared"), path.join(home, ".mcpilot")]) if (inside(low, normPath(s))) return "Refused: " + op + " inside " + s + " (credentials).";
  if (!pol.allowSelfEdit) {
    const selfRoot = normPath(__dirname);
    if (inside(low, selfRoot) && low !== selfRoot) {
      const rel = low.slice(selfRoot.length + 1);
      const base = path.basename(low);
      if (/^\.mcpilot-/i.test(base) || ["credentials.json", "config.yml", "peer.json", "mcpilot.cjs", "mcpilot-runtime.cjs", "mcpilot-oauth.cjs", "watchdog.cjs", "startmcpilot.ps1", "stopmcpilot.ps1", "startwatchdog.vbs", "cloudflared.exe", ".gitignore"].includes(base) ||
          /^(bin|src|dashboard|native|packaging|scripts|tests|docs)(?:\\|$)/i.test(rel)) {
        return "Refused: " + op + " on protected MCPilot core/credential path " + abs + ".";
      }
    }
  }
  const kf = getKnownFolders();
  const folders = [process.env.ProgramData, path.parse(abs).root + "Users", home, path.join(home, "Documents"), path.join(home, "Desktop"), path.join(home, "Downloads"), path.join(home, "AppData"), path.join(home, "OneDrive"), kf.desktop, kf.documents, kf.downloads, kf.pictures, __dirname, ...(pol.protectedPaths || [])].filter(Boolean);
  for (const f of folders) if (low === normPath(f)) return "Refused: " + op + " on the protected folder " + abs + " itself (files inside it can still be changed).";
  return null;
}

function secretReadPolicy(op, target) {
  if (!target) return null;
  const pol = getPolicy();
  if (pol.protect === false || pol.allowSecretRead === true) return null;
  const abs = path.resolve(expandHostPath(target) || String(target));
  const low = normPath(abs);
  const home = os.homedir();
  for (const s of [path.join(home, ".ssh"), path.join(home, ".cloudflared"), path.join(home, ".mcpilot")]) {
    if (inside(low, normPath(s))) return "Refused: " + op + " on protected credential directory " + abs + ".";
  }
  const selfRoot = normPath(__dirname);
  if (inside(low, selfRoot) && low !== selfRoot) {
    const rel = low.slice(selfRoot.length + 1);
    const base = path.basename(low);
    if (/^\.mcpilot-(token|admin-hash|oauth-clients|peer|config|policy)/i.test(base) ||
        ["credentials.json", "config.yml", "peer.json", "mcpilot_claude_config.json"].includes(base) ||
        /^mcpilot-shareable(?:\\|$)/i.test(rel)) {
      return "Refused: " + op + " on protected secret/credential file " + abs + ".";
    }
  }
  return null;
}
function protectedPid(pid) {
  const wPid = Number(process.env.MCPILOT_WATCHDOG_PID) || 0;
  const pPid = Number(process.ppid) || 0;
  return pid === process.pid || (pPid > 0 && pid === pPid) || (wPid > 0 && pid === wPid) || (_nativeProc && pid === _nativeProc.pid);
}

const CATASTROPHIC = [
  [/\b(Format-Volume|Clear-Disk|Initialize-Disk)\b/i, "disk formatting or wiping"],
  [/\bdiskpart\b[\s\S]*\b(clean|format)\b/i, "diskpart clean/format"],
  [/\bformat(\.com)?\s+[a-z]:/i, "format <drive>"],
  [/\bvssadmin\b[\s\S]*\bdelete\s+shadows\b/i, "deleting shadow copies"],
  [/\bbcdedit\b[\s\S]*\/(delete|deletevalue)\b/i, "bcdedit delete"],
  [/\b(bootrec|bootsect)\b/i, "boot sector / BCD modification"],
  [/\bmountvol\b[^\n;|&]*\/d\b/i, "unmounting/deleting volume mount points"],
  [/\bcipher\b[\s\S]*\/w[:\s]/i, "cipher /w (wiping free space)"],
  [/(Remove-Item|\brm\b|\bdel\b|\brd\b|\brmdir\b)[^\n;|&]*?(-Recurse|\/s)\b[^\n;|&]*?\s["']?[a-z]:\\?["']?(\s|$)/i, "a recursive delete of a drive root"],
  [/(Remove-Item|\brm\b|\bdel\b|\brd\b|\brmdir\b)[^\n;|&]*?\s["']?[a-z]:\\?["']?\s[^\n;|&]*?(-Recurse|\/s)\b/i, "a recursive delete of a drive root"],
  [/(Remove-Item|\brm\b|\bdel\b|\brd\b|\brmdir\b)[^\n;|&]*?["']?[a-z]:\\(Windows|Users|Program Files( \(x86\))?)["']?(\s|$)/i, "deleting a system folder"],
  [/\b(Stop-Process|taskkill)\b[^\n;|&]*\b(csrss|wininit|winlogon|lsass|smss|services|cloudflared|mcpilot-native)\b/i, "killing a critical Windows or MCPilot service process"],
  [/\breg\b[^\n;|&]*\b(delete|add)\b[^\n;|&]*\bHKLM\\(SAM|SECURITY|SYSTEM\\CurrentControlSet\\Control\\Lsa|SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon)\b/i, "modifying critical Windows security/boot registry keys"],
  [/\breg\b[^\n;|&]*\bsave\b[^\n;|&]*\bHKLM\\(SAM|SECURITY|SYSTEM)\b/i, "dumping Windows credential hives"],
  [/\b(mimikatz|sekurlsa|lsadump|procdump[^\n;|&]*lsass)\b/i, "credential dumping"],
  [/\bSet-MpPreference\b[^\n;|&]*-(DisableRealtimeMonitoring|DisableBehaviorMonitoring|DisableIOAVProtection|DisableScriptScanning)\b/i, "disabling Windows Defender real-time protection"],
  [/\bnetsh\b[^\n;|&]*\badvfirewall\b[^\n;|&]*state\s+off\b/i, "disabling Windows Firewall"],
  [/\bmanage-bde\b[^\n;|&]*-(off|protectors\s+-disable|forcerecovery)\b/i, "disabling BitLocker drive encryption"],
  [/\bwbadmin\b[^\n;|&]*\bdelete\s+(catalog|systemstatebackup|backup)\b/i, "deleting Windows backups"],
  [/\b(schtasks(\.exe)?[^\n;|&]*\/delete[^\n;|&]*MCPilot_Watchdog|Unregister-ScheduledTask[^\n;|&]*MCPilot_Watchdog)\b/i, "deleting the MCPilot_Watchdog task"],
  [/\b(Get-Content|gc|type|cat|more|Copy-Item|cp|copy|Move-Item|mv|move|Remove-Item|rm|del)\b[^\n;|&]*(\.(mcpilot-(token|admin-hash|oauth-clients|peer)|cloudflared\\[^\n;|&]*\.json)|\.cloudflared\\[^\n;|&]*\.json)/i, "accessing or tampering with protected MCPilot/Cloudflare credentials via shell"]
];
function commandPolicy(cmd) {
  const pol = getPolicy();
  if (pol.commands === "off") return null;
  const c = String(cmd || "").slice(0, 20000);
  for (const a of (pol.allowCommands || [])) { try { if (new RegExp(a, "i").test(c)) return null; } catch {} }
  for (const [re, why] of CATASTROPHIC) if (re.test(c)) return "Refused: this looks like " + why + ". The owner can allow it with allowCommands in .mcpilot-policy.json.";
  return null;
}

// ---- undo vault: copy a file aside before it is overwritten, edited or deleted ----
const VAULT = path.join(process.env.MCPILOT_HOME || process.env.LOCALAPPDATA || os.tmpdir(), "MCPilot", "undo");
let _vaultPrune = 0;
function snapshot(file, reason) {
  try {
    const u = getPolicy().undo || {};
    if (u.enabled === false) return null;
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > (Number(u.maxFileMB) || 5) * 1048576) return null;
    const dir = path.join(VAULT, new Date().toISOString().slice(0, 10));
    fs.mkdirSync(dir, { recursive: true });
    const id = newId();
    const dest = path.join(dir, id + "-" + path.basename(file));
    fs.copyFileSync(file, dest);
    fs.writeFileSync(dest + ".json", JSON.stringify({ id, original: path.resolve(file), reason, size: st.size, at: new Date().toISOString() }));
    pruneVaultSoon();
    return id;
  } catch { return null; }
}
function pruneVaultSoon() {
  const now = Date.now();
  if (now - _vaultPrune < 600000) return;
  _vaultPrune = now;
  setImmediate(() => {
    try {
      const u = getPolicy().undo || {};
      const keep = (Number(u.keepDays) || 7) * 86400000, cap = (Number(u.maxMB) || 300) * 1048576;
      for (const d of fs.readdirSync(VAULT)) if (/^\d{4}-\d{2}-\d{2}$/.test(d) && Date.parse(d) < Date.now() - keep) fs.rmSync(path.join(VAULT, d), { recursive: true, force: true });
      let total = 0; const files = [];
      for (const d of fs.readdirSync(VAULT)) { const dp = path.join(VAULT, d); try { for (const f of fs.readdirSync(dp)) { const fp = path.join(dp, f); const s = fs.statSync(fp); total += s.size; files.push({ fp, t: s.mtimeMs, s: s.size }); } } catch {} }
      files.sort((a, b) => a.t - b.t);
      while (total > cap && files.length) { const f = files.shift(); try { fs.unlinkSync(f.fp); total -= f.s; } catch {} }
    } catch {}
  });
}

// ---- optional allowlist for the static (shared) key: log-only by default, "enforce" rejects it from other addresses ----
let _cidr = { key: "", bl: null };
const _seenOutside = new Map();
function cidrList(cidrs) {
  const key = cidrs.join(",");
  if (_cidr.key === key) return _cidr.bl;
  const bl = new net.BlockList();
  for (const c of cidrs) {
    try { const [addr, len] = String(c).trim().split("/"); const fam = net.isIPv6(addr) ? "ipv6" : "ipv4"; if (len === undefined) bl.addAddress(addr, fam); else bl.addSubnet(addr, Number(len), fam); } catch {}
  }
  _cidr = { key, bl };
  return bl;
}
function applyStaticKeyPolicy(ctx, ip, env) {
  if (!ctx || ctx.type !== "static") return ctx;
  const pol = env.policy || getPolicy().staticKey || {};
  const cidrs = Array.isArray(pol.cidrs) ? pol.cidrs : [];
  if (!cidrs.length || env.isLoopback(ip)) return ctx;
  const addr = String(ip || "").replace(/^::ffff:/i, "");
  let allowed = false;
  try { allowed = cidrList(cidrs).check(addr, net.isIPv6(addr) ? "ipv6" : "ipv4"); } catch {}
  if (allowed) return ctx;
  const enforce = pol.mode === "enforce";
  const now = Date.now();
  if (now - (_seenOutside.get(addr) || 0) > 3600000) {
    if (_seenOutside.size > 2000) _seenOutside.clear();
    _seenOutside.set(addr, now);
    env.log(enforce ? "STATIC_KEY_BLOCKED" : "STATIC_KEY_OUTSIDE_ALLOWLIST", "static key used from " + addr + (enforce ? " (rejected)" : " (allowed: log-only mode)"));
  }
  return enforce ? null : ctx;
}

// ---- durable audit log: one JSON line per event, daily files, 60-day retention ----
const AUDIT_DIR = process.env.MCPILOT_LOG_DIR || path.join(__dirname, "logs");
let _auditPrune = 0;
function audit(rec) {
  try {
    const d = new Date();
    fs.mkdirSync(AUDIT_DIR, { recursive: true });
    fs.appendFileSync(path.join(AUDIT_DIR, "audit-" + d.toISOString().slice(0, 10) + ".jsonl"), JSON.stringify({ t: d.toISOString(), ...rec }) + "\n");
    if (Date.now() - _auditPrune > 3600000) {
      _auditPrune = Date.now();
      setImmediate(() => { try { const cut = Date.now() - (Number((getPolicy().audit || {}).keepDays) || 60) * 86400000; for (const f of fs.readdirSync(AUDIT_DIR)) { const m = /^audit-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f); if (m && Date.parse(m[1]) < cut) fs.unlinkSync(path.join(AUDIT_DIR, f)); } } catch {} });
    }
  } catch {}
}

// ---- ?profile=core|dev|web|desktop|full: slim tool sets for small local models or task-focused sessions ----
const CORE_TOOLS = new Set(["read_files", "read_file_lines", "list_directory", "tree_view", "search_files", "get_file_info", "file_exists", "exists", "write_file", "edit_block", "replace_file_content", "create_directory", "move_file", "copy_file", "delete_file", "execute_command", "powershell_run", "cmd_run", "run_code", "start_process", "read_process_output", "interact_with_process", "force_terminate", "list_sessions", "list_processes", "system_info", "web_fetch", "web_search", "time_now", "get_mcpilot_logs", "search_tools", "toggle_admin_mode", "check_admin_status", "tunnel_diagnostics"]);
const PROFILE_CATEGORIES = {
  dev: new Set(["files", "terminal", "utilities"]),
  web: new Set(["web", "utilities"]),
  desktop: new Set(["desktop", "system", "files", "utilities"])
};
const PROFILE_EXTRAS = {
  dev: new Set(["environment_snapshot", "port_owners", "tunnel_diagnostics"]),
  web: new Set(["read_files", "write_file"]),
  desktop: new Set()
};
function filterToolDefs(list, categoryFn) {
  const ctx = getContext();
  const profile = String(ctx.profile || "").trim().toLowerCase();
  let filtered = list;
  if (profile === "core") {
    filtered = list.filter(t => CORE_TOOLS.has(t.name));
  } else if (PROFILE_CATEGORIES[profile] && typeof categoryFn === "function") {
    const cats = PROFILE_CATEGORIES[profile];
    const extras = PROFILE_EXTRAS[profile];
    filtered = list.filter(t => cats.has(categoryFn(t).toLowerCase()) || extras.has(t.name));
  }
  const ts = String(ctx.toolsets || "").trim();
  if (ts && typeof categoryFn === "function") {
    const wanted = new Set(ts.toLowerCase().split(/[,\s]+/).filter(Boolean));
    if (wanted.size && !wanted.has("all")) filtered = filtered.filter(t => wanted.has(categoryFn(t).toLowerCase()));
  }
  return filtered;
}

// ---- per-resource async FIFO lock (prevents same-file edit races & desktop input interleaving without blocking independent work) ----
const _resourceLocks = new Map();
async function withLock(key, fn) {
  const k = String(key || "default");
  const prev = _resourceLocks.get(k) || Promise.resolve();
  let release;
  const next = new Promise(resolve => { release = resolve; });
  const tail = prev.then(() => next, () => next);
  _resourceLocks.set(k, tail);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (_resourceLocks.get(k) === tail) _resourceLocks.delete(k);
  }
}

async function withPathLocks(paths, fn) {
  const keys = Array.from(new Set((paths || []).filter(Boolean).map(p => "file:" + normPath(p)))).sort();
  if (!keys.length) return fn();
  const runAt = i => (i >= keys.length ? fn() : withLock(keys[i], () => runAt(i + 1)));
  return runAt(0);
}

// ---- Structured codeblock & script-file runner (clean stdout/stderr/exitCode/OS errors) ----
const CODE_MAX_STREAM_BYTES = 2 * 1024 * 1024;
const EXT_RUNTIME_MAP = {
  ".ps1": "powershell",
  ".bat": "cmd",
  ".cmd": "cmd",
  ".py": "python",
  ".pyw": "python",
  ".js": "node",
  ".mjs": "node",
  ".cjs": "node",
  ".sh": "bash",
  ".bash": "bash"
};
const RUNTIME_EXT_MAP = {
  powershell: ".ps1",
  cmd: ".cmd",
  python: ".py",
  node: ".js",
  bash: ".sh"
};

function parseCliArgs(rawArgs) {
  if (Array.isArray(rawArgs)) return rawArgs.map(v => String(v));
  const text = String(rawArgs || "").trim();
  if (!text) return [];
  const out = [];
  let cur = "";
  let quote = "";
  let inToken = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && (text[i + 1] === '"' || text[i + 1] === "\\")) {
        cur += text[++i];
      } else if (ch === quote) {
        quote = "";
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) { out.push(cur); cur = ""; inToken = false; }
      continue;
    }
    if (ch === "\\" && (text[i + 1] === '"' || text[i + 1] === "'")) {
      cur += text[++i];
      inToken = true;
      continue;
    }
    cur += ch;
    inToken = true;
  }
  if (inToken || cur) out.push(cur);
  return out;
}

function detectCodeRuntime(code, requestedRuntime, filePath) {
  const req = String(requestedRuntime || "auto").trim().toLowerCase();
  if (req && req !== "auto") {
    const aliases = { pwsh: "powershell", ps: "powershell", ps1: "powershell", js: "node", nodejs: "node", py: "python", batch: "cmd", sh: "bash" };
    const norm = aliases[req] || req;
    return RUNTIME_EXT_MAP[norm] ? norm : null;
  }
  if (filePath) {
    const ext = path.extname(String(filePath)).toLowerCase();
    return EXT_RUNTIME_MAP[ext] || null;
  }
  const src = String(code || "");
  if (IS_WIN && PS_HINT.test(src)) return "powershell";
  if (/\b(console\.(log|error|warn)|require\s*\(|module\.exports|process\.(argv|exit|env|cwd))\b/.test(src)) return "node";
  if (/^\s*(?:def\s+\w+\s*\(|from\s+[A-Za-z_]\w*\s+import\s+|import\s+(?:sys|os|json|math|pathlib|re|subprocess|datetime)\b)/m.test(src) ||
      (/^\s*print\s*\(/m.test(src) && !/\$[A-Za-z_]/.test(src))) return "python";
  if (!IS_WIN) return "bash";
  return pickShell(src, "auto");
}

function isUsableBinary(filePath, { rejectWindowsApps = false } = {}) {
  try {
    if (!filePath) return false;
    const low = path.resolve(filePath).toLowerCase();
    if (rejectWindowsApps && low.includes("\\microsoft\\windowsapps\\")) return false;
    const st = fs.statSync(filePath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

function scanPathForBinaries(names) {
  const pathEnv = String(process.env.PATH || process.env.Path || "");
  const dirs = pathEnv.split(path.delimiter).map(d => d.trim()).filter(Boolean);
  const found = [];
  for (const dir of dirs) {
    for (const name of names) {
      found.push(path.join(dir, name));
    }
  }
  return found;
}

function resolveRuntimeExecutable(runtime) {
  if (runtime === "node") {
    return { ok: true, exe: process.execPath, prefixArgs: [] };
  }
  if (runtime === "powershell") {
    if (!IS_WIN) {
      const candidates = ["/usr/bin/pwsh", "/usr/local/bin/pwsh", ...scanPathForBinaries(["pwsh"])];
      const hit = candidates.find(p => isUsableBinary(p)) || "pwsh";
      return { ok: true, exe: hit, prefixArgs: [] };
    }
    const sysPs = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    return { ok: true, exe: isUsableBinary(sysPs) ? sysPs : "powershell.exe", prefixArgs: [] };
  }
  if (runtime === "cmd") {
    if (!IS_WIN) return { ok: false, spawnError: "UNSUPPORTED_OS", error: "CMD runtime is only available on Windows hosts." };
    const comspec = process.env.ComSpec || path.join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe");
    return { ok: true, exe: comspec, prefixArgs: [] };
  }
  if (runtime === "python") {
    if (process.env.MCPILOT_PYTHON && isUsableBinary(process.env.MCPILOT_PYTHON, { rejectWindowsApps: IS_WIN })) {
      return { ok: true, exe: path.resolve(process.env.MCPILOT_PYTHON), prefixArgs: ["-u"] };
    }
    if (!IS_WIN) {
      const hit = [...scanPathForBinaries(["python3", "python"]), "/usr/bin/python3", "/usr/local/bin/python3", "/opt/homebrew/bin/python3"].find(p => isUsableBinary(p));
      return hit
        ? { ok: true, exe: path.resolve(hit), prefixArgs: ["-u"] }
        : { ok: false, spawnError: "RUNTIME_NOT_FOUND", error: "Python interpreter (python3/python) was not found in PATH." };
    }
    const localApp = process.env.LOCALAPPDATA || "";
    const progFiles = process.env.ProgramFiles || "C:\\Program Files";
    const dynamicDirs = [];
    for (const root of [path.join(localApp, "Programs", "Python"), path.join(localApp, "Python"), progFiles, "C:\\"]) {
      try {
        if (!root || !fs.existsSync(root)) continue;
        for (const ent of fs.readdirSync(root)) {
          if (/^python\d*/i.test(ent)) {
            dynamicDirs.push(path.join(root, ent, "python.exe"));
            dynamicDirs.push(path.join(root, ent, "bin", "python.exe"));
          }
        }
      } catch {}
    }
    const candidates = [
      ...scanPathForBinaries(["python.exe", "python3.exe"]),
      path.join(localApp, "Python", "bin", "python.exe"),
      ...dynamicDirs
    ];
    const hit = candidates.find(p => isUsableBinary(p, { rejectWindowsApps: true }));
    if (hit) return { ok: true, exe: path.resolve(hit), prefixArgs: ["-u"] };
    const pyLauncher = [path.join(process.env.SystemRoot || "C:\\Windows", "py.exe"), ...scanPathForBinaries(["py.exe"])].find(p => isUsableBinary(p, { rejectWindowsApps: true }));
    if (pyLauncher) return { ok: true, exe: path.resolve(pyLauncher), prefixArgs: ["-3", "-u"] };
    return {
      ok: false,
      spawnError: "RUNTIME_NOT_FOUND",
      error: "Python interpreter is not installed on this machine (Microsoft Store WindowsApps alias stubs are skipped)."
    };
  }
  if (runtime === "bash") {
    if (!IS_WIN) return { ok: true, exe: "/bin/bash", prefixArgs: [] };
    const pf = process.env.ProgramFiles || "C:\\Program Files";
    const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const gitBash = [path.join(pf, "Git", "bin", "bash.exe"), path.join(pf, "Git", "usr", "bin", "bash.exe"), path.join(pf86, "Git", "bin", "bash.exe")].find(p => isUsableBinary(p));
    if (gitBash) return { ok: true, exe: path.resolve(gitBash), prefixArgs: [] };
    const sysRoot = (process.env.SystemRoot || "C:\\Windows").toLowerCase();
    const pathBash = scanPathForBinaries(["bash.exe"]).find(p => isUsableBinary(p, { rejectWindowsApps: true }) && !path.resolve(p).toLowerCase().startsWith(sysRoot + "\\system32\\"));
    if (pathBash) return { ok: true, exe: path.resolve(pathBash), prefixArgs: [] };
    return { ok: false, spawnError: "RUNTIME_NOT_FOUND", error: "Bash shell (Git Bash) was not found on this Windows host." };
  }
  return { ok: false, spawnError: "UNSUPPORTED_RUNTIME", error: "Unsupported runtime: " + runtime };
}

function sanitizedCodeEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^MCPILOT_(TOKEN|ADMIN|WATCHDOG|INTERNAL|AUTH|SECRET)/i.test(key)) delete env[key];
  }
  env.PYTHONIOENCODING = "utf-8";
  env.PYTHONUTF8 = "1";
  env.NO_COLOR = "1";
  return env;
}

function formatCmdArgToken(arg) {
  const s = String(arg || "");
  if (!s) return '""';
  if (/[\s"&|<>^()!]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

function psArgsWithParams(file, scriptArgs = []) {
  const escapedFile = String(file).replace(/'/g, "''");
  const argTokens = (scriptArgs || []).map(a => "'" + String(a).replace(/'/g, "''") + "'");
  const callExpr = "& '" + escapedFile + "'" + (argTokens.length ? " " + argTokens.join(" ") : "");
  return [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    "try{[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)}catch{}; $ProgressPreference='SilentlyContinue'; " +
      callExpr +
      "; if(-not $? -and -not $LASTEXITCODE){exit 1}; exit $LASTEXITCODE"
  ];
}

function pickExistingWinDir(candidates) {
  for (const c of candidates) {
    try {
      if (c && fs.existsSync(c) && fs.statSync(c).isDirectory()) return path.resolve(c);
    } catch {}
  }
  return candidates.find(Boolean) ? path.resolve(candidates.find(Boolean)) : os.homedir();
}

function getKnownFolders() {
  const home = os.homedir();
  const od = process.env.OneDrive || process.env.OneDriveConsumer || (IS_WIN ? path.join(home, "OneDrive") : "");
  const desktop = IS_WIN
    ? pickExistingWinDir([od && path.join(od, "Desktop"), path.join(home, "Desktop")])
    : path.join(home, "Desktop");
  const downloads = pickExistingWinDir([path.join(home, "Downloads"), od && path.join(od, "Downloads")]);
  const documents = IS_WIN
    ? pickExistingWinDir([od && path.join(od, "Documents"), path.join(home, "Documents")])
    : path.join(home, "Documents");
  const pictures = IS_WIN
    ? pickExistingWinDir([od && path.join(od, "Pictures"), path.join(home, "Pictures")])
    : path.join(home, "Pictures");
  const drives = [];
  if (IS_WIN) {
    for (let c = 67; c <= 90; c++) {
      const root = String.fromCharCode(c) + ":\\";
      try { if (fs.existsSync(root)) drives.push(root); } catch {}
    }
  } else {
    drives.push("/");
  }
  return {
    desktop,
    downloads,
    documents,
    pictures,
    home,
    workspace: path.resolve(process.cwd()),
    drives
  };
}

function expandHostPath(rawPath) {
  let text = String(rawPath || "").trim();
  if (!text) return "";
  const aliasMatch = text.match(/^@(desktop|downloads|documents|pictures|home|workspace|mcpilot)(?:[\\/](.*))?$/i);
  if (aliasMatch) {
    const folders = getKnownFolders();
    const key = aliasMatch[1].toLowerCase() === "mcpilot" ? "workspace" : aliasMatch[1].toLowerCase();
    const base = folders[key] || folders.home;
    const rest = aliasMatch[2] || "";
    return rest ? path.join(base, rest) : base;
  }
  const tildeKnown = text.match(/^~[\\/](desktop|downloads|documents|pictures)(?:[\\/](.*))?$/i);
  if (tildeKnown) {
    const folders = getKnownFolders();
    const base = folders[tildeKnown[1].toLowerCase()] || path.join(os.homedir(), tildeKnown[1]);
    const rest = tildeKnown[2] || "";
    return rest ? path.join(base, rest) : base;
  }
  if (text === "~") return os.homedir();
  if (text.startsWith("~/") || text.startsWith("~\\")) {
    text = path.join(os.homedir(), text.slice(2));
  }
  text = text.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (m, name) => {
    if (/^MCPILOT_(TOKEN|ADMIN|WATCHDOG|INTERNAL|AUTH|SECRET)/i.test(name)) return m;
    const val = process.env[name] ?? process.env[name.toUpperCase()];
    return val !== undefined ? String(val) : m;
  });
  return text;
}

function resolveHostPath(rawPath) {
  const expanded = expandHostPath(rawPath);
  return expanded ? path.resolve(expanded) : "";
}

function runCodeStructured(opts = {}) {
  const started = Date.now();
  const hasFile = typeof opts.filePath === "string" && opts.filePath.trim().length > 0;
  const targetType = hasFile ? "file" : "codeblock";
  const expandedFile = hasFile ? expandHostPath(opts.filePath.trim()) : "";
  const resolvedFile = expandedFile ? path.resolve(expandedFile) : null;
  const runtime = detectCodeRuntime(opts.code, opts.runtime, resolvedFile);
  const args = parseCliArgs(opts.args);
  const timeoutMs = clamp(Number(opts.timeoutMs) || 60000, 1000, 600000);

  let effectiveCwd = process.cwd();
  if (typeof opts.cwd === "string" && opts.cwd.trim()) {
    effectiveCwd = path.resolve(expandHostPath(opts.cwd.trim()));
  } else if (resolvedFile) {
    effectiveCwd = path.dirname(resolvedFile);
  }

  const baseResult = (extra) => ({
    ok: false,
    targetType,
    runtime: runtime || String(opts.runtime || "auto"),
    executable: null,
    filePath: resolvedFile,
    cwd: effectiveCwd,
    args,
    elevated: !!opts.elevated,
    exitCode: null,
    signal: null,
    timedOut: false,
    spawnError: null,
    durationMs: Date.now() - started,
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    error: null,
    ...extra
  });

  if (!runtime) {
    return Promise.resolve(baseResult({
      spawnError: "UNSUPPORTED_TYPE",
      error: resolvedFile
        ? `Unsupported file extension '${path.extname(resolvedFile) || "(none)"}'. Supported: ${Object.keys(EXT_RUNTIME_MAP).join(", ")}. Specify runtime explicitly if needed.`
        : `Unsupported runtime '${String(opts.runtime || "")}'. Supported: auto, powershell, cmd, python, node, bash.`
    }));
  }

  try {
    const cwdStat = fs.statSync(effectiveCwd);
    if (!cwdStat.isDirectory()) {
      return Promise.resolve(baseResult({ spawnError: "ENOTDIR", error: `Working directory is not a folder: ${effectiveCwd}` }));
    }
  } catch (e) {
    return Promise.resolve(baseResult({ spawnError: e.code || "ENOENT", error: `Working directory error: ${e.message}` }));
  }

  if (resolvedFile) {
    try {
      const fStat = fs.statSync(resolvedFile);
      if (!fStat.isFile()) {
        return Promise.resolve(baseResult({ spawnError: "EISDIR", error: `Target path is not a regular file: ${resolvedFile}` }));
      }
    } catch (e) {
      return Promise.resolve(baseResult({ spawnError: e.code || "ENOENT", error: `Target file error: ${e.message}` }));
    }
  } else if (typeof opts.code !== "string" || !opts.code.trim()) {
    return Promise.resolve(baseResult({ spawnError: "EINVAL", error: "Provide non-empty 'code' or a valid 'file_path'." }));
  }

  const binInfo = resolveRuntimeExecutable(runtime);
  if (!binInfo.ok) {
    return Promise.resolve(baseResult({ spawnError: binInfo.spawnError || "RUNTIME_NOT_FOUND", error: binInfo.error }));
  }

  let tempScript = null;
  let targetScript = resolvedFile;
  if (!targetScript) {
    const ext = RUNTIME_EXT_MAP[runtime] || ".txt";
    tempScript = path.join(os.tmpdir(), `mcpilot-code-${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
    try {
      let body = String(opts.code || "");
      if (runtime === "powershell") body = PS_BOM + body;
      else if (runtime === "cmd") body = "@echo off\r\n" + body.replace(/\r?\n/g, "\r\n") + "\r\n";
      fs.writeFileSync(tempScript, body, "utf8");
      targetScript = tempScript;
    } catch (e) {
      return Promise.resolve(baseResult({ executable: binInfo.exe, spawnError: e.code || "EIO", error: `Could not stage temporary script: ${e.message}` }));
    }
  }

  const cleanupTemp = () => {
    if (tempScript) { try { fs.unlinkSync(tempScript); } catch {} }
  };

  let spawnArgs;
  const spawnOpts = { cwd: effectiveCwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: sanitizedCodeEnv() };
  if (runtime === "powershell") {
    spawnArgs = IS_WIN
      ? psArgsWithParams(targetScript, args)
      : ["-NoProfile", "-NonInteractive", "-File", targetScript, ...args];
  } else if (runtime === "cmd") {
    const joined = args.map(formatCmdArgToken).join(" ");
    const cmdLine = `"chcp 65001>nul & call "${targetScript.replace(/"/g, "")}"${joined ? " " + joined : ""}"`;
    spawnArgs = ["/d", "/s", "/c", cmdLine];
    spawnOpts.windowsVerbatimArguments = true;
  } else {
    spawnArgs = [...(binInfo.prefixArgs || []), targetScript, ...args];
  }

  return new Promise(resolve => {
    let settled = false;
    let timedOut = false;
    let spawnErr = null;
    let outBuf = "";
    let errBuf = "";
    let outTrunc = false;
    let errTrunc = false;
    let child;
    try {
      child = spawn(binInfo.exe, spawnArgs, spawnOpts);
    } catch (e) {
      cleanupTemp();
      resolve(baseResult({ executable: binInfo.exe, spawnError: (e.code ? e.code + ": " : "") + e.message, error: e.message }));
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      if (child && child.pid) killProcessTree(child.pid);
    }, timeoutMs);
    if (timer.unref) timer.unref();

    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupTemp();
      const durationMs = Date.now() - started;
      const stdout = outBuf + (outTrunc ? "\n[stdout truncated at 2 MiB]" : "");
      const stderr = errBuf + (errTrunc ? "\n[stderr truncated at 2 MiB]" : "");
      const psErrRecord = runtime === "powershell" && code === 0 && /(?:FullyQualifiedErrorId\s*:|CategoryInfo\s*:|At .+:\d+\s+char:\d+)/.test(stderr);
      const effectiveCode = psErrRecord ? 1 : (typeof code === "number" ? code : null);
      const okFlag = !timedOut && !spawnErr && !psErrRecord && code === 0;
      let errMsg = null;
      if (!okFlag) {
        if (timedOut) errMsg = `Execution timed out after ${Math.round(timeoutMs / 1000)}s.`;
        else if (spawnErr) errMsg = spawnErr;
        else if (stderr.trim()) errMsg = stderr.trim().slice(0, 4000);
        else if (signal) errMsg = `Process terminated by signal ${signal}.`;
        else errMsg = `Process exited with code ${effectiveCode}.`;
      }
      resolve(baseResult({
        ok: okFlag,
        executable: binInfo.exe,
        exitCode: effectiveCode,
        signal: signal || null,
        timedOut,
        spawnError: spawnErr,
        durationMs,
        stdout,
        stderr,
        stdoutTruncated: outTrunc,
        stderrTruncated: errTrunc,
        error: errMsg
      }));
    };

    if (child.stdout) {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", chunk => {
        if (outBuf.length < CODE_MAX_STREAM_BYTES) {
          const room = CODE_MAX_STREAM_BYTES - outBuf.length;
          if (chunk.length <= room) outBuf += chunk;
          else { outBuf += chunk.slice(0, room); outTrunc = true; }
        } else {
          outTrunc = true;
        }
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", chunk => {
        if (errBuf.length < CODE_MAX_STREAM_BYTES) {
          const room = CODE_MAX_STREAM_BYTES - errBuf.length;
          if (chunk.length <= room) errBuf += chunk;
          else { errBuf += chunk.slice(0, room); errTrunc = true; }
        } else {
          errTrunc = true;
        }
      });
    }
    child.on("error", e => {
      spawnErr = (e.code ? e.code + ": " : "") + e.message;
      finish(null, null);
    });
    child.on("close", (code, signal) => finish(code, signal));
  });
}

module.exports = { BUILD, PS_BOM, psArgs, getKnownFolders, expandHostPath, resolveHostPath, getPolicy, pathPolicy, secretReadPolicy, commandPolicy, protectedPid, snapshot, applyStaticKeyPolicy, audit, newId, filterToolDefs, stats, PS_PRELUDE, SSE_KEEPALIVE_MS, SSE_SWITCH_MS, withContext, getContext, killProcessTree, pickShell, startSession, waitSession, takeUnread, statusLine, getSession, noSuchPid, readText, interact, killSession, listSessions, listSessionsStructured, runCommand, runCodeStructured, raceTimeout, editText, editFile, readFileCapped, capResult, pickTool, dnsWithFallback, runPsFile, runPsPooled, hasNativeHelper, runNative, resetNativeWorker, auditSummary, withLock, withPathLocks, normPath };
