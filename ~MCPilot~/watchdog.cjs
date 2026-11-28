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
const localCfExe = path.join(BASE_DIR, "cloudflared.exe");
const installedCfExe = path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "cloudflared", "cloudflared.exe");
const CF_EXE = process.env.MCPILOT_CF_EXE || (fs.existsSync(localCfExe) ? localCfExe : (fs.existsSync(installedCfExe) ? installedCfExe : "cloudflared.exe"));
const CF_IMAGE = process.env.MCPILOT_CF_IMAGE || path.basename(CF_EXE);
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const CF_LOG = path.join(LOGS_DIR, "cloudflared.log");
const CF_METRICS = process.env.MCPILOT_TUNNEL_METRICS || "127.0.0.1:20241";
const INITIAL_PROTOCOL = String(process.env.MCPILOT_TUNNEL_PROTOCOL || "http2").toLowerCase() === "quic" ? "quic" : "http2";
const SUPERVISE_MS = Math.min(60000, Math.max(250, Number(process.env.MCPILOT_SUPERVISE_MS) || 15000));
const TUNNEL_GRACE_MS = Math.max(1000, (Number(process.env.MCPILOT_TUNNEL_GRACE_S) || 20) * 1000);
const TUNNEL_UNREADY_MS = Math.max(2000, (Number(process.env.MCPILOT_TUNNEL_UNREADY_S) || 45) * 1000);
const NET_PROBE_URL = String(process.env.MCPILOT_NET_PROBE_URL || "").trim();
const CANARY_MS = Math.max(500, Number(process.env.MCPILOT_CANARY_MS) || 60000);
const DEFAULT_ADMIN_IDLE_MS = 15 * 60 * 1000;
let cfProtocol = INITIAL_PROTOCOL;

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
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)"], { windowsHide: true, encoding: "utf8", timeout: 5000 });
    const elev = String(r.stdout || "").toLowerCase().includes("true");
    return { elevated: elev, integrityLevel: elev ? "high" : "medium", adminSidEnabled: elev };
  } catch {
    return { elevated: false, integrityLevel: "unknown", adminSidEnabled: false };
  }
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

