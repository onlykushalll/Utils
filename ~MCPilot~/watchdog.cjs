// MCPilot process supervisor. It only manages children created by this process.
"use strict";

const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync, execFile } = require("child_process");
const crypto = require("crypto");
const https = require("https");
const dns = require("dns");

const BASE_DIR = __dirname;
const LOGS_DIR = path.resolve(process.env.MCPILOT_LOG_DIR || path.join(BASE_DIR, "logs"));
const LOG_FILE = path.join(LOGS_DIR, "watchdog.log");
const INCIDENTS_FILE = path.join(LOGS_DIR, "incidents.jsonl");
const STATE_FILE = path.join(LOGS_DIR, "supervisor.state.json");
const NATIVE_EXE = process.env.MCPILOT_NATIVE_BIN || path.join(BASE_DIR, "bin", "mcpilot-native.exe");
const ADMIN_HASH_FILE = process.env.MCPILOT_ADMIN_HASH_FILE || path.join(BASE_DIR, ".mcpilot-admin-hash");
const PORT = Number(process.env.MCPILOT_PORT) || 7878;
const STATUS_PORT = Number(process.env.MCPILOT_WATCHDOG_PORT) || 27878;
const TOKEN_FILE = path.join(BASE_DIR, ".mcpilot-token");
const localConfig = path.join(BASE_DIR, "config.yml");
const userProfile = process.env.USERPROFILE || "";
const defaultConfig = userProfile ? path.join(userProfile, ".cloudflared", "config.yml") : "";
const CONFIG_FILE = fs.existsSync(localConfig) ? localConfig : defaultConfig;
const isWin = process.platform === "win32";
const cfBinName = isWin ? "cloudflared.exe" : "cloudflared";
const localCfExe = path.join(BASE_DIR, cfBinName);
const installedCfCandidates = isWin
  ? [
      path.join(process.env.ProgramFiles || "C:\\Program Files", "cloudflared", "cloudflared.exe"),
      path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "cloudflared", "cloudflared.exe"),
      path.join(process.env.LOCALAPPDATA || "", "cloudflared", "cloudflared.exe")
    ]
  : ["/opt/homebrew/bin/cloudflared", "/usr/local/bin/cloudflared", "/usr/bin/cloudflared", path.join(os.homedir(), ".local", "bin", "cloudflared")];
function resolveCfExe() {
  if (process.env.MCPILOT_CF_EXE) return process.env.MCPILOT_CF_EXE;
  if (fs.existsSync(localCfExe)) return localCfExe;
  for (const p of installedCfCandidates) {
    if (p && fs.existsSync(p)) return p;
  }
  try {
    const r = spawnSync(isWin ? "where.exe" : "which", ["cloudflared"], { windowsHide: true, encoding: "utf8", timeout: 1500 });
    const first = String(r.stdout || "").split(/\r?\n/).find(l => l.trim() && fs.existsSync(l.trim()));
    if (first) return first.trim();
  } catch {}
  return cfBinName;
}
const CF_EXE = resolveCfExe();
const CF_IMAGE = process.env.MCPILOT_CF_IMAGE || path.basename(CF_EXE);
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const CF_LOG = path.join(LOGS_DIR, "cloudflared.log");
const CF_METRICS = process.env.MCPILOT_TUNNEL_METRICS || "127.0.0.1:20241";
const ALT_CF_METRICS = (() => {
  const parts = String(CF_METRICS).split(":");
  const portNum = Number(parts[parts.length - 1]);
  if (parts.length >= 2 && Number.isInteger(portNum) && portNum > 0 && portNum < 65534) {
    return parts.slice(0, -1).join(":") + ":" + (portNum + 1);
  }
  return "127.0.0.1:20242";
})();
const PERSISTED_PROTOCOL_FILE = path.join(LOGS_DIR, "supervisor.protocol");
function resolveInitialProtocol() {
  const envProto = String(process.env.MCPILOT_TUNNEL_PROTOCOL || "").trim().toLowerCase();
  if (envProto === "quic" || envProto === "http2") return envProto;
  try {
    if (fs.existsSync(PERSISTED_PROTOCOL_FILE)) {
      const saved = fs.readFileSync(PERSISTED_PROTOCOL_FILE, "utf8").trim().toLowerCase();
      if (saved === "quic" || saved === "http2") return saved;
    }
  } catch {}
  try {
    if (CONFIG_FILE && fs.existsSync(CONFIG_FILE)) {
      const cfgMatch = fs.readFileSync(CONFIG_FILE, "utf8").match(/^\s*protocol:\s*(quic|http2)\s*$/im);
      if (cfgMatch) return cfgMatch[1].toLowerCase();
    }
  } catch {}
  try {
    const appCfg = path.join(BASE_DIR, ".mcpilot-config.json");
    if (fs.existsSync(appCfg)) {
      const parsed = JSON.parse(fs.readFileSync(appCfg, "utf8"));
      const tp = String(parsed?.tunnelProtocol || "").trim().toLowerCase();
      if (tp === "quic" || tp === "http2") return tp;
    }
  } catch {}
  return "http2";
}
const INITIAL_PROTOCOL = resolveInitialProtocol();
const SUPERVISE_MS = Math.min(60000, Math.max(250, Number(process.env.MCPILOT_SUPERVISE_MS) || 15000));
const TUNNEL_GRACE_MS = Math.max(1000, (Number(process.env.MCPILOT_TUNNEL_GRACE_S) || 20) * 1000);
const TUNNEL_UNREADY_MS = Math.max(2000, (Number(process.env.MCPILOT_TUNNEL_UNREADY_S) || 45) * 1000);
const NET_PROBE_URL = String(process.env.MCPILOT_NET_PROBE_URL || "").trim();
const PUBLIC_PROBE_URL = String(process.env.MCPILOT_PUBLIC_PROBE_URL || "").trim();
const CANARY_MS = Math.max(500, Number(process.env.MCPILOT_CANARY_MS) || 60000);
const DEFAULT_ADMIN_IDLE_MS = 15 * 60 * 1000;
let cfProtocol = INITIAL_PROTOCOL;
let activeCfMetrics = CF_METRICS;
const drainingTunnelPids = new Set();
let rolloverInFlight = false;

let token = "";
try { token = (process.env.MCPILOT_TOKEN || fs.readFileSync(TOKEN_FILE, "utf8")).trim(); } catch {}
if (!token) {
  console.error("MCPilot key is not configured. Run setup before starting the watchdog.");
  process.exit(1);
}

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try {
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > MAX_LOG_BYTES) {
      try { fs.unlinkSync(LOG_FILE + ".old"); } catch {}
      fs.renameSync(LOG_FILE, LOG_FILE + ".old");
    }
    fs.appendFileSync(LOG_FILE, line, "utf8");
  } catch {}
}

function equalSecret(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || !left || !right) return false;
  return crypto.timingSafeEqual(crypto.createHash("sha256").update(left).digest(), crypto.createHash("sha256").update(right).digest());
}

function isLoopback(address) {
  const ip = String(address || "").replace(/^::ffff:/i, "").toLowerCase();
  return ip === "127.0.0.1" || ip === "::1";
}

function bearerToken(req) {
  const value = String(req.headers.authorization || "");
  return value.startsWith("Bearer ") ? value.slice(7).trim() : "";
}

function send(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(body);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === "EPERM"; }
}

function getProcessCommandLines(pids) {
  const valid = [...new Set((pids || []).filter(p => Number.isInteger(p) && p > 0 && isPidAlive(p)))];
  const out = new Map();
  if (!valid.length || process.platform !== "win32") return out;
  const filter = valid.map(p => `ProcessId=${p}`).join(" OR ");
  const cmd = `Get-CimInstance Win32_Process -Filter '${filter}' -ErrorAction SilentlyContinue | ForEach-Object { "$($_.ProcessId)\t$($_.CommandLine)" }`;
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd], { windowsHide: true, encoding: "utf8", timeout: 15000 });
  if (!r.error && r.stdout) {
    for (const line of String(r.stdout).split(/\r?\n/)) {
      const tab = line.indexOf("\t");
      if (tab > 0) out.set(Number(line.slice(0, tab).trim()), line.slice(tab + 1).trim());
    }
  }
  return out;
}

function killPidTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === "win32") spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 4000 });
    else process.kill(-pid, "SIGKILL");
  } catch { try { process.kill(pid, "SIGKILL"); } catch {} }
}

const WATCHDOG_BUILD = "4.4.0";
const wdAuthFail = { count: 0, lockUntil: 0 };

function detectWatchdogElevation() {
  if (process.platform !== "win32") {
    return { elevated: typeof process.geteuid === "function" && process.geteuid() === 0, integrityLevel: "unix", adminSidEnabled: false };
  }
  if (fs.existsSync(NATIVE_EXE)) {
    try {
      const r = spawnSync(NATIVE_EXE, ["--elevation-info"], { windowsHide: true, encoding: "utf8", timeout: 3000 });
      if (!r.error && r.stdout) {
        const info = JSON.parse(String(r.stdout).trim());
        if (info && typeof info.elevated === "boolean") return info;
      }
    } catch {}
  }
  try {
    const w = spawnSync("whoami.exe", ["/groups"], { windowsHide: true, encoding: "utf8", timeout: 4000 });
    if (!w.error && w.stdout) {
      const out = String(w.stdout);
      const highOrSystem = /S-1-16-(12288|16384)\b/i.test(out);
      const adminSid = /S-1-5-32-544\b/i.test(out);
      const level = /S-1-16-16384\b/i.test(out) ? "system" : (highOrSystem ? "high" : "medium");
      return { elevated: highOrSystem, integrityLevel: level, adminSidEnabled: adminSid && highOrSystem };
    }
  } catch {}
  try {
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)"], { windowsHide: true, encoding: "utf8", timeout: 12000 });
    if (!r.error) {
      const elev = String(r.stdout || "").toLowerCase().includes("true");
      return { elevated: elev, integrityLevel: elev ? "high" : "medium", adminSidEnabled: elev };
    }
  } catch {}
  return { elevated: false, integrityLevel: "unknown", adminSidEnabled: false };
}

const WATCHDOG_ELEVATION = detectWatchdogElevation();
const WATCHDOG_ELEVATED = !!WATCHDOG_ELEVATION.elevated;
const USE_DEELEVATED = process.platform === "win32" && fs.existsSync(NATIVE_EXE) && (WATCHDOG_ELEVATED || process.env.MCPILOT_FORCE_DEELEVATE === "1");

function loadBrokerAdminHashConfig() {
  if (process.env.MCPILOT_ADMIN_PASSWORD_HASH) {
    try {
      const parsed = JSON.parse(process.env.MCPILOT_ADMIN_PASSWORD_HASH);
      if (parsed && parsed.salt && parsed.hash) return parsed;
    } catch {}
  }
  if (process.env.MCPILOT_ADMIN_PASSWORD) {
    const salt = crypto.randomBytes(16).toString("hex");
    const hash = crypto.scryptSync(String(process.env.MCPILOT_ADMIN_PASSWORD), Buffer.from(salt, "hex"), 64).toString("hex");
    return { algorithm: "scrypt", salt, hash };
  }
  try {
    if (fs.existsSync(ADMIN_HASH_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(ADMIN_HASH_FILE, "utf8"));
      if (parsed && typeof parsed.salt === "string" && typeof parsed.hash === "string") return parsed;
    }
  } catch {}
  return null;
}

function hasBrokerAdminPasswordConfigured() {
  return !!loadBrokerAdminHashConfig();
}