try {
  const config = CONFIG_FILE && fs.readFileSync(CONFIG_FILE, "utf8");
  const id = config.match(/^\s*tunnel:\s*([a-f0-9-]{36})\s*$/im);
  const credential = config.match(/^\s*credentials-file:\s*["']?([^"'\r\n]+)["']?\s*$/im);
  tunnelId = id ? id[1] : null;
  const credentialValue = credential ? credential[1].trim() : "";
  const credentialPath = credentialValue ? path.resolve(BASE_DIR, credentialValue) : null;
  const executableAvailable = fs.existsSync(CF_EXE) || CF_EXE === "cloudflared.exe";
  tunnelEnabled = !!(tunnelId && CONFIG_FILE && executableAvailable && credentialPath && fs.existsSync(credentialPath));
  if (tunnelId && !tunnelEnabled) log("Tunnel config exists but its local executable or credentials are unavailable; tunnel supervision is disabled.");
} catch {
  log("No local Cloudflare tunnel config found; tunnel supervision is disabled.");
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
  if (process.platform !== "win32") return false;
  const result = spawnSync("tasklist.exe", ["/FI", `IMAGENAME eq ${CF_IMAGE}`, "/FO", "CSV", "/NH"], { windowsHide: true, encoding: "utf8", timeout: 3000 });
  if (result.error) return false;
  const ownPid = currentTunnelPid();
  const imgLower = CF_IMAGE.toLowerCase();
  for (const line of String(result.stdout || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.toLowerCase().startsWith(`"${imgLower}"`)) continue;
    const cols = trimmed.split('","').map(s => s.replace(/^"|"$/g, ""));
    const pid = Number(cols[1]);
    if (!ownPid || pid !== ownPid) return true;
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

// ---- 4.3 smart tunnel & server supervision: grace period, internet probe, protocol fallback, canary, orphan adoption ----
const SERVER_FILE = process.env.MCPILOT_SERVER_FILE || path.join(BASE_DIR, "mcpilot.cjs");
let tunnelNotReady = 0, e2eFailures = 0, e2eTick = 0, lastTunnelReady = null, lastE2e = null;
let tunnelSpawnedAt = 0, tunnelFirstReadyAt = null, tunnelEverReady = false, tunnelUnreadySince = null;
let lastTunnelKillAt = 0, lastNetworkRestoreAt = 0, networkUp = true;
let consecutiveProtoFails = 0, unreadyStreakRestarts = 0;
let lastCanaryAt = 0;
const canary = { ok: null, fails: 0, totalRuns: 0, totalFails: 0, lastMs: null, ewmaMs: 0, lastAt: null, lastError: null };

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
  try {
    const lines = fs.readFileSync(CONFIG_FILE, "utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length - 1; i++) {
      const h = lines[i].match(/hostname:\s*(\S+)/);
      if (h && lines[i + 1].includes(":" + PORT)) return h[1];
    }
  } catch {}
  return null;
}
const publicHost = findPublicHost();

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

async function probeNetwork() {
  const probeTimeout = Math.min(3500, Math.max(1000, SUPERVISE_MS + 1000));
  if (NET_PROBE_URL) return httpProbe(NET_PROBE_URL, probeTimeout);
  try { await dns.promises.lookup("region1.v2.argotunnel.com"); } catch { return false; }
  return httpProbe("https://cp.cloudflare.com/generate_204", probeTimeout);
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

function probeTunnelReady() {
  return new Promise(resolve => {
    const req = http.get("http://" + CF_METRICS + "/ready", { timeout: 3000 }, res => {
      let body = "";
      res.on("data", c => { body += c; });
      res.on("end", () => { try { resolve({ ok: res.statusCode === 200, connections: JSON.parse(body).readyConnections || 0 }); } catch { resolve({ ok: res.statusCode === 200, connections: 0 }); } });
    });
    req.on("error", () => resolve({ ok: false, connections: 0 }));
    req.on("timeout", () => { req.destroy(); resolve({ ok: false, connections: 0 }); });
  });
}
function probePublicHealth() {
  return new Promise(resolve => {
    if (!publicHost) return resolve(true);
    const req = https.get("https://" + publicHost + "/health", { timeout: 8000, headers: { "User-Agent": "mcpilot-watchdog" } }, res => { res.resume(); res.on("end", () => resolve(res.statusCode === 200)); });
    req.on("error", () => resolve(false));
    req.on("timeout", () => { req.destroy(); resolve(false); });
  });
}

function resetTunnelTracking() {
  tunnelNotReady = 0;
  tunnelUnreadySince = null;
  tunnelFirstReadyAt = null;
  lastTunnelReady = null;
  e2eFailures = 0;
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

async function superviseTunnel() {
  if (!currentTunnelPid()) return;
  const now = Date.now();
  const ready = await probeTunnelReady();
  lastTunnelReady = ready;
  const isReady = !!(ready.ok && ready.connections > 0);
  if (isReady) {
    if (!networkUp) {
      networkUp = true;
      recordIncident("network-up", { protocol: cfProtocol, source: "tunnel-ready" });
    }
    if (!tunnelFirstReadyAt) {
      tunnelFirstReadyAt = now;
      tunnelEverReady = true;
      recordIncident("tunnel-ready", { protocol: cfProtocol, connections: ready.connections, startupMs: tunnelSpawnedAt ? now - tunnelSpawnedAt : null });
    }
    tunnelNotReady = 0;
    tunnelUnreadySince = null;
    consecutiveProtoFails = 0;
    unreadyStreakRestarts = 0;
    if (publicHost && ++e2eTick % 4 === 0) {
      const okPublic = await probePublicHealth();
      lastE2e = { ok: okPublic, at: new Date().toISOString() };
      if (okPublic) heartbeat(); else if (e2eFailures + 1 >= 2) alert("public-down", "the public URL failed " + (e2eFailures + 1) + " health probes in a row");
      e2eFailures = okPublic ? 0 : e2eFailures + 1;
      if (e2eFailures >= 3) {
        const netOk = await refreshNetworkState();
        if (netOk) { e2eFailures = 0; killTunnelChild("public health probe failed 3 times in a row"); }
      }
    }
    return;
  }

  const netOk = await refreshNetworkState();
  if (!netOk) {
    tunnelUnreadySince = null;
    return;
  }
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
      cfProtocol = prev === "http2" ? "quic" : "http2";
      consecutiveProtoFails = 0;
      log(`Switching Cloudflare tunnel protocol from ${prev} to ${cfProtocol} after repeated unready checks.`);
      recordIncident("protocol-switch", { from: prev, to: cfProtocol, reason: "repeated unready checks" });
    }
    killTunnelChild(`no ready edge connection for ${Math.round(unreadyElapsed / 1000)}s`);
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

function spawnServer() {
  if (currentServerPid()) return;
  if (!fs.existsSync(SERVER_FILE)) return;
  if (!mayRestart("server", 5, 120000)) {
    lastError = "MCPilot restart limit reached; waiting before retry.";
    log(lastError);
    return;
  }
  recordRestart("server");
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
    saveSupervisorState();
    if (code !== 0 && !shuttingDown) {
      log(`MCPilot child exited (code=${code}, signal=${signal || "none"}).`);
      recordIncident("server-exit", { code, signal: signal || null });
      if (!restarting) setTimeout(() => supervise(), 500).unref();
    }
  });
  log(`Started MCPilot child wrapper=${child.pid || "pending"} (${USE_DEELEVATED ? "de-elevated Medium Integrity" : "inherited token"}).`);
}

async function spawnTunnel() {
  if (!tunnelEnabled || currentTunnelPid()) return;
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
  tunnelSpawnedAt = Date.now();
  const child = spawnManagedExe(CF_EXE, ["tunnel", "--config", CONFIG_FILE, "--protocol", cfProtocol, "--edge-ip-version", "4", "--no-autoupdate", "--loglevel", "info", "--logfile", CF_LOG, "--metrics", CF_METRICS, "run", tunnelId], {
    cwd: process.env.MCPILOT_CF_CWD || BASE_DIR,
    env: process.env
  });
  tunnelChild = child;
  saveSupervisorState();
  child.once("error", error => { lastError = `Cloudflare tunnel spawn failed: ${error.message}`; log(lastError); });
  child.once("exit", (code, signal) => {
    if (tunnelChild === child) tunnelChild = null;
    resetTunnelTracking();
    saveSupervisorState();
    log(`Managed Cloudflare tunnel child exited (code=${code}, signal=${signal || "none"}).`);
    if (!shuttingDown && !restarting && tunnelEnabled) setTimeout(() => supervise(), 500).unref();
  });
  log(`Started configured Cloudflare tunnel child PID ${child.pid || "pending"} (protocol=${cfProtocol}).`);
}

function adoptOrphansOnBoot() {
  try {
    if (!fs.existsSync(STATE_FILE)) return;
    const prev = JSON.parse(fs.readFileSync(STATE_FILE, "utf8") || "{}");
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
      if ((tunnelId && cmd.includes(tunnelId.toLowerCase())) || cmd.includes(CF_METRICS.toLowerCase())) {
        adoptedTunnelPid = prev.tunnelPid;
        tunnelSpawnedAt = Date.now() - TUNNEL_GRACE_MS;
        if (prev.protocol === "http2" || prev.protocol === "quic") cfProtocol = prev.protocol;
        log(`Adopted existing managed Cloudflare tunnel PID ${adoptedTunnelPid} (protocol=${cfProtocol}).`);
        recordIncident("orphan-adopted", { kind: "tunnel", pid: adoptedTunnelPid, protocol: cfProtocol });
      }
    }
    if (adoptedServerPid || adoptedTunnelPid) saveSupervisorState();
  } catch {}
}