function verifyBrokerAdminPassword(candidate) {
  const cfg = loadBrokerAdminHashConfig();
  if (!cfg) return true;
  if (typeof candidate !== "string" || !candidate || candidate.length > 512) return false;
  try {
    const expected = Buffer.from(cfg.hash, "hex");
    const actual = crypto.scryptSync(candidate, Buffer.from(cfg.salt, "hex"), expected.length);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch { return false; }
}

const brokerPassLockout = { globalCount: 0, globalLockUntil: 0, globalStrikes: 0, byIp: new Map() };
function checkBrokerPassLockout(ip) {
  const now = Date.now();
  const key = String(ip || "127.0.0.1").replace(/^::ffff:/, "");
  if (brokerPassLockout.globalLockUntil > now) return { locked: true, retryAfterSec: Math.ceil((brokerPassLockout.globalLockUntil - now) / 1000) };
  const rec = brokerPassLockout.byIp.get(key);
  if (rec && rec.lockUntil > now) return { locked: true, retryAfterSec: Math.ceil((rec.lockUntil - now) / 1000) };
  return { locked: false, retryAfterSec: 0 };
}
function registerBrokerPassFailure(ip) {
  const now = Date.now();
  const key = String(ip || "127.0.0.1").replace(/^::ffff:/, "");
  brokerPassLockout.globalCount += 1;
  if (brokerPassLockout.globalCount >= 5) {
    brokerPassLockout.globalStrikes += 1;
    brokerPassLockout.globalLockUntil = now + Math.min(60, 15 * brokerPassLockout.globalStrikes) * 60000;
    brokerPassLockout.globalCount = 0;
  }
  const rec = brokerPassLockout.byIp.get(key) || { count: 0, lockUntil: 0, strikes: 0 };
  rec.count += 1;
  if (rec.count >= 5) {
    rec.strikes += 1;
    rec.lockUntil = now + Math.min(60, 15 * rec.strikes) * 60000;
    rec.count = 0;
  }
  brokerPassLockout.byIp.set(key, rec);
}
function registerBrokerPassSuccess(ip) {
  const key = String(ip || "127.0.0.1").replace(/^::ffff:/, "");
  brokerPassLockout.globalCount = 0;
  brokerPassLockout.globalLockUntil = 0;
  brokerPassLockout.globalStrikes = 0;
  brokerPassLockout.byIp.delete(key);
}

const adminBrokerLeases = new Map();
function pruneBrokerLeases() {
  const now = Date.now();
  for (const [tok, lease] of adminBrokerLeases) {
    if (!lease || now >= lease.expiresAt) adminBrokerLeases.delete(tok);
  }
}
setInterval(pruneBrokerLeases, 30000).unref();

function readApiBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on("data", c => {
      if (done) return;
      size += c.length;
      if (size > maxBytes) { done = true; req.resume(); return reject(new Error("Request body too large.")); }
      chunks.push(c);
    });
    req.on("end", () => { if (!done) resolve(Buffer.concat(chunks).toString("utf8")); });
    req.on("error", err => { if (!done) reject(err); });
  });
}

const { runCodeStructured } = require(path.join(BASE_DIR, "mcpilot-runtime.cjs"));

function runBrokerPs(command, timeoutMs = 120000) {
  const effectiveTimeout = Math.min(600000, Math.max(1000, Number(timeoutMs) || 120000));
  const tmpFile = path.join(os.tmpdir(), `mcpilot-broker-${Date.now()}-${Math.random().toString(36).slice(2)}.ps1`);
  const prelude = "[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$OutputEncoding=[Console]::OutputEncoding\n";
  try {
    fs.writeFileSync(tmpFile, "\uFEFF" + prelude + String(command || ""), { encoding: "utf8" });
  } catch (e) {
    return Promise.resolve({ ok: false, stdout: "", stderr: e.message, code: 1 });
  }
  return new Promise(resolve => {
    let timedOut = false;
    const cp = execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", tmpFile], { windowsHide: true, maxBuffer: 100 * 1024 * 1024, timeout: 0 }, (err, stdout, stderr) => {
      clearTimeout(timer);
      try { fs.unlinkSync(tmpFile); } catch {}
      if (err && timedOut) return resolve({ ok: false, stdout: "", stderr: `[Broker PowerShell timed out after ${Math.round(effectiveTimeout / 1000)}s]`, code: 124 });
      if (err) return resolve({ ok: false, stdout: stdout || "", stderr: [stderr && stderr.trim(), err.message].filter(Boolean).join("\n"), code: typeof err.code === "number" ? err.code : 1 });
      resolve({ ok: true, stdout: stdout || "", stderr: stderr || "", code: 0 });
    });
    const timer = setTimeout(() => { timedOut = true; killPidTree(cp.pid); }, effectiveTimeout);
  });
}

function stopManagedChild(child) {
  if (!child) return;
  try { if (child.exitCode === null) child.kill("SIGKILL"); } catch {}
  if (child.pid) killPidTree(child.pid);
  if (child.__realPid) killPidTree(child.__realPid);
}

function isLoopbackHostHeader(hostHeader) {
  try {
    const h = new URL("http://" + String(hostHeader || "")).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return h === "127.0.0.1" || h === "localhost" || h === "::1";
  } catch { return false; }
}
let serverChild = null;
let tunnelChild = null;
let adoptedServerPid = null;
let adoptedTunnelPid = null;
let lastHealth = false;
let lastHealthAt = null;
let healthFailures = 0;
let lastError = null;
let externalTunnelDetected = false;
const restarts = { server: 0, tunnel: 0 };
const recentRestarts = { server: [], tunnel: [] };
let restarting = false;
let shuttingDown = false;
let tunnelId = null;
let tunnelEnabled = false;
let tunnelMode = "none";
let tunnelToken = "";
let tunnelHostOverride = null;

let publicHost = null;
let lastTunnelMetrics = {
  edges: [],
  totalRequests: null,
  requestErrors: null,
  concurrentRequests: null,
  haConnections: null,
  scrapedAt: null
};

const TUNNEL_STATE_DIR = process.env.MCPILOT_TUNNEL_STATE_DIR ? path.resolve(process.env.MCPILOT_TUNNEL_STATE_DIR) : BASE_DIR;
const TUNNEL_TOKEN_FILE = path.join(TUNNEL_STATE_DIR, ".mcpilot-tunnel-token");
const TUNNEL_HOST_FILE = path.join(TUNNEL_STATE_DIR, ".mcpilot-tunnel-host");
const TUNNEL_QUICK_FILE = path.join(TUNNEL_STATE_DIR, ".mcpilot-tunnel-quick");
const TUNNEL_OFF_FILE = path.join(TUNNEL_STATE_DIR, ".mcpilot-tunnel-off");
const TUNNEL_MODE_FILE = path.join(TUNNEL_STATE_DIR, ".mcpilot-tunnel-mode");
const ACTIVE_URL_FILE = path.join(LOGS_DIR, "active-url.txt");

function currentServerPid() {
  if (serverChild && serverChild.exitCode === null) return serverChild.__realPid || serverChild.pid || null;
  if (adoptedServerPid && isPidAlive(adoptedServerPid)) return adoptedServerPid;
  adoptedServerPid = null;
  return null;
}
function currentTunnelPid() {
  if (tunnelChild && tunnelChild.exitCode === null) return tunnelChild.__realPid || tunnelChild.pid || null;
  if (adoptedTunnelPid && isPidAlive(adoptedTunnelPid)) return adoptedTunnelPid;
  adoptedTunnelPid = null;
  return null;
}

function saveSupervisorState() {
  try {
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    const data = {
      serverPid: currentServerPid(),
      tunnelPid: currentTunnelPid(),
      port: PORT,
      tunnelId,
      protocol: cfProtocol,
      baseDir: BASE_DIR,
      updatedAt: new Date().toISOString()
    };
    const tmp = STATE_FILE + "." + process.pid + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
    try { fs.renameSync(tmp, STATE_FILE); } catch { fs.copyFileSync(tmp, STATE_FILE); fs.unlinkSync(tmp); }
  } catch {}
}

function recordIncident(kind, detail = {}) {
  const line = JSON.stringify({ t: new Date().toISOString(), kind, ...detail }) + "\n";
  try {
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    if (fs.existsSync(INCIDENTS_FILE) && fs.statSync(INCIDENTS_FILE).size > MAX_LOG_BYTES) {
      try { fs.unlinkSync(INCIDENTS_FILE + ".old"); } catch {}
      fs.renameSync(INCIDENTS_FILE, INCIDENTS_FILE + ".old");
    }
    fs.appendFileSync(INCIDENTS_FILE, line, "utf8");
  } catch {}
}

const executableAvailable = path.isAbsolute(CF_EXE)
  ? fs.existsSync(CF_EXE)
  : (CF_EXE === "cloudflared.exe" || CF_EXE === "cloudflared");

function readConfigTunnelSpec() {
  try {
    const config = CONFIG_FILE && fs.existsSync(CONFIG_FILE) ? fs.readFileSync(CONFIG_FILE, "utf8") : "";
    const id = config.match(/^\s*tunnel:\s*([a-f0-9-]{36})\s*$/im);
    const credential = config.match(/^\s*credentials-file:\s*["']?([^"'\r\n]+)["']?\s*$/im);
    const tid = id ? id[1] : null;
    const credentialValue = credential ? credential[1].trim() : "";
    const credentialPath = credentialValue ? path.resolve(BASE_DIR, credentialValue) : null;
    const matched = !!(tid && CONFIG_FILE && credentialPath && fs.existsSync(credentialPath));
    return { matched, tunnelId: tid };
  } catch {
    return { matched: false, tunnelId: null };
  }
}

function readTunnelHostOverride() {
  try {
    if (fs.existsSync(TUNNEL_HOST_FILE)) {
      const h = String(fs.readFileSync(TUNNEL_HOST_FILE, "utf8")).trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
      if (h) return h;
    }
  } catch {}
  if (process.env.MCPILOT_TUNNEL_HOST) {
    const h = String(process.env.MCPILOT_TUNNEL_HOST).trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
    if (h) return h;
  }
  return null;
}

function getBurstCooldownMs(burstCount) {
  const schedule = [5000, 10000, 20000, 40000, 60000];
  return schedule[Math.min(schedule.length - 1, Math.max(0, burstCount - 1))];
}

function mayRestart(kind, maxCount, windowMs) {
  const now = Date.now();
  recentRestarts[kind] = recentRestarts[kind].filter(time => now - time < windowMs);
  return recentRestarts[kind].length < maxCount;
}

function recordRestart(kind) {
  recentRestarts[kind].push(Date.now());
  restarts[kind] += 1;
}

function findExternalCloudflared() {
  const ownPid = currentTunnelPid();
  if (!isWin) {
    try {
      const r = spawnSync("pgrep", ["-x", "cloudflared"], { encoding: "utf8", timeout: 2000 });
      if (!r.error && r.stdout) {
        for (const line of String(r.stdout).split(/\r?\n/)) {
          const pid = Number(line.trim());
          if (pid > 0 && pid !== ownPid && !drainingTunnelPids.has(pid)) return true;
        }
      }
    } catch {}
    return false;
  }
  const result = spawnSync("tasklist.exe", ["/FI", `IMAGENAME eq ${CF_IMAGE}`, "/FO", "CSV", "/NH"], { windowsHide: true, encoding: "utf8", timeout: 3000 });
  if (result.error) return false;
  const imgLower = CF_IMAGE.toLowerCase();
  for (const line of String(result.stdout || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.toLowerCase().startsWith(`"${imgLower}"`)) continue;
    const cols = trimmed.split('","').map(s => s.replace(/^"|"$/g, ""));
    const pid = Number(cols[1]);
    if (pid > 0 && pid !== ownPid && !drainingTunnelPids.has(pid)) return true;
  }
  return false;
}

function checkHealth() {
  return new Promise(resolve => {
    const req = http.get(`http://127.0.0.1:${PORT}/health`, { timeout: 5000 }, res => {
      res.resume();
      res.on("end", () => resolve(res.statusCode === 200));
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => { req.destroy(); resolve(false); });
  });
}

// ---- 4.4 adaptive smart tunnel & server supervision: origin-first gating, fast-heal cadence, backoff recovery, log signals, canary, orphan adoption ----
const SERVER_FILE = process.env.MCPILOT_SERVER_FILE || path.join(BASE_DIR, "mcpilot.cjs");
let tunnelNotReady = 0, e2eFailures = 0, e2eTick = 0, lastTunnelReady = null, lastE2e = null;
let tunnelSpawnedAt = 0, tunnelFirstReadyAt = null, tunnelEverReady = false, tunnelUnreadySince = null;
let serverSpawnedAt = 0, lastResumeAt = 0;
let lastTunnelKillAt = 0, lastNetworkRestoreAt = 0, networkUp = true;
let consecutiveProtoFails = 0, unreadyStreakRestarts = 0;
let lastCanaryAt = 0;
let lastCfLogOffset = -1;
let lastCfReqErrors = null;
const canary = { ok: null, fails: 0, totalRuns: 0, totalFails: 0, lastMs: null, ewmaMs: 0, lastAt: null, lastError: null };
const protocolStats = {
  http2: { readySince: 0, totalReadyMs: 0, failovers: 0 },
  quic: { readySince: 0, totalReadyMs: 0, failovers: 0 }
};
const healing = {
  mode: "steady",
  reason: null,
  holdingTunnel: false,
  nextCheckMs: SUPERVISE_MS,
  originDownSkips: 0,
  logSignalsDetected: 0,
  metricErrorDeltas: 0,
  resumesDetected: 0,
  canaryRestarts: 0,
  lastHealAt: null,
  lastHealAction: null,
  serverCooldownUntil: 0,
  serverBurstOverflow: 0,
  healthySince: 0
};

const POLICY_PATH = process.env.MCPILOT_POLICY_FILE || path.join(__dirname, ".mcpilot-policy.json");
function alertConfig() { try { return JSON.parse(fs.readFileSync(POLICY_PATH, "utf8")).alerts || {}; } catch { return {}; } }
const alertLast = {};
function alert(kind, text) {
  const cfg = alertConfig();
  if (!cfg.url) return;
  const now = Date.now();
  if (now - (alertLast[kind] || 0) < 600000) return;
  alertLast[kind] = now;
  try {
    const u = new URL(cfg.url);
    const fmt = cfg.format || "ntfy";
    const msg = "MCPilot (" + require("os").hostname() + "): " + text;
    const body = fmt === "discord" ? JSON.stringify({ content: msg }) : fmt === "json" ? JSON.stringify({ kind, text: msg }) : msg;
    const headers = fmt === "ntfy" ? { Title: "MCPilot " + kind, "Content-Type": "text/plain" } : { "Content-Type": "application/json" };
    const req = (u.protocol === "http:" ? http : https).request(u, { method: "POST", headers: { ...headers, "Content-Length": Buffer.byteLength(body) }, timeout: 8000 }, res => res.resume());
    req.on("error", () => {});
    req.on("timeout", () => req.destroy());
    req.end(body);
  } catch {}
}
function heartbeat() {
  const cfg = alertConfig();
  if (!cfg.heartbeatUrl) return;
  try { const u = new URL(cfg.heartbeatUrl); (u.protocol === "http:" ? http : https).get(u, { timeout: 8000 }, res => res.resume()).on("error", () => {}); } catch {}
}
function findPublicHost() {
  if (tunnelHostOverride) return tunnelHostOverride;
  if (tunnelMode === "quick" || tunnelMode === "none") return null;
  try {
    const lines = fs.readFileSync(CONFIG_FILE, "utf8").split(/\r?\n/);
    const matches = [];
    for (let i = 0; i < lines.length - 1; i++) {
      const h = lines[i].match(/^\s*(?:-\s*)?hostname:\s*["']?([^"'\s#]+)["']?/i);
      if (!h) continue;
      for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) {
        if (/^\s*(?:-\s*)?hostname:/i.test(lines[j])) break;
        if (new RegExp(`:(?:${PORT})(?:\\D|$)`).test(lines[j])) {
          matches.push(h[1]);
          break;
        }
      }
    }
    if (matches.length) return matches.find(m => /^mcp\./i.test(m)) || matches[0];
  } catch {}
  return null;
}