let superviseBusy = false;
async function supervise() {
  if (superviseBusy) return;
  superviseBusy = true;
  try { await superviseCore(); } catch (error) { log("Supervise cycle error: " + error.message); } finally { superviseBusy = false; }
}

async function superviseCore() {
  if (restarting || shuttingDown) return;
  const healthy = await checkHealth();
  lastHealth = healthy;
  lastHealthAt = new Date().toISOString();
  healthFailures = healthy ? 0 : healthFailures + 1;
  if (!healthy) {
    const spid = currentServerPid();
    if (spid) {
      if (healthFailures >= 4 && !(serverChild && serverChild.killed)) {
        alert("server-hung", "the MCPilot server stopped answering /health; restarting it");
        lastError = "MCPilot health checks failed repeatedly; stopping only the supervised child so it can be restarted.";
        log(lastError);
        recordIncident("server-restart", { reason: "health checks failed", pid: spid });
        if (serverChild && serverChild.exitCode === null) {
          try { serverChild.kill(); } catch (error) { lastError = `Could not stop the supervised MCPilot child: ${error.message}`; log(lastError); }
          setTimeout(() => { try { if (serverChild && serverChild.exitCode === null) stopManagedChild(serverChild); } catch {} }, 3000).unref();
        } else if (adoptedServerPid) {
          killPidTree(adoptedServerPid);
          adoptedServerPid = null;
          saveSupervisorState();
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
    if (lastError && /health|spawn|restart limit/i.test(lastError)) lastError = null;
    await runCanary();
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
    spawnServer();
    setTimeout(() => { restarting = false; supervise(); }, 500);
  } catch (error) {
    restarting = false;
    lastError = `Manual restart failed: ${error.message}`;
    log(lastError);
  }
}

const api = http.createServer(async (req, res) => {
  const address = req.socket.remoteAddress;
  if (!isLoopback(address) || req.headers.origin) return send(res, 403, { error: "Loopback requests without a browser origin are required." });
  if (!isLoopbackHostHeader(req.headers.host)) return send(res, 421, { error: "Misdirected host header." });
  const pathname = new URL(req.url, "http://127.0.0.1").pathname;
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
      ...(isAuthed ? { tokenFingerprint: crypto.createHash("sha256").update(token).digest("hex").slice(0, 16) } : {}),
      ramUsageMb: (memory.rss / 1048576).toFixed(2), heapUsedMb: (memory.heapUsed / 1048576).toFixed(2),
      tunnelId, tunnelEnabled, externalTunnelDetected, mcpilotHealthy: lastHealth, healthFailures, lastHealthAt,
      managedPids: { mcpilot: currentServerPid(), tunnel: currentTunnelPid() },
      adoptedPids: { mcpilot: adoptedServerPid, tunnel: adoptedTunnelPid },
      tunnel: {
        protocol: cfProtocol,
        everReady: tunnelEverReady,
        networkUp,
        ready: lastTunnelReady,
        publicHost,
        lastPublicProbe: lastE2e,
        unreadyForMs: tunnelUnreadySince ? Date.now() - tunnelUnreadySince : 0,
        canary: { ...canary }
      },
      restarts, lastError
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
  if (pathname === "/admin/ps" && req.method === "POST") {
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
    const result = await runBrokerPs(body.command, body.timeoutMs);
    return send(res, 200, result);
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
    setTimeout(() => { try { api.listen(STATUS_PORT, "127.0.0.1"); } catch {} }, 250).unref();
    return;
  }
  if (error.code === "EADDRINUSE") console.error(`MCPilot watchdog already owns port ${STATUS_PORT}.`);
  else console.error(`MCPilot watchdog API failed: ${error.message}`);
  process.exit(1);
});
api.listen(STATUS_PORT, "127.0.0.1", () => log(`MCPilot supervisor listening on 127.0.0.1:${STATUS_PORT}.`));
const cleanupOnSignal = () => {
  shuttingDown = true;
  if (serverChild) stopManagedChild(serverChild);
  if (tunnelChild) stopManagedChild(tunnelChild);
  saveSupervisorState();
  process.exit(0);
};
process.on("uncaughtException", error => { lastError = `Unhandled watchdog exception: ${error.message}`; log(lastError); process.exit(1); });
process.on("unhandledRejection", reason => { lastError = `Unhandled watchdog rejection: ${String(reason)}`; log(lastError); process.exit(1); });
process.on("SIGINT", cleanupOnSignal);
process.on("SIGTERM", cleanupOnSignal);

log("MCPilot process supervisor v" + WATCHDOG_BUILD + " initialized.");
adoptOrphansOnBoot();
supervise();
setInterval(supervise, SUPERVISE_MS);
let lastBeat = Date.now();
setInterval(() => {
  const now = Date.now();
  const gap = now - lastBeat;
  lastBeat = now;
  if (gap > 30000) { // timers were frozen: the PC slept (Modern Standby) or hibernated
    log("Resume detected after " + Math.round(gap / 1000) + "s; resetting counters and checking tunnel/network.");
    healthFailures = 0;
    e2eFailures = 0;
    tunnelNotReady = 0;
    tunnelUnreadySince = null;
    lastNetworkRestoreAt = Date.now();
    recentRestarts.tunnel = [];
    consecutiveProtoFails = 0;
    unreadyStreakRestarts = 0;
    (async () => {
      await new Promise(r => setTimeout(r, 1500));
      const netOk = await refreshNetworkState();
      if (!netOk) return;
      const okPublic = await probePublicHealth();
      const ready = await probeTunnelReady();
      if (!okPublic || !ready.ok || ready.connections === 0) killTunnelChild("system resumed from sleep");
      else log("Tunnel survived resume cleanly (" + ready.connections + " connections, public health ok).");
    })();
  }
}, 5000).unref();