function applyTunnelConfig() {
  tunnelHostOverride = readTunnelHostOverride();
  tunnelToken = "";
  const cfgSpec = readConfigTunnelSpec();
  tunnelId = cfgSpec.tunnelId;
  try {
    const modePref = fs.existsSync(TUNNEL_MODE_FILE) ? String(fs.readFileSync(TUNNEL_MODE_FILE, "utf8")).trim().toLowerCase() : "";
    const envTok = String(process.env.MCPILOT_TUNNEL_TOKEN || "").trim();
    const fileTok = fs.existsSync(TUNNEL_TOKEN_FILE) ? String(fs.readFileSync(TUNNEL_TOKEN_FILE, "utf8")).trim() : "";
    const resolvedTok = envTok || fileTok;
    if (fs.existsSync(TUNNEL_OFF_FILE) || String(process.env.MCPILOT_TUNNEL_OFF || "") === "1") {
      tunnelMode = "none";
      tunnelEnabled = false;
      log("Cloudflare tunnel disabled (.mcpilot-tunnel-off); local-only mode active.");
    } else if (String(process.env.MCPILOT_TUNNEL_QUICK || "") === "1" || fs.existsSync(TUNNEL_QUICK_FILE)) {
      tunnelMode = "quick";
      tunnelEnabled = executableAvailable;
      if (!tunnelEnabled) log("Quick tunnel enabled but cloudflared executable is unavailable; tunnel supervision is disabled.");
    } else if (modePref === "token" && resolvedTok) {
      tunnelToken = resolvedTok;
      tunnelMode = "token";
      tunnelEnabled = executableAvailable;
      if (!tunnelEnabled) log("Tunnel token configured but cloudflared executable is unavailable; tunnel supervision is disabled.");
    } else if (cfgSpec.matched) {
      tunnelMode = "config";
      tunnelEnabled = executableAvailable;
      if (!tunnelEnabled) log("Tunnel config exists but cloudflared executable is unavailable; tunnel supervision is disabled.");
    } else if (resolvedTok) {
      tunnelToken = resolvedTok;
      tunnelMode = "token";
      tunnelEnabled = executableAvailable;
      if (!tunnelEnabled) log("Tunnel token configured but cloudflared executable is unavailable; tunnel supervision is disabled.");
    } else {
      tunnelMode = "none";
      tunnelEnabled = false;
      log("No local Cloudflare tunnel config found; tunnel supervision is disabled.");
    }
  } catch {
    tunnelMode = "none";
    tunnelEnabled = false;
    log("No local Cloudflare tunnel config found; tunnel supervision is disabled.");
  }
  publicHost = findPublicHost();
  if (publicHost && (tunnelMode === "config" || tunnelMode === "token")) {
    writeActiveUrlFile("https://" + publicHost);
  }
}
applyTunnelConfig();

function writeActiveUrlFile(url) {
  try {
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    fs.writeFileSync(ACTIVE_URL_FILE, url ? url + "\n" : "", "utf8");
  } catch {}
}

function refreshQuickTunnelHost() {
  if (tunnelMode !== "quick") return publicHost;
  try {
    if (!fs.existsSync(CF_LOG)) return publicHost;
    const st = fs.statSync(CF_LOG);
    const readSize = Math.min(st.size, 32768);
    if (readSize <= 0) return publicHost;
    const fd = fs.openSync(CF_LOG, "r");
    const buf = Buffer.alloc(readSize);
    fs.readSync(fd, buf, 0, readSize, st.size - readSize);
    fs.closeSync(fd);
    const text = buf.toString("utf8");
    const matches = [...text.matchAll(/https:\/\/([a-z0-9-]+\.trycloudflare\.com)\b/gi)];
    if (matches.length) {
      const nextHost = matches[matches.length - 1][1].toLowerCase();
      if (nextHost && nextHost !== publicHost) {
        publicHost = nextHost;
        writeActiveUrlFile("https://" + publicHost);
        log(`Quick Cloudflare Tunnel active: https://${publicHost}`);
      }
    }
  } catch {}
  return publicHost;
}

function writePersistedProtocol(proto) {
  if (proto !== "quic" && proto !== "http2") return;
  try {
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    fs.writeFileSync(PERSISTED_PROTOCOL_FILE, proto + "\n", "utf8");
  } catch {}
}

function httpProbe(urlStr, timeoutMs) {
  return new Promise(resolve => {
    try {
      const u = new URL(urlStr);
      const client = u.protocol === "https:" ? https : http;
      const req = client.get(u, { timeout: timeoutMs, headers: { "User-Agent": "mcpilot-watchdog" } }, res => {
        res.resume();
        res.on("end", () => resolve(res.statusCode > 0));
      });
      req.on("error", () => resolve(false));
      req.on("timeout", () => { req.destroy(); resolve(false); });
    } catch { resolve(false); }
  });
}

function tcpProbe(host, port, timeoutMs) {
  return new Promise(resolve => {
    const net = require("net");
    let settled = false;
    const sock = net.connect({ host, port, timeout: timeoutMs });
    const done = val => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      resolve(val);
    };
    sock.once("connect", () => done(true));
    sock.once("timeout", () => done(false));
    sock.once("error", () => done(false));
  });
}

function dnsLookupTimed(host, timeoutMs) {
  return new Promise(resolve => {
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; resolve(false); } }, timeoutMs);
    if (timer.unref) timer.unref();
    dns.promises.lookup(host).then(
      () => { clearTimeout(timer); if (!settled) { settled = true; resolve(true); } },
      () => { clearTimeout(timer); if (!settled) { settled = true; resolve(false); } }
    );
  });
}

async function probeNetwork() {
  const probeTimeout = Math.min(3500, Math.max(1000, SUPERVISE_MS + 1000));
  if (NET_PROBE_URL) return httpProbe(NET_PROBE_URL, probeTimeout);
  const mustTrue = p => Promise.resolve(p).then(v => (v ? true : Promise.reject(new Error("probe-failed"))));
  const dnsAndHttps = dnsLookupTimed("region1.v2.argotunnel.com", Math.min(2000, probeTimeout))
    .then(ok => (ok ? httpProbe("https://cp.cloudflare.com/generate_204", probeTimeout) : false));
  try {
    return await Promise.any([
      mustTrue(httpProbe("https://1.1.1.1/cdn-cgi/trace", probeTimeout)),
      mustTrue(tcpProbe("198.41.192.7", 7844, probeTimeout)),
      mustTrue(dnsAndHttps)
    ]);
  } catch {
    return false;
  }
}

async function refreshNetworkState() {
  const up = await probeNetwork();
  if (networkUp && !up) {
    networkUp = false;
    tunnelUnreadySince = null;
    log("Internet/network connectivity down; pausing tunnel restarts.");
    recordIncident("network-down", { protocol: cfProtocol });
  } else if (!networkUp && up) {
    networkUp = true;
    tunnelUnreadySince = null;
    lastNetworkRestoreAt = Date.now();
    recentRestarts.tunnel = [];
    consecutiveProtoFails = 0;
    unreadyStreakRestarts = 0;
    log("Internet/network connectivity restored; resetting tunnel grace window.");
    recordIncident("network-up", { protocol: cfProtocol });
  }
  return up;
}

function probeTunnelReadyOn(metricsAddr) {
  return new Promise(resolve => {
    const req = http.get("http://" + metricsAddr + "/ready", { timeout: 3000 }, res => {
      let body = "";
      res.on("data", c => { body += c; });
      res.on("end", () => { try { resolve({ ok: res.statusCode === 200, connections: JSON.parse(body).readyConnections || 0 }); } catch { resolve({ ok: res.statusCode === 200, connections: 0 }); } });
    });
    req.on("error", () => resolve({ ok: false, connections: 0 }));
    req.on("timeout", () => { req.destroy(); resolve({ ok: false, connections: 0 }); });
  });
}

function probeTunnelReady() {
  return probeTunnelReadyOn(activeCfMetrics);
}

function parsePrometheusMetrics(text) {
  const edges = [];
  let totalRequests = null;
  let requestErrors = null;
  let concurrentRequests = null;
  let haConnections = null;
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("cloudflared_tunnel_server_locations{")) {
      const m = line.match(/^cloudflared_tunnel_server_locations\{([^}]+)\}\s+([0-9eE.+\-]+)$/);
      if (!m) continue;
      const val = Number(m[2]);
      if (!(val >= 1)) continue;
      const labels = m[1];
      const connM = labels.match(/connection_id="([^"]+)"/);
      const edgeM = labels.match(/edge_location="([^"]+)"/);
      if (edgeM) {
        edges.push({
          connIndex: connM && /^\d+$/.test(connM[1]) ? Number(connM[1]) : edges.length,
          location: edgeM[1]
        });
      }
    } else if (line.startsWith("cloudflared_tunnel_total_requests ")) {
      const n = Number(line.slice("cloudflared_tunnel_total_requests ".length).trim());
      if (Number.isFinite(n)) totalRequests = Math.round(n);
    } else if (line.startsWith("cloudflared_tunnel_request_errors ")) {
      const n = Number(line.slice("cloudflared_tunnel_request_errors ".length).trim());
      if (Number.isFinite(n)) requestErrors = Math.round(n);
    } else if (line.startsWith("cloudflared_tunnel_concurrent_requests_per_tunnel ")) {
      const n = Number(line.slice("cloudflared_tunnel_concurrent_requests_per_tunnel ".length).trim());
      if (Number.isFinite(n)) concurrentRequests = Math.round(n);
    } else if (line.startsWith("cloudflared_tunnel_ha_connections ")) {
      const n = Number(line.slice("cloudflared_tunnel_ha_connections ".length).trim());
      if (Number.isFinite(n)) haConnections = Math.round(n);
    }
  }
  edges.sort((a, b) => a.connIndex - b.connIndex);
  return {
    edges,
    totalRequests,
    requestErrors,
    concurrentRequests,
    haConnections,
    scrapedAt: new Date().toISOString()
  };
}

function fetchCloudflaredMetrics(metricsAddr = activeCfMetrics, timeoutMs = 2000) {
  return new Promise(resolve => {
    if (!metricsAddr) return resolve(null);
    const req = http.get("http://" + metricsAddr + "/metrics", { timeout: timeoutMs }, res => {
      let body = "";
      res.on("data", c => { if (body.length < 262144) body += c; });
      res.on("end", () => {
        if (res.statusCode !== 200) return resolve(null);
        const parsed = parsePrometheusMetrics(body);
        lastTunnelMetrics = parsed;
        resolve(parsed);
      });
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => { req.destroy(); resolve(null); });
  });
}

function probePublicHealth() {
  return new Promise(resolve => {
    const target = PUBLIC_PROBE_URL || (publicHost ? "https://" + publicHost + "/health" : "");
    if (!target) return resolve({ ok: true, statusCode: 200, edgeError: false, latencyMs: 0 });
    const t0 = Date.now();
    try {
      const u = new URL(target);
      const client = u.protocol === "http:" ? http : https;
      const req = client.get(u, { timeout: 8000, headers: { "User-Agent": "mcpilot-watchdog" } }, res => {
        const code = Number(res.statusCode || 0);
        res.resume();
        res.on("end", () => resolve({
          ok: code === 200,
          statusCode: code,
          edgeError: code === 502 || code === 521 || code === 522 || code === 523 || code === 530,
          latencyMs: Date.now() - t0
        }));
      });
      req.on("error", () => resolve({ ok: false, statusCode: null, edgeError: false, latencyMs: Date.now() - t0 }));
      req.on("timeout", () => { req.destroy(); resolve({ ok: false, statusCode: null, edgeError: false, latencyMs: Date.now() - t0 }); });
    } catch {
      resolve({ ok: false, statusCode: null, edgeError: false, latencyMs: Date.now() - t0 });
    }
  });
}

function resetTunnelTracking() {
  tunnelNotReady = 0;
  tunnelUnreadySince = null;
  tunnelFirstReadyAt = null;
  lastTunnelReady = null;
  e2eFailures = 0;
  lastTunnelMetrics = { edges: [], totalRequests: null, requestErrors: null, concurrentRequests: null, haConnections: null, scrapedAt: null };
  if (tunnelMode === "quick") publicHost = tunnelHostOverride || null;
}

function killTunnelChild(reason) {
  const pid = currentTunnelPid();
  if (!pid) return;
  log("Restarting managed tunnel: " + reason);
  if (!/resumed/.test(reason)) alert("tunnel-restart", "restarting the tunnel: " + reason);
  recordIncident("tunnel-restart", { reason, protocol: cfProtocol, pid });
  resetTunnelTracking();
  lastTunnelKillAt = Date.now();
  const child = tunnelChild;
  if (child && child.exitCode === null) {
    try { child.kill(); } catch {}
    setTimeout(() => { try { if (child.exitCode === null) stopManagedChild(child); } catch {} }, 4000).unref();
  } else if (adoptedTunnelPid) {
    killPidTree(adoptedTunnelPid);
    adoptedTunnelPid = null;
    saveSupervisorState();
  }
}

async function runCanary() {
  const now = Date.now();
  if (now - lastCanaryAt < CANARY_MS) return;
  if (!lastHealth) return;
  lastCanaryAt = now;
  const startNs = process.hrtime.bigint();
  const payload = JSON.stringify({ tool: "ping", args: {} });
  const result = await new Promise(resolve => {
    const req = http.request(`http://127.0.0.1:${PORT}/api/call`, {
      method: "POST",
      timeout: 5000,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
        Authorization: "Bearer " + token,
        "X-MCPilot-Canary": "1"
      }
    }, res => {
      let body = "";
      res.on("data", chunk => { if (body.length < 4096) body += chunk; });
      res.on("end", () => {
        try {
          const parsed = JSON.parse(body || "{}");
          resolve({ ok: res.statusCode === 200 && parsed.ok !== false, error: parsed.error || (res.statusCode !== 200 ? `HTTP ${res.statusCode}` : null) });
        } catch { resolve({ ok: false, error: `Invalid canary JSON (HTTP ${res.statusCode})` }); }
      });
    });
    req.on("error", err => resolve({ ok: false, error: err.message }));
    req.on("timeout", () => { req.destroy(); resolve({ ok: false, error: "Canary timed out" }); });
    req.end(payload);
  });
  const elapsedMs = Math.max(0.05, Number(process.hrtime.bigint() - startNs) / 1e6);
  canary.totalRuns += 1;
  canary.lastAt = new Date().toISOString();
  canary.lastMs = Math.round(elapsedMs * 100) / 100;
  if (result.ok) {
    canary.ok = true;
    canary.fails = 0;
    canary.lastError = null;
    canary.ewmaMs = canary.ewmaMs > 0 ? Math.round((canary.ewmaMs * 0.7 + elapsedMs * 0.3) * 100) / 100 : canary.lastMs;
  } else {
    canary.ok = false;
    canary.fails += 1;
    canary.totalFails += 1;
    canary.lastError = result.error;
  }
}

function inspectCloudflaredLogDelta() {
  try {
    if (!CF_LOG || !fs.existsSync(CF_LOG)) return false;
    const st = fs.statSync(CF_LOG);
    if (!st.isFile()) return false;
    if (lastCfLogOffset < 0 || st.size < lastCfLogOffset) {
      lastCfLogOffset = st.size;
      return false;
    }
    const delta = st.size - lastCfLogOffset;
    if (delta <= 0) return false;
    const readSize = Math.min(delta, 16384);
    const startPos = st.size - readSize;
    const fd = fs.openSync(CF_LOG, "r");
    let text = "";
    try {
      const buf = Buffer.alloc(readSize);
      const got = fs.readSync(fd, buf, 0, readSize, startPos);
      text = buf.subarray(0, got).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
    lastCfLogOffset = st.size;
    // Detect tunnel/edge transport errors (explicitly ignore origin-refused errors when mcpilot.cjs is restarting)
    return /connection with edge closed|Serve tunnel error|Failed to dial a quic connection|Error shutting down control stream/i.test(text);
  } catch {
    return false;
  }
}

function recordHealAction(mode, action, reason) {
  healing.mode = mode;
  healing.lastHealAt = new Date().toISOString();
  healing.lastHealAction = action;
  healing.reason = reason;
}

async function superviseTunnel() {
  if (rolloverInFlight || !currentTunnelPid()) return;
  const now = Date.now();
  if (tunnelMode === "quick") refreshQuickTunnelHost();
  const ready = await probeTunnelReady();
  lastTunnelReady = ready;
  const isReady = !!(ready.ok && ready.connections > 0);
  if (isReady) {
    if (tunnelMode === "quick") refreshQuickTunnelHost();
    if (!networkUp) {
      networkUp = true;
      recordIncident("network-up", { protocol: cfProtocol, source: "tunnel-ready" });
    }
    if (!tunnelFirstReadyAt) {
      tunnelFirstReadyAt = now;
      tunnelEverReady = true;
      if (protocolStats[cfProtocol]) protocolStats[cfProtocol].readySince = now;
      writePersistedProtocol(cfProtocol);
      recordIncident("tunnel-ready", { protocol: cfProtocol, connections: ready.connections, startupMs: tunnelSpawnedAt ? now - tunnelSpawnedAt : null });
    } else if (protocolStats[cfProtocol] && !protocolStats[cfProtocol].readySince) {
      protocolStats[cfProtocol].readySince = now;
    }
    tunnelNotReady = 0;
    tunnelUnreadySince = null;
    consecutiveProtoFails = 0;
    unreadyStreakRestarts = 0;
    const prevReqErrors = lastCfReqErrors;
    const scraped = await fetchCloudflaredMetrics(activeCfMetrics);
    let metricErrDelta = false;
    if (scraped && typeof scraped.requestErrors === "number") {
      if (prevReqErrors !== null && scraped.requestErrors > prevReqErrors) {
        metricErrDelta = true;
        healing.metricErrorDeltas += 1;
      }
      lastCfReqErrors = scraped.requestErrors;
    }
    const logSignal = inspectCloudflaredLogDelta();
    if (logSignal) healing.logSignalsDetected += 1;
    const allowPublicCheck = (publicHost || PUBLIC_PROBE_URL) && (tunnelMode !== "quick" || (now - tunnelSpawnedAt) >= 35000);
    if (allowPublicCheck && (logSignal || metricErrDelta || e2eFailures > 0 || ready.connections < 4 || ++e2eTick % 2 === 0)) {
      const originUpNow = lastHealth === true ? await checkHealth() : false;
      if (!originUpNow) {
        // Never blame or thrash the Cloudflare tunnel when local MCPilot origin is offline/restarting.
        if (e2eFailures > 0 || !healing.holdingTunnel) {
          log("Local MCPilot origin is offline; holding steady Cloudflare tunnel without protocol churn.");
        }
        e2eFailures = 0;
        healing.originDownSkips += 1;
        healing.holdingTunnel = true;
        if (healing.mode !== "backoff") healing.mode = "holding-tunnel";
        healing.reason = "Local origin offline; preserving active tunnel edges";
        return;
      }
      const pub = await probePublicHealth();
      lastE2e = { ok: pub.ok, status: pub.statusCode, edgeError: pub.edgeError, latencyMs: pub.latencyMs, at: new Date().toISOString() };
      if (pub.ok) {
        heartbeat();
        e2eFailures = 0;
        healing.holdingTunnel = false;
        if (healing.mode === "holding-tunnel" || healing.mode === "fast-heal") {
          healing.mode = "steady";
          healing.reason = null;
        }
      } else if (pub.edgeError) {
        await new Promise(r => setTimeout(r, 2000));
        // Re-verify origin is STILL healthy after 2s wait so an origin restart mid-probe never falsely triggers tunnel churn.
        const stillOriginUp = await checkHealth();
        if (!stillOriginUp) {
          e2eFailures = 0;
          healing.originDownSkips += 1;
          healing.holdingTunnel = true;
          if (healing.mode !== "backoff") healing.mode = "holding-tunnel";
          healing.reason = "Origin restarted during edge probe; holding tunnel steady";
          log("Local origin went offline during edge probe confirm; skipping tunnel rollover.");
          return;
        }
        const confirm = await probePublicHealth();
        lastE2e = { ok: confirm.ok, status: confirm.statusCode, edgeError: confirm.edgeError, latencyMs: confirm.latencyMs, at: new Date().toISOString() };
        if (confirm.ok) {
          heartbeat();
          e2eFailures = 0;
        } else {
          e2eFailures += 1;
          alert("public-down", `the public URL returned HTTP ${confirm.statusCode || "error"} from Cloudflare edge`);
          const netOk = await refreshNetworkState();
          if (netOk && (confirm.edgeError || e2eFailures >= 2)) {
            e2eFailures = 0;
            const prev = cfProtocol;
            if (protocolStats[prev] && protocolStats[prev].readySince) {
              protocolStats[prev].totalReadyMs += Math.max(0, Date.now() - protocolStats[prev].readySince);
              protocolStats[prev].readySince = 0;
              protocolStats[prev].failovers += 1;
            }
            cfProtocol = prev === "http2" ? "quic" : "http2";
            const reasonStr = `edge HTTP ${confirm.statusCode || "502"} while origin & uplink healthy`;
            log(`Edge returned HTTP ${confirm.statusCode || "502"} (local origin verified healthy); failing over tunnel protocol from ${prev} to ${cfProtocol}.`);
            recordIncident("protocol-switch", { from: prev, to: cfProtocol, reason: `edge HTTP ${confirm.statusCode || "502"}` });
            recordHealAction("fast-heal", `protocol-failover:${prev}->${cfProtocol}`, reasonStr);
            await rolloverTunnelChild(reasonStr);
          }
        }
      } else {
        e2eFailures += 1;
        if (e2eFailures >= 2) alert("public-down", "the public URL failed " + e2eFailures + " health probes in a row");
        if (e2eFailures >= 4) {
          const originStillHealthy = await checkHealth();
          const netOk = originStillHealthy ? await refreshNetworkState() : false;
          if (originStillHealthy && netOk) {
            e2eFailures = 0;
            const prev = cfProtocol;
            if (protocolStats[prev] && protocolStats[prev].readySince) {
              protocolStats[prev].totalReadyMs += Math.max(0, Date.now() - protocolStats[prev].readySince);
              protocolStats[prev].readySince = 0;
              protocolStats[prev].failovers += 1;
            }
            cfProtocol = prev === "http2" ? "quic" : "http2";
            const reasonStr = "public health probe failed 4 times while origin & uplink healthy";
            log(`Public URL failed 4 probes while origin & uplink healthy; switching protocol from ${prev} to ${cfProtocol}.`);
            recordIncident("protocol-switch", { from: prev, to: cfProtocol, reason: "repeated public probe failures" });
            recordHealAction("fast-heal", `protocol-failover:${prev}->${cfProtocol}`, reasonStr);
            await rolloverTunnelChild(reasonStr);
          } else if (!originStillHealthy) {
            e2eFailures = 0;
            healing.originDownSkips += 1;
            healing.holdingTunnel = true;
            if (healing.mode !== "backoff") healing.mode = "holding-tunnel";
            healing.reason = "Origin unhealthy; skipping tunnel failover";
          }
        }
      }
    }
    return;
  }

  if (protocolStats[cfProtocol] && protocolStats[cfProtocol].readySince) {
    protocolStats[cfProtocol].totalReadyMs += Math.max(0, now - protocolStats[cfProtocol].readySince);
    protocolStats[cfProtocol].readySince = 0;
  }
  const netOk = await refreshNetworkState();
  if (!netOk) {
    tunnelUnreadySince = null;
    healing.holdingTunnel = true;
    if (healing.mode !== "backoff") healing.mode = "holding-tunnel";
    healing.reason = "Internet uplink unreachable; pausing tunnel restarts";
    return;
  }
  healing.holdingTunnel = false;
  if ((tunnelSpawnedAt && now - tunnelSpawnedAt < TUNNEL_GRACE_MS) || (lastNetworkRestoreAt && now - lastNetworkRestoreAt < TUNNEL_GRACE_MS)) {
    tunnelUnreadySince = null;
    return;
  }
  if (!tunnelUnreadySince) tunnelUnreadySince = now;
  tunnelNotReady += 1;
  const unreadyElapsed = now - tunnelUnreadySince;
  const backoffMs = Math.min(30000, unreadyStreakRestarts * Math.min(4000, Math.round(TUNNEL_UNREADY_MS / 2)));
  if (unreadyElapsed >= TUNNEL_UNREADY_MS && now - lastTunnelKillAt >= backoffMs) {
    consecutiveProtoFails += 1;
    unreadyStreakRestarts += 1;
    if ((!tunnelFirstReadyAt && consecutiveProtoFails >= 2) || consecutiveProtoFails >= 3) {
      const prev = cfProtocol;
      if (protocolStats[prev]) protocolStats[prev].failovers += 1;
      cfProtocol = prev === "http2" ? "quic" : "http2";
      consecutiveProtoFails = 0;
      log(`Switching Cloudflare tunnel protocol from ${prev} to ${cfProtocol} after repeated unready checks.`);
      recordIncident("protocol-switch", { from: prev, to: cfProtocol, reason: "repeated unready checks" });
    }
    const reason = `no ready edge connection for ${Math.round(unreadyElapsed / 1000)}s`;
    recordHealAction("fast-heal", "tunnel-restart", reason);
    killTunnelChild(reason);
  }
}

function spawnManagedExe(exePath, args, opts = {}) {
  if (!USE_DEELEVATED) {
    return spawn(exePath, args, {
      cwd: opts.cwd || BASE_DIR,
      env: opts.env || process.env,
      detached: true,
      stdio: "ignore",
      windowsHide: true
    });
  }
  const child = spawn(NATIVE_EXE, ["--run-deelevated", exePath, ...args], {
    cwd: opts.cwd || BASE_DIR,
    env: opts.env || process.env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
  let stdoutBuf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    if (child.__realPid) return;
    stdoutBuf += chunk;
    const m = stdoutBuf.match(/__DEELEVATED_PID__:(\d+)/);
    if (m) {
      child.__realPid = Number(m[1]);
      saveSupervisorState();
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => {
    const msg = String(chunk || "").trim();
    if (msg) log("De-elevated wrapper stderr: " + msg);
  });
  return child;
}

let serverCooldownArmed = false;

function checkServerSyntax() {
  try {
    const r = spawnSync(process.execPath, ["--check", SERVER_FILE], { windowsHide: true, encoding: "utf8", timeout: 3000 });
    return { ok: r.status === 0 && !r.error, stderr: String(r.stderr || "").trim().slice(0, 400) };
  } catch (e) {
    return { ok: false, stderr: e.message };
  }
}

function armServerBackoff(now, synErr) {
  healing.serverBurstOverflow += 1;
  const rawCool = getBurstCooldownMs(healing.serverBurstOverflow);
  const coolMs = synErr ? Math.min(30000, rawCool) : rawCool;
  healing.serverCooldownUntil = now + coolMs;
  serverCooldownArmed = true;
  if (synErr) {
    lastError = `MCPilot syntax check failed; waiting ${Math.round(coolMs / 1000)}s: ${synErr}`;
    log(lastError);
    recordIncident("server-syntax-wait", { cooldownMs: coolMs, error: synErr });
    recordHealAction("backoff", "server-syntax-backoff", lastError);
  } else {
    lastError = `MCPilot burst cooldown (${Math.round(coolMs / 1000)}s) before retry.`;
    log(lastError);
    recordIncident("server-backoff", { cooldownMs: coolMs, burst: healing.serverBurstOverflow });
    recordHealAction("backoff", "server-burst-backoff", lastError);
  }
}

function spawnServer() {
  if (currentServerPid()) return;
  if (!fs.existsSync(SERVER_FILE)) return;
  const now = Date.now();
  if (healing.serverCooldownUntil > now) {
    const remSec = Math.ceil((healing.serverCooldownUntil - now) / 1000);
    lastError = `MCPilot crash-loop backoff active (${remSec}s remaining).`;
    healing.mode = "backoff";
    healing.reason = lastError;
    return;
  }
  const cooledRetryReady = serverCooldownArmed && healing.serverCooldownUntil > 0 && now >= healing.serverCooldownUntil;
  if (cooledRetryReady) {
    healing.serverCooldownUntil = 0;
    serverCooldownArmed = false;
  }
  if (!cooledRetryReady && !mayRestart("server", 4, 120000)) {
    const syn = checkServerSyntax();
    return armServerBackoff(now, syn.ok ? null : (syn.stderr || "invalid syntax"));
  }
  if (cooledRetryReady) {
    const syn = checkServerSyntax();
    if (!syn.ok) return armServerBackoff(now, syn.stderr || "invalid syntax");
  }
  healing.serverCooldownUntil = 0;
  serverCooldownArmed = false;
  healing.healthySince = 0;
  recordRestart("server");
  serverSpawnedAt = now;
  const child = spawnManagedExe(process.execPath, [SERVER_FILE, "--http", "--port", String(PORT)], {
    cwd: BASE_DIR,
    env: {
      ...process.env,
      MCPILOT_SUPERVISED: "1",
      MCPILOT_WATCHDOG_PID: String(process.pid),
      MCPILOT_DEELEVATED: USE_DEELEVATED ? "1" : "0",
      MCPILOT_BROKER_ELEVATED: WATCHDOG_ELEVATED ? "1" : "0"
    }
  });
  serverChild = child;
  saveSupervisorState();
  child.once("error", error => { lastError = `MCPilot spawn failed: ${error.message}`; log(lastError); });
  child.once("exit", (code, signal) => {
    if (serverChild === child) serverChild = null;
    healing.healthySince = 0;
    saveSupervisorState();
    if (code !== 0 && !shuttingDown) {
      log(`MCPilot child exited (code=${code}, signal=${signal || "none"}).`);
      recordIncident("server-exit", { code, signal: signal || null });
      if (!restarting) triggerSuperviseSoon(500);
    }
  });
  log(`Started MCPilot child wrapper=${child.pid || "pending"} (${USE_DEELEVATED ? "de-elevated Medium Integrity" : "inherited token"}).`);
}

function buildCfArgs(metricsAddr) {
  if (tunnelMode === "token") {
    return ["tunnel", "--no-autoupdate", "--protocol", cfProtocol, "--edge-ip-version", "4", "--grace-period", "5s", "--retries", "10", "--loglevel", "info", "--logfile", CF_LOG, "--metrics", metricsAddr, "run", "--token", tunnelToken];
  }
  if (tunnelMode === "quick") {
    return ["tunnel", "--url", `http://127.0.0.1:${PORT}`, "--no-autoupdate", "--protocol", cfProtocol, "--edge-ip-version", "4", "--grace-period", "5s", "--retries", "10", "--loglevel", "info", "--logfile", CF_LOG, "--metrics", metricsAddr];
  }
  return ["tunnel", "--config", CONFIG_FILE, "--protocol", cfProtocol, "--edge-ip-version", "4", "--grace-period", "5s", "--retries", "10", "--no-autoupdate", "--loglevel", "info", "--logfile", CF_LOG, "--metrics", metricsAddr, "run", tunnelId];
}

function attachTunnelChildHandlers(child, metricsAddr) {
  child.once("error", error => {
    if (tunnelChild === child) { lastError = `Cloudflare tunnel spawn failed: ${error.message}`; log(lastError); }
  });
  child.once("exit", (code, signal) => {
    if (tunnelChild !== child) return;
    tunnelChild = null;
    if (activeCfMetrics === metricsAddr) activeCfMetrics = CF_METRICS;
    resetTunnelTracking();
    saveSupervisorState();
    log(`Managed Cloudflare tunnel child exited (code=${code}, signal=${signal || "none"}).`);
    if (!shuttingDown && !restarting && tunnelEnabled) setTimeout(() => supervise(), 500).unref();
  });
}

async function rolloverTunnelChild(reason) {
  if ((tunnelMode !== "config" && tunnelMode !== "token") || rolloverInFlight || !currentTunnelPid()) {
    killTunnelChild(reason);
    return;
  }
  rolloverInFlight = true;
  const oldChild = tunnelChild;
  const oldPid = currentTunnelPid();
  const nextMetrics = activeCfMetrics === CF_METRICS ? ALT_CF_METRICS : CF_METRICS;
  log(`Starting zero-gap tunnel handover (${cfProtocol}) on ${nextMetrics}: ${reason}`);
  const nextSpawnedAt = Date.now();
  let nextChild = null;
  try {
    nextChild = spawnManagedExe(CF_EXE, buildCfArgs(nextMetrics), {
      cwd: process.env.MCPILOT_CF_CWD || BASE_DIR,
      env: process.env
    });
    if (nextChild?.pid) drainingTunnelPids.add(nextChild.pid);
    nextChild.once("error", error => log(`Rollover tunnel spawn error: ${error.message}`));

    let readyResult = null;
    const deadline = Date.now() + 16000;
    while (Date.now() < deadline) {
      if (shuttingDown || restarting || nextChild.exitCode !== null) break;
      await new Promise(r => setTimeout(r, 800));
      const r = await probeTunnelReadyOn(nextMetrics);
      const minConns = (Date.now() - nextSpawnedAt) > 10000 ? 1 : 2;
      if (r.ok && r.connections >= minConns) { readyResult = r; break; }
    }

    if (readyResult && nextChild.exitCode === null) {
      if (nextChild.pid) drainingTunnelPids.delete(nextChild.pid);
      if (oldPid) drainingTunnelPids.add(oldPid);
      tunnelChild = nextChild;
      adoptedTunnelPid = null;
      activeCfMetrics = nextMetrics;
      tunnelSpawnedAt = nextSpawnedAt;
      tunnelNotReady = 0;
      tunnelUnreadySince = null;
      tunnelFirstReadyAt = Date.now();
      tunnelEverReady = true;
      lastTunnelReady = readyResult;
      e2eFailures = 0;
      lastTunnelKillAt = Date.now();
      writePersistedProtocol(cfProtocol);
      attachTunnelChildHandlers(nextChild, nextMetrics);
      saveSupervisorState();
      await fetchCloudflaredMetrics(nextMetrics);
      recordIncident("tunnel-rollover", { reason, protocol: cfProtocol, oldPid, newPid: currentTunnelPid(), connections: readyResult.connections });
      log(`Completed zero-gap tunnel handover: PID ${oldPid} -> PID ${currentTunnelPid()} (${cfProtocol}, ${readyResult.connections} conns).`);
      if (oldChild && oldChild.exitCode === null) stopManagedChild(oldChild);
      else if (oldPid) killPidTree(oldPid);
      if (oldPid) setTimeout(() => drainingTunnelPids.delete(oldPid), 10000).unref();
      return;
    }

    if (nextChild && nextChild.exitCode === null) stopManagedChild(nextChild);
    if (nextChild?.pid) drainingTunnelPids.delete(nextChild.pid);
    log("Zero-gap handover did not reach ready state in 16s; falling back to clean restart.");
    killTunnelChild(reason);
  } finally {
    rolloverInFlight = false;
  }
}

async function spawnTunnel() {
  if (rolloverInFlight || !tunnelEnabled || currentTunnelPid()) return;
  const netOk = await refreshNetworkState();
  if (!netOk) {
    if (!spawnTunnel.dnsWarned) { spawnTunnel.dnsWarned = true; log("Network/DNS is not ready; delaying the tunnel start (not counted as a restart)."); }
    return;
  }
  spawnTunnel.dnsWarned = false;
  if (findExternalCloudflared()) {
    if (!externalTunnelDetected) log("An existing cloudflared process was found. Leaving it untouched and not starting a duplicate tunnel.");
    externalTunnelDetected = true;
    return;
  }
  externalTunnelDetected = false;
  if (!mayRestart("tunnel", 6, 120000)) {
    lastError = "Tunnel restart limit reached; waiting before retry.";
    log(lastError);
    return;
  }
  recordRestart("tunnel");
  try { if (fs.existsSync(CF_LOG) && fs.statSync(CF_LOG).size > 5 * 1024 * 1024) { try { fs.unlinkSync(CF_LOG + ".old"); } catch {} fs.renameSync(CF_LOG, CF_LOG + ".old"); } } catch {}
  resetTunnelTracking();
  activeCfMetrics = CF_METRICS;
  tunnelSpawnedAt = Date.now();
  if (tunnelMode === "quick") writeActiveUrlFile("");
  const cfArgs = buildCfArgs(CF_METRICS);
  const child = spawnManagedExe(CF_EXE, cfArgs, {
    cwd: process.env.MCPILOT_CF_CWD || BASE_DIR,
    env: process.env
  });
  tunnelChild = child;
  saveSupervisorState();
  if (tunnelMode === "quick") {
    setTimeout(refreshQuickTunnelHost, 2500).unref();
    setTimeout(refreshQuickTunnelHost, 5500).unref();
  }
  attachTunnelChildHandlers(child, CF_METRICS);
  log(`Started Cloudflare tunnel (${tunnelMode}) child PID ${child.pid || "pending"} (protocol=${cfProtocol}).`);
}

function findOwnedProcessesFallback() {
  if (process.platform !== "win32") return { serverPid: null, tunnelPid: null, tunnelMetrics: null };
  try {
    const serverLower = path.resolve(SERVER_FILE).toLowerCase();
    const cfLogLower = path.resolve(CF_LOG).toLowerCase();
    const portFlag = `--port ${PORT}`.toLowerCase();
    const psCmd = `Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='${CF_IMAGE}'" -ErrorAction SilentlyContinue | ForEach-Object { "$($_.ProcessId)\t$($_.Name)\t$($_.CommandLine)" }`;
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psCmd], { windowsHide: true, encoding: "utf8", timeout: 8000 });
    let serverPid = null, tunnelPid = null, tunnelMetrics = null;
    for (const line of String(r.stdout || "").split(/\r?\n/)) {
      const parts = line.split("\t");
      if (parts.length < 3) continue;
      const pid = Number(parts[0].trim());
      const name = parts[1].trim().toLowerCase();
      const cmd = parts.slice(2).join("\t");
      const cmdLower = cmd.toLowerCase();
      if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
      const portMatches = cmdLower.includes(portFlag) || (PORT === 7878 && !cmdLower.includes("--port "));
      if (!serverPid && name === "node.exe" && cmdLower.includes(serverLower) && portMatches) {
        serverPid = pid;
      } else if (!tunnelPid && name === CF_IMAGE.toLowerCase() && (cmdLower.includes(cfLogLower) || cmdLower.includes(CF_METRICS.toLowerCase()) || cmdLower.includes(ALT_CF_METRICS.toLowerCase()))) {
        tunnelPid = pid;
        const m = cmd.match(/--metrics\s+([^\s"']+)/i);
        if (m) tunnelMetrics = m[1];
      }
    }
    return { serverPid, tunnelPid, tunnelMetrics };
  } catch {
    return { serverPid: null, tunnelPid: null, tunnelMetrics: null };
  }
}

function adoptOrphansOnBoot() {
  try {
    const prev = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, "utf8") || "{}") : {};
    const cmdLines = getProcessCommandLines([prev?.serverPid, prev?.tunnelPid]);
    if (prev && Number.isInteger(prev.serverPid) && isPidAlive(prev.serverPid)) {
      const cmd = String(cmdLines.get(prev.serverPid) || "").toLowerCase();
      if (cmd.includes("mcpilot.cjs") && (cmd.includes(String(PORT)) || PORT === 7878) && (!prev.baseDir || path.resolve(prev.baseDir).toLowerCase() === BASE_DIR.toLowerCase())) {
        adoptedServerPid = prev.serverPid;
        log(`Adopted existing managed MCPilot server PID ${adoptedServerPid}.`);
        recordIncident("orphan-adopted", { kind: "server", pid: adoptedServerPid });
      }
    }
    if (prev && Number.isInteger(prev.tunnelPid) && isPidAlive(prev.tunnelPid)) {
      const cmd = String(cmdLines.get(prev.tunnelPid) || "").toLowerCase();
      if ((tunnelId && cmd.includes(tunnelId.toLowerCase())) || cmd.includes(CF_METRICS.toLowerCase()) || cmd.includes(ALT_CF_METRICS.toLowerCase()) || (!isWin && tunnelEnabled)) {
        adoptedTunnelPid = prev.tunnelPid;
        if (cmd.includes(ALT_CF_METRICS.toLowerCase())) activeCfMetrics = ALT_CF_METRICS;
        tunnelSpawnedAt = Date.now() - TUNNEL_GRACE_MS;
        if (prev.protocol === "http2" || prev.protocol === "quic") cfProtocol = prev.protocol;
        if (tunnelMode === "quick") refreshQuickTunnelHost();
        log(`Adopted existing managed Cloudflare tunnel PID ${adoptedTunnelPid} (protocol=${cfProtocol}).`);
        recordIncident("orphan-adopted", { kind: "tunnel", pid: adoptedTunnelPid, protocol: cfProtocol });
      }
    }
    if (!adoptedServerPid || (tunnelEnabled && !adoptedTunnelPid)) {
      const fb = findOwnedProcessesFallback();
      if (!adoptedServerPid && fb.serverPid) {
        adoptedServerPid = fb.serverPid;
        log(`Adopted untracked local MCPilot server PID ${adoptedServerPid}.`);
        recordIncident("orphan-adopted", { kind: "server", pid: adoptedServerPid, source: "cmdline" });
      }
      if (tunnelEnabled && !adoptedTunnelPid && fb.tunnelPid) {
        adoptedTunnelPid = fb.tunnelPid;
        if (fb.tunnelMetrics && fb.tunnelMetrics.toLowerCase() === ALT_CF_METRICS.toLowerCase()) activeCfMetrics = ALT_CF_METRICS;
        tunnelSpawnedAt = Date.now() - TUNNEL_GRACE_MS;
        log(`Adopted untracked local Cloudflare tunnel PID ${adoptedTunnelPid}.`);
        recordIncident("orphan-adopted", { kind: "tunnel", pid: adoptedTunnelPid, source: "cmdline" });
      }
    }
    if (adoptedServerPid || adoptedTunnelPid) saveSupervisorState();
  } catch {}
}

let superviseBusy = false;
let superviseTimer = null;
function computeNextSuperviseMs() {
  const fastMs = Math.min(SUPERVISE_MS, 3000);
  const tunnelDegraded = tunnelEnabled && (!lastTunnelReady?.ok || (lastTunnelReady?.connections || 0) === 0 || lastTunnelReady.connections < 4 || e2eFailures > 0);
  if (!lastHealth || tunnelDegraded || healing.serverCooldownUntil > Date.now() || restarting) {
    healing.nextCheckMs = fastMs;
    return fastMs;
  }
  healing.nextCheckMs = SUPERVISE_MS;
  return SUPERVISE_MS;
}

function scheduleNextSupervise(delayOverride) {
  if (shuttingDown) return;
  if (superviseTimer) { clearTimeout(superviseTimer); superviseTimer = null; }
  const delay = Math.max(150, typeof delayOverride === "number" ? delayOverride : computeNextSuperviseMs());
  superviseTimer = setTimeout(() => {
    superviseTimer = null;
    supervise();
  }, delay);
  if (superviseTimer.unref) superviseTimer.unref();
}

function triggerSuperviseSoon(delayMs = 350) {
  if (shuttingDown) return;
  if (superviseBusy) return;
  scheduleNextSupervise(Math.max(150, delayMs));
}

async function supervise() {
  if (superviseBusy) return;
  superviseBusy = true;
  try { await superviseCore(); } catch (error) { log("Supervise cycle error: " + error.message); } finally {
    superviseBusy = false;
    scheduleNextSupervise();
  }
}

function killCurrentServerForHeal(reason, incidentKind = "server-restart") {
  const spid = currentServerPid();
  if (!spid) return;
  lastError = reason;
  log(reason);
  recordIncident(incidentKind, { reason, pid: spid });
  recordHealAction("fast-heal", incidentKind, reason);
  if (serverChild && serverChild.exitCode === null) {
    try { serverChild.kill(); } catch (error) { lastError = `Could not stop the supervised MCPilot child: ${error.message}`; log(lastError); }
    setTimeout(() => { try { if (serverChild && serverChild.exitCode === null) stopManagedChild(serverChild); } catch {} }, 3000).unref();
  } else if (adoptedServerPid) {
    killPidTree(adoptedServerPid);
    adoptedServerPid = null;
    saveSupervisorState();
  }
}

async function superviseCore() {
  if (restarting || shuttingDown) return;
  const now = Date.now();
  const healthy = await checkHealth();
  lastHealth = healthy;
  lastHealthAt = new Date().toISOString();
  healthFailures = healthy ? 0 : healthFailures + 1;
  if (!healthy) {
    healing.healthySince = 0;
    const spid = currentServerPid();
    if (spid) {
      const startupGrace = serverSpawnedAt && (now - serverSpawnedAt) < 15000;
      const postResume = lastResumeAt && (now - lastResumeAt) < 20000;
      const threshold = (startupGrace || postResume) ? 4 : 2;
      if (healthFailures >= threshold && !(serverChild && serverChild.killed)) {
        await new Promise(r => setTimeout(r, 1500));
        const confirmHealth = await checkHealth();
        if (confirmHealth) {
          lastHealth = true;
          healthFailures = 0;
        } else {
          alert("server-hung", "the MCPilot server stopped answering /health; restarting it");
          killCurrentServerForHeal("MCPilot health checks failed; restarting only the supervised child cleanly.", "server-restart");
        }
      } else {
        lastError = "MCPilot child is running but its health endpoint is not responding; waiting for recovery.";
        log(lastError);
      }
    } else {
      // If a different process owns the port, do not terminate it.
      spawnServer();
      if (!currentServerPid() && !lastError) lastError = `Port ${PORT} may be occupied by an unmanaged process.`;
    }
  } else {
    if (!healing.healthySince) healing.healthySince = now;
    if (now - healing.healthySince >= 25000 && (recentRestarts.server.length > 0 || healing.serverBurstOverflow > 0 || healing.serverCooldownUntil > 0)) {
      recentRestarts.server = [];
      healing.serverBurstOverflow = 0;
      healing.serverCooldownUntil = 0;
      if (healing.mode === "backoff") {
        healing.mode = "steady";
        healing.reason = null;
      }
    }
    if (lastError && /health|spawn|restart limit|backoff/i.test(lastError)) lastError = null;
    await runCanary();
    if (canary.fails >= 3 && !(serverChild && serverChild.killed)) {
      canary.fails = 0;
      healing.canaryRestarts += 1;
      alert("server-canary-hung", "MCPilot tool pipeline stalled; restarting server");
      killCurrentServerForHeal("MCPilot /health responded but tool-path canary failed 3 times; restarting wedged server.", "server-canary-hung");
    }
  }
  await spawnTunnel();
  await superviseTunnel();
}

async function restartServer() {
  if (restarting) return;
  restarting = true;
  try {
    const child = serverChild;
    if (child && child.exitCode === null) {
      let exited = child.exitCode !== null || child.signalCode !== null;
      const waitForExit = timeoutMs => new Promise(resolve => {
        if (exited) return resolve();
        let timer;
        const onExit = () => { exited = true; clearTimeout(timer); resolve(); };
        child.once("exit", onExit);
        timer = setTimeout(() => { child.removeListener("exit", onExit); resolve(); }, timeoutMs);
      });
      if (!exited) {
        const exitWait = waitForExit(8000);
        try { if (!child.killed) child.kill(); } catch (error) { lastError = `Could not stop supervised MCPilot child: ${error.message}`; }
        await exitWait;
      }
      if (!exited) {
        const exitWait = waitForExit(2000);
        stopManagedChild(child);
        await exitWait;
      }
      if (!exited) {
        lastError = "The supervised MCPilot process could not be stopped; restart was cancelled to avoid a port conflict.";
        restarting = false;
        log(lastError);
        return;
      }
    } else if (adoptedServerPid && isPidAlive(adoptedServerPid)) {
      killPidTree(adoptedServerPid);
      adoptedServerPid = null;
    }
    serverChild = null;
    lastError = null;
    recordIncident("server-restart", { reason: "manual restart" });
    recentRestarts.server = [];
    healing.serverBurstOverflow = 0;
    healing.serverCooldownUntil = 0;
    spawnServer();
    setTimeout(() => { restarting = false; supervise(); }, 500);
  } catch (error) {
    restarting = false;
    lastError = `Manual restart failed: ${error.message}`;
    log(lastError);
  }
}

function requireWatchdogAuth(req, res) {
  if (wdAuthFail.lockUntil > Date.now()) {
    send(res, 429, { ok: false, error: "Watchdog control locked due to repeated invalid tokens." });
    return false;
  }
  if (!equalSecret(bearerToken(req), token)) {
    if (++wdAuthFail.count >= 5) { wdAuthFail.lockUntil = Date.now() + 15 * 60 * 1000; wdAuthFail.count = 0; }
    send(res, 401, { ok: false, error: "Unauthorized." });
    return false;
  }
  wdAuthFail.count = 0;
  return true;
}

function redactWatchdogLine(line) {
  return String(line || "").replace(/(--token(?:=|\s+))[^\s"']+/gi, "$1[REDACTED]");
}

function readLogTail(filePath, linesCount = 150) {
  const maxLines = Math.min(500, Math.max(1, Number(linesCount) || 150));
  try {
    if (!fs.existsSync(filePath)) return [];
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0) return [];
    const readBytes = Math.min(st.size, Math.min(524288, Math.max(65536, maxLines * 512)));
    const fd = fs.openSync(filePath, "r");
    let text = "";
    try {
      const buf = Buffer.alloc(readBytes);
      const got = fs.readSync(fd, buf, 0, readBytes, st.size - readBytes);
      text = buf.subarray(0, got).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
    if (st.size > readBytes) {
      const nl = text.indexOf("\n");
      if (nl >= 0) text = text.slice(nl + 1);
    }
    return text.split(/\r?\n/).filter(Boolean).slice(-maxLines).map(redactWatchdogLine);
  } catch {
    return [];
  }
}

function readRecentIncidents(limit = 30) {
  const lines = readLogTail(INCIDENTS_FILE, limit);
  const out = [];
  for (const line of lines) {
    try { out.push(JSON.parse(line)); } catch {}
  }
  return out;
}

function isValidDnsHostname(name) {
  const s = String(name || "").trim();
  return /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i.test(s);
}

const api = http.createServer(async (req, res) => {
  const address = req.socket.remoteAddress;
  if (!isLoopback(address) || req.headers.origin) return send(res, 403, { error: "Loopback requests without a browser origin are required." });
  if (!isLoopbackHostHeader(req.headers.host)) return send(res, 421, { error: "Misdirected host header." });
  const parsedUrl = new URL(req.url, "http://127.0.0.1");
  const pathname = parsedUrl.pathname;
  if ((pathname === "/" || pathname === "/status") && req.method === "GET") {
    pruneBrokerLeases();
    const memory = process.memoryUsage();
    const isAuthed = equalSecret(bearerToken(req), token);
    return send(res, 200, {
      status: "healthy", service: "mcpilot-watchdog", version: "4.0.0", build: WATCHDOG_BUILD,
      uptimeSeconds: Math.round(process.uptime()), pid: process.pid,
      elevated: WATCHDOG_ELEVATED,
      deelevatedChildren: USE_DEELEVATED,
      activeAdminLeases: adminBrokerLeases.size,
      ...(isAuthed ? { tokenFingerprint: crypto.createHash("sha256").update(token).digest("hex").slice(0, 16), incidents: readRecentIncidents(25) } : {}),
      ramUsageMb: (memory.rss / 1048576).toFixed(2), heapUsedMb: (memory.heapUsed / 1048576).toFixed(2),
      tunnelId, tunnelEnabled, externalTunnelDetected, mcpilotHealthy: lastHealth, healthFailures, lastHealthAt,
      managedPids: { mcpilot: currentServerPid(), tunnel: currentTunnelPid() },
      adoptedPids: { mcpilot: adoptedServerPid, tunnel: adoptedTunnelPid },
      tunnel: {
        mode: tunnelMode,
        protocol: cfProtocol,
        everReady: tunnelEverReady,
        networkUp,
        ready: lastTunnelReady,
        publicHost,
        tunnelHostOverride,
        tunnelUrl: publicHost ? "https://" + publicHost : null,
        lastPublicProbe: lastE2e,
        unreadyForMs: tunnelUnreadySince ? Date.now() - tunnelUnreadySince : 0,
        activeMetrics: activeCfMetrics,
        edges: lastTunnelMetrics.edges,
        totalRequests: lastTunnelMetrics.totalRequests,
        requestErrors: lastTunnelMetrics.requestErrors,
        concurrentRequests: lastTunnelMetrics.concurrentRequests,
        haConnections: lastTunnelMetrics.haConnections,
        metricsScrapedAt: lastTunnelMetrics.scrapedAt,
        canary: { ...canary }
      },
      restarts, lastError,
      healing: {
        ...healing,
        cooldownRemainingMs: healing.serverCooldownUntil > Date.now() ? healing.serverCooldownUntil - Date.now() : 0,
        protocolStats
      }
    });
  }
  if (pathname === "/logs" && req.method === "GET") {
    if (!requireWatchdogAuth(req, res)) return;
    const source = String(parsedUrl.searchParams.get("source") || "incidents").trim().toLowerCase();
    const fileMap = { incidents: INCIDENTS_FILE, watchdog: LOG_FILE, cloudflared: CF_LOG };
    if (!Object.prototype.hasOwnProperty.call(fileMap, source)) {
      return send(res, 400, { ok: false, error: "Invalid log source. Use incidents, watchdog, or cloudflared." });
    }
    const count = Math.min(500, Math.max(1, parseInt(parsedUrl.searchParams.get("lines") || "150", 10) || 150));
    const lines = readLogTail(fileMap[source], count);
    return send(res, 200, {
      ok: true,
      source,
      lines,
      ...(source === "incidents" ? { incidents: readRecentIncidents(count) } : {})
    });
  }
  if (pathname === "/tunnel/protocol" && req.method === "POST") {
    if (!requireWatchdogAuth(req, res)) return;
    let body = {};
    try { body = JSON.parse((await readApiBody(req, 8192)) || "{}"); } catch { return send(res, 400, { ok: false, error: "Invalid request JSON." }); }
    const nextProto = String(body.protocol || "").trim().toLowerCase();
    if (nextProto !== "quic" && nextProto !== "http2") {
      return send(res, 400, { ok: false, error: "Protocol must be 'quic' or 'http2'." });
    }
    const prevProto = cfProtocol;
    cfProtocol = nextProto;
    consecutiveProtoFails = 0;
    e2eFailures = 0;
    writePersistedProtocol(cfProtocol);
    saveSupervisorState();
    if (prevProto !== cfProtocol) {
      log(`Manual Control Room protocol switch: ${prevProto} -> ${cfProtocol}.`);
      recordIncident("protocol-switch", { from: prevProto, to: cfProtocol, reason: "manual Control Room switch" });
    }
    if (tunnelEnabled && currentTunnelPid()) {
      if (tunnelMode === "config" || tunnelMode === "token") {
        await rolloverTunnelChild(`manual protocol switch (${prevProto} -> ${cfProtocol})`);
      } else {
        killTunnelChild(`manual protocol switch (${prevProto} -> ${cfProtocol})`);
        setTimeout(() => supervise(), 400).unref();
      }
    }
    const metrics = currentTunnelPid() ? await fetchCloudflaredMetrics(activeCfMetrics, 1500) : null;
    return send(res, 200, {
      ok: true,
      changed: prevProto !== cfProtocol,
      protocol: cfProtocol,
      mode: tunnelMode,
      pid: currentTunnelPid(),
      ready: lastTunnelReady,
      metrics: metrics || lastTunnelMetrics
    });
  }
  if (pathname === "/tunnel/rollover" && req.method === "POST") {
    if (!requireWatchdogAuth(req, res)) return;
    if (!tunnelEnabled) return send(res, 409, { ok: false, error: "Cloudflare tunnel is disabled or not configured." });
    if (!currentTunnelPid()) {
      await spawnTunnel();
      await new Promise(r => setTimeout(r, 600));
      return send(res, 200, { ok: true, spawned: true, pid: currentTunnelPid(), protocol: cfProtocol, ready: lastTunnelReady });
    }
    await rolloverTunnelChild("manual reconnect via Control Room");
    const metrics = currentTunnelPid() ? await fetchCloudflaredMetrics(activeCfMetrics, 1500) : null;
    return send(res, 200, {
      ok: true,
      rollover: true,
      pid: currentTunnelPid(),
      protocol: cfProtocol,
      ready: lastTunnelReady,
      metrics: metrics || lastTunnelMetrics
    });
  }
  if (pathname === "/tunnel/probe" && req.method === "POST") {
    if (!requireWatchdogAuth(req, res)) return;
    const netOk = await refreshNetworkState();
    lastCanaryAt = 0;
    await runCanary();
    const ready = currentTunnelPid() ? await probeTunnelReady() : { ok: false, connections: 0 };
    lastTunnelReady = ready;
    if (tunnelMode === "quick") refreshQuickTunnelHost();
    const metrics = currentTunnelPid() ? await fetchCloudflaredMetrics(activeCfMetrics, 1800) : null;
    const pub = (tunnelEnabled && (publicHost || PUBLIC_PROBE_URL)) ? await probePublicHealth() : null;
    if (pub) lastE2e = { ok: pub.ok, status: pub.statusCode, edgeError: pub.edgeError, latencyMs: pub.latencyMs, at: new Date().toISOString() };
    return send(res, 200, {
      ok: true,
      probedAt: new Date().toISOString(),
      localHealthy: lastHealth,
      networkUp: netOk,
      tunnelEnabled,
      mode: tunnelMode,
      protocol: cfProtocol,
      publicHost,
      tunnelUrl: publicHost ? "https://" + publicHost : null,
      ready,
      metrics: metrics || lastTunnelMetrics,
      publicProbe: pub,
      canary: { ...canary }
    });
  }
  if (pathname === "/tunnel/mode" && req.method === "POST") {
    if (!requireWatchdogAuth(req, res)) return;
    let body = {};
    try { body = JSON.parse((await readApiBody(req, 32768)) || "{}"); } catch { return send(res, 400, { ok: false, error: "Invalid request JSON." }); }
    const nextMode = String(body.mode || "").trim().toLowerCase();
    if (!["config", "token", "quick", "off"].includes(nextMode)) {
      return send(res, 400, { ok: false, error: "Mode must be 'config', 'quick', 'token', or 'off'." });
    }
    let hostChange = null;
    if (body.hostname !== undefined) {
      const cleanedHost = String(body.hostname || "").trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
      if (cleanedHost && !isValidDnsHostname(cleanedHost)) {
        return send(res, 400, { ok: false, error: "Invalid preferred hostname format." });
      }
      hostChange = cleanedHost;
    }
    if (nextMode === "config" && !readConfigTunnelSpec().matched) {
      return send(res, 400, { ok: false, error: "Cloudflare named tunnel config.yml or credentials file was not found on this PC." });
    }
    const rawToken = typeof body.token === "string" ? body.token.trim() : "";
    if (nextMode === "token") {
      const existingTok = fs.existsSync(TUNNEL_TOKEN_FILE) ? String(fs.readFileSync(TUNNEL_TOKEN_FILE, "utf8")).trim() : "";
      const effTok = rawToken || String(process.env.MCPILOT_TUNNEL_TOKEN || "").trim() || existingTok;
      if (!effTok || effTok.length < 20 || /\s/.test(effTok)) {
        return send(res, 400, { ok: false, error: "Provide a valid Cloudflare tunnel token (or save one previously)." });
      }
    }
    if (hostChange !== null) {
      if (hostChange) fs.writeFileSync(TUNNEL_HOST_FILE, hostChange + "\n", "utf8");
      else { try { if (fs.existsSync(TUNNEL_HOST_FILE)) fs.unlinkSync(TUNNEL_HOST_FILE); } catch {} }
    }
    if (nextMode === "off") {
      fs.writeFileSync(TUNNEL_OFF_FILE, "1\n", "utf8");
      try { if (fs.existsSync(TUNNEL_QUICK_FILE)) fs.unlinkSync(TUNNEL_QUICK_FILE); } catch {}
    } else if (nextMode === "quick") {
      try { if (fs.existsSync(TUNNEL_OFF_FILE)) fs.unlinkSync(TUNNEL_OFF_FILE); } catch {}
      fs.writeFileSync(TUNNEL_QUICK_FILE, "1\n", "utf8");
    } else if (nextMode === "config") {
      try { if (fs.existsSync(TUNNEL_OFF_FILE)) fs.unlinkSync(TUNNEL_OFF_FILE); } catch {}
      try { if (fs.existsSync(TUNNEL_QUICK_FILE)) fs.unlinkSync(TUNNEL_QUICK_FILE); } catch {}
      try { if (fs.existsSync(TUNNEL_MODE_FILE)) fs.unlinkSync(TUNNEL_MODE_FILE); } catch {}
    } else if (nextMode === "token") {
      try { if (fs.existsSync(TUNNEL_OFF_FILE)) fs.unlinkSync(TUNNEL_OFF_FILE); } catch {}
      try { if (fs.existsSync(TUNNEL_QUICK_FILE)) fs.unlinkSync(TUNNEL_QUICK_FILE); } catch {}
      fs.writeFileSync(TUNNEL_MODE_FILE, "token\n", "utf8");
      if (rawToken) fs.writeFileSync(TUNNEL_TOKEN_FILE, rawToken + "\n", { encoding: "utf8", mode: 0o600 });
    }
    const prevMode = tunnelMode;
    const prevEnabled = tunnelEnabled;
    const oldChild = tunnelChild;
    const oldPid = currentTunnelPid();
    applyTunnelConfig();
    if (oldPid && (prevMode !== tunnelMode || prevEnabled !== tunnelEnabled || nextMode === "token")) {
      drainingTunnelPids.add(oldPid);
      if (oldChild && oldChild.exitCode === null) stopManagedChild(oldChild);
      else killPidTree(oldPid);
      tunnelChild = null;
      adoptedTunnelPid = null;
      resetTunnelTracking();
      saveSupervisorState();
      setTimeout(() => drainingTunnelPids.delete(oldPid), 8000).unref();
    }
    if (!tunnelEnabled) writeActiveUrlFile("");
    else setTimeout(() => supervise(), 200).unref();
    recordIncident("tunnel-mode-change", { from: prevMode, to: tunnelMode, hostOverride: tunnelHostOverride });
    log(`Cloudflare tunnel mode changed via Control Room: ${prevMode} -> ${tunnelMode}${tunnelHostOverride ? " (host=" + tunnelHostOverride + ")" : ""}.`);
    return send(res, 200, {
      ok: true,
      mode: tunnelMode,
      tunnelEnabled,
      protocol: cfProtocol,
      publicHost,
      tunnelHostOverride,
      tunnelUrl: publicHost ? "https://" + publicHost : null
    });
  }
  if (pathname === "/admin/unlock" && req.method === "POST") {
    if (wdAuthFail.lockUntil > Date.now()) return send(res, 429, { ok: false, error: "Watchdog control locked due to repeated invalid tokens." });
    if (!equalSecret(bearerToken(req), token)) {
      if (++wdAuthFail.count >= 5) { wdAuthFail.lockUntil = Date.now() + 15 * 60 * 1000; wdAuthFail.count = 0; }
      return send(res, 401, { ok: false, error: "Unauthorized." });
    }
    wdAuthFail.count = 0;
    let body = {};
    try { body = JSON.parse((await readApiBody(req, 32768)) || "{}"); } catch { return send(res, 400, { ok: false, error: "Invalid request JSON." }); }
    const sessionKey = String(body.sessionKey || "").trim();
    if (!sessionKey || sessionKey.length > 200) return send(res, 400, { ok: false, error: "Invalid sessionKey." });
    const callerIp = String(body.clientIp || "127.0.0.1");
    if (hasBrokerAdminPasswordConfigured()) {
      const lock = checkBrokerPassLockout(callerIp);
      if (lock.locked) return send(res, 429, { ok: false, error: `Too many invalid admin password attempts. Try again in ${lock.retryAfterSec}s.` });
      const pw = typeof body.password === "string" ? body.password : "";
      if (!pw) return send(res, 403, { ok: false, code: "ADMIN_PASSWORD_REQUIRED", error: "ADMIN_PASSWORD_REQUIRED: Enabling Admin Mode requires the admin unlock password. You MUST ask the user to provide the admin password right now, then retry toggle_admin_mode with { enable: true, password: \"<user-provided-password>\" }. Never guess the password." });
      if (!verifyBrokerAdminPassword(pw)) {
        registerBrokerPassFailure(callerIp);
        log("Rejected broker admin unlock due to invalid password.");
        return send(res, 403, { ok: false, error: "Admin password invalid. Repeated invalid attempts are rate-limited globally and per IP." });
      }
      registerBrokerPassSuccess(callerIp);
    }
    pruneBrokerLeases();
    for (const [k, existing] of adminBrokerLeases) {
      if (existing.sessionKey === sessionKey) adminBrokerLeases.delete(k);
    }
    const idleTimeoutMs = Math.min(86400000, Math.max(1000, Number(body.idleTimeoutMs) || DEFAULT_ADMIN_IDLE_MS));
    const now = Date.now();
    const leaseToken = crypto.randomBytes(32).toString("base64url");
    adminBrokerLeases.set(leaseToken, { sessionKey, idleTimeoutMs, createdAt: now, lastUsedAt: now, expiresAt: now + idleTimeoutMs });
    return send(res, 200, {
      ok: true,
      leaseToken,
      expiresAt: now + idleTimeoutMs,
      expiresInSec: Math.ceil(idleTimeoutMs / 1000),
      idleTimeoutMs,
      brokerElevated: WATCHDOG_ELEVATED
    });
  }
  if (pathname === "/admin/lock" && req.method === "POST") {
    if (!equalSecret(bearerToken(req), token)) return send(res, 401, { ok: false, error: "Unauthorized." });
    let body = {};
    try { body = JSON.parse((await readApiBody(req, 16384)) || "{}"); } catch {}
    if (body.leaseToken) adminBrokerLeases.delete(String(body.leaseToken));
    if (body.sessionKey) {
      const sk = String(body.sessionKey);
      for (const [k, existing] of adminBrokerLeases) if (existing.sessionKey === sk) adminBrokerLeases.delete(k);
    }
    return send(res, 200, { ok: true, locked: true });
  }
  if ((pathname === "/admin/ps" || pathname === "/admin/run") && req.method === "POST") {
    if (!equalSecret(bearerToken(req), token)) return send(res, 401, { ok: false, error: "Unauthorized." });
    if (!WATCHDOG_ELEVATED) return send(res, 403, { ok: false, code: "BROKER_NOT_ELEVATED", error: "Watchdog broker is not elevated; Configure-Elevation.ps1 must be applied first." });
    let body = {};
    try { body = JSON.parse((await readApiBody(req, 1024 * 1024)) || "{}"); } catch { return send(res, 400, { ok: false, error: "Invalid JSON payload." }); }
    const leaseToken = String(body.leaseToken || "");
    const sessionKey = String(body.sessionKey || "");
    const lease = adminBrokerLeases.get(leaseToken);
    const now = Date.now();
    if (!lease || lease.sessionKey !== sessionKey || now >= lease.expiresAt) {
      if (lease && now >= lease.expiresAt) adminBrokerLeases.delete(leaseToken);
      return send(res, 403, {
        ok: false,
        code: "ADMIN_LEASE_EXPIRED",
        error: "ADMIN_MODE_REQUIRED: Admin session lease is missing or expired due to inactivity. Ask the user for the admin password and call toggle_admin_mode({ enable: true, password: \"<user-provided-password>\" }) first."
      });
    }
    lease.lastUsedAt = now;
    lease.expiresAt = now + lease.idleTimeoutMs;
    if (pathname === "/admin/ps") {
      const result = await runBrokerPs(body.command, body.timeoutMs);
      return send(res, 200, result);
    }
    const codeResult = await runCodeStructured({
      code: body.code,
      filePath: body.filePath,
      runtime: body.runtime,
      args: body.args,
      cwd: body.cwd,
      timeoutMs: body.timeoutMs,
      elevated: true
    });
    return send(res, 200, codeResult);
  }
  if (pathname === "/restart" && req.method === "POST") {
    if (wdAuthFail.lockUntil > Date.now()) return send(res, 429, { error: "Watchdog control locked due to repeated invalid tokens." });
    if (!equalSecret(bearerToken(req), token)) {
      if (++wdAuthFail.count >= 5) { wdAuthFail.lockUntil = Date.now() + 15 * 60 * 1000; wdAuthFail.count = 0; }
      return send(res, 401, { error: "Unauthorized." });
    }
    wdAuthFail.count = 0;
    log("Authorized MCPilot child restart requested.");
    send(res, 202, { ok: true, message: "Restart cycle started." });
    setTimeout(restartServer, 400).unref();
    return;
  }
  if (pathname === "/stop" && req.method === "POST") {
    if (wdAuthFail.lockUntil > Date.now()) return send(res, 429, { error: "Watchdog control locked due to repeated invalid tokens." });
    if (!equalSecret(bearerToken(req), token)) {
      if (++wdAuthFail.count >= 5) { wdAuthFail.lockUntil = Date.now() + 15 * 60 * 1000; wdAuthFail.count = 0; }
      return send(res, 401, { error: "Unauthorized." });
    }
    wdAuthFail.count = 0;
    log("Authorized shutdown requested; stopping only supervised MCPilot and tunnel children.");
    restarting = true;
    shuttingDown = true;
    send(res, 202, { ok: true, message: "MCPilot services are stopping." });
    setTimeout(() => {
      if (serverChild) stopManagedChild(serverChild);
      else if (adoptedServerPid) killPidTree(adoptedServerPid);
      if (tunnelChild) stopManagedChild(tunnelChild);
      else if (adoptedTunnelPid) killPidTree(adoptedTunnelPid);
      serverChild = null;
      tunnelChild = null;
      adoptedServerPid = null;
      adoptedTunnelPid = null;
      saveSupervisorState();
      api.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 1500).unref();
    }, 500).unref();
    return;
  }
  return send(res, 404, { error: "Not found." });
});

let listenAttempts = 0;
api.on("error", error => {
  if (error.code === "EADDRINUSE" && listenAttempts < 6) {
    listenAttempts += 1;
    setTimeout(() => { try { api.listen(STATUS_PORT, "127.0.0.1"); } catch {} }, 250);
    return;
  }
  if (error.code === "EADDRINUSE") {
    console.log(`MCPilot watchdog already owns port ${STATUS_PORT}; exiting cleanly.`);
    process.exit(0);
  }
  console.error(`MCPilot watchdog API failed: ${error.message}`);
  process.exit(1);
});
api.listen(STATUS_PORT, "127.0.0.1", () => {
  log(`MCPilot supervisor listening on 127.0.0.1:${STATUS_PORT}.`);
  log("MCPilot process supervisor v" + WATCHDOG_BUILD + " initialized.");
  adoptOrphansOnBoot();
  supervise();
  let lastBeat = Date.now();
  let resumeCheckRunning = false;
  setInterval(() => {
    const now = Date.now();
    const gap = now - lastBeat;
    lastBeat = now;
    if (gap > 20000 && !resumeCheckRunning) { // timers were frozen: the PC slept (Modern Standby) or hibernated
      resumeCheckRunning = true;
      lastResumeAt = now;
      healing.resumesDetected += 1;
      healing.mode = "resuming";
      healing.reason = `System resumed after ${Math.round(gap / 1000)}s`;
      log("Resume detected after " + Math.round(gap / 1000) + "s; resetting counters and checking origin/tunnel/network.");
      healthFailures = 0;
      e2eFailures = 0;
      tunnelNotReady = 0;
      tunnelUnreadySince = null;
      lastNetworkRestoreAt = Date.now();
      recentRestarts.tunnel = [];
      recentRestarts.server = [];
      healing.serverBurstOverflow = 0;
      healing.serverCooldownUntil = 0;
      consecutiveProtoFails = 0;
      unreadyStreakRestarts = 0;
      (async () => {
        try {
          await new Promise(r => setTimeout(r, 1500));
          const originOk = await checkHealth();
          if (!originOk) {
            triggerSuperviseSoon(200);
          }
          const netOk = await refreshNetworkState();
          if (!netOk) return;
          if (!originOk) return;
          const pub = await probePublicHealth();
          const ready = await probeTunnelReady();
          if (!pub.ok || !ready.ok || ready.connections === 0) {
            recordHealAction("fast-heal", "resume-rollover", "System resumed from sleep; refreshing tunnel");
            await rolloverTunnelChild("system resumed from sleep");
          } else {
            healing.mode = "steady";
            healing.reason = null;
            log("Tunnel survived resume cleanly (" + ready.connections + " connections, public health ok).");
          }
        } finally {
          resumeCheckRunning = false;
        }
      })();
    }
  }, 4000).unref();
});
const cleanupOnSignal = () => {
  shuttingDown = true;
  if (superviseTimer) { clearTimeout(superviseTimer); superviseTimer = null; }
  if (serverChild) stopManagedChild(serverChild);
  if (tunnelChild) stopManagedChild(tunnelChild);
  saveSupervisorState();
  process.exit(0);
};
process.on("uncaughtException", error => { lastError = `Unhandled watchdog exception: ${error.message}`; log(lastError); process.exit(1); });
process.on("unhandledRejection", reason => { lastError = `Unhandled watchdog rejection: ${String(reason)}`; log(lastError); process.exit(1); });
process.on("SIGINT", cleanupOnSignal);
process.on("SIGTERM", cleanupOnSignal);
