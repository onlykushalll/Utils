#!/usr/bin/env node
/**
 * MCPilot v4.0.0 — Windows MCP Server and Control Room
 * Pure Node.js + PowerShell + Windows Native Tar. Zero external npm dependencies.
 * Supports Stdio, Streamable HTTP (/mcp), Legacy SSE (/sse & /message), REST APIs (/health, /api/tools, /api/call),
 * High-Speed Binary Streaming (/api/download, /api/upload, /api/file-info), Tunnel Peer Transfers,
 * OAuth 2.1 Metadata, Admin Toggle Mode, and Persistent System Logging.
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn, exec, execFile } = require("child_process");
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const url = require("url");
const net = require("net");
const zlib = require("zlib");
const dns = require("dns");
const { Readable, Transform } = require("stream");
const { pipeline } = require("stream/promises");
const { createOAuth } = require("./mcpilot-oauth.cjs");
const rt = require("./mcpilot-runtime.cjs");

// ─── Logging System ─────────────────────────────────
const LOG_DIR = path.resolve(process.env.MCPILOT_LOG_DIR || path.join(__dirname, "logs"));
if (!fs.existsSync(LOG_DIR)) {
  try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch {}
}
const LOG_FILE = path.join(LOG_DIR, "mcpilot.log");
let queuedLogLines = [];
let queuedLogBytes = 0;
let droppedLogLines = 0;
let logFlushScheduled = false;
let logWritePending = false;
const MAX_QUEUED_LOG_BYTES = 4 * 1024 * 1024;

function flushLogQueue() {
  logFlushScheduled = false;
  if (logWritePending || (!queuedLogLines.length && !droppedLogLines)) return;
  const dropped = droppedLogLines;
  droppedLogLines = 0;
  const batch = (dropped ? `[${new Date().toISOString()}] [WARN] Dropped ${dropped} queued log lines because the log writer was saturated.\n` : "") + queuedLogLines.join("");
  queuedLogLines = [];
  queuedLogBytes = 0;
  logWritePending = true;
  (async () => {
    let currentSize = 0;
    try { currentSize = (await fs.promises.stat(LOG_FILE)).size; }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    if (currentSize + Buffer.byteLength(batch, "utf8") > APP_CONFIG.logMaxBytes) {
      const backupFile = path.join(LOG_DIR, "mcpilot.old.log");
      try { await fs.promises.unlink(backupFile); } catch (error) { if (error.code !== "ENOENT") throw error; }
      try { await fs.promises.rename(LOG_FILE, backupFile); } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    await fs.promises.appendFile(LOG_FILE, batch, { encoding: "utf8" });
  })().catch(() => {}).finally(() => {
    logWritePending = false;
    if ((queuedLogLines.length || droppedLogLines) && !logFlushScheduled) {
      logFlushScheduled = true;
      setImmediate(flushLogQueue);
    }
  });
}

function queueLogLine(line) {
  const lineBytes = Buffer.byteLength(line, "utf8");
  if (queuedLogBytes + lineBytes > MAX_QUEUED_LOG_BYTES) {
    droppedLogLines++;
    if (!logFlushScheduled && !logWritePending) {
      logFlushScheduled = true;
      setImmediate(flushLogQueue);
    }
    return;
  }
  queuedLogLines.push(line);
  queuedLogBytes += lineBytes;
  if (!logFlushScheduled && !logWritePending) {
    logFlushScheduled = true;
    setImmediate(flushLogQueue);
  }
}

function logMessage(level, message, details = null) {
  const timestamp = new Date().toISOString();
  let logLine = `[${timestamp}] [${level}] ${message}`;
  if (details !== null && details !== undefined) {
    if (typeof details === "object") {
      try { logLine += " " + JSON.stringify(details); } catch { logLine += " " + String(details); }
    } else {
      logLine += " " + String(details);
    }
  }
  logLine += "\n";
  console.error(logLine.trim());
  queueLogLine(logLine);
}

// ─── Global Crash Protection (Prevents Server Termination) ─────
// 4.1: log and keep serving; exit only on a crash loop (5 errors in 60s) so the watchdog restarts a clean process.
let __crashTimes = [];
function __onProcessError(kind, error) {
  logMessage(kind, error && error.message ? error.message : String(error), { stack: error && error.stack });
  const now = Date.now();
  __crashTimes = __crashTimes.filter(t => now - t < 60000);
  __crashTimes.push(now);
  if (__crashTimes.length >= 5) { logMessage("FATAL_CRASH_LOOP", "5 uncaught errors within 60s; exiting for a clean restart"); process.exit(1); }
}
process.on("uncaughtException", (err) => __onProcessError("UNCAUGHT_EXCEPTION", err));
process.on("unhandledRejection", (reason) => __onProcessError("UNHANDLED_REJECTION", reason));

// ─── Configuration & Auth ──────────────────────────
const VERSION = "4.0.0";
let ACTIVE_HTTP_PORT = Number(process.env.MCPILOT_PORT) || 7878;
const TOKEN_FILE = path.join(__dirname, ".mcpilot-token");
const ADMIN_HASH_FILE = process.env.MCPILOT_ADMIN_HASH_FILE || path.join(__dirname, ".mcpilot-admin-hash");
const APP_CONFIG_FILE = path.join(__dirname, ".mcpilot-config.json");
const PEER_PROFILE_FILE = process.env.MCPILOT_PEER_FILE || path.join(os.homedir(), ".mcpilot", "peer.json");
const PEER_HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 24, maxFreeSockets: 8, timeout: 60000 });
const PEER_HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 24, maxFreeSockets: 8, timeout: 60000 });
const PUBLIC_WEB_AGENTS = new Map();
const DEFAULT_APP_CONFIG = Object.freeze({
  allowedOrigins: [],
  maxUploadBytes: 20 * 1024 * 1024 * 1024,
  logMaxBytes: 5 * 1024 * 1024,
  requestLogging: true
});

function normalizeAllowedOrigins(value) {
  if (!Array.isArray(value) || value.length > 20) throw new Error("Allowed origins must be a list of at most 20 origins.");
  const origins = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length > 512) throw new Error("An allowed origin is invalid.");
    let parsed;
    try { parsed = new URL(item); } catch { throw new Error("An allowed origin must be a complete HTTP or HTTPS origin."); }
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash || !["", "/"].includes(parsed.pathname)) {
      throw new Error("Allowed origins must contain only a protocol and host. Wildcards are not allowed.");
    }
    origins.push(parsed.origin);
  }
  return Array.from(new Set(origins));
}

function normalizeAppConfig(value) {
  const input = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const maxUploadBytes = Number(input.maxUploadBytes ?? DEFAULT_APP_CONFIG.maxUploadBytes);
  const logMaxBytes = Number(input.logMaxBytes ?? DEFAULT_APP_CONFIG.logMaxBytes);
  if (!Number.isSafeInteger(maxUploadBytes) || maxUploadBytes < 1024 * 1024 || maxUploadBytes > 20 * 1024 * 1024 * 1024) throw new Error("Maximum upload size must be between 1 MiB and 20 GiB.");
  if (!Number.isSafeInteger(logMaxBytes) || logMaxBytes < 1024 * 1024 || logMaxBytes > 50 * 1024 * 1024) throw new Error("Log rotation size must be between 1 MiB and 50 MiB.");
  return {
    allowedOrigins: normalizeAllowedOrigins(input.allowedOrigins || []),
    maxUploadBytes,
    logMaxBytes,
    requestLogging: input.requestLogging !== false
  };
}

function loadAppConfig() {
  try { return normalizeAppConfig(JSON.parse(fs.readFileSync(APP_CONFIG_FILE, "utf8"))); }
  catch (error) {
    if (fs.existsSync(APP_CONFIG_FILE)) console.error("MCPilot configuration is invalid; defaults are active:", error.message);
    return Object.assign({}, DEFAULT_APP_CONFIG);
  }
}

let APP_CONFIG = loadAppConfig();
const ENV_ALLOWED_ORIGINS = (process.env.MCPILOT_ALLOWED_ORIGINS || "").split(",").map(value => value.trim()).filter(Boolean);
let ALLOWED_ORIGINS = new Set([...APP_CONFIG.allowedOrigins, ...ENV_ALLOWED_ORIGINS]);

function loadAuthToken() {
  if (process.env.MCPILOT_TOKEN && process.env.MCPILOT_TOKEN.trim()) return process.env.MCPILOT_TOKEN.trim();
  try {
    if (fs.existsSync(TOKEN_FILE)) {
      const t = fs.readFileSync(TOKEN_FILE, "utf-8").trim();
      if (t) return t;
    }
  } catch {}
  throw new Error("MCPilot key is not configured. Run the local setup script to create a protected key file.");
}
const AUTH_TOKEN = loadAuthToken();
const browserSessions = new Map();
const SESSION_COOKIE = "mcpilot_session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const TRUSTED_PROXIES = new Set((process.env.MCPILOT_TRUSTED_PROXIES || "").split(",").map(v => v.trim()).filter(Boolean));

// Constant-time string comparison (hash both sides so lengths never leak).
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

const oauth = createOAuth(AUTH_TOKEN, {
  clientsFile: path.join(__dirname, ".mcpilot-oauth-clients.json"),
  authorizePage: path.join(__dirname, "dashboard", "authorize.html"),
  safeEqual
});

function loadConfiguredPublicHosts() {
  const hosts = new Set();
  const envHosts = (process.env.MCPILOT_PUBLIC_HOSTS || "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
  for (const h of envHosts) hosts.add(h);
  for (const origin of ALLOWED_ORIGINS) {
    try { hosts.add(new URL(origin).hostname.toLowerCase()); } catch {}
  }
  const cfCandidates = [
    path.join(__dirname, "config.yml"),
    path.join(os.homedir(), ".cloudflared", "config.yml")
  ];
  for (const cf of cfCandidates) {
    try {
      if (!fs.existsSync(cf)) continue;
      const lines = fs.readFileSync(cf, "utf8").split(/\r?\n/);
      for (const l of lines) {
        const m = l.match(/^\s*-?\s*hostname:\s*([^\s#]+)/i);
        if (m && m[1]) hosts.add(m[1].trim().toLowerCase());
      }
    } catch {}
  }
  return hosts;
}
let PUBLIC_ALLOWED_HOSTS = loadConfiguredPublicHosts();

function loadAdminPasswordConfig() {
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

function hasAdminPasswordConfigured() {
  return !!loadAdminPasswordConfig();
}

function verifyAdminPassword(candidate) {
  const cfg = loadAdminPasswordConfig();
  if (!cfg) return true;
  if (typeof candidate !== "string" || !candidate || candidate.length > 512) return false;
  try {
    const expected = Buffer.from(cfg.hash, "hex");
    const actual = crypto.scryptSync(candidate, Buffer.from(cfg.salt, "hex"), expected.length);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function redactSecrets(text) {
  let out = String(text || "");
  if (AUTH_TOKEN) out = out.split(AUTH_TOKEN).join("[REDACTED]");
  out = out.replace(/mcpo\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "mcpo.[REDACTED]");
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]");
  out = out.replace(/([?&](?:token|key|password|admin_password|secret|client_secret)=)[^&\s"'`]+/gi, "$1[REDACTED]");
  return out;
}

// ─── Security & IP Lockout Tracker ─────────────────
const failedAttempts = new Map(); // ip -> { count: number, lockUntil: number, strikes: number }
const authThrottle = new Map(); // `${ip}:${bucket}` -> number[]
const adminPassLockout = { globalCount: 0, globalLockUntil: 0, globalStrikes: 0, byIp: new Map() };

function isLoopback(ip) {
  const value = String(ip || "").toLowerCase().replace(/^::ffff:/, "");
  return value === "127.0.0.1" || value === "::1" || value === "localhost";
}

function getHostName(hostHeader) {
  try {
    const parsed = new URL("http://" + String(hostHeader || ""));
    if (parsed.username || parsed.password) return "";
    return parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch { return ""; }
}

function isPrivateNetworkIp(ip) {
  let value = String(ip || "").toLowerCase().split("%")[0].replace(/^::ffff:/, "");
  if (net.isIPv4(value)) {
    const parts = value.split(".").map(Number);
    return parts[0] === 10 || parts[0] === 192 && parts[1] === 168 ||
      parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31 || parts[0] === 169 && parts[1] === 254;
  }
  if (!net.isIPv6(value)) return false;
  const firstGroup = parseInt(value.split(":")[0] || "0", 16);
  return (firstGroup & 0xfe00) === 0xfc00 || (firstGroup & 0xffc0) === 0xfe80;
}

function isLoopbackHost(hostHeader) {
  const hostname = getHostName(hostHeader);
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
}

function isPrivateNetworkHost(hostHeader) {
  return isPrivateNetworkIp(getHostName(hostHeader));
}

function isAllowedHostHeader(req) {
  const raw = String(req.headers.host || "").trim();
  if (!raw || /[\r\n\/\\@]/.test(raw)) return false;
  const hostname = getHostName(raw);
  if (!hostname) return false;
  if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1") return true;
  if (PUBLIC_ALLOWED_HOSTS.has(hostname)) return true;
  if ((process.env.MCPILOT_BIND || "127.0.0.1") !== "127.0.0.1" && isPrivateNetworkIp(hostname)) return true;
  return false;
}

function canAutoSignInLocalDashboard(req) {
  if (process.env.MCPILOT_REQUIRE_KEY_LOCALLY === "1") return false;
  if (req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || req.headers["cf-ray"]) return false;
  const fetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
  if (fetchSite && fetchSite !== "same-origin") return false;
  const remoteAddress = req.socket?.remoteAddress || "";
  const localMachineRequest = isLoopback(remoteAddress) && isLoopbackHost(req.headers.host);
  if (!localMachineRequest) return false;
  if (String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase() !== "application/json") return false;
  const origin = String(req.headers.origin || "");
  if (!origin) return false;
  try {
    const parsedOrigin = new URL(origin);
    const localOrigin = new URL(requestOrigin(req));
    return isLoopbackHost(parsedOrigin.host) && parsedOrigin.origin === localOrigin.origin;
  } catch { return false; }
}

function isTrustedProxy(req) {
  const remote = req.socket?.remoteAddress || "";
  return isLoopback(remote) || TRUSTED_PROXIES.has(remote);
}

function getClientIp(req) {
  const remote = req.socket?.remoteAddress || "127.0.0.1";
  if (!isTrustedProxy(req)) return remote;
  const cfIp = req.headers["cf-connecting-ip"];
  if (typeof cfIp === "string" && net.isIP(cfIp.trim())) return cfIp.trim();
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string") {
    const first = forwarded.split(",")[0].trim();
    if (net.isIP(first)) return first;
  }
  return remote;
}

function isIpLocked(ip) {
  const key = String(ip || "127.0.0.1").replace(/^::ffff:/, "");
  const record = failedAttempts.get(key);
  if (record && record.lockUntil && Date.now() < record.lockUntil) return true;
  return false;
}

const __lockLogged = new Map();
function logLockoutOnce(ip) {
  const now = Date.now();
  if (now - (__lockLogged.get(ip) || 0) < 300000) return;
  __lockLogged.set(ip, now);
  logMessage("LOCKOUT", "Blocking requests from locked IP " + ip + " (repeats suppressed for 5 min)");
}

function registerAuthFailure(ip) {
  const key = String(ip || "127.0.0.1").replace(/^::ffff:/, "");
  let record = failedAttempts.get(key) || { count: 0, lockUntil: 0, strikes: 0 };
  record.count += 1;
  if (record.count >= 5) {
    record.strikes += 1;
    const lockMinutes = Math.min(60, 15 * record.strikes);
    record.lockUntil = Date.now() + lockMinutes * 60 * 1000;
    record.count = 0;
    logMessage("AUTH_LOCKOUT", `IP ${key} locked for ${lockMinutes}m after repeated auth failures`);
  }
  failedAttempts.set(key, record);
  return record.count;
}

function registerAuthSuccess(ip) {
  const key = String(ip || "127.0.0.1").replace(/^::ffff:/, "");
  failedAttempts.delete(key);
}

function checkAuthThrottle(ip, bucket, limit, windowMs = 60000) {
  const now = Date.now();
  const k = `${String(ip || "127.0.0.1").replace(/^::ffff:/, "")}:${bucket}`;
  let list = authThrottle.get(k) || [];
  list = list.filter(ts => now - ts < windowMs);
  if (list.length >= limit) {
    authThrottle.set(k, list);
    const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - list[0])) / 1000));
    return { allowed: false, retryAfterSec };
  }
  list.push(now);
  authThrottle.set(k, list);
  return { allowed: true, retryAfterSec: 0 };
}

function checkAdminPassLockout(ip) {
  const now = Date.now();
  const key = String(ip || "127.0.0.1").replace(/^::ffff:/, "");
  if (adminPassLockout.globalLockUntil > now) {
    return { locked: true, retryAfterSec: Math.ceil((adminPassLockout.globalLockUntil - now) / 1000) };
  }
  const rec = adminPassLockout.byIp.get(key);
  if (rec && rec.lockUntil > now) {
    return { locked: true, retryAfterSec: Math.ceil((rec.lockUntil - now) / 1000) };
  }
  return { locked: false, retryAfterSec: 0 };
}

function registerAdminPassFailure(ip) {
  const now = Date.now();
  const key = String(ip || "127.0.0.1").replace(/^::ffff:/, "");
  adminPassLockout.globalCount += 1;
  if (adminPassLockout.globalCount >= 5) {
    adminPassLockout.globalStrikes += 1;
    const mins = Math.min(60, 15 * adminPassLockout.globalStrikes);
    adminPassLockout.globalLockUntil = now + mins * 60 * 1000;
    adminPassLockout.globalCount = 0;
    logMessage("ADMIN_PASS_GLOBAL_LOCK", `Admin password locked globally for ${mins}m after repeated invalid attempts`);
  }
  const rec = adminPassLockout.byIp.get(key) || { count: 0, lockUntil: 0, strikes: 0 };
  rec.count += 1;
  if (rec.count >= 5) {
    rec.strikes += 1;
    const mins = Math.min(60, 15 * rec.strikes);
    rec.lockUntil = now + mins * 60 * 1000;
    rec.count = 0;
  }
  adminPassLockout.byIp.set(key, rec);
}

function registerAdminPassSuccess(ip) {
  const key = String(ip || "127.0.0.1").replace(/^::ffff:/, "");
  adminPassLockout.globalCount = 0;
  adminPassLockout.globalLockUntil = 0;
  adminPassLockout.globalStrikes = 0;
  adminPassLockout.byIp.delete(key);
}

const securityCleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [ip, record] of failedAttempts) {
    if (now > (record.lockUntil || 0) + 60000 && record.count === 0) failedAttempts.delete(ip);
  }
  for (const [k, list] of authThrottle) {
    const fresh = list.filter(ts => now - ts < 120000);
    if (fresh.length) authThrottle.set(k, fresh);
    else authThrottle.delete(k);
  }
  for (const [sid, exp] of browserSessions) {
    if (exp <= now) browserSessions.delete(sid);
  }
}, 5 * 60 * 1000);
securityCleanupTimer.unref();

function getCookie(req, name) {
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) {
      try { return decodeURIComponent(part.slice(index + 1).trim()); } catch { return ""; }
    }
  }
  return "";
}

function isBrowserSession(req) {
  const id = getCookie(req, SESSION_COOKIE);
  if (!id) return false;
  const expiresAt = browserSessions.get(id);
  if (!expiresAt) return false;
  if (expiresAt <= Date.now()) {
    browserSessions.delete(id);
    return false;
  }
  return true;
}

function createBrowserSession(res, req) {
  const id = crypto.randomBytes(32).toString("base64url");
  browserSessions.set(id, Date.now() + SESSION_TTL_MS);
  const secure = req.socket?.encrypted || (isTrustedProxy(req) && String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase() === "https");
  const flags = ["Path=/", "HttpOnly", "SameSite=Strict", "Max-Age=" + Math.floor(SESSION_TTL_MS / 1000)];
  if (secure) flags.push("Secure");
  res.setHeader("Set-Cookie", SESSION_COOKIE + "=" + encodeURIComponent(id) + "; " + flags.join("; "));
}

function clearBrowserSession(req, res) {
  const id = getCookie(req, SESSION_COOKIE);
  if (id) browserSessions.delete(id);
  res.setHeader("Set-Cookie", SESSION_COOKIE + "=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0");
}

function authContext(req) {
  if (req.__authCtx !== undefined) return req.__authCtx;
  const ctx = authContextRaw(req);
  req.__authCtx = rt.applyStaticKeyPolicy(ctx, getClientIp(req), { isLoopback, log: logMessage });
  return req.__authCtx;
}

function authContextRaw(req) {
  if (isBrowserSession(req)) return { type: "session", scopes: ["read", "write", "admin"] };
  const authorization = String(req.headers["authorization"] || "").trim();
  if (authorization.startsWith("Bearer ")) {
    const token = authorization.slice(7).trim();
    if (safeEqual(token, AUTH_TOKEN)) return { type: "static", scopes: ["read", "write", "admin"] };
    const claims = oauth.read(token, "access");
    if (claims) return { type: "oauth", scopes: String(claims.scope || "").split(/\s+/).filter(Boolean), clientId: claims.client_id };
  }
  if (safeEqual(authorization, AUTH_TOKEN)) return { type: "static", scopes: ["read", "write", "admin"] };
  try {
    if (authorization.startsWith("Basic ")) {
      const parts = Buffer.from(authorization.slice(6), "base64").toString("utf8").split(":");
      if (parts.some(part => safeEqual(part, AUTH_TOKEN))) return { type: "static", scopes: ["read", "write", "admin"] };
    }
  } catch {}
  const customToken = req.headers["x-api-key"] || req.headers["x-token"] || req.headers["x-mcpilot-token"];
  if (customToken && safeEqual(String(customToken), AUTH_TOKEN)) return { type: "static", scopes: ["read", "write", "admin"] };
  return null;
}

function checkAuth(req) {
  return !!authContext(req);
}

function getAccessClaims(req) {
  const authorization = String(req.headers["authorization"] || "").trim();
  if (!authorization.startsWith("Bearer ")) return null;
  return oauth.read(authorization.slice(7).trim(), "access");
}

function hasScope(req, requiredScope) {
  const context = authContext(req);
  if (!context) return false;
  if (context.scopes.includes("admin")) return true;
  return context.scopes.includes(requiredScope);
}

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const TOOL_ALIASES = Object.assign(Object.create(null), {
  terminal_powershell_run: "powershell_run",
  terminal_powershell: "powershell_run",
  run_powershell: "powershell_run",
  terminal_cmd: "cmd_run",
  run_cmd: "cmd_run",
  cmd: "cmd_run",
  terminal_execute_command: "execute_command",
  run_shell: "execute_command",
  run_command: "execute_command",
  bash: "execute_command",
  shell_execute: "launch_process",
  terminal_shell_execute: "launch_process",
  desktop_launch_process: "launch_process",
  run_detached: "launch_process",
  capture_web_screenshot: "web_screenshot",
  web_capture_web_screenshot: "web_screenshot",
  desktop_screenshot: "screenshot",
  utils_screenshot: "screenshot",
  terminal_app_control: "app_control",
  terminal_window_management: "window_management",
  terminal_keyboard: "keyboard",
  terminal_mouse: "mouse",
  terminal_ui_tree: "ui_tree",
  terminal_ui_find: "ui_find",
  terminal_ui_click: "ui_click",
  terminal_ui_read: "ui_read",
  utils_clipboard_control: "clipboard_control",
  utils_notification: "notification",
  utils_open_url: "open_url",
  utils_open_file: "open_file",
  system_taskbar_control: "taskbar_control",
  system_desktop_icons: "desktop_icons",
  exists: "file_exists",
  batch_call: "batch_execute",
  terminal_batch_execute: "batch_execute",
  utils_batch_execute: "batch_execute",
  discover_tools: "search_tools",
  utils_search_tools: "search_tools",
  tunnel_status: "tunnel_diagnostics",
  admin_tunnel_diagnostics: "tunnel_diagnostics",
  get_active_window: "active_window",
  desktop_active_window: "active_window",
  listening_ports: "port_owners",
  netstat_ports: "port_owners",
  system_port_owners: "port_owners",
  ai_context: "environment_snapshot",
  toolchain_info: "environment_snapshot",
  utils_environment_snapshot: "environment_snapshot",
  scrape_crawl4ai: "scrape",
  scrape_firecrawl: "scrape",
  scrape_playwright: "scrape",
  scrape_stealth_browser: "scrape",
  scrape_scrapy_bulk: "scrape",
  scrape_hybrid_orchestrator: "scrape"
});

function resolveToolName(name) {
  const clean = String(name || "").toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/^_+|_+$/g, "");
  if (hasOwn(TOOL_ALIASES, clean)) return TOOL_ALIASES[clean];
  const unnamespaced = clean.replace(/^(admin|web|file|terminal|desktop|system|utils)_/, "");
  return hasOwn(TOOL_ALIASES, unnamespaced) ? TOOL_ALIASES[unnamespaced] : unnamespaced;
}

function findToolDefinition(name) {
  const raw = String(name || "").toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/^_+|_+$/g, "");
  const resolved = resolveToolName(raw);
  return toolDefs.find(tool => tool.name === resolved || tool.name === raw || (tool.mcpName && tool.mcpName === raw)) || null;
}

function requiredScopeForTool(name) {
  const tool = findToolDefinition(name);
  if (!tool) return "admin";
  if (tool.name === "batch_execute") return "read";
  if (tool.desc.includes("[🔐 ADMIN]") || PRIVILEGED_TOOLS.has(tool.name) || tool.name === "toggle_admin_mode") return "admin";
  return tool.ro ? "read" : "write";
}

function requiredScopeForBatch(args) {
  const calls = args && (args.calls || args.steps || args.operations);
  if (!Array.isArray(calls)) return "read";
  const rank = { read: 0, write: 1, admin: 2 };
  let strongest = "read";
  const maxBatch = Number(rt.getPolicy().maxBatchCalls) || 200;
  for (const call of calls.slice(0, maxBatch)) {
    const scope = requiredScopeForTool(call && call.tool);
    if (rank[scope] > rank[strongest]) strongest = scope;
  }
  return strongest;
}

const PRIVILEGED_TOOLS = new Set(["execute_command", "powershell_run", "cmd_run", "start_process", "interact_with_process", "kill_process", "kill_port", "force_terminate", "launch_process", "shell_execute", "registry_set", "registry_delete", "service_start", "service_stop", "env_set", "scheduled_task_create", "app_control", "http_request", "web_screenshot", "capture_web_screenshot"]);

function describeToolCategory(tool) {
  const description = String(tool.desc || "");
  if (description.includes("[🔐 ADMIN]")) return "Admin";
  if (description.includes("[🌐 WEB SCRAPING]")) return "Web";
  if (description.includes("[📁 FILE SYSTEM]")) return "Files";
  if (description.includes("[⚡ TERMINAL]")) return "Terminal";
  if (description.includes("[🖥️ DESKTOP]")) return "Desktop";
  if (description.includes("[🖥️ SYSTEM]")) return "System";
  if (description.includes("[📦 UTILS]")) return "Utilities";
  return "Other";
}

function describeToolRisk(tool) {
  if (tool.ro) return { riskLevel: "read-only", effects: [] };
  const category = describeToolCategory(tool);
  if (PRIVILEGED_TOOLS.has(tool.name) || category === "Admin" || category === "Terminal" || /delete|remove|format|shutdown|restart|registry|execute|powershell|cmd|launch|command/i.test(tool.name)) {
    return { riskLevel: "high-impact", effects: ["Can execute privileged or destructive system changes."] };
  }
  return { riskLevel: "standard", effects: ["Can change files, settings, network state, or external services."] };
}

// ─── Admin Privileges & Mode State (Isolated per Session / AI Client) ─────────
const adminEnabledSessions = new Set();
let isProcAdminCached = null;

function getAdminSessionKey() {
  return String(rt.getContext().adminSessionKey || "global");
}
function isAdminEnabled(explicitKey) {
  return adminEnabledSessions.has(explicitKey || getAdminSessionKey());
}
function setAdminEnabled(enable, explicitKey) {
  const k = explicitKey || getAdminSessionKey();
  if (enable) adminEnabledSessions.add(k);
  else adminEnabledSessions.delete(k);
}
function resolveAdminSessionKey(req, suppliedSessionId = "") {
  const sid = String(suppliedSessionId || req.headers["mcp-session-id"] || "").trim();
  if (sid && /^[A-Za-z0-9._~-]{1,128}$/.test(sid)) return "mcp:" + sid;
  const auth = authContext(req);
  if (auth && auth.type === "oauth" && auth.clientId) return "oauth:" + auth.clientId;
  const cookieSid = getCookie(req, SESSION_COOKIE);
  if (cookieSid && isBrowserSession(req)) return "browser:" + crypto.createHash("sha256").update(cookieSid).digest("hex").slice(0, 16);
  const clientHdr = String(req.headers["x-ai-client"] || req.headers["x-client-id"] || "").trim();
  if (clientHdr && /^[A-Za-z0-9._:-]{1,64}$/.test(clientHdr)) return "client:" + clientHdr;
  return "static:" + crypto.createHash("sha256").update(AUTH_TOKEN).digest("hex").slice(0, 12);
}

async function checkIsAdminProcess() {
  if (process.platform !== "win32") return typeof process.geteuid === "function" && process.geteuid() === 0;
  if (isProcAdminCached !== null) return isProcAdminCached;
  if (rt.hasNativeHelper()) {
    try {
      const info = await rt.runNative("elevation_status", {}, 3000);
      if (info && typeof info.elevated === "boolean") {
        isProcAdminCached = info.elevated;
        return isProcAdminCached;
      }
    } catch {}
  }
  try {
    const res = await ps(`([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)`, 5000, false, true);
    isProcAdminCached = res.toLowerCase().includes("true");
    return isProcAdminCached;
  } catch {
    return false;
  }
}

// ─── Process Manager ─────────────────────────────
const processes = new Map();
const MAX_MANAGED_OUTPUT_BYTES = 256 * 1024;
function appendManagedOutput(managed, value) {
  let chunk = String(value || "");
  if (!chunk) return;
  const buffer = Buffer.from(managed.output + chunk, "utf8");
  if (buffer.length > MAX_MANAGED_OUTPUT_BYTES) {
    const excess = buffer.length - MAX_MANAGED_OUTPUT_BYTES;
    managed.output = buffer.subarray(excess).toString("utf8");
    managed.outputBytes = Buffer.byteLength(managed.output, "utf8");
    managed.outputTruncated = true;
  } else {
    managed.output += chunk;
    managed.outputBytes = buffer.length;
  }
}

function formatManagedOutput(managed, content = managed.output) {
  return (managed.outputTruncated ? "[Earlier output omitted; showing the latest 256 KiB.]\n" : "") + content;
}

function startManagedProcess(command, cwd, forceElevated = false) {
  const shell = process.platform === "win32" ? "powershell.exe" : "/bin/bash";
  const isElevated = forceElevated || isAdminEnabled();
  let finalCmd = command;
  if (isElevated && process.platform === "win32" && !isProcAdminCached) {
    finalCmd = `Start-Process powershell -Verb RunAs -WindowStyle Hidden -ArgumentList '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -Command "${command.replace(/"/g, '`"')}"'`;
  }
  const child = spawn(finalCmd, { shell, cwd, windowsHide: true });
  const pid = child.pid || Date.now();
  const m = { pid, process: child, command, output: "", outputBytes: 0, outputTruncated: false, startedAt: Date.now(), elevated: isElevated };
  child.stdout?.on("data", d => { appendManagedOutput(m, d.toString()); });
  child.stderr?.on("data", d => { appendManagedOutput(m, "[stderr] " + d.toString()); });
  child.on("exit", () => { processes.delete(pid); }); // [AR3 FIX] Auto-cleanup on exit
  processes.set(pid, m);
  return m;
}

const ok = t => ({ content: [{ type: "text", text: t }], isError: false });
const err = t => ({ content: [{ type: "text", text: t }], isError: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));

// [C3 FIX] PowerShell single-quote escape helper — defense-in-depth against PS injection
function escapePsString(s) {
  if (s === undefined || s === null) return '';
  return String(s).replace(/'/g, "''");
}

function execAsync(cmd, opts = {}) {
  return new Promise((resolve, reject) => {
    exec(cmd, { windowsHide: true, maxBuffer: 104857600, ...opts }, (e, stdout, stderr) => {
      const result = { stdout: stdout || "", stderr: stderr || "" };
      if (e) {
        const message = [result.stderr.trim(), result.stdout.trim(), e.message].filter(Boolean).join("\n");
        reject(Object.assign(new Error(message), { code: e.code, signal: e.signal, stdout: result.stdout, stderr: result.stderr }));
        return;
      }
      resolve(result);
    });
  });
}

function execFileAsync(file, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, maxBuffer: 50 * 1024 * 1024, ...opts }, (error, stdout, stderr) => {
      if (error) {
        const message = [stderr && stderr.trim(), stdout && stdout.trim(), error.message].filter(Boolean).join("\n");
        reject(Object.assign(new Error(message), { code: error.code, signal: error.signal }));
      } else resolve({ stdout: stdout || "", stderr: stderr || "" });
    });
  });
}

// ─── PowerShell helper (warm worker pool + UAC / temp .ps1 fallback) ─────────
async function ps(command, timeoutMs = 120000, forceElevated = false, preventElevated = false) {
  const effectiveTimeout = (typeof timeoutMs === "number" && timeoutMs > 0) ? Math.min(timeoutMs, 600000) : 120000;
  const isElevated = preventElevated ? false : (forceElevated || isAdminEnabled());
  const isProcAdmin = preventElevated ? false : await checkIsAdminProcess();

  const needsFileIsolation = (isElevated && !isProcAdmin) || /^\s*(?:#requires|using\s)/im.test(command) || /(?:^|[;\r\n|&]\s*)exit(?:\s|$)/i.test(command);
  if (process.platform === "win32" && !needsFileIsolation) {
    const r = await rt.runPsPooled(command, effectiveTimeout);
    if (r.error) {
      const details = [r.stderr && r.stderr.trim(), r.stdout && r.stdout.trim(), r.error.message].filter(Boolean).join("\n");
      throw Object.assign(new Error(details || "PowerShell command failed."), { code: r.error.code });
    }
    return r.stdout + (r.stderr ? `\n[stderr]\n${r.stderr}` : "");
  }

  const tmpFile = path.join(os.tmpdir(), `mcpilot-${Date.now()}-${Math.random().toString(36).slice(2)}.ps1`);
  const outFile = tmpFile + ".out";
  try {
    fs.writeFileSync(tmpFile, rt.PS_BOM + command, { encoding: "utf-8" });
    const r = await new Promise(resolve => {
      const options = { maxBuffer: 104857600, windowsHide: true, timeout: effectiveTimeout + 5000 };
      if (isElevated && !isProcAdmin) {
        const escTmp = tmpFile.replace(/'/g, "''");
        const escOut = outFile.replace(/'/g, "''");
        const runAsCmd = `Start-Process powershell -Verb RunAs -WindowStyle Hidden -Wait -ArgumentList '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -Command "& { & ''${escTmp}'' *>&1 | Out-File -FilePath ''${escOut}'' -Encoding utf8 }"'`;
        execFile("powershell.exe",
          ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-Command", runAsCmd],
          options,
          (e, stdout, stderr) => {
            let out = "";
            if (fs.existsSync(outFile)) {
              try { out = fs.readFileSync(outFile, "utf-8"); } catch {}
            }
            if (e && (e.killed || e.code === "ETIMEDOUT")) {
              resolve({ stdout: `[Execution timed out after ${effectiveTimeout / 1000}s]`, stderr: "", error: e });
              return;
            }
            if (e) {
              const reason = [stderr && stderr.trim(), e.message].filter(Boolean).join(" — ");
              resolve({
                stdout: "",
                stderr: "",
                error: new Error(`Administrator elevation (UAC) failed or was denied: ${reason}. Run Configure-Elevation.ps1 once as Administrator so MCPilot_Watchdog starts elevated without UAC prompts.`)
              });
              return;
            }
            resolve({ stdout: out || stdout || "", stderr: stderr || "", error: null });
          }
        );
      } else {
        rt.runPsFile(tmpFile, options, effectiveTimeout).then(resolve);
      }
    });
    if (r.error) {
      const details = [r.stderr && r.stderr.trim(), r.stdout && r.stdout.trim(), r.error.message].filter(Boolean).join("\n");
      throw Object.assign(new Error(details || "PowerShell command failed."), { code: r.error.code, signal: r.error.signal });
    }
    return r.stdout + (r.stderr ? `\n[stderr]\n${r.stderr}` : "");
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
    try { fs.unlinkSync(outFile); } catch {}
  }
}

// ─── HTML to Markdown Converter for Web Scraping ─────
function htmlToMarkdown(html) {
  if (!html) return "";
  let text = html;
  text = text.replace(/<script[\s\S]*?<\/script>/gi, "");
  text = text.replace(/<style[\s\S]*?<\/style>/gi, "");
  text = text.replace(/<noscript[\s\S]*?<\/noscript>/gi, "");
  text = text.replace(/<svg[\s\S]*?<\/svg>/gi, "");
  text = text.replace(/<!--[\s\S]*?-->/g, "");

  text = text.replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, "\n# $1\n");
  text = text.replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, "\n## $1\n");
  text = text.replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, "\n### $1\n");
  text = text.replace(/<h4[^>]*>([\s\S]*?)<\/h4>/gi, "\n#### $1\n");

  text = text.replace(/<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, "[$2]($1)");
  text = text.replace(/<img[^>]*src=["']([^"']+)["'][^>]*alt=["']([^"']*)["'][^>]*>/gi, "![$2]($1)");
  text = text.replace(/<img[^>]*src=["']([^"']+)["'][^>]*>/gi, "![]($1)");

  text = text.replace(/<(strong|b)[^>]*>([\s\S]*?)<\/(strong|b)>/gi, "**$2**");
  text = text.replace(/<(em|i)[^>]*>([\s\S]*?)<\/(em|i)>/gi, "*$2*");
  text = text.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, "`$1`");
  text = text.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, "\n```\n$1\n```\n");

  text = text.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, "\n- $1");
  text = text.replace(/<p[^>]*>([\s\S]*?)<\/p>/gi, "\n$1\n");
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<hr\s*\/?>/gi, "\n---\n");

  text = text.replace(/<[^>]+>/g, "");
  text = text.replace(/&nbsp;/g, " ")
             .replace(/&amp;/g, "&")
             .replace(/&lt;/g, "<")
             .replace(/&gt;/g, ">")
             .replace(/&quot;/g, '"')
             .replace(/&#39;/g, "'");

  return text.replace(/\n\s+\n/g, "\n\n").replace(/\n{3,}/g, "\n\n").trim();
}

function safeParseJson(str, fallback = {}) {
  try {
    if (!str) return fallback;
    const text = String(str).trim();
    try { return JSON.parse(text); } catch {}
    const start = Math.min(...[text.indexOf("{"), text.indexOf("[")].filter(index => index >= 0));
    if (!Number.isFinite(start)) return fallback;
    const opener = text[start];
    const closer = opener === "{" ? "}" : "]";
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === opener) depth++;
      else if (ch === closer && --depth === 0) return JSON.parse(text.slice(start, i + 1));
    }
    return fallback;
  } catch (e) {
    return fallback;
  }
}

function normalizePeerBaseUrl(value) {
  let parsed;
  try { parsed = new URL(String(value || "").trim()); }
  catch { throw new Error("Enter a valid PC2 URL."); }
  const localHost = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(parsed.hostname.toLowerCase());
  const privateHost = isPrivateNetworkIp(parsed.hostname) || parsed.hostname.toLowerCase().endsWith(".local");
  if (parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && (localHost || privateHost)))) {
    throw new Error("Use HTTPS for public PC2 URLs. HTTP is allowed only for a loopback or private LAN address; do not put credentials in the URL.");
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

function readPeerProfile() {
  try {
    const data = JSON.parse(fs.readFileSync(PEER_PROFILE_FILE, "utf8"));
    if (!data || typeof data.url !== "string" || typeof data.token !== "string" || !data.token) return null;
    return { url: normalizePeerBaseUrl(data.url), token: data.token, label: typeof data.label === "string" ? data.label.slice(0, 64) : "PC2" };
  } catch { return null; }
}

async function protectPeerProfileDirectory(directory) {
  if (process.platform === "win32") {
    const account = `${process.env.USERDOMAIN || os.hostname()}\\${process.env.USERNAME || os.userInfo().username}`;
    await new Promise((resolve, reject) => {
      execFile("icacls.exe", [directory, "/inheritance:r", "/grant:r", `${account}:(OI)(CI)F`], { windowsHide: true, timeout: 10000 }, (error, stdout, stderr) => {
        if (error) reject(new Error("Could not restrict PC2 credential file permissions: " + (stderr || error.message).trim()));
        else resolve(stdout);
      });
    });
    return;
  }
  await fs.promises.chmod(directory, 0o700);
}

async function savePeerProfile(urlValue, tokenValue) {
  const baseUrl = normalizePeerBaseUrl(urlValue);
  if (typeof tokenValue !== "string" || tokenValue.length < 8 || tokenValue.length > 4096 || /[\r\n]/.test(tokenValue)) {
    throw new Error("Enter the PC2 server key (8–4096 characters).");
  }
  const directory = path.dirname(PEER_PROFILE_FILE);
  await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
  await protectPeerProfileDirectory(directory);
  const temporaryPath = PEER_PROFILE_FILE + "." + crypto.randomBytes(8).toString("hex") + ".tmp";
  try {
    await fs.promises.writeFile(temporaryPath, JSON.stringify({ url: baseUrl, token: tokenValue, label: "PC2" }) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    if (process.platform !== "win32") await fs.promises.chmod(temporaryPath, 0o600);
    replaceFileAtomically(temporaryPath, PEER_PROFILE_FILE);
    if (process.platform === "win32") await protectPeerProfileDirectory(directory);
  } catch (error) {
    try { await fs.promises.unlink(temporaryPath); } catch {}
    throw error;
  }
  return { url: baseUrl, label: "PC2" };
}

function peerRequest(profile, route, options = {}) {
  const target = new URL(route.replace(/^\//, ""), profile.url.replace(/\/$/, "") + "/");
  const client = target.protocol === "https:" ? https : http;
  const body = options.body === undefined ? null : Buffer.from(JSON.stringify(options.body));
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => { if (!settled) { settled = true; fn(value); } };
    const request = client.request(target, {
      method: options.method || "GET",
      agent: target.protocol === "https:" ? PEER_HTTPS_AGENT : PEER_HTTP_AGENT,
      headers: {
        Authorization: "Bearer " + profile.token,
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json", "Content-Length": body.length } : {})
      }
    }, response => {
      const chunks = [];
      let size = 0;
      response.on("data", chunk => {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) {
          response.destroy(new Error("PC2 response exceeded the 2 MB safety limit."));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let payload;
        try { payload = text ? JSON.parse(text) : {}; }
        catch { return finish(reject, new Error(`PC2 returned invalid JSON (HTTP ${response.statusCode || 0}).`)); }
        if (response.statusCode < 200 || response.statusCode >= 300) {
          const message = typeof payload.error === "string" ? payload.error.slice(0, 1000) : `PC2 returned HTTP ${response.statusCode}.`;
          return finish(reject, new Error(message));
        }
        finish(resolve, payload);
      });
      response.on("error", error => finish(reject, error));
    });
    request.setTimeout(Math.min(Math.max(Number(options.timeoutMs) || 15000, 1000), 300000), () => request.destroy(new Error("PC2 request timed out.")));
    request.on("error", error => finish(reject, error));
    if (body) request.write(body);
    request.end();
  });
}

async function readResponseTextBounded(response, maxBytes = 2 * 1024 * 1024) {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) throw new Error(`Response exceeds the ${maxBytes} byte limit.`);
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Response exceeds the ${maxBytes} byte limit.`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, total).toString("utf8");
}

function decodeHtmlText(value) {
  return String(value || "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Math.min(0x10ffff, Number(code) || 0))).replace(/\s+/g, " ").trim();
}

function isPublicWebAddress(address) {
  const value = String(address || "").toLowerCase().split("%")[0].replace(/^::ffff:/, "");
  if (net.isIPv4(value)) {
    const [a, b] = value.split(".").map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      a === 100 && b >= 64 && b <= 127 || a === 169 && b === 254 ||
      a === 172 && b >= 16 && b <= 31 || a === 192 && (b === 0 || b === 168) ||
      a === 192 && value.startsWith("192.0.2.") || a === 192 && value.startsWith("192.88.99.") ||
      a === 198 && (b === 18 || b === 19 || value.startsWith("198.51.100.")) ||
      a === 203 && value.startsWith("203.0.113."));
  }
  if (!net.isIPv6(value)) return false;
  const groups = value.split(":");
  const first = parseInt(groups[0] || "0", 16);
  const second = parseInt(groups[1] || "0", 16);
  // Only global-unicast 2000::/3 is accepted; exclude documentation and transition ranges.
  return first >= 0x2000 && first <= 0x3fff && first !== 0x2002 &&
    !(first === 0x2001 && (second === 0x0db8 || second <= 0x01ff));
}

async function assertPublicWebTarget(target) {
  if (!(target instanceof URL) || !["http:", "https:"].includes(target.protocol) || target.username || target.password) {
    throw new Error("Only public HTTP or HTTPS URLs without embedded credentials are supported.");
  }
  const hostname = target.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (net.isIP(hostname)) {
    if (!isPublicWebAddress(hostname)) throw new Error("Private, local, or reserved network addresses are blocked by web tools.");
    return { address: hostname, family: net.isIP(hostname) };
  }
  const records = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  if (!records.length || records.some(record => !isPublicWebAddress(record.address))) {
    throw new Error("The target resolves to a private, local, or reserved network address.");
  }
  return records[0];
}

function requestPinnedWebResponse(target, options, address) {
  return new Promise((resolve, reject) => {
    const secure = target.protocol === "https:";
    const client = secure ? https : http;
    const headers = new Headers(options.headers || {});
    headers.set("host", target.host);
    const requestHeaders = Object.fromEntries(headers.entries());
    const lookup = (_hostname, lookupOptions, callback) => {
      if (typeof lookupOptions === "function") callback = lookupOptions;
      if (lookupOptions && lookupOptions.all) callback(null, [address]);
      else callback(null, address.address, address.family);
    };
    const request = client.request({
      protocol: target.protocol,
      hostname: address.address,
      family: address.family,
      port: target.port || (secure ? 443 : 80),
      path: target.pathname + target.search,
      method: options.method || "GET",
      headers: requestHeaders,
      agent: getPublicWebAgent(target),
      lookup,
      ...(secure && !net.isIP(target.hostname.replace(/^\[|\]$/g, "")) ? { servername: target.hostname } : {}),
      ...(options.signal ? { signal: options.signal } : {})
    }, incoming => {
      try {
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (value == null) continue;
          for (const entry of Array.isArray(value) ? value : [value]) responseHeaders.append(name, String(entry));
        }
        const status = incoming.statusCode || 502;
        const body = [204, 205, 304].includes(status) ? null : Readable.toWeb(incoming);
        const response = new Response(body, { status, statusText: incoming.statusMessage || "", headers: responseHeaders });
        Object.defineProperty(response, "url", { value: target.href });
        resolve(response);
      } catch (error) {
        incoming.destroy();
        reject(error);
      }
    });
    request.on("error", reject);
    if (options.body != null) request.write(options.body);
    request.end();
  });
}

function getPublicWebAgent(target) {
  const key = target.origin;
  let agent = PUBLIC_WEB_AGENTS.get(key);
  if (agent) {
    PUBLIC_WEB_AGENTS.delete(key);
    PUBLIC_WEB_AGENTS.set(key, agent);
    return agent;
  }
  const Agent = target.protocol === "https:" ? https.Agent : http.Agent;
  agent = new Agent({ keepAlive: true, maxSockets: 4, maxFreeSockets: 2, timeout: 30000 });
  PUBLIC_WEB_AGENTS.set(key, agent);
  if (PUBLIC_WEB_AGENTS.size > 16) {
    const oldestKey = PUBLIC_WEB_AGENTS.keys().next().value;
    const oldestAgent = PUBLIC_WEB_AGENTS.get(oldestKey);
    PUBLIC_WEB_AGENTS.delete(oldestKey);
    oldestAgent?.destroy();
  }
  return agent;
}

async function fetchPublicResponse(targetUrl, options = {}, maxRedirects = 5) {
  let target;
  try { target = new URL(targetUrl); } catch { throw new Error("Enter a valid URL."); }
  for (let redirects = 0; redirects <= maxRedirects; redirects++) {
    const address = await assertPublicWebTarget(target);
    const response = await requestPinnedWebResponse(target, options, address);
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location) throw new Error(`The server returned HTTP ${response.status} without a redirect target.`);
    if (redirects === maxRedirects) throw new Error("The page redirected too many times.");
    target = new URL(location, target);
  }
  throw new Error("The page redirected too many times.");
}

async function fetchWebText(targetUrl, timeoutMs = 15000, maxBytes = 2 * 1024 * 1024) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(Math.max(Number(timeoutMs) || 15000, 1000), 120000));
  try {
    const response = await fetchPublicResponse(targetUrl, {
      signal: controller.signal,
      headers: { "User-Agent": "MCPilot/4.0 (+web-fetch)" }
    });
    const body = await readResponseTextBounded(response, maxBytes);
    return { response, body };
  } finally { clearTimeout(timer); }
}

// ─── Chrome Browser Helper for Headless Scraping & Screenshots ───
function getChromeExe() {
  const p1 = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
  const p2 = "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe";
  if (fs.existsSync(p1)) return p1;
  if (fs.existsSync(p2)) return p2;
  return null;
}

let _rgExeCache = undefined;
function findRipgrepExe() {
  if (_rgExeCache !== undefined) return _rgExeCache;
  const candidates = [
    path.join(os.homedir(), ".kimi-code", "bin", "rg.exe"),
    path.join(os.homedir(), ".cargo", "bin", "rg.exe"),
    "C:\\Program Files\\Ripgrep\\rg.exe"
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) { _rgExeCache = c; return c; }
  }
  if (process.platform === "win32") {
    try {
      const r = require("child_process").spawnSync("where.exe", ["rg"], { windowsHide: true, encoding: "utf8", timeout: 1500 });
      const first = String(r.stdout || "").split(/\r?\n/).find(l => l.trim() && fs.existsSync(l.trim()));
      if (first) { _rgExeCache = first.trim(); return _rgExeCache; }
    } catch {}
  }
  _rgExeCache = null;
  return null;
}

// ─── TOOL IMPLEMENTATIONS ───────────────────────────
const tools = {
  // ── [TOOL #1] HIGH-RISK CONFIDENTIAL ADMIN ELEVATION CONTROL ──
  toggle_admin_mode: async a => {
    const ctx = rt.getContext();
    const adminKey = getAdminSessionKey();
    const targetEnable = a && a.enable !== undefined ? !!a.enable : !isAdminEnabled(adminKey);
    const callerIp = ctx.clientIp || "127.0.0.1";
    const requirePassword = targetEnable && hasAdminPasswordConfigured();
    if (requirePassword) {
      const lock = checkAdminPassLockout(callerIp);
      if (lock.locked) {
        return err(`Too many invalid admin password attempts. Try again in ${lock.retryAfterSec}s.`);
      }
      const supplied = typeof a?.password === "string" ? a.password : (typeof a?.admin_password === "string" ? a.admin_password : "");
      if (!supplied) {
        logMessage("ADMIN_PASS_PROMPT", "Blocked toggle_admin_mode without password; instructed AI/caller to ask user", { ip: isLoopback(callerIp) ? "loopback" : callerIp, transport: ctx.transport || "unknown" });
        return err("ADMIN_PASSWORD_REQUIRED: Enabling Admin Mode requires the admin unlock password. You MUST ask the user to provide the admin password right now, then retry toggle_admin_mode with { enable: true, password: \"<user-provided-password>\" }. Never guess the password.");
      }
      if (!verifyAdminPassword(supplied)) {
        registerAdminPassFailure(callerIp);
        logMessage("ADMIN_PASS_FAIL", "Rejected toggle_admin_mode attempt due to invalid admin password", { ip: isLoopback(callerIp) ? "loopback" : callerIp });
        return err("Admin password invalid. Repeated invalid attempts are rate-limited globally and per IP.");
      }
      registerAdminPassSuccess(callerIp);
    }
    setAdminEnabled(targetEnable, adminKey);
    const activeNow = isAdminEnabled(adminKey);
    const isProcAdmin = await checkIsAdminProcess();
    if (activeNow) {
      return ok(
        `🚨 [ADMIN MODE ENABLED] 🚨\n` +
        `Session Isolation: active (this AI/client session only; ${adminEnabledSessions.size} total elevated session(s))\n` +
        `Server Process Elevation Status: ${isProcAdmin ? "Administrator Process (zero UAC prompts — seamless headless elevation active)" : "Standard User Process (WARNING: elevated calls require interactive UAC approval unless MCPilot_Watchdog is configured with Highest Privileges via scripts\\Configure-Elevation.ps1)"}`
      );
    } else {
      return ok(`🔒 [ADMIN MODE DISABLED] 🔒\nAdministrator toggle disabled for this session (${adminEnabledSessions.size} other elevated session(s)).\nServer Process Elevation Status: ${isProcAdmin ? "Administrator Process" : "Standard User Process"}`);
    }
  },

  check_admin_status: async () => {
    const isProcAdmin = await checkIsAdminProcess();
    const activeNow = isAdminEnabled();
    return ok(JSON.stringify({
      adminModeEnabled: activeNow,
      sessionIsolated: true,
      adminSessionsActive: adminEnabledSessions.size,
      adminPasswordRequired: hasAdminPasswordConfigured(),
      nativeAccelerated: rt.hasNativeHelper(),
      isProcessAdmin: isProcAdmin,
      elevationMode: isProcAdmin ? "native-elevated-no-uac" : (activeNow ? "uac-runas-interactive" : "standard-user"),
      platform: process.platform,
      processId: process.pid,
      username: os.userInfo().username
    }, null, 2));
  },

  // ── WEB SCRAPING & LLM EXTRACTION TOOLS ──
  convert_html_to_markdown: async a => {
    try {
      const md = htmlToMarkdown(a.html || "");
      return ok(md);
    } catch (e) {
      return err("Conversion error: " + e.message);
    }
  },

  web_screenshot: async a => {
    try {
      const targetUrl = a.url;
      if (!targetUrl) return err("url parameter is required.");
      const savePath = path.resolve(a.save_path || path.join(LOG_DIR, `screenshot-${Date.now()}.png`));
      const blocked = rt.pathPolicy("overwrite", savePath);
      if (blocked) return err(blocked);
      const chromeExe = getChromeExe();
      if (!chromeExe) return err("Google Chrome executable not found on host machine.");
      const parsed = new URL(targetUrl);
      if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) return err("Screenshot URL must use HTTP or HTTPS and must not embed credentials.");
      await assertPublicWebTarget(parsed);
      fs.mkdirSync(path.dirname(savePath), { recursive: true });
      await new Promise((resolve, reject) => {
        const cp = execFile(chromeExe, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--window-size=1280,1024", `--screenshot=${savePath}`, targetUrl], { windowsHide: true, timeout: 0 }, (e) => {
          clearTimeout(timer);
          if (e && !fs.existsSync(savePath)) reject(e);
          else resolve();
        });
        const timer = setTimeout(() => { rt.killProcessTree(cp.pid); reject(new Error("Headless Chrome timed out.")); }, 20000);
      });
      if (fs.existsSync(savePath)) {
        return ok(`✅ Web Screenshot captured successfully via Google Chrome!\nSaved to: ${savePath}`);
      }
      return err("Screenshot command executed but output file was not created.");
    } catch (e) {
      return err("Screenshot failed: " + e.message);
    }
  },
  capture_web_screenshot: async a => tools.web_screenshot(a),

  web_fetch: async a => {
    try {
      const targetUrl = String(a.url || "").trim();
      if (!targetUrl) return err("url parameter is required.");
      const maxChars = Math.min(50000, Math.max(500, Number(a.max_chars) || 12000));
      const { response, body } = await fetchWebText(targetUrl, a.timeout_ms, 2 * 1024 * 1024);
      const contentType = response.headers.get("content-type") || "";
      const source = /html|xhtml/i.test(contentType) ? htmlToMarkdown(body) : body;
      return ok(JSON.stringify({
        url: response.url || targetUrl,
        status: response.status,
        contentType,
        title: (body.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] ? decodeHtmlText((body.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]) : "",
        truncated: source.length > maxChars,
        content: source.slice(0, maxChars)
      }, null, 2));
    } catch (e) { return err("web_fetch failed: " + e.message); }
  },

  web_search: async a => {
    try {
      const query = String(a.query || "").trim();
      if (!query || query.length > 500) return err("query is required and must be no longer than 500 characters.");
      const maxResults = Math.min(10, Math.max(1, Number(a.max_results) || 5));
      const timeoutMs = Math.min(Math.max(Number(a.timeout_ms) || 15000, 1000), 30000);
      const results = [];
      const errors = [];

      try {
        const endpoint = "https://www.bing.com/search?format=rss&q=" + encodeURIComponent(query);
        const { response, body } = await fetchWebText(endpoint, timeoutMs, 1024 * 1024);
        if (!response.ok) throw new Error(`Bing returned HTTP ${response.status}.`);
        const itemPattern = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
        let itemMatch;
        while ((itemMatch = itemPattern.exec(body)) && results.length < maxResults) {
          const field = name => {
            const match = itemMatch[1].match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, "i"));
            return match ? match[1].replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, "$1").trim() : "";
          };
          const title = decodeHtmlText(field("title"));
          const link = decodeHtmlText(field("link"));
          const snippet = decodeHtmlText(field("description"));
          try {
            const target = new URL(link);
            if (!["http:", "https:"].includes(target.protocol) || !title || /(^|\.)bing\.com$/i.test(target.hostname)) continue;
            results.push({ title, url: target.href, snippet });
          } catch {}
        }
        if (results.length) return ok(JSON.stringify({ query, provider: "Bing RSS", results }, null, 2));
      } catch (error) { errors.push(error.message); }

      // DuckDuckGo's keyless Instant Answer endpoint is a fallback, not a full search index.
      try {
        const endpoint = "https://api.duckduckgo.com/?q=" + encodeURIComponent(query) + "&format=json&no_html=1&skip_disambig=1";
        const { response, body } = await fetchWebText(endpoint, timeoutMs, 1024 * 1024);
        const answer = safeParseJson(body, null);
        if (!answer || typeof answer !== "object") throw new Error(`DuckDuckGo returned invalid data (HTTP ${response.status}).`);
        const addResult = (title, urlValue, snippet) => {
          if (!title || !urlValue || results.length >= maxResults) return;
          try {
            const target = new URL(urlValue);
            if (!["http:", "https:"].includes(target.protocol)) return;
            results.push({ title: decodeHtmlText(title), url: target.href, snippet: decodeHtmlText(snippet || "") });
          } catch {}
        };
        addResult(answer.Heading || answer.AbstractSource, answer.AbstractURL, answer.AbstractText);
        for (const item of Array.isArray(answer.Results) ? answer.Results : []) addResult(item.Text, item.FirstURL, item.Text);
        const addRelated = items => {
          for (const item of Array.isArray(items) ? items : []) {
            if (results.length >= maxResults) return;
            if (item && Array.isArray(item.Topics)) addRelated(item.Topics);
            else if (item) addResult(item.Text, item.FirstURL, item.Text);
          }
        };
        addRelated(answer.RelatedTopics);
        if (results.length) return ok(JSON.stringify({ query, provider: "DuckDuckGo Instant Answer", results }, null, 2));
      } catch (error) { errors.push(error.message); }

      const details = errors.length ? ` Search providers reported: ${errors.join("; ")}` : "";
      return err(`No search results were available for this query. Try a broader phrase or retry later.${details}`);
    } catch (e) { return err("web_search failed: " + e.message); }
  },

  // ── DEDICATED HYBRID SCRAPING & DEEP RESEARCH SUITE ──
  deep_research_web: async a => {
    try {
      const query = a.query;
      if (!query) return err("query parameter is required.");
      const maxResults = Math.min(8, Math.max(1, Number(a.max_results) || 5));

      const subQueries = [
        query,
        `${query} core architecture design patterns`,
        `${query} official documentation github repository`,
        `${query} benchmarks production integration features`
      ];

      let allUrls = [];
      await Promise.all(subQueries.map(async sq => {
        try {
          const result = await tools.web_search({ query: sq, max_results: Math.min(5, maxResults) });
          if (!result.isError) {
            const parsed = safeParseJson(result.content[0]?.text, {});
            allUrls.push(...(parsed.results || []).map(item => item.url).filter(Boolean));
          }
        } catch {}
      }));

      const uniqueUrls = [...new Set(allUrls)].slice(0, maxResults);

      if (!uniqueUrls.length) {
        return ok(`=== PRODUCTION DEEP RESEARCH REPORT ===\nQuery: "${query}"\nNo direct links retrieved from search engines.`);
      }

      const fetchedResults = new Array(uniqueUrls.length);
      let nextIndex = 0;
      const workers = Array.from({ length: Math.min(4, uniqueUrls.length) }, async () => {
        while (true) {
          const idx = nextIndex++;
          if (idx >= uniqueUrls.length) return;
          const u = uniqueUrls[idx];
          try {
            const { response, body } = await fetchWebText(u, 12000, 1024 * 1024);
            const md = /html|xhtml/i.test(response.headers.get("content-type") || "") ? htmlToMarkdown(body) : body;
            const titleMatch = body.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
            const title = titleMatch ? decodeHtmlText(titleMatch[1]) : "Untitled Document";
            fetchedResults[idx] = { id: idx + 1, url: response.url || u, status: response.status, title: title.trim(), chars: md.length, markdown: md.slice(0, 5000) };
          } catch (error) {
            fetchedResults[idx] = { id: idx + 1, url: u, status: "unavailable", title: "Fetch failed", chars: 0, markdown: error.message };
          }
        }
      });
      await Promise.all(workers);

      const totalChars = fetchedResults.reduce((acc, curr) => acc + curr.chars, 0);

      let report = `# Web Research: "${query}"\n`;
      report += `*Generated: ${new Date().toISOString()} | Search queries: ${subQueries.length} | Sources retrieved: ${fetchedResults.length} | Source text: ${totalChars.toLocaleString()} characters*\n\n`;

      report += `This report collects excerpts from search results. It does not independently verify claims or assign source reliability scores.\n\n`;

      report += `## Sources\n\n`;
      report += `| Ref | Title | HTTP status | Retrieved characters | URL |\n`;
      report += `| :---: | :--- | :---: | ---: | :--- |\n`;
      fetchedResults.forEach(r => {
        report += `| [${r.id}] | **${r.title.slice(0, 70)}** | \`${r.status}\` | ${r.chars.toLocaleString()} | [Open](${r.url}) |\n`;
      });
      report += `\n---\n\n`;

      report += `## Retrieved excerpts\n\n`;
      fetchedResults.forEach(r => {
        report += `### Source [${r.id}]: ${r.title}\n`;
        report += `*URL*: [${r.url}](${r.url})\n`;
        report += `*HTTP status*: \`${r.status}\` | *Retrieved text*: ${r.chars.toLocaleString()} characters\n\n`;
        report += `${r.markdown.slice(0, 3500)}\n\n---\n\n`;
      });

      report += `## References\n`;
      fetchedResults.forEach(r => {
        report += `${r.id}. [${r.title}](${r.url}) (HTTP \`${r.status}\`)\n`;
      });

      return ok(report);
    } catch (e) {
      return err("Production Deep Research failed: " + e.message);
    }
  },

  scrape: async a => {
    try {
      const action = String(a.action || "fetch").toLowerCase();
      const maxChars = Math.min(12000, Math.max(500, Number(a.max_chars) || 6000));
      const timeoutMs = Math.min(30000, Math.max(1000, Number(a.timeout_ms) || 12000));
      if (["auto", "hybrid"].includes(action)) return await tools.web_fetch({ url: a.url, max_chars: maxChars, timeout_ms: timeoutMs });
      if (action === "fetch") return await tools.web_fetch({ url: a.url, max_chars: maxChars, timeout_ms: timeoutMs });
      if (action === "search") {
        const query = String(a.query || a.url || "").trim();
        if (!query) return err("query is required for search mode.");
        return await tools.web_search({ query, max_results: a.max_results || 5, timeout_ms: timeoutMs });
      }
      if (action === "bulk") {
        if (!Array.isArray(a.urls) || !a.urls.length || a.urls.length > 5) return err("Provide 1 to 5 public URLs for bulk mode.");
        const results = await Promise.all(a.urls.map(async target => {
          const response = await tools.web_fetch({ url: target, max_chars: maxChars, timeout_ms: timeoutMs });
          return { url: target, ok: !response.isError, result: safeParseJson(response.content?.[0]?.text, null), error: response.isError ? response.content?.[0]?.text : undefined };
        }));
        return ok(JSON.stringify({ action, results }, null, 2));
      }
      if (action === "crawl") {
        if (!a.url) return err("url is required for crawl mode.");
        const startUrl = new URL(a.url);
        await assertPublicWebTarget(startUrl);
        const maxPages = Math.min(8, Math.max(1, Number(a.max_pages) || 5));
        const queue = [startUrl.href];
        const visited = new Set();
        const pages = [];
        while (queue.length && pages.length < maxPages) {
          const current = queue.shift();
          if (visited.has(current)) continue;
          visited.add(current);
          try {
            const { response, body } = await fetchWebText(current, timeoutMs, 512 * 1024);
            const finalUrl = new URL(response.url || current);
            if (finalUrl.origin !== startUrl.origin) continue;
            const contentType = response.headers.get("content-type") || "";
            const content = /html|xhtml/i.test(contentType) ? htmlToMarkdown(body) : body;
            const titleMatch = body.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
            pages.push({ url: finalUrl.href, status: response.status, title: titleMatch ? decodeHtmlText(titleMatch[1]) : "", content: content.slice(0, maxChars) });
            if (/html|xhtml/i.test(contentType)) {
              const linkPattern = /\bhref\s*=\s*["']([^"']+)["']/gi;
              let match;
              while ((match = linkPattern.exec(body)) && queue.length + pages.length < maxPages * 4) {
                try {
                  const linked = new URL(decodeHtmlText(match[1]), finalUrl);
                  if (linked.origin === startUrl.origin && !visited.has(linked.href) && !queue.includes(linked.href)) queue.push(linked.href);
                } catch {}
              }
            }
          } catch (error) { pages.push({ url: current, error: error.message }); }
        }
        return ok(JSON.stringify({ action, startUrl: startUrl.href, pages }, null, 2));
      }
      return err("Use action fetch, search, crawl, or bulk.");
    } catch (e) {
      return err("Web retrieval failed: " + e.message);
    }
  },

  // ── FILE OPS ──
  read_files: async a => {
    try {
      let raw = a.paths || a.path || a.files || a.file || [];
      if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
          try { raw = JSON.parse(trimmed); } catch { raw = [trimmed]; }
        } else if (trimmed.includes("\n")) {
          raw = trimmed.split("\n").map(s => s.trim()).filter(Boolean);
        } else {
          raw = [trimmed];
        }
      }
      const paths = (Array.isArray(raw) ? raw : [raw]).map(p => typeof p === "string" ? p.trim().replace(/^["']|["']$/g, "") : String(p)).filter(Boolean);
      if (paths.length === 0) return err("No path or paths provided. Pass { paths: [...] } or { path: '...' }.");
      const maxRead = a.unlimited ? 2097152 : Math.min(Number(a.max_bytes) || 60000, 2097152);
      const results = await Promise.all(paths.map(async p => {
        try {
          const r = rt.readFileCapped(p, { maxBytes: maxRead, offset: Number(a.offset) || 0 });
          if (!r.ok) return { path: p, ok: false, error: r.error };
          return { path: p, ok: true, content: r.text + (r.truncated ? "\n[TRUNCATED at byte " + r.nextOffset + " of " + r.size + ". Call read_files again with offset=" + r.nextOffset + ", or use read_file_lines.]" : "") };
        } catch (e) {
          return { path: p, ok: false, error: e.message };
        }
      }));
      let o = `[Batch: ${results.filter(x => x.ok).length}/${results.length} succeeded]\n\n`;
      for (const x of results) {
        o += `--- ${x.path} ---\n${x.ok ? x.content : "FAILED: " + x.error}\n\n`;
      }
      return ok(o);
    } catch (e) { return err(e.message); }
  },

  read_file_lines: async a => {
    try {
      const filePath = a.path || a.file_path || a.file;
      if (!filePath) return err("Missing 'path' parameter.");
      const secWhy = rt.secretReadPolicy("read", filePath);
      if (secWhy) return err(secWhy);
      if (!fs.existsSync(filePath)) return err(`File not found: ${filePath}`);
      if (fs.statSync(filePath).isDirectory()) return err(`Path is a directory: ${filePath}`);
      const content = fs.readFileSync(filePath, "utf-8");
      const lines = content.split("\n");
      let start, end;
      if (Number.isInteger(Number(a.tail)) && Number(a.tail) > 0) {
        start = Math.max(1, lines.length - Number(a.tail) + 1);
        end = lines.length;
      } else if (Number.isInteger(Number(a.head)) && Number(a.head) > 0) {
        start = 1;
        end = Math.min(lines.length, Number(a.head));
      } else if (Number(a.start_line) < 0) {
        const count = Math.abs(Math.trunc(Number(a.start_line)));
        start = Math.max(1, lines.length - count + 1);
        end = a.end_line && Number(a.end_line) > 0 ? Math.min(lines.length, Number(a.end_line)) : lines.length;
      } else {
        start = Math.max(1, Number(a.start_line) || 1);
        end = Math.min(lines.length, Number(a.end_line) || lines.length);
      }
      const output = [];
      for (let i = start - 1; i < end; i++) {
        output.push(`${i + 1}: ${lines[i]}`);
      }
      return ok(`--- ${filePath} (lines ${start}-${end} of ${lines.length}) ---\n` + output.join("\n"));
    } catch (e) { return err(e.message); }
  },

  write_file: async a => {
    try {
      const targetPath = a.path || a.file_path || a.file;
      if (!targetPath) return err("Missing 'path' parameter.");
      if (typeof a.content !== "string") return err("Missing 'content' parameter (string).");
      const blocked = rt.pathPolicy("overwrite", targetPath);
      if (blocked) return err(blocked);
      return await rt.withLock("file:" + rt.normPath(targetPath), async () => {
        fs.mkdirSync(path.dirname(path.resolve(targetPath)), { recursive: true });
        let undoId = null;
        if (a.mode === "append") fs.appendFileSync(targetPath, a.content);
        else { undoId = rt.snapshot(targetPath, "write_file"); fs.writeFileSync(targetPath, a.content); }
        return ok(`Wrote ${targetPath} (${a.content.split("\n").length} lines)` + (undoId ? ` [undo snapshot ${undoId}]` : ""));
      });
    } catch (e) { return err(e.message); }
  },

  replace_file_content: async a => {
    try {
      const filePath = a.path || a.file_path;
      if (!filePath || typeof a.target !== "string" || typeof a.replacement !== "string") return err("path, target, and replacement are required.");
      if (!fs.existsSync(filePath)) return err(`File not found: ${filePath}`);
      const why = rt.pathPolicy("edit", filePath);
      if (why) return err(why);
      return await rt.withLock("file:" + rt.normPath(filePath), async () => {
        const r = rt.editFile(filePath, a.target, a.replacement, "first");
        if (!r.ok) return err(r.error.replace(/old_string/g, "target"));
        return ok(`Successfully replaced target in ${filePath}\n${r.diff || ""}`);
      });
    } catch (e) { return err(e.message); }
  },

  create_directory: async a => { try { if (!a.path) return err("path is required."); fs.mkdirSync(a.path, { recursive: true }); return ok(`Created ${a.path}`); } catch (e) { return err(e.message); } },
  
  list_directory: async a => {
    try {
      if (!a.path) return err("path is required.");
      const entries = [], d = a.depth || 1;
      const cap = a.unlimited ? Number.MAX_SAFE_INTEGER : Math.max(1, Number(a.max_entries) || Number(rt.getPolicy().maxDirEntries) || 2000);
      function scan(dir, pfx, dl) {
        if (dl < 0) return;
        for (const n of fs.readdirSync(dir)) {
          if (entries.length >= cap) { if (!entries.truncated) { entries.truncated = true; entries.push(`[listing truncated at ${cap} entries; list a subfolder, lower depth, or pass unlimited:true]`); } return; }
          if ([".git", "node_modules", "__pycache__"].includes(n)) continue;
          const f = path.join(dir, n), r = pfx ? pfx + "\\" + n : n;
          try {
            const s = fs.statSync(f);
            if (s.isDirectory()) { entries.push("[DIR]  " + r); if (dl > 0) scan(f, r, dl - 1); }
            else entries.push("[FILE] " + r);
          } catch {}
        }
      }
      scan(a.path, "", d - 1);
      return ok(entries.join("\n"));
    } catch (e) { return err(e.message); }
  },

  tree_view: async a => {
    try {
      const targetDir = a.path || process.cwd();
      const maxDepth = a.max_depth || 3;
      const cap = a.unlimited ? Number.MAX_SAFE_INTEGER : Math.max(10, Number(a.max_entries) || 3000);
      let output = [`Directory tree for ${targetDir}:`];
      function buildTree(dir, prefix, depth) {
        if (depth > maxDepth) return;
        let items;
        try { items = fs.readdirSync(dir).filter(i => ![".git", "node_modules", "__pycache__", "dist"].includes(i)); } catch (e) { output.push(prefix + "[unreadable: " + (e.code || e.message) + "]"); return; }
        if (output.length > cap) return;
        items.forEach((item, idx) => {
          if (output.length > cap) return;
          const isLast = idx === items.length - 1;
          const fullPath = path.join(dir, item);
          let stat;
          try { stat = fs.statSync(fullPath); } catch { output.push(prefix + "|-- " + item + " [unreadable]"); return; }
          const pointer = isLast ? "└── " : "├── ";
          output.push(`${prefix}${pointer}${item}${stat.isDirectory() ? "/" : ""}`);
          if (stat.isDirectory()) {
            buildTree(fullPath, prefix + (isLast ? "    " : "│   "), depth + 1);
          }
        });
      }
      buildTree(targetDir, "", 1);
      if (output.length > cap) output.push(`[tree truncated at ${cap} lines; narrow the path, lower max_depth, or pass unlimited:true]`);
      return ok(output.join("\n"));
    } catch (e) { return err(e.message); }
  },

  move_file: async a => { try { if (!a.source || !a.destination) return err("source and destination are required."); const why = rt.pathPolicy("move", a.source) || rt.pathPolicy("overwrite", a.destination); if (why) return err(why); return await rt.withPathLocks([a.source, a.destination], async () => { fs.mkdirSync(path.dirname(path.resolve(a.destination)), { recursive: true }); if (fs.existsSync(a.destination)) rt.snapshot(a.destination, "move_file overwrite"); fs.renameSync(a.source, a.destination); return ok(`Moved ${a.source} → ${a.destination}`); }); } catch (e) { return err(e.message); } },
  copy_file: async a => { try { if (!a.source || !a.destination) return err("source and destination are required."); const secWhy = rt.secretReadPolicy("copy", a.source); if (secWhy) return err(secWhy); const why = rt.pathPolicy("overwrite", a.destination); if (why) return err(why); return await rt.withPathLocks([a.source, a.destination], async () => { fs.mkdirSync(path.dirname(path.resolve(a.destination)), { recursive: true }); const undoId = fs.existsSync(a.destination) ? rt.snapshot(a.destination, "copy_file overwrite") : null; fs.copyFileSync(a.source, a.destination); return ok(`Copied` + (undoId ? ` [undo snapshot ${undoId}]` : "")); }); } catch (e) { return err(e.message); } },
  delete_file: async a => { try { if (!a.path) return err("path is required."); const why = rt.pathPolicy("delete", a.path); if (why) return err(why); return await rt.withLock("file:" + rt.normPath(a.path), async () => { let undoId = null; try { if (fs.statSync(a.path).isFile()) undoId = rt.snapshot(a.path, "delete_file"); } catch {} if (a.recursive) fs.rmSync(a.path, { recursive: true }); else fs.unlinkSync(a.path); return ok(`Deleted` + (undoId ? ` [undo snapshot ${undoId}]` : "")); }); } catch (e) { return err(e.message); } },
  get_file_info: async a => { try { if (!a.path) return err("path is required."); const s = fs.statSync(a.path); return ok(`size: ${s.size}\nisDirectory: ${s.isDirectory()}\nisFile: ${s.isFile()}\ncreated: ${s.birthtime.toISOString()}\nmodified: ${s.mtime.toISOString()}\npermissions: ${(s.mode & 0o777).toString(8)}`); } catch (e) { return err(e.message); } },
  edit_block: async a => { try { const f = a.file_path || a.path; const oldStr = a.old_string !== undefined ? a.old_string : a.oldText; const newStr = a.new_string !== undefined ? a.new_string : a.newText; if (!f || typeof oldStr !== "string" || typeof newStr !== "string") return err("file_path, old_string and new_string are required."); const why = rt.pathPolicy("edit", f); if (why) return err(why); return await rt.withLock("file:" + rt.normPath(f), async () => { const r = rt.editFile(f, oldStr, newStr, a.expected_replacements); return r.ok ? ok(`Replaced ${r.count} occurrence(s) in ${f}\n${r.diff || ""}`) : err(r.error); }); } catch (e) { return err(e.message); } },
  search_files: async a => {
    try {
      const root = path.resolve(a.path || "");
      const pattern = String(a.pattern || "");
      if (!a.path || !pattern) return err("path and pattern are required.");
      if (pattern.length > 256 || /\([^()]*[+*{|][^()]*\)[+*{]/.test(pattern)) return err("Pattern is too large or contains nested quantifiers that can stall the server.");
      const maxResults = a.unlimited ? 5000 : Math.min(2000, Math.max(1, Number(a.maxResults) || 100));
      const rgExe = a.searchType !== "files" ? findRipgrepExe() : null;
      if (rgExe) {
        try {
          new RegExp(pattern, a.ignoreCase ? "i" : "");
          const rgArgs = ["--no-heading", "--line-number", "--color=never", "--max-filesize=1M", "-g", "!node_modules/**", "-g", "!.git/**", "-g", "!dist/**", "-g", "!build/**", "-g", "!__pycache__/**"];
          if (a.ignoreCase) rgArgs.push("-i");
          rgArgs.push("-e", pattern, root);
          const rgRes = await new Promise(resolve => {
            const cp = execFile(rgExe, rgArgs, { windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: 15000 }, (error, stdout) => {
              resolve({ code: error ? (typeof error.code === "number" ? error.code : 99) : 0, stdout: stdout || "" });
            });
            cp.on("error", () => resolve({ code: 99, stdout: "" }));
          });
          if (rgRes.code === 0 || rgRes.code === 1) {
            const lines = rgRes.stdout.split(/\r?\n/).filter(Boolean);
            const sliced = lines.slice(0, maxResults);
            const singleFile = fs.existsSync(root) && fs.statSync(root).isFile();
            const formatted = sliced.map(l => singleFile && /^\d+:/.test(l) ? `${root}:${l}` : l).map(l => l.length > 560 ? l.slice(0, 560) : l);
            return ok(`[${formatted.length} results${lines.length > maxResults ? "; limit reached" : ""}]\n${formatted.join("\n")}`);
          }
        } catch {}
      }
      const matcher = new RegExp(pattern, a.ignoreCase ? "i" : "");
      const queue = [root], results = [];
      let scannedFiles = 0, scannedBytes = 0;
      const maxFiles = a.unlimited ? 50000 : 5000, maxBytes = a.unlimited ? 128 * 1024 * 1024 : 32 * 1024 * 1024, maxFileBytes = 1024 * 1024;
      const skipDirs = new Set(["node_modules", ".git", ".next", "dist", "build", "__pycache__", ".venv", "bin", "obj"]);
      while (queue.length && results.length < maxResults && scannedFiles < maxFiles && scannedBytes < maxBytes) {
        const directory = queue.pop();
        let entries;
        try { entries = await fs.promises.readdir(directory, { withFileTypes: true }); } catch { continue; }
        for (const entry of entries) {
          if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
          const filePath = path.join(directory, entry.name);
          if (entry.isDirectory()) { if (!skipDirs.has(entry.name)) queue.push(filePath); continue; }
          if (!entry.isFile()) continue;
          scannedFiles++;
          if (a.searchType === "files") {
            if (matcher.test(entry.name)) results.push(filePath);
          } else {
            let stat;
            try { stat = await fs.promises.stat(filePath); } catch { continue; }
            if (stat.size > maxFileBytes || scannedBytes + stat.size > maxBytes) continue;
            let content;
            try { content = await fs.promises.readFile(filePath, "utf8"); } catch { continue; }
            scannedBytes += stat.size;
            const lines = content.split(/\r?\n/);
            for (let i = 0; i < lines.length && results.length < maxResults; i++) {
              matcher.lastIndex = 0;
              if (matcher.test(lines[i])) results.push(`${filePath}:${i + 1}: ${lines[i].trim().slice(0, 500)}`);
            }
          }
          if (scannedFiles % 100 === 0) await new Promise(resolve => setImmediate(resolve));
          if (results.length >= maxResults || scannedFiles >= maxFiles || scannedBytes >= maxBytes) break;
        }
      }
      const truncated = queue.length > 0 || scannedFiles >= maxFiles || scannedBytes >= maxBytes;
      return ok(`[${results.length} results${truncated ? "; scan limit reached" : ""}]\n${results.join("\n")}`);
    } catch (e) { return err(e.message); }
  },

  // ── HIGH-SPEED STREAMING & BINARY TOOLS ──
  get_file_hash: async a => {
    try {
      const targetPath = a.path || a.file_path || a.file;
      if (!targetPath) return err("Missing 'path' parameter.");
      const secWhy = rt.secretReadPolicy("hash", targetPath);
      if (secWhy) return err(secWhy);
      const resolvedPath = path.resolve(targetPath);
      if (!fs.existsSync(resolvedPath)) return err(`File not found: ${resolvedPath}`);
      const stat = fs.statSync(resolvedPath);
      if (stat.isDirectory()) return err(`Target is a directory: ${resolvedPath}`);

      const algo = (a.algorithm || "sha256").toLowerCase();
      const hash = crypto.createHash(algo);
      const stream = fs.createReadStream(resolvedPath, { highWaterMark: 1024 * 1024 });

      const digest = await new Promise((resolve, reject) => {
        stream.on("data", chunk => hash.update(chunk));
        stream.on("end", () => resolve(hash.digest("hex")));
        stream.on("error", reject);
      });

      return ok(JSON.stringify({
        path: resolvedPath,
        sizeBytes: stat.size,
        sizeFormatted: (stat.size / (1024 * 1024)).toFixed(2) + " MB",
        algorithm: algo,
        hash: digest
      }, null, 2));
    } catch (e) {
      return err("Hash calculation failed: " + e.message);
    }
  },

  read_file_binary_chunk: async a => {
    try {
      const targetPath = a.path || a.file_path || a.file;
      if (!targetPath) return err("Missing 'path' parameter.");
      const secWhy = rt.secretReadPolicy("read binary", targetPath);
      if (secWhy) return err(secWhy);
      const resolvedPath = path.resolve(targetPath);
      if (!fs.existsSync(resolvedPath)) return err(`File not found: ${resolvedPath}`);

      const stat = fs.statSync(resolvedPath);
      if (stat.isDirectory()) return err(`Path is a directory, not a file: ${resolvedPath}`);

      const totalSize = stat.size;
      const offset = Math.max(0, parseInt(a.offset || 0, 10));
      const chunkSize = Math.min(Math.max(1, parseInt(a.chunk_size || 1048576, 10)), 4194304); // Default 1MB, max 4MB

      if (offset >= totalSize) {
        return ok(JSON.stringify({
          path: resolvedPath,
          offset,
          bytesRead: 0,
          totalSize,
          isEof: true,
          base64: "",
          sha256: crypto.createHash("sha256").digest("hex")
        }, null, 2));
      }

      const bytesToRead = Math.min(chunkSize, totalSize - offset);
      const fd = fs.openSync(resolvedPath, "r");
      const buffer = Buffer.alloc(bytesToRead);
      fs.readSync(fd, buffer, 0, bytesToRead, offset);
      fs.closeSync(fd);

      const chunkSha = crypto.createHash("sha256").update(buffer).digest("hex");
      const isEof = (offset + bytesToRead) >= totalSize;

      return ok(JSON.stringify({
        path: resolvedPath,
        offset,
        bytesRead: bytesToRead,
        totalSize,
        progressPercent: ((offset + bytesToRead) / totalSize * 100).toFixed(1) + "%",
        isEof,
        sha256: chunkSha,
        base64: buffer.toString("base64")
      }, null, 2));
    } catch (e) {
      return err("Binary chunk read failed: " + e.message);
    }
  },

  write_file_binary_chunk: async a => {
    try {
      const targetPath = a.path || a.file_path || a.file;
      if (!targetPath) return err("Missing 'path' parameter.");
      const base64Data = a.base64_data || a.base64 || a.data;
      if (typeof base64Data !== "string") return err("Missing 'base64_data' parameter.");

      const resolvedPath = path.resolve(targetPath);
      const blocked = rt.pathPolicy("overwrite", resolvedPath);
      if (blocked) return err(blocked);

      return await rt.withLock("file:" + rt.normPath(resolvedPath), async () => {
        fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });

        const buffer = Buffer.from(base64Data, "base64");
        const mode = a.mode || "append"; // "write", "append", or "patch"
        const offset = a.offset !== undefined ? parseInt(a.offset, 10) : null;

        let fd;
        if (mode === "write" && (offset === null || offset === 0)) {
          fd = fs.openSync(resolvedPath, "w");
          fs.writeSync(fd, buffer, 0, buffer.length, 0);
        } else if (offset !== null && offset >= 0) {
          if (!fs.existsSync(resolvedPath)) {
            fd = fs.openSync(resolvedPath, "w+");
          } else {
            fd = fs.openSync(resolvedPath, "r+");
          }
          fs.writeSync(fd, buffer, 0, buffer.length, offset);
        } else {
          fd = fs.openSync(resolvedPath, "a");
          fs.writeSync(fd, buffer, 0, buffer.length, null);
        }
        fs.closeSync(fd);

        const stat = fs.statSync(resolvedPath);
        const chunkSha = crypto.createHash("sha256").update(buffer).digest("hex");

        return ok(JSON.stringify({
          ok: true,
          path: resolvedPath,
          bytesWritten: buffer.length,
          currentFileSize: stat.size,
          sha256: chunkSha
        }, null, 2));
      });
    } catch (e) {
      return err("Binary chunk write failed: " + e.message);
    }
  },

  transfer_file_tunnel: async a => {
    try {
      const action = a.action || "pull"; // "pull" or "push"
      const remoteUrl = (a.remote_url || "").replace(/\/+$/, "");
      if (!remoteUrl) return err("Missing 'remote_url' parameter (e.g. 'https://pc2.kushalneedsmcp.online').");
      let remoteOrigin;
      try { remoteOrigin = new URL(remoteUrl); }
      catch { return err("The remote URL is invalid."); }
      const localRemote = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(remoteOrigin.hostname.toLowerCase()) || isPrivateNetworkIp(remoteOrigin.hostname) || remoteOrigin.hostname.toLowerCase().endsWith(".local");
      if (remoteOrigin.username || remoteOrigin.password || remoteOrigin.search || remoteOrigin.hash ||
          (remoteOrigin.protocol !== "https:" && !(remoteOrigin.protocol === "http:" && localRemote))) {
        return err("Use an HTTPS remote URL, or plain HTTP only for a loopback address. Do not put credentials in the URL.");
      }
      const remoteToken = typeof a.remote_token === "string" ? a.remote_token : "";
      if (!remoteToken) return err("A remote_token is required. Configure the peer key on the source machine; MCPilot will never reuse its own key for another PC.");
      const overwrite = a.overwrite === true;
      const localPath = a.local_path;
      const remotePath = a.remote_path;
      if (!localPath || !remotePath) return err("Both 'local_path' and 'remote_path' are required.");

      const resolvedLocal = path.resolve(localPath);
      const startTime = Date.now();

      if (action === "pull") {
        fs.mkdirSync(path.dirname(resolvedLocal), { recursive: true });
        if (fs.existsSync(resolvedLocal) && !overwrite) return err("Local destination already exists. Set overwrite=true to replace it.");
        const stagedLocal = path.join(path.dirname(resolvedLocal), "." + path.basename(resolvedLocal) + ".mcpilot-pull-" + crypto.randomBytes(10).toString("hex") + ".part");
        const client = remoteOrigin.protocol === "https:" ? https : http;
        const infoUrl = new URL(`${remoteUrl}/api/file-info`);
        infoUrl.searchParams.set("path", remotePath);
        infoUrl.searchParams.set("sha256", "true");
        const remoteInfo = await new Promise((resolve, reject) => {
          let body = "";
          const req = client.get(infoUrl, { agent: remoteOrigin.protocol === "https:" ? PEER_HTTPS_AGENT : PEER_HTTP_AGENT, headers: { Authorization: "Bearer " + remoteToken } }, res => {
            res.on("data", chunk => {
              body += chunk;
              if (body.length > 65536) req.destroy(new Error("Remote file metadata response was too large."));
            });
            res.on("end", () => {
              if (res.statusCode !== 200) return reject(new Error(`Remote metadata check failed with HTTP ${res.statusCode}.`));
              try {
                const info = JSON.parse(body);
                if (!info.ok || !info.isFile || !Number.isSafeInteger(info.size) || !/^[a-f0-9]{64}$/i.test(info.sha256 || "")) {
                  return reject(new Error("Remote file metadata was incomplete; the local file was not changed."));
                }
                resolve({ size: info.size, sha256: info.sha256.toLowerCase() });
              } catch { reject(new Error("Remote file metadata was invalid.")); }
            });
          });
          req.on("error", reject);
          req.setTimeout(a.timeout_ms || 300000, () => req.destroy(new Error("Remote metadata check timed out.")));
        });
        const downloadUrl = `${remoteUrl}/api/download?path=${encodeURIComponent(remotePath)}`;

        const result = await new Promise((resolve, reject) => {
          const req = client.get(downloadUrl, { agent: remoteOrigin.protocol === "https:" ? PEER_HTTPS_AGENT : PEER_HTTP_AGENT, headers: { Authorization: "Bearer " + remoteToken } }, (res) => {
            if (res.statusCode !== 200) {
              let errBody = "";
              res.on("data", c => errBody += c);
              res.on("end", () => reject(new Error(`Remote returned HTTP ${res.statusCode}: ${errBody || res.statusMessage}`)));
              return;
            }
            const totalSizeHeader = res.headers["content-length"];
            const expectedTotal = totalSizeHeader ? parseInt(totalSizeHeader, 10) : null;
            const writeStream = fs.createWriteStream(stagedLocal, { flags: "wx" });
            const hash = crypto.createHash("sha256");
            let bytesReceived = 0;

            res.on("data", chunk => {
              bytesReceived += chunk.length;
              if (bytesReceived > remoteInfo.size) {
                writeStream.destroy(new Error("Remote sent more bytes than its verified file size."));
                res.destroy();
                return;
              }
              hash.update(chunk);
            });

            res.pipe(writeStream);

            writeStream.on("finish", () => {
              const sha256 = hash.digest("hex");
              if (expectedTotal != null && bytesReceived !== expectedTotal) {
                try { fs.unlinkSync(stagedLocal); } catch {}
                reject(new Error("Remote download size did not match its Content-Length; the local destination was preserved."));
                return;
              }
              if (bytesReceived !== remoteInfo.size || !safeEqual(sha256, remoteInfo.sha256)) {
                try { fs.unlinkSync(stagedLocal); } catch {}
                reject(new Error("Remote file changed or failed SHA-256 verification; the local destination was preserved."));
                return;
              }
              resolve({ bytesReceived, expectedTotal, sha256 });
            });
            writeStream.on("error", error => { try { fs.unlinkSync(stagedLocal); } catch {} reject(error); });
            res.on("error", error => { writeStream.destroy(); try { fs.unlinkSync(stagedLocal); } catch {} reject(error); });
            res.on("aborted", () => { writeStream.destroy(new Error("Remote download ended early.")); });
          });
          req.on("error", error => { try { fs.unlinkSync(stagedLocal); } catch {} reject(error); });
          req.setTimeout(a.timeout_ms || 300000, () => {
            req.destroy(new Error("Transfer timed out."));
          });
        });

        try {
          if (fs.existsSync(resolvedLocal) && !overwrite) {
            fs.unlinkSync(stagedLocal);
            return err("Local destination appeared during transfer. It was preserved.");
          }
          replaceFileAtomically(stagedLocal, resolvedLocal);
        } catch (error) {
          try { fs.unlinkSync(stagedLocal); } catch {}
          return err("Download completed but could not commit the local file: " + error.message);
        }

        const elapsedSec = Math.max((Date.now() - startTime) / 1000, 0.001);
        const speedMBs = (result.bytesReceived / (1024 * 1024) / elapsedSec).toFixed(2);
        return ok(`✅ [TUNNEL PULL SUCCESSFUL]\nRemote: ${remoteUrl}\nRemote Path: ${remotePath}\nLocal Path: ${resolvedLocal}\nBytes Received: ${result.bytesReceived.toLocaleString()} bytes (${(result.bytesReceived / (1024 * 1024)).toFixed(2)} MB)\nTransfer Duration: ${elapsedSec.toFixed(2)}s\nAverage Speed: ${speedMBs} MB/s\nSHA-256 Checksum: ${result.sha256}`);
      } else if (action === "push") {
        if (!fs.existsSync(resolvedLocal)) return err(`Local file not found: ${resolvedLocal}`);
        const stat = fs.statSync(resolvedLocal);
        if (stat.isDirectory()) return err(`Local path is a directory. Please compress it with fast_compress first: ${resolvedLocal}`);

        const totalSize = stat.size;
        const chunkSizeMb = Number(a.chunk_size_mb) || 40;
        if (!Number.isFinite(chunkSizeMb) || chunkSizeMb < 1 || chunkSizeMb > 80) return err("chunk_size_mb must be between 1 and 80.");
        const chunkSize = chunkSizeMb * 1024 * 1024;
        const { protocol } = new URL(remoteUrl);
        const client = protocol === "https:" ? https : http;
        const expectedSha = await hashFile(resolvedLocal);
        const transferId = crypto.randomUUID();

        if (totalSize <= chunkSize) {
          const uploadUrl = `${remoteUrl}/api/upload?mode=write`;
          const parsedUploadUrl = new URL(uploadUrl);

          const result = await new Promise((resolve, reject) => {
            const req = client.request({
              hostname: parsedUploadUrl.hostname,
              port: parsedUploadUrl.port || (protocol === "https:" ? 443 : 80),
              path: parsedUploadUrl.pathname + parsedUploadUrl.search,
              method: "POST",
              agent: protocol === "https:" ? PEER_HTTPS_AGENT : PEER_HTTP_AGENT,
              headers: {
                "Content-Type": "application/octet-stream",
                "Content-Length": totalSize,
                "Authorization": "Bearer " + remoteToken,
                "X-Target-Path": remotePath,
                "X-Transfer-Id": transferId,
                "X-Transfer-Final": "true",
                "X-SHA256": expectedSha,
                "X-Confirm-Overwrite": overwrite ? "true" : "false"
              }
            }, (res) => {
              let resBody = "";
              res.on("data", c => resBody += c);
              res.on("end", () => {
                try {
                  const parsed = JSON.parse(resBody);
                  if (res.statusCode >= 200 && res.statusCode < 300 && parsed.ok) {
                    resolve(parsed);
                  } else {
                    reject(new Error(`Remote returned HTTP ${res.statusCode}: ${resBody}`));
                  }
                } catch {
                  reject(new Error(`Remote returned HTTP ${res.statusCode}: ${resBody}`));
                }
              });
            });
            req.on("error", reject);
            const readStream = fs.createReadStream(resolvedLocal, { highWaterMark: 512 * 1024 });
            readStream.pipe(req);
            readStream.on("error", reject);
          });

          const elapsedSec = Math.max((Date.now() - startTime) / 1000, 0.001);
          const speedMBs = (totalSize / (1024 * 1024) / elapsedSec).toFixed(2);
          return ok(`✅ [TUNNEL PUSH SUCCESSFUL]\nLocal: ${resolvedLocal}\nRemote: ${remoteUrl}\nRemote Path: ${remotePath}\nBytes Transferred: ${totalSize.toLocaleString()} bytes (${(totalSize / (1024 * 1024)).toFixed(2)} MB)\nTransfer Duration: ${elapsedSec.toFixed(2)}s\nAverage Speed: ${speedMBs} MB/s\nRemote SHA-256: ${result.sha256}`);
        } else {
          let offset = 0;
          let chunkIndex = 0;
          const totalChunks = Math.ceil(totalSize / chunkSize);

          while (offset < totalSize) {
            const end = Math.min(offset + chunkSize, totalSize);
            const currentChunkLength = end - offset;
            const mode = offset === 0 ? "write" : "append";
            const chunkUploadUrl = `${remoteUrl}/api/upload?mode=${mode}&offset=${offset}`;
            const parsedChunkUrl = new URL(chunkUploadUrl);

            await new Promise((resolve, reject) => {
              const req = client.request({
                hostname: parsedChunkUrl.hostname,
                port: parsedChunkUrl.port || (protocol === "https:" ? 443 : 80),
                path: parsedChunkUrl.pathname + parsedChunkUrl.search,
                method: "POST",
                agent: protocol === "https:" ? PEER_HTTPS_AGENT : PEER_HTTP_AGENT,
                headers: {
                  "Content-Type": "application/octet-stream",
                  "Content-Length": currentChunkLength,
                  "Authorization": "Bearer " + remoteToken,
                  "X-Target-Path": remotePath,
                  "X-Transfer-Id": transferId,
                  "X-Transfer-Final": end >= totalSize ? "true" : "false",
                  "X-SHA256": end >= totalSize ? expectedSha : "",
                  "X-Confirm-Overwrite": overwrite ? "true" : "false"
                }
              }, (res) => {
                let resBody = "";
                res.on("data", c => resBody += c);
                res.on("end", () => {
                  try {
                    const p = JSON.parse(resBody);
                    if (res.statusCode >= 200 && res.statusCode < 300 && p.ok) resolve(p);
                    else reject(new Error(`Chunk ${chunkIndex + 1}/${totalChunks} failed: HTTP ${res.statusCode} ${resBody}`));
                  } catch {
                    reject(new Error(`Chunk ${chunkIndex + 1}/${totalChunks} failed: HTTP ${res.statusCode} ${resBody}`));
                  }
                });
              });
              req.on("error", reject);
              const chunkStream = fs.createReadStream(resolvedLocal, { start: offset, end: end - 1, highWaterMark: 512 * 1024 });
              chunkStream.pipe(req);
              chunkStream.on("error", reject);
            });

            offset = end;
            chunkIndex++;
          }

          const elapsedSec = Math.max((Date.now() - startTime) / 1000, 0.001);
          const speedMBs = (totalSize / (1024 * 1024) / elapsedSec).toFixed(2);
          return ok(`✅ [TUNNEL CHUNKED PUSH SUCCESSFUL]\nLocal: ${resolvedLocal}\nRemote: ${remoteUrl}\nRemote Path: ${remotePath}\nTotal Chunks Sent: ${totalChunks}\nTotal Transferred: ${totalSize.toLocaleString()} bytes (${(totalSize / (1024 * 1024)).toFixed(2)} MB)\nTransfer Duration: ${elapsedSec.toFixed(2)}s\nAverage Speed: ${speedMBs} MB/s`);
        }
      } else {
        return err(`Unknown action: ${action}. Use 'pull' or 'push'.`);
      }
    } catch (e) {
      return err("Tunnel transfer failed: " + e.message);
    }
  },

  fast_compress: async a => {
    try {
      const src = a.source || a.path;
      const dest = a.destination || a.dest;
      if (!src || !dest) return err("Both 'source' and 'destination' parameters are required.");
      const resolvedSrc = path.resolve(src);
      const resolvedDest = path.resolve(dest);
      const blocked = rt.pathPolicy("overwrite", resolvedDest);
      if (blocked) return err(blocked);
      if (!fs.existsSync(resolvedSrc)) return err(`Source path not found: ${resolvedSrc}`);

      fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });
      const stat = fs.statSync(resolvedSrc);
      const isDir = stat.isDirectory();
      const parentDir = isDir ? resolvedSrc : path.dirname(resolvedSrc);
      const startTime = Date.now();
      const tarExe = "C:\\Windows\\System32\\tar.exe";
      let methodUsed = "native-tar";
      const timeoutMs = Math.min(Math.max(Number(a.timeout_ms) || 120000, 1000), 600000);

      if (process.platform === "win32" && fs.existsSync(tarExe)) {
        const ext = path.extname(resolvedDest).toLowerCase();
        const flags = (ext === ".gz" || resolvedDest.endsWith(".tar.gz")) ? "-czf" : "-acf";
        const targetItems = isDir ? (fs.readdirSync(resolvedSrc).length ? fs.readdirSync(resolvedSrc) : ["."]) : [path.basename(resolvedSrc)];
        await execFileAsync(tarExe, [flags, resolvedDest, "-C", parentDir, ...targetItems], { timeout: timeoutMs });
      } else {
        methodUsed = "powershell-zip";
        const srcExpr = isDir ? `(Join-Path '${escapePsString(resolvedSrc)}' '*')` : `'${escapePsString(resolvedSrc)}'`;
        await ps(`Compress-Archive -Path ${srcExpr} -DestinationPath '${escapePsString(resolvedDest)}' -Force`, timeoutMs);
      }

      if (!fs.existsSync(resolvedDest)) return err("Compression command executed but output archive was not created.");
      const outStat = fs.statSync(resolvedDest);
      const elapsedSec = Math.max((Date.now() - startTime) / 1000, 0.001);

      return ok(`✅ [FAST COMPRESS SUCCESSFUL]\nSource: ${resolvedSrc}\nArchive: ${resolvedDest}\nEngine: ${methodUsed}\nArchive Size: ${(outStat.size / (1024 * 1024)).toFixed(2)} MB (${outStat.size.toLocaleString()} bytes)\nDuration: ${elapsedSec.toFixed(2)}s`);
    } catch (e) {
      return err("Fast compress failed: " + e.message);
    }
  },

  fast_extract: async a => {
    try {
      const src = a.source || a.path;
      const dest = a.destination || a.dest;
      if (!src || !dest) return err("Both 'source' and 'destination' parameters are required.");
      const resolvedSrc = path.resolve(src);
      const resolvedDest = path.resolve(dest);
      const blocked = rt.pathPolicy("extract", resolvedDest);
      if (blocked) return err(blocked);
      if (!fs.existsSync(resolvedSrc)) return err(`Source archive not found: ${resolvedSrc}`);

      fs.mkdirSync(resolvedDest, { recursive: true });
      const startTime = Date.now();
      const tarExe = "C:\\Windows\\System32\\tar.exe";
      let methodUsed = "native-tar";
      const timeoutMs = Math.min(Math.max(Number(a.timeout_ms) || 120000, 1000), 600000);

      if (process.platform === "win32" && fs.existsSync(tarExe)) {
        await execFileAsync(tarExe, ["-xf", resolvedSrc, "-C", resolvedDest], { timeout: timeoutMs });
      } else {
        methodUsed = "powershell-zip";
        await ps(`Expand-Archive -LiteralPath '${escapePsString(resolvedSrc)}' -DestinationPath '${escapePsString(resolvedDest)}' -Force`, timeoutMs);
      }

      const elapsedSec = Math.max((Date.now() - startTime) / 1000, 0.001);
      return ok(`✅ [FAST EXTRACT SUCCESSFUL]\nArchive: ${resolvedSrc}\nDestination: ${resolvedDest}\nEngine: ${methodUsed}\nDuration: ${elapsedSec.toFixed(2)}s`);
    } catch (e) {
      return err("Fast extract failed: " + e.message);
    }
  },

  // ── PROCESS & COMMAND ──
  execute_command: async a => {
    try {
      if (typeof a.command !== "string" || !a.command.trim()) return err("Missing 'command' parameter.");
      { const why = rt.commandPolicy(a.command); if (why) return err(why); }
      const wantElevated = (a.elevated || isAdminEnabled()) && process.platform === "win32";
      if (wantElevated && !(await checkIsAdminProcess())) {
        const timeoutMs = typeof a.timeout_ms === "number" && a.timeout_ms > 0 ? Math.min(a.timeout_ms, 600000) : 120000;
        return ok(await ps((a.cwd ? "Set-Location -LiteralPath '" + escapePsString(a.cwd) + "'\n" : "") + a.command, timeoutMs, true));
      }
      const r = await rt.runCommand(a.command, { cwd: a.cwd, shell: a.shell, hardMs: a.timeout_ms, softMs: a.soft_timeout_ms });
      return r.isError ? err(r.text) : ok(r.text);
    } catch (e) { return err(e.message); }
  },
  start_process: async a => { try { if (typeof a.command !== "string" || !a.command.trim()) return err("Missing 'command' parameter."); { const why = rt.commandPolicy(a.command); if (why) return err(why); } if (!((a.elevated || isAdminEnabled()) && process.platform === "win32" && !isProcAdminCached)) { const s = rt.startSession(a.command, { cwd: a.cwd, shell: a.shell, hardMs: a.max_runtime_ms || 3600000, interactive: true }); await rt.waitSession(s, Math.min(Math.max(Number(a.timeout_ms) || 5000, 0), 30000), { quietMs: 400 }); return ok(rt.statusLine(s) + "\n" + rt.takeUnread(s)); } const m = startManagedProcess(a.command, a.cwd, a.elevated); await sleep(Math.min(a.timeout_ms || 5000, 5000)); return ok(`PID ${m.pid} (Elevated: ${m.elevated})\nOutput:\n${formatManagedOutput(m)}`); } catch (e) { return err(e.message); } },
  read_process_output: async a => { const s = rt.getSession(a.pid); if (s) return ok(await rt.readText(s, a)); const m = processes.get(a.pid); if (!m) return err(rt.noSuchPid(a.pid)); await sleep(Math.min(Math.max(Number(a.timeout_ms) || 5000, 0), 30000)); return ok(`[PID ${a.pid}]\n${formatManagedOutput(m)}`); },
  interact_with_process: async a => { const s = rt.getSession(a.pid); if (s) return ok(await rt.interact(s, a)); const m = processes.get(a.pid); if (!m) return err(rt.noSuchPid(a.pid)); const before = m.output; m.process.stdin?.write(a.input + "\n"); await sleep(Math.min(Math.max(Number(a.timeout_ms) || 5000, 0), 30000)); const delta = m.output.startsWith(before) ? m.output.slice(before.length) : m.output; return ok(formatManagedOutput(m, delta)); },
  force_terminate: async a => { const s = rt.getSession(a.pid); if (s) { rt.killSession(a.pid); await rt.waitSession(s, 3000); return ok("Terminated process tree " + a.pid + ": " + rt.statusLine(s)); } const m = processes.get(a.pid); if (!m) return err(rt.noSuchPid(a.pid)); rt.killProcessTree(m.process.pid); processes.delete(a.pid); return ok(`Terminated ${a.pid}`); },
  list_sessions: async () => { const s = [...rt.listSessions(), ...[...processes.values()].map(p => `PID ${p.pid}: "${p.command.substring(0, 50)}" (legacy, ${Math.round((Date.now() - p.startedAt) / 1000)}s, Elevated: ${p.elevated})`)]; return ok(s.length ? s.join("\n") : "No sessions."); },
  list_processes: async a => {
    if (a.detailed) {
      const processName = a.name ? `-Name '${escapePsString(a.name)}'` : "";
      const r = await ps(`Get-Process ${processName} | Select-Object Id,ProcessName,@{N='CPU_s';E={[math]::Round($_.CPU,1)}},@{N='RAM_MB';E={[math]::Round($_.WorkingSet64/1MB,1)}},MainWindowTitle | Sort-Object RAM_MB -Descending | Out-String`);
      return ok(r);
    }
    if (rt.hasNativeHelper()) {
      try { return ok(await rt.runNative("process_list", { name: a.name ? String(a.name) : "" })); } catch {}
    }
    const r = await execAsync(process.platform === "win32" ? "tasklist /fo csv /nh" : "ps aux");
    return ok(r.stdout);
  },
  kill_process: async a => { const pid = Number(a.pid); if (!Number.isSafeInteger(pid) || pid < 1) return err("pid must be a positive integer."); if (rt.protectedPid(pid)) return err("Refused: that is MCPilot's own process (server or watchdog)."); const r = process.platform === "win32" ? await ps(`$p = Get-Process -Id ${pid} -ErrorAction Stop; if (@('csrss','wininit','winlogon','lsass','smss','services','System','cloudflared') -contains $p.ProcessName) { throw ('Refused: protected process ' + $p.ProcessName) }; Stop-Process -Id ${pid} -Force`, 0, isAdminEnabled()) : (await execFileAsync("kill", ["-9", String(pid)])).stdout; return ok(r); },

  // ── SYSTEM ──
  system_info: async () => {
    const activeAdmin = isAdminEnabled();
    if (rt.hasNativeHelper()) {
      try {
        const nat = await rt.runNative("system_info");
        return ok(JSON.stringify({
          platform: process.platform,
          arch: nat.arch || process.arch,
          hostname: nat.hostname || os.hostname(),
          os: os.type() + " " + os.release(),
          cpus: nat.cpus || os.cpus().length,
          cpuModel: os.cpus()[0]?.model,
          totalMemory: (nat.totalMemoryGB ?? Math.round(os.totalmem() / 1073741824)) + " GB",
          freeMemory: (nat.freeMemoryGB ?? Math.round(os.freemem() / 1073741824)) + " GB",
          uptime: (nat.uptimeHours ?? Math.round(os.uptime() / 3600)) + "h",
          user: nat.user || os.userInfo().username,
          homedir: os.homedir(),
          adminModeEnabled: activeAdmin,
          processElevated: !!nat.elevated,
          engine: "rust-native"
        }, null, 2));
      } catch {}
    }
    return ok(JSON.stringify({ platform: process.platform, arch: process.arch, hostname: os.hostname(), os: os.type() + " " + os.release(), cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model, totalMemory: Math.round(os.totalmem() / 1073741824) + " GB", freeMemory: Math.round(os.freemem() / 1073741824) + " GB", uptime: Math.round(os.uptime() / 3600) + "h", user: os.userInfo().username, homedir: os.homedir(), adminModeEnabled: activeAdmin, processElevated: !!isProcAdminCached }, null, 2));
  },
  network_info: async () => { const n = os.networkInterfaces(); const r = []; for (const [name, addrs] of Object.entries(n)) if (addrs) for (const a of addrs) r.push(`${name}: ${a.address} (${a.family})`); return ok(r.join("\n")); },
  clipboard_control: async a => {
    try {
      const action = a.action || "read";
      if (action === "read") {
        if (rt.hasNativeHelper()) {
          try { const r = await rt.runNative("clipboard_read"); return ok(r || "(empty)"); } catch {}
        }
        const r = await ps("Get-Clipboard -Raw"); return ok(r || "(empty)");
      }
      if (action === "write") {
        if (typeof a.text !== "string") return err("text parameter is required for write action.");
        return await rt.withLock("desktop", async () => {
          if (rt.hasNativeHelper()) {
            try { return ok(await rt.runNative("clipboard_write", { text: a.text })); } catch {}
          }
          await ps(`Set-Clipboard -Value '${escapePsString(a.text)}'`);
          return ok("Clipboard updated");
        });
      }
      return err(`Unknown action: ${action}. Use: read, write`);
    } catch (e) { return err(e.message); }
  },
  open_url: async a => { try { const target = new URL(String(a.url || "")); if (!["http:", "https:"].includes(target.protocol)) return err("Only HTTP or HTTPS URLs can be opened."); const program = process.platform === "win32" ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open"; await execFileAsync(program, [target.href], { timeout: 10000 }); return ok(`Opened ${target.href}`); } catch (e) { return err(e.message); } },
  open_file: async a => { try { if (!a.path) return err("path is required."); const target = path.resolve(a.path); const program = process.platform === "win32" ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open"; await execFileAsync(program, [target], { timeout: 10000 }); return ok(`Opened ${target}`); } catch (e) { return err(e.message); } },
  notification: async a => { try { const title = String(a.title || "MCPilot"), message = String(a.message || ""); if (process.platform === "win32") await ps(`Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.MessageBox]::Show('${escapePsString(message)}','${escapePsString(title)}') | Out-Null`, 15000); else if (process.platform === "darwin") { const appleQuote = value => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"'); await execFileAsync("osascript", ["-e", `display notification "${appleQuote(message)}" with title "${appleQuote(title)}"`], { timeout: 10000 }); } else await execFileAsync("notify-send", [title, message], { timeout: 10000 }); return ok("Notification displayed."); } catch (e) { return err(e.message); } },
  screenshot: async a => { try { const output = path.resolve(a.output_path || path.join(os.tmpdir(), `screenshot-${Date.now()}.png`)); const blocked = rt.pathPolicy("overwrite", output); if (blocked) return err(blocked); fs.mkdirSync(path.dirname(output), { recursive: true }); if (process.platform === "win32") { if (rt.hasNativeHelper()) { try { return ok(await rt.runNative("screenshot", { path: output }, 20000)); } catch {} } await ps(`Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $bmp=New-Object System.Drawing.Bitmap($b.Width,$b.Height); $g=[System.Drawing.Graphics]::FromImage($bmp); try{$g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size);$bmp.Save('${escapePsString(output)}')}finally{$g.Dispose();$bmp.Dispose()}`, 30000); } else if (process.platform === "darwin") await execFileAsync("screencapture", [output], { timeout: 30000 }); else await execFileAsync("scrot", [output], { timeout: 30000 }); return ok(`Screenshot saved to ${output}`); } catch (e) { return err(e.message); } },

  // ── GIT ──
  git_control: async a => {
    try {
      if (!a.path) return err("path is required.");
      const cwd = path.resolve(a.path);
      const action = String(a.action || "status").toLowerCase();
      if (action === "status") {
        const r1 = await execFileAsync("git", ["status", "--porcelain=v1"], { cwd });
        const r2 = await execFileAsync("git", ["branch", "--show-current"], { cwd });
        return ok(`Branch: ${r2.stdout.trim()}\n\n${r1.stdout || "(clean)"}`);
      }
      if (action === "log") {
        const limit = Math.min(200, Math.max(1, parseInt(a.limit, 10) || 10));
        const r = await execFileAsync("git", ["log", "--oneline", `-${limit}`], { cwd });
        return ok(r.stdout || "(no commits)");
      }
      if (action === "diff") {
        const r = await execFileAsync("git", ["diff", "--stat"], { cwd });
        return ok(r.stdout || "(no unstaged diff)");
      }
      if (action === "branch") {
        const r = await execFileAsync("git", ["branch", "-a"], { cwd });
        return ok(r.stdout || "(no branches)");
      }
      return err(`Unknown action: ${action}. Use: status, log, diff, branch`);
    } catch (e) { return err(e.message); }
  },

  // ── ARCHIVE ──
  zip_create: async a => {
    try {
      if (!a.source || !a.destination) return err("source and destination are required.");
      const source = path.resolve(a.source), destination = path.resolve(a.destination);
      const secWhy = rt.secretReadPolicy("archive", source);
      if (secWhy) return err(secWhy);
      const blocked = rt.pathPolicy("overwrite", destination);
      if (blocked) return err(blocked);
      if (!fs.existsSync(source)) return err("source does not exist.");
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      const isDir = fs.statSync(source).isDirectory();
      if (process.platform === "win32") {
        const pathExpr = isDir ? `(Join-Path '${escapePsString(source)}' '*')` : `'${escapePsString(source)}'`;
        await ps(`Compress-Archive -Path ${pathExpr} -DestinationPath '${escapePsString(destination)}' -Force`, 120000);
      } else {
        await execFileAsync("zip", isDir ? ["-r", destination, "."] : [destination, path.basename(source)], { cwd: isDir ? source : path.dirname(source), timeout: 120000 });
      }
      return ok(`Created ${destination}`);
    } catch (e) { return err(e.message); }
  },
  zip_extract: async a => {
    try {
      if (!a.source || !a.destination) return err("source and destination are required.");
      const source = path.resolve(a.source), destination = path.resolve(a.destination);
      const blocked = rt.pathPolicy("extract", destination);
      if (blocked) return err(blocked);
      await fs.promises.mkdir(destination, { recursive: true });
      if (process.platform === "win32") await ps(`Expand-Archive -LiteralPath '${escapePsString(source)}' -DestinationPath '${escapePsString(destination)}' -Force`, 120000);
      else await execFileAsync("unzip", ["-o", source, "-d", destination], { timeout: 120000 });
      return ok(`Extracted to ${destination}`);
    } catch (e) { return err(e.message); }
  },

  // ── UTILITY ──
  http_request: async a => {
    let timer;
    try {
      const target = new URL(a.url);
      if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) return err("Only HTTP or HTTPS URLs without embedded credentials are supported.");
      const hostClean = target.hostname.toLowerCase().replace(/^\[|\]$/g, "");
      const selfPort = ACTIVE_HTTP_PORT;
      const wdPort = Number(process.env.MCPILOT_WATCHDOG_PORT) || 27878;
      const targetPort = Number(target.port || (target.protocol === "https:" ? 443 : 80));
      if (hostClean === "169.254.169.254" || hostClean === "fd00:ec2::254" || hostClean === "metadata.google.internal") {
        return err("Refused: cloud metadata endpoints are blocked by SSRF policy.");
      }
      if (isLoopback(hostClean) && (targetPort === wdPort || targetPort === 20241 || (targetPort === selfPort && /^\/(?:api\/session|api\/admin|authorize)/.test(target.pathname)))) {
        return err("Refused: internal supervisor and auth routes cannot be targeted via http_request.");
      }
      const method = String(a.method || "GET").toUpperCase();
      if (!/^[A-Z]{3,10}$/.test(method)) return err("Invalid HTTP method.");
      const headers = a.headers && typeof a.headers === "object" && !Array.isArray(a.headers) ? a.headers : {};
      if (Object.keys(headers).length > 50) return err("At most 50 HTTP headers are allowed.");
      if (a.body != null && String(a.body).length > 1024 * 1024) return err("Request body exceeds the 1 MB limit.");
      const controller = new AbortController();
      timer = setTimeout(() => controller.abort(), Math.min(Math.max(Number(a.timeout_ms) || 30000, 1000), 120000));
      const response = await fetch(target, { method, headers, body: ["GET", "HEAD"].includes(method) ? undefined : a.body, signal: controller.signal, redirect: "follow" });
      const body = await readResponseTextBounded(response, 2 * 1024 * 1024);
      return ok(`HTTP ${response.status} ${response.statusText}\n${response.url}\n\n${body}`);
    } catch (e) { return err("HTTP request failed: " + e.message); }
    finally { if (timer) clearTimeout(timer); }
  },
  download_file: async a => {
    let timer;
    let tempPath = "";
    try {
      const destination = path.resolve(a.destination || "");
      if (!a.url || !a.destination) return err("Both url and destination are required.");
      await fs.promises.mkdir(path.dirname(destination), { recursive: true });
      tempPath = path.join(path.dirname(destination), "." + path.basename(destination) + ".mcpilot-download-" + crypto.randomBytes(8).toString("hex") + ".part");
      const target = new URL(a.url);
      if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) return err("Only HTTP or HTTPS URLs without embedded credentials are supported.");
      const controller = new AbortController();
      timer = setTimeout(() => controller.abort(), Math.min(Math.max(Number(a.timeout_ms) || 60000, 1000), 300000));
      const response = await fetchPublicResponse(target, { signal: controller.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const maxBytes = Math.max(1, Number(process.env.MCPILOT_MAX_DOWNLOAD_BYTES) || 20 * 1024 * 1024 * 1024);
      const declared = Number(response.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > maxBytes) throw new Error("Download exceeds MCPILOT_MAX_DOWNLOAD_BYTES.");
      const hash = crypto.createHash("sha256");
      let bytes = 0;
      const meter = new Transform({ transform(chunk, encoding, callback) {
        bytes += chunk.length;
        if (bytes > maxBytes) { callback(new Error("Download exceeded MCPILOT_MAX_DOWNLOAD_BYTES.")); return; }
        hash.update(chunk);
        callback(null, chunk);
      } });
      const source = response.body ? Readable.fromWeb(response.body) : Readable.from([]);
      await pipeline(source, meter, fs.createWriteStream(tempPath, { flags: "wx" }));
      replaceFileAtomically(tempPath, destination);
      tempPath = "";
      return ok(JSON.stringify({ downloaded: true, destination, bytes, sha256: hash.digest("hex") }, null, 2));
    } catch (e) { return err("Download failed: " + e.message); }
    finally {
      if (timer) clearTimeout(timer);
      if (tempPath) try { await fs.promises.unlink(tempPath); } catch {}
    }
  },
  ping: async () => ok(`pong ${new Date().toISOString()}`),

  // ── CODE ANALYSIS ──
  count_lines: async a => { try { let total = 0, blank = 0, comment = 0; const byExt = {}; function countFile(f) { const c = fs.readFileSync(f, "utf-8"); const l = c.split("\n"); total += l.length; for (const l2 of l) { const t = l2.trim(); if (!t) blank++; else if (t.startsWith("//") || t.startsWith("#") || t.startsWith("/*") || t.startsWith("*")) comment++; } const e = path.extname(f).toLowerCase(); byExt[e] = (byExt[e] || 0) + l.length; } function scan(d) { for (const n of fs.readdirSync(d)) { if ([".git", "node_modules", "__pycache__", ".venv", "bin", "obj"].includes(n)) continue; const f = path.join(d, n); try { const s = fs.statSync(f); if (s.isDirectory()) scan(f); else if (/\.(js|ts|py|cs|cpp|c|java|go|rs|rb|php|html|css|json|md|txt|sh|ps1|bat|cjs|mjs|jsx|tsx|yml|yaml|vbs)$/i.test(n)) countFile(f); } catch {} } } const s = fs.statSync(a.path); if (s.isFile()) countFile(a.path); else if (s.isDirectory()) scan(a.path); else return err("Path is neither file nor directory"); return ok(JSON.stringify({ path: a.path, totalLines: total, blankLines: blank, commentLines: comment, codeLines: total - blank - comment, byExtension: byExt }, null, 2)); } catch (e) { return err(e.message); } },
  find_functions: async a => {
    try {
      const content = fs.readFileSync(a.path, "utf-8");
      const ext = path.extname(a.path).toLowerCase();
      let pattern;
      if (ext === ".py") pattern = /^(async\s+)?def\s+(\w+)/gm;
      else if ([".js", ".cjs", ".mjs", ".jsx", ".ts", ".tsx"].includes(ext)) pattern = /^(export\s+)?(async\s+)?function\s+(\w+)|(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?\(/gm;
      else if (ext === ".ps1") pattern = /^(\s*)(?:function)\s+([\w-]+)/gim;
      else if (ext === ".cs" || ext === ".java") pattern = /(public|private|protected|static)\s+.*?\s+(\w+)\s*\(/g;
      else return err("Unsupported file type: " + ext);
      const funcs = [];
      let m;
      while ((m = pattern.exec(content)) !== null) {
        const lineNum = content.substring(0, m.index).split("\n").length;
        const name = m[3] || m[4] || m[2] || "anonymous";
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
      else if ([".js", ".cjs", ".mjs", ".jsx", ".ts", ".tsx"].includes(ext)) pattern = /^(?:import\s+.+from\s+['"](.+)['"];?|.*\brequire\(\s*['"][^'"]+['"]\s*\).*)$/gm;
      else if (ext === ".cs") pattern = /^using\s+([^;]+);$/gm;
      else if (ext === ".java" || ext === ".go") pattern = /^import\s+([^;]+);?$/gm;
      else return err("Unsupported file type: " + ext);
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

  // ── WINDOWS APPS & UTILITIES ──
  app_control: async a => {
    try {
      const action = a.action || "launch";
      if (action === "list") {
        if (rt.hasNativeHelper()) {
          try { const r = await rt.runNative("app_list"); return ok(r || "No apps with windows found"); } catch {}
        }
        const r = await ps(`Get-Process | Where-Object {$_.MainWindowTitle -ne ""} | Select-Object Id,ProcessName,MainWindowTitle | Format-Table -AutoSize | Out-String`); return ok(r || "No apps with windows found");
      }
      return await rt.withLock("desktop", async () => {
        if (action === "launch") { if (!a.path) return err("path is required."); const target = path.resolve(a.path); const elev = ((a.elevated || isAdminEnabled()) && !(await checkIsAdminProcess())) ? "-Verb RunAs" : ""; const r = await ps(`Start-Process -FilePath '${escapePsString(target)}' ${elev} -PassThru | Select-Object Id,ProcessName | Format-List`, 0, false); return ok(`Launched: ${target}\n${r}`); }
        if (["focus", "close"].includes(action)) {
          if (!a.title) return err("title is required.");
          if (rt.hasNativeHelper()) {
            try { return ok(await rt.runNative("app_action", { action, title: String(a.title) })); } catch {}
          }
          const title = escapePsString(a.title); const close = action === "close"; const r = await ps(`if (-not ('MCPilotWin32' -as [type])) { Add-Type 'using System;using System.Runtime.InteropServices;public class MCPilotWin32{[DllImport("user32.dll")]public static extern bool SetForegroundWindow(IntPtr h);[DllImport("user32.dll")]public static extern bool ShowWindowAsync(IntPtr h,int c);[DllImport("user32.dll")]public static extern bool PostMessage(IntPtr h,uint m,IntPtr w,IntPtr l);}' }; $title='*${title}*'; $w=Get-Process|Where-Object{$_.MainWindowHandle -ne [IntPtr]::Zero -and $_.MainWindowTitle -like $title}|Select-Object -First 1; if($w){${close ? "Stop-Process -Id $w.Id -Force; 'Closed'" : "[MCPilotWin32]::ShowWindowAsync($w.MainWindowHandle,9)|Out-Null; [MCPilotWin32]::SetForegroundWindow($w.MainWindowHandle)|Out-Null; 'Focused: ' + $w.MainWindowTitle"}}else{'Window not found'}`); return ok(r);
        }
        return err(`Unknown action: ${action}. Use: launch, list, focus, close`);
      });
    } catch (e) { return err(e.message); }
  },
  window_management: async a => {
    try {
      const action = a.action || "list";
      if (action === "list") {
        if (rt.hasNativeHelper()) {
          try { const r = await rt.runNative("window_list"); return ok(r || "No windows found"); } catch {}
        }
        const r = await ps(`Add-Type -AssemblyName UIAutomationClient; $root=[System.Windows.Automation.AutomationElement]::RootElement; $cond=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Window); $wins=$root.FindAll([System.Windows.Automation.TreeScope]::Children,$cond); $wins | ForEach-Object { try { "$($_.Current.ProcessId)|$($_.Current.Name)|$($_.Current.ClassName)" } catch {} } | Out-String`); return ok(r || "No windows found");
      }
      if (["focus", "minimize", "maximize", "close"].includes(action)) {
        if (!a.title) return err("title is required.");
        return await rt.withLock("desktop", async () => {
          if (rt.hasNativeHelper()) {
            try { return ok(await rt.runNative("window_action", { action, title: String(a.title) })); } catch {}
          }
          const title = escapePsString(a.title);
          const past = action === "focus" ? "focused" : action === "close" ? "closed" : (action + "d");
          const r = await ps(`if (-not ('MCPilotWin32' -as [type])) { Add-Type @"
using System;using System.Runtime.InteropServices;public class MCPilotWin32{[DllImport("user32.dll")]public static extern bool SetForegroundWindow(IntPtr h);[DllImport("user32.dll")]public static extern bool ShowWindowAsync(IntPtr h,int c);[DllImport("user32.dll")]public static extern bool PostMessage(IntPtr h,uint m,IntPtr w,IntPtr l);}
"@ }; $title='*${title}*'; $w=Get-Process|Where-Object{$_.MainWindowHandle -ne [IntPtr]::Zero -and $_.MainWindowTitle -like $title}|Select-Object -First 1; if($w){ $h=$w.MainWindowHandle; ${action === "focus" ? '[MCPilotWin32]::ShowWindowAsync($h,9)|Out-Null; [MCPilotWin32]::SetForegroundWindow($h)' : action === "minimize" ? '[MCPilotWin32]::ShowWindowAsync($h,6)' : action === "maximize" ? '[MCPilotWin32]::ShowWindowAsync($h,3)' : '[MCPilotWin32]::PostMessage($h,0x0010,[IntPtr]::Zero,[IntPtr]::Zero)'} | Out-Null; '${past}: ' + $w.MainWindowTitle }else{'Window not found'}`);
          return ok(r);
        });
      }
      return err(`Unknown action: ${action}. Use: list, focus, minimize, maximize, close`);
    } catch (e) { return err(e.message); }
  },
  keyboard: async a => {
    try {
      const action = a.action || "type";
      return await rt.withLock("desktop", async () => {
        if (action === "type") {
          if (rt.hasNativeHelper()) {
            try { return ok(await rt.runNative("keyboard", { action: "type", text: String(a.text || "").slice(0, 10000) })); } catch {}
          }
          const text = String(a.text || "").slice(0, 10000).replace(/[+^%~(){}[\]]/g, "{$&}"); await ps(`Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('${escapePsString(text)}')`, 15000); return ok("Keyboard text sent.");
        }
        if (action === "press") {
          const keys = String(a.keys || ""); if (!keys || keys.length > 100 || /[\r\n]/.test(keys)) return err("keys must be a short single-line SendKeys sequence.");
          if (rt.hasNativeHelper()) {
            try { return ok(await rt.runNative("keyboard", { action: "press", keys })); } catch {}
          }
          await ps(`Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('${escapePsString(keys)}')`, 15000); return ok("Keyboard shortcut sent.");
        }
        return err(`Unknown action: ${action}. Use: type, press`);
      });
    } catch (e) { return err(e.message); }
  },
  mouse: async a => {
    try {
      const action = a.action || "click", x = Number(a.x) || 0, y = Number(a.y) || 0, button = a.button || "left";
      if (!Number.isInteger(x) || !Number.isInteger(y) || Math.abs(x) > 32768 || Math.abs(y) > 32768) return err("x and y must be integer screen coordinates within ±32768.");
      if (!["click", "move"].includes(action) || !["left", "right"].includes(button)) return err("Use action click or move, and button left or right.");
      return await rt.withLock("desktop", async () => {
        if (rt.hasNativeHelper()) {
          try { return ok(await rt.runNative("mouse", { action, x, y, button })); } catch {}
        }
        const r = await ps(`if (-not ('MCPilotMouse' -as [type])) { Add-Type @"
using System;using System.Runtime.InteropServices;public class MCPilotMouse{
  [DllImport("user32.dll")]public static extern bool SetCursorPos(int x,int y);
  [DllImport("user32.dll")]public static extern void mouse_event(uint dwFlags,uint dx,uint dy,uint cButtons,UIntPtr dwExtraInfo);
}
"@ }; [MCPilotMouse]::SetCursorPos(${x},${y}) | Out-Null; ${action === "move" ? "" : (button === "right" ? "[MCPilotMouse]::mouse_event(0x08,0,0,0,[UIntPtr]::Zero);[MCPilotMouse]::mouse_event(0x10,0,0,0,[UIntPtr]::Zero);" : "[MCPilotMouse]::mouse_event(0x02,0,0,0,[UIntPtr]::Zero);[MCPilotMouse]::mouse_event(0x04,0,0,0,[UIntPtr]::Zero);")} '${action} at (${x},${y})'`);
        return ok(r);
      });
    } catch (e) { return err(e.message); }
  },
  ui_tree: async a => { try { const title = escapePsString(a.window_title || ""); if (!title) return err("window_title is required."); const r = await ps(`$title='*${title}*'; Add-Type -AssemblyName UIAutomationClient; $root=[System.Windows.Automation.AutomationElement]::RootElement; $wins=$root.FindAll([System.Windows.Automation.TreeScope]::Children,(New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Window))); $win=$wins|Where-Object{try{$_.Current.Name -like $title}catch{$false}}|Select-Object -First 1; if(!$win){throw 'Window not found'}; $tree=$win.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)|Select-Object -First 500; $tree|ForEach-Object{try{"$($_.Current.ControlType.ProgrammaticName)|$($_.Current.Name)|$($_.Current.ClassName)"}catch{}}|Out-String`); return ok(r || "No elements found"); } catch (e) { return err(e.message); } },
  ui_find: async a => { try { const title = escapePsString(a.window_title || ""), name = escapePsString(a.name || ""), controlType = escapePsString(a.control_type || ""); if (!title) return err("window_title is required."); const r = await ps(`$title='*${title}*'; $name='*${name}*'; $controlType='*${controlType}*'; Add-Type -AssemblyName UIAutomationClient; $root=[System.Windows.Automation.AutomationElement]::RootElement; $wins=$root.FindAll([System.Windows.Automation.TreeScope]::Children,(New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Window))); $win=$wins|Where-Object{try{$_.Current.Name -like $title}catch{$false}}|Select-Object -First 1; if(!$win){throw 'Window not found'}; $tree=$win.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition); $results=@(); foreach($e in $tree){try{if((!$name -or $e.Current.Name -like $name) -and (!$controlType -or $e.Current.ControlType.ProgrammaticName -like $controlType)){$r=$e.Current.BoundingRectangle;$results+="$($e.Current.ControlType.ProgrammaticName)|$($e.Current.Name)|L:$($r.X) T:$($r.Y) W:$($r.Width) H:$($r.Height)";if($results.Count -ge 200){break}}}catch{}}; $results -join [Environment]::NewLine`); return ok(r || "No matching elements"); } catch (e) { return err(e.message); } },
  ui_click: async a => { try { const title = escapePsString(a.window_title || ""), name = escapePsString(a.name || ""), controlType = escapePsString(a.control_type || ""); if (!title || !name) return err("window_title and name are required."); const r = await ps(`$title='*${title}*'; $name='*${name}*'; $controlType='*${controlType}*'; Add-Type -AssemblyName UIAutomationClient; $root=[System.Windows.Automation.AutomationElement]::RootElement; $wins=$root.FindAll([System.Windows.Automation.TreeScope]::Children,(New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Window))); $win=$wins|Where-Object{try{$_.Current.Name -like $title}catch{$false}}|Select-Object -First 1; if(!$win){throw 'Window not found'}; $tree=$win.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition); $target=$tree|Where-Object{try{$_.Current.Name -like $name -and (!$controlType -or $_.Current.ControlType.ProgrammaticName -like $controlType)}catch{$false}}|Select-Object -First 1; if(!$target){throw 'Element not found'}; try{$ip=$target.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern);$ip.Invoke();'Clicked'}catch{throw 'Element does not support the Invoke pattern'}`); return ok(r); } catch (e) { return err(e.message); } },
  ui_read: async a => { try { const title = escapePsString(a.window_title || ""); if (!title) return err("window_title is required."); const r = await ps(`$title='*${title}*'; Add-Type -AssemblyName UIAutomationClient; $root=[System.Windows.Automation.AutomationElement]::RootElement; $wins=$root.FindAll([System.Windows.Automation.TreeScope]::Children,(New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Window))); $win=$wins|Where-Object{try{$_.Current.Name -like $title}catch{$false}}|Select-Object -First 1; if(!$win){throw 'Window not found'}; $tree=$win.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition); $results=@(); foreach($e in $tree){try{$v=$e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern);$val=$v.Current.Value}catch{$val=''};if($val){try{$results+="$($e.Current.ControlType.ProgrammaticName)|$($e.Current.Name)|Value: $val"}catch{};if($results.Count -ge 300){break}}}; $results -join [Environment]::NewLine`); return ok(r || "No readable elements"); } catch (e) { return err(e.message); } },

  registry_get: async a => { try { if (!a.path) return err("path is required."); const r = await ps(`Get-ItemProperty -LiteralPath '${escapePsString(a.path)}' -ErrorAction SilentlyContinue | Select-Object * -ExcludeProperty PS* | Format-List | Out-String`); return ok(r || "Key not found or empty"); } catch (e) { return err(e.message); } },
  registry_set: async a => { try { const type = String(a.type || "String"); if (!a.path || !a.name || a.value === undefined || !["String", "ExpandString", "Binary", "DWord", "MultiString", "QWord"].includes(type)) return err("path, name, value, and a supported registry type are required."); const p = escapePsString(a.path), n = escapePsString(a.name), v = escapePsString(a.value); const r = await ps(`New-Item -Path '${p}' -Force | Out-Null; New-ItemProperty -LiteralPath '${p}' -Name '${n}' -Value '${v}' -PropertyType ${type} -Force | Out-Null; 'Registry value saved.'`, 0, isAdminEnabled()); return ok(r); } catch (e) { return err(e.message); } },
  registry_delete: async a => { try { if (!a.path || !a.name) return err("path and name are required."); const r = await ps(`Remove-ItemProperty -LiteralPath '${escapePsString(a.path)}' -Name '${escapePsString(a.name)}' -ErrorAction Stop; 'Registry value deleted.'`, 0, isAdminEnabled()); return ok(r); } catch (e) { return err(e.message); } },
  service_list: async a => { try { const name = a.name ? `-Name '${escapePsString(a.name)}'` : ""; const r = await ps(`Get-Service ${name} | Select-Object Name,DisplayName,Status,StartType | Format-Table -AutoSize | Out-String`); return ok(r); } catch (e) { return err(e.message); } },
  service_start: async a => { try { if (!a.name) return err("name is required."); const r = await ps(`Start-Service -Name '${escapePsString(a.name)}' -PassThru | Select-Object Name,Status | Format-List`, 0, isAdminEnabled()); return ok(r); } catch (e) { return err(e.message); } },
  service_stop: async a => { try { if (!a.name) return err("name is required."); const r = await ps(`Stop-Service -Name '${escapePsString(a.name)}' -PassThru -Force | Select-Object Name,Status | Format-List`, 0, isAdminEnabled()); return ok(r); } catch (e) { return err(e.message); } },
  env_get: async a => { try { const scope = String(a.scope || "User"); if (!["Process", "User", "Machine"].includes(scope)) return err("scope must be Process, User, or Machine."); if (a.name) { const r = await ps(`[Environment]::GetEnvironmentVariable('${escapePsString(a.name)}','${scope}')`); return ok(`${a.name}=${r || "(not set)"}`); } const r = await ps(`[Environment]::GetEnvironmentVariables('${scope}') | Format-Table -AutoSize | Out-String`); return ok(r); } catch (e) { return err(e.message); } },
  env_set: async a => { try { const scope = String(a.scope || "User"); if (!a.name || !["Process", "User", "Machine"].includes(scope)) return err("name is required and scope must be Process, User, or Machine."); const r = await ps(`[Environment]::SetEnvironmentVariable('${escapePsString(a.name)}','${escapePsString(a.value)}','${scope}'); 'Environment variable saved.'`, 0, isAdminEnabled()); return ok(r); } catch (e) { return err(e.message); } },
  scheduled_task_list: async a => { try { const name = a.task_name ? `-TaskName '${escapePsString(a.task_name)}'` : ""; const r = await ps(`Get-ScheduledTask ${name} | Select-Object TaskName,State,TaskPath | Format-Table -AutoSize | Out-String`); return ok(r); } catch (e) { return err(e.message); } },
  scheduled_task_create: async a => { try { const trigger = String(a.trigger || "logon").toLowerCase(); const triggerExpression = trigger === "startup" ? "New-ScheduledTaskTrigger -AtStartup" : trigger === "daily" ? "New-ScheduledTaskTrigger -Daily -At 9am" : trigger === "logon" ? "New-ScheduledTaskTrigger -AtLogOn" : ""; if (!a.name || !a.command || !triggerExpression) return err("name and command are required; trigger must be logon, startup, or daily."); const r = await ps(`$a=New-ScheduledTaskAction -Execute '${escapePsString(a.command)}'; $t=${triggerExpression}; Register-ScheduledTask -TaskName '${escapePsString(a.name)}' -Action $a -Trigger $t -Force | Select-Object TaskName,State`, 0, isAdminEnabled()); return ok(r); } catch (e) { return err(e.message); } },
  installed_apps: async () => { try { const r = await ps(`Get-ItemProperty HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*,HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\* -ErrorAction SilentlyContinue | Where-Object {$_.DisplayName} | Select-Object DisplayName,DisplayVersion,Publisher | Sort-Object DisplayName | Format-Table -AutoSize | Out-String`); return ok(r); } catch (e) { return err(e.message); } },
  battery_info: async () => { try { const r = await ps(`Get-CimInstance -ClassName Win32_Battery | Select-Object EstimatedChargeRemaining,BatteryStatus,EstimatedRunTime | Format-List | Out-String`); return ok(r || "No battery found"); } catch (e) { return err(e.message); } },
  display_info: async () => { try { if (rt.hasNativeHelper()) { try { return ok(await rt.runNative("display_info")); } catch {} } const r = await ps(`Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Screen]::AllScreens | ForEach-Object {"$($_.DeviceName): $($_.Bounds.Width)x$($_.Bounds.Height) at ($($_.Bounds.X),$($_.Bounds.Y)) Primary=$($_.Primary)"} | Out-String`); return ok(r); } catch (e) { return err(e.message); } },
  network_connections: async () => { try { const r = await ps(`Get-NetTCPConnection -State Established | Select-Object LocalAddress,LocalPort,RemoteAddress,RemotePort,OwningProcess | Format-Table -AutoSize | Out-String`); return ok(r); } catch (e) { return err(e.message); } },
  wifi_list: async () => { try { const r = await ps(`netsh wlan show networks mode=Bssid | Out-String`); return ok(r); } catch (e) { return err(e.message); } },
  bluetooth_list: async () => { try { const r = await ps(`Get-PnpDevice -Class Bluetooth | Select-Object FriendlyName,Status,InstanceId | Format-Table -AutoSize | Out-String`); return ok(r || "No Bluetooth devices found"); } catch (e) { return err(e.message); } },
  taskbar_control: async a => { try { const action = a.action || "show"; if (!["show", "hide"].includes(action)) return err("action must be show or hide."); return await rt.withLock("desktop", async () => { if (rt.hasNativeHelper()) { try { return ok(await rt.runNative("taskbar", { action })); } catch {} } const sw = action === "show" ? 5 : 0; const r = await ps(`if (-not ('MCPilotTaskbar' -as [type])) { Add-Type @"
using System;using System.Runtime.InteropServices;public class MCPilotTaskbar{[DllImport("user32.dll",CharSet=CharSet.Auto)]public static extern IntPtr FindWindow(string cls,string wnd);[DllImport("user32.dll")]public static extern bool ShowWindow(IntPtr h,int c);}
"@ }; $h=[MCPilotTaskbar]::FindWindow("Shell_TrayWnd",$null); if($h -ne [IntPtr]::Zero){[MCPilotTaskbar]::ShowWindow($h,${sw})|Out-Null; "Taskbar ${action}"}else{"Taskbar window handle not found"}`); return ok(r); }); } catch (e) { return err(e.message); } },
  desktop_icons: async () => { try { const r = await ps(`Get-ChildItem ([Environment]::GetFolderPath("Desktop")) | Select-Object Name,LastWriteTime | Format-Table -AutoSize | Out-String`); return ok(r); } catch (e) { return err(e.message); } },
  launch_process: async a => { try { if (!a.command) return err("command is required."); const needRunAs = (a.elevated || isAdminEnabled()) && !(await checkIsAdminProcess()); const elev = needRunAs ? "-Verb RunAs" : ""; const style = ["Hidden", "Normal", "Minimized", "Maximized"].includes(a.window_style) ? a.window_style : "Hidden"; const r = await ps(`Start-Process '${escapePsString(a.command)}' ${a.args ? "-ArgumentList '" + escapePsString(a.args) + "'" : ""} -WindowStyle ${style} ${elev} -PassThru | Select-Object Id | Format-List`, 0, false); return ok(r); } catch (e) { return err(e.message); } },
  shell_execute: async a => tools.launch_process(a),
  disk_usage: async a => { try { const drive = String(a.path || a.drive || "C")[0]; if (!/^[A-Za-z]$/.test(drive)) return err("path or drive must begin with a valid drive letter."); const r = await ps(`Get-PSDrive -Name '${drive}' | Select-Object @{N='Used_GB';E={[math]::Round($_.Used/1GB,1)}},@{N='Free_GB';E={[math]::Round($_.Free/1GB,1)}},@{N='Total_GB';E={[math]::Round(($_.Used+$_.Free)/1GB,1)}} | Format-List | Out-String`); return ok(r); } catch (e) { return err(e.message); } },
  startup_items: async () => { try { const r = await ps(`Get-CimInstance Win32_StartupCommand | Select-Object Name,Command,Location | Format-Table -AutoSize | Out-String`); return ok(r); } catch (e) { return err(e.message); } },
  event_log: async a => { try { const logName = String(a.log_name || "Application"), maxEvents = Number(a.max_events) || 10; if (!/^[A-Za-z0-9 _-]{1,100}$/.test(logName) || !Number.isInteger(maxEvents) || maxEvents < 1 || maxEvents > 500) return err("log_name must be a simple Windows event log name and max_events must be 1–500."); const r = await ps(`Get-WinEvent -LogName '${escapePsString(logName)}' -MaxEvents ${maxEvents} | Select-Object TimeCreated,Id,LevelDisplayName,Message | Format-List | Out-String`); return ok(r); } catch (e) { return err(e.message); } },
  powershell_run: async a => {
    try {
      if (typeof a.command !== "string" || !a.command.trim()) return err("Missing 'command' parameter.");
      { const why = rt.commandPolicy(a.command); if (why) return err(why); }
      const wantElevated = (a.elevated || isAdminEnabled()) && process.platform === "win32";
      if (wantElevated && !(await checkIsAdminProcess())) return ok(await ps((a.cwd ? "Set-Location -LiteralPath '" + escapePsString(a.cwd) + "'\n" : "") + a.command, a.timeout_ms || 0, true));
      const r = await rt.runCommand(a.command, { cwd: a.cwd, shell: "powershell", hardMs: a.timeout_ms, softMs: a.soft_timeout_ms });
      return r.isError ? err(r.text) : ok(r.text);
    } catch (e) { return err(e.message); }
  },
  cmd_run: async a => {
    try {
      if (typeof a.command !== "string" || !a.command.trim()) return err("Missing 'command' parameter.");
      { const why = rt.commandPolicy(a.command); if (why) return err(why); }
      const r = await rt.runCommand(a.command, { cwd: a.cwd, shell: "cmd", hardMs: a.timeout_ms, softMs: a.soft_timeout_ms });
      return r.isError ? err(r.text) : ok(r.text);
    } catch (e) { return err(e.message); }
  },
  search_tools: async a => {
    try {
      const q = String(a.query || "").trim().toLowerCase();
      const cat = String(a.category || "").trim().toLowerCase();
      const roFilter = a.read_only !== undefined ? Boolean(a.read_only) : null;
      const limit = Math.min(200, Math.max(1, Number(a.limit) || 30));
      const matches = toolDefs.filter(t => {
        if (cat && describeToolCategory(t).toLowerCase() !== cat) return false;
        if (roFilter !== null && Boolean(t.ro) !== roFilter) return false;
        if (!q) return true;
        return t.name.toLowerCase().includes(q) || (t.mcpName || "").toLowerCase().includes(q) || String(t.desc || "").toLowerCase().includes(q);
      }).slice(0, limit).map(t => ({
        name: t.mcpName || t.name,
        restName: t.name,
        category: describeToolCategory(t),
        readOnly: !!t.ro,
        required: t.required || [],
        description: t.desc
      }));
      return ok(JSON.stringify({ totalMatched: matches.length, tools: matches }, null, 2));
    } catch (e) { return err(e.message); }
  },

  // ── UTILITIES ──
  base64_control: async a => { const action = a.action || "encode"; if (action === "encode") return ok(Buffer.from(a.text).toString("base64")); if (action === "decode") { try { return ok(Buffer.from(a.text, "base64").toString("utf-8")); } catch (e) { return err(e.message); } } return err(`Unknown action: ${action}`); },
  json_format: async a => { try { return ok(JSON.stringify(JSON.parse(a.text), null, 2)); } catch (e) { return err("Invalid JSON: " + e.message); } },
  uuid_generate: async () => ok(crypto.randomUUID()),
  regex_test: async a => {
    try {
      const pattern = String(a.pattern || ""), text = String(a.text || ""), flags = String(a.flags || "");
      if (pattern.length > 256 || text.length > 50000) return err("Pattern is limited to 256 characters and input to 50,000 characters.");
      if (/(?:\([^()]*[+*{|][^()]*\)|\[[^\]]+\]|\\?.)[+*{]\s*[+*{]/.test(pattern)) return err("This pattern uses nested or repeated quantifiers that can stall the server. Simplify it and try again.");
      const re = new RegExp(pattern, flags);
      const matches = [...text.matchAll(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g"))].slice(0, 100).map(match => ({ match: match[0].slice(0, 1000), index: match.index }));
      return ok(JSON.stringify({ matched: matches.length > 0, matches }, null, 2));
    } catch (e) { return err(e.message); }
  },
  port_scan: async a => {
    const target = String(a.host || "localhost").trim();
    const ports = Array.isArray(a.ports) ? [...new Set(a.ports)] : [22, 80, 443, 3000, 3306, 5432, 6379, 7878, 8080, 27017];
    if (!target || target.length > 253 || /[\r\n\s]/.test(target)) return err("host must be a single hostname or IP address.");
    if (!ports.length || ports.length > 128 || ports.some(port => !Number.isInteger(port) || port < 1 || port > 65535)) return err("ports must contain 1–128 valid TCP port numbers (1–65535).");
    const results = new Array(ports.length);
    let cursor = 0;
    const worker = async () => {
      while (true) {
        const index = cursor++;
        if (index >= ports.length) return;
        const port = ports[index];
        results[index] = await new Promise(resolve => {
          const socket = new net.Socket();
          let complete = false;
          const finish = open => { if (complete) return; complete = true; socket.destroy(); resolve({ port, open }); };
          socket.setTimeout(1500, () => finish(false));
          socket.once("connect", () => finish(true));
          socket.once("error", () => finish(false));
          socket.connect(port, target);
        });
      }
    };
    await Promise.all(Array.from({ length: Math.min(32, ports.length) }, worker));
    const openPorts = results.filter(r => r.open).map(r => r.port);
    return ok(`Open ports on ${target}: ${openPorts.length ? openPorts.join(", ") : "none"}\n\nScanned: ${ports.join(", ")}`);
  },
  kill_port: async a => { const port = Number(a.port); if (!Number.isInteger(port) || port < 1 || port > 65535) return err("port must be an integer from 1 to 65535."); if ([7878, 27878, 20241].includes(port)) return err("Refused: that port belongs to MCPilot or its tunnel."); const r = await ps(`$owners=Get-NetTCPConnection -LocalPort ${port} -ErrorAction SilentlyContinue|Select-Object -ExpandProperty OwningProcess -Unique; if($owners){$owners|ForEach-Object{Stop-Process -Id $_ -Force -ErrorAction Stop};'Stopped process(es) on port ${port}'}else{'No process is listening on port ${port}.'}`, 0, isAdminEnabled()); return ok(r); },
  get_mcpilot_logs: async a => {
    try {
      const lineCount = Math.min(5000, Math.max(1, Number(a.lines) || 100));
      if (!fs.existsSync(LOG_FILE)) return ok("No mcpilot.log file found yet.");
      const content = redactSecrets(fs.readFileSync(LOG_FILE, "utf-8"));
      const lines = content.trim().split("\n");
      const recent = lines.slice(-lineCount).join("\n");
      return ok(`=== MCPilot Log (${lines.length} total lines, showing last ${Math.min(lineCount, lines.length)}) ===\n${recent}`);
    } catch (e) {
      return err("Failed to read log file: " + e.message);
    }
  },
  batch_execute: async a => {
    try {
      const calls = a.calls || a.steps || a.operations || [];
      if (!Array.isArray(calls) || calls.length === 0) {
        return err("Parameter 'calls' must be a non-empty array of { tool: string, args: object }");
      }
      const stopOnError = a.stop_on_error !== false;
      const limit = Number(rt.getPolicy().maxBatchCalls) || 500;
      const maxBatchCalls = Math.min(calls.length, limit);
      const runOne = async (item, i) => {
        if (!item || typeof item.tool !== "string" || !item.tool) {
          return { step: i + 1, error: "Missing tool name in call", isError: true, ok: false };
        }
        const rawTool = item.tool;
        const resolved = resolveToolName(rawTool);
        if (!findToolDefinition(rawTool)) {
          return { step: i + 1, tool: rawTool, error: `Unknown tool: ${rawTool}`, isError: true, ok: false };
        }
        const h = rt.pickTool(tools, resolved, rawTool);
        if (!h) {
          return { step: i + 1, tool: rawTool, error: `Unknown tool: ${rawTool}`, isError: true, ok: false };
        }
        if (resolved === "batch_execute") {
          return { step: i + 1, tool: rawTool, error: "Nested batch execution is prohibited", isError: true, ok: false };
        }
        const tStart = Date.now();
        try {
          const args = item.args && typeof item.args === "object" && !Array.isArray(item.args) ? item.args : {};
          const res = await h(args);
          const outText = res.content && res.content[0] ? res.content[0].text : "";
          return { step: i + 1, tool: rawTool, ok: !res.isError, isError: !!res.isError, durationMs: Date.now() - tStart, output: outText };
        } catch (e) {
          return { step: i + 1, tool: rawTool, ok: false, isError: true, durationMs: Date.now() - tStart, error: e.message };
        }
      };

      const results = [];
      let anyError = false;
      if (a.parallel === true) {
        const conc = Math.min(32, Math.max(1, Number(a.concurrency) || 12));
        results.length = maxBatchCalls;
        let cursor = 0;
        await Promise.all(Array.from({ length: Math.min(conc, maxBatchCalls) }, async () => {
          while (cursor < maxBatchCalls) {
            const idx = cursor++;
            results[idx] = await runOne(calls[idx], idx);
            if (results[idx].isError) anyError = true;
          }
        }));
      } else {
        for (let i = 0; i < maxBatchCalls; i++) {
          const r = await runOne(calls[i], i);
          results.push(r);
          if (r.isError) { anyError = true; if (stopOnError) break; }
        }
      }

      const totalExecuted = results.length;
      const succeeded = results.filter(r => !r.isError).length;
      const failed = totalExecuted - succeeded;

      return ok(JSON.stringify({
        batchSummary: {
          totalRequested: calls.length,
          totalExecuted,
          succeeded,
          failed,
          abortedEarly: anyError && stopOnError
        },
        results
      }, null, 2));
    } catch (e) {
      return err("Batch execution failed: " + e.message);
    }
  },
  batch_call: async a => tools.batch_execute(a),

  file_exists: async a => {
    try {
      const targetPath = a.path || a.file_path;
      if (!targetPath) return err("Missing required 'path' parameter.");
      const resolved = path.resolve(targetPath);
      if (!fs.existsSync(resolved)) {
        return ok(JSON.stringify({ exists: false, path: resolved }));
      }
      const stat = fs.statSync(resolved);
      return ok(JSON.stringify({
        exists: true,
        path: resolved,
        isDirectory: stat.isDirectory(),
        isFile: stat.isFile(),
        sizeBytes: stat.size,
        modified: stat.mtime.toISOString()
      }, null, 2));
    } catch (e) {
      return err("file_exists failed: " + e.message);
    }
  },
  exists: async a => tools.file_exists(a),

  time_now: async () => {
    try {
      const now = new Date();
      let istString = "";
      try {
        istString = new Intl.DateTimeFormat("en-IN", {
          timeZone: "Asia/Kolkata",
          dateStyle: "full",
          timeStyle: "long"
        }).format(now);
      } catch {}
      return ok(JSON.stringify({
        iso: now.toISOString(),
        utc: now.toUTCString(),
        epoch_ms: now.getTime(),
        epoch_seconds: Math.floor(now.getTime() / 1000),
        timezone_offset_minutes: -now.getTimezoneOffset(),
        local_string: now.toString(),
        ist_time: istString
      }, null, 2));
    } catch (e) {
      return err("time_now failed: " + e.message);
    }
  },

  generate_hash: async a => {
    try {
      if (typeof a.text !== "string") return err("Missing required 'text' parameter.");
      const algo = (a.algorithm || "sha256").toLowerCase();
      if (!["sha256", "sha512", "md5", "sha1"].includes(algo)) {
        return err("Unsupported algorithm. Supported: sha256, sha512, md5, sha1");
      }
      const hash = crypto.createHash(algo).update(a.text, "utf8").digest("hex");
      return ok(JSON.stringify({ algorithm: algo, hash, length_chars: a.text.length }, null, 2));
    } catch (e) {
      return err("generate_hash failed: " + e.message);
    }
  },

  dns_lookup: async a => {
    try {
      const host = (a.host || a.domain || "").trim();
      if (!host) return err("Missing required 'host' parameter.");
      const rrtype = (a.rrtype || "A").toUpperCase();
      const dnsPromises = rt.dnsWithFallback(dns);
      let records;
      if (rrtype === "A") {
        records = await dnsPromises.resolve4(host);
      } else if (rrtype === "AAAA") {
        records = await dnsPromises.resolve6(host);
      } else if (rrtype === "MX") {
        records = await dnsPromises.resolveMx(host);
      } else if (rrtype === "TXT") {
        records = await dnsPromises.resolveTxt(host);
      } else if (rrtype === "CNAME") {
        records = await dnsPromises.resolveCname(host);
      } else if (rrtype === "NS") {
        records = await dnsPromises.resolveNs(host);
      } else {
        records = await dnsPromises.resolve(host, rrtype);
      }
      return ok(JSON.stringify({ host, rrtype, records }, null, 2));
    } catch (e) {
      return err("dns_lookup failed: " + e.message);
    }
  },

  whois_query: async a => {
    try {
      const domain = (a.domain || a.host || "").trim().toLowerCase();
      if (!domain) return err("Missing required 'domain' parameter.");
      const cleanDomain = domain.replace(/^https?:\/\//, "").split("/")[0].split(":")[0];
      
      // Step 1: Try modern RDAP JSON endpoint via fetch
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 6000);
        const rdapRes = await fetch(`https://rdap.org/domain/${encodeURIComponent(cleanDomain)}`, {
          headers: { "Accept": "application/rdap+json, application/json", "User-Agent": "curl/7.68.0" },
          redirect: "follow",
          signal: controller.signal
        });
        clearTimeout(timeoutId);
        if (rdapRes.ok) {
          const rdapJson = await rdapRes.json();
          return ok(JSON.stringify({
            engine: "rdap",
            domain: cleanDomain,
            handle: rdapJson.handle,
            ldhName: rdapJson.ldhName,
            status: rdapJson.status,
            events: rdapJson.events,
            entities: rdapJson.entities ? rdapJson.entities.map(e => ({ handle: e.handle, roles: e.roles })) : []
          }, null, 2));
        }
      } catch {}

      // Step 2: Fallback to Port 43 WHOIS Socket (with 1-hop referral follow)
      const whoisQueryServer = (host) => new Promise((resolve, reject) => {
        const s = new net.Socket();
        s.setTimeout(6000);
        let out = "";
        s.connect(43, host, () => s.write(`${cleanDomain}\r\n`));
        s.on("data", chunk => { if (out.length < 262144) out += chunk.toString("utf8"); });
        s.on("end", () => resolve(out));
        s.on("timeout", () => { s.destroy(); reject(new Error("WHOIS query timed out on " + host)); });
        s.on("error", reject);
      });
      const ianaOut = await whoisQueryServer("whois.iana.org");
      const refer = (ianaOut.match(/^refer:\s*([a-z0-9.-]+)/im) || [])[1];
      const finalOut = refer ? await whoisQueryServer(refer).catch(() => ianaOut) : ianaOut;
      return ok(finalOut.trim() || `No WHOIS records found for ${cleanDomain}`);
    } catch (e) {
      return err("whois_query failed: " + e.message);
    }
  },

  ip_geolocation: async a => {
    try {
      const target = (a.ip || a.host || "").trim();
      const endpoint = target ? `http://ip-api.com/json/${encodeURIComponent(target)}` : "http://ip-api.com/json/";
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 6000);
      const res = await fetch(endpoint, { signal: controller.signal });
      clearTimeout(timeoutId);
      const data = await res.json();
      return ok(JSON.stringify(data, null, 2));
    } catch (e) {
      return err("ip_geolocation failed: " + e.message);
    }
    },

  // ── Backward Compatibility Aliases for Legacy Scrape Tools ──
  scrape_crawl4ai: async a => tools.scrape({ ...a, action: "fetch" }),
  scrape_firecrawl: async a => tools.scrape({ ...a, action: "crawl" }),
  scrape_playwright: async a => tools.scrape({ ...a, action: "fetch" }),
  scrape_stealth_browser: async a => tools.scrape({ ...a, action: "search" }),
  scrape_scrapy_bulk: async a => tools.scrape({ ...a, action: "bulk" }),
  scrape_hybrid_orchestrator: async a => tools.scrape({ ...a, action: "auto" }),

  tunnel_diagnostics: async () => {
    try {
      const wd = await getWatchdogStatus();
      let recentIncidents = [];
      try {
        const incFile = path.join(LOG_DIR, "incidents.jsonl");
        if (fs.existsSync(incFile)) {
          recentIncidents = fs.readFileSync(incFile, "utf8").trim().split(/\r?\n/).filter(Boolean).slice(-10).map(l => {
            try { return JSON.parse(l); } catch { return { raw: l }; }
          });
        }
      } catch {}
      return ok(JSON.stringify({
        build: rt.BUILD,
        serverPid: process.pid,
        activeHttpPort: ACTIVE_HTTP_PORT,
        processElevated: await checkIsAdminProcess(),
        adminModeEnabled: isAdminEnabled(),
        adminSessionsActive: adminEnabledSessions.size,
        adminPasswordRequired: hasAdminPasswordConfigured(),
        nativeAccelerated: rt.hasNativeHelper(),
        publicHosts: Array.from(PUBLIC_ALLOWED_HOSTS),
        watchdog: wd,
        recentIncidents
      }, null, 2));
    } catch (e) { return err("tunnel_diagnostics failed: " + e.message); }
  },

  active_window: async () => {
    try {
      if (rt.hasNativeHelper()) {
        try { return ok(JSON.stringify(await rt.runNative("active_window"), null, 2)); } catch {}
      }
      const r = await ps(`if (-not ('MCPilotFG' -as [type])) { Add-Type 'using System;using System.Runtime.InteropServices;using System.Text;public class MCPilotFG{[DllImport("user32.dll")]public static extern IntPtr GetForegroundWindow();[DllImport("user32.dll",CharSet=CharSet.Unicode)]public static extern int GetWindowText(IntPtr h,StringBuilder s,int n);[DllImport("user32.dll")]public static extern uint GetWindowThreadProcessId(IntPtr h,out uint p);}' }; $h=[MCPilotFG]::GetForegroundWindow(); if($h -eq [IntPtr]::Zero){'{"active":false}'}else{$sb=New-Object System.Text.StringBuilder 512;[void][MCPilotFG]::GetWindowText($h,$sb,512);[uint32]$p=0;[void][MCPilotFG]::GetWindowThreadProcessId($h,[ref]$p);$pn=(Get-Process -Id $p -ErrorAction SilentlyContinue).ProcessName;[PSCustomObject]@{active=$true;pid=$p;process=$pn;title=$sb.ToString();engine='powershell'}|ConvertTo-Json -Compress}`, 10000);
      return ok(r.trim() || '{"active":false}');
    } catch (e) { return err("active_window failed: " + e.message); }
  },

  port_owners: async a => {
    try {
      const pFilter = Number.isInteger(Number(a?.port)) && Number(a.port) > 0 ? Number(a.port) : null;
      const wherePort = pFilter ? `| Where-Object { $_.LocalPort -eq ${pFilter} }` : "";
      const r = await ps(`$procs=@{}; Get-Process -ErrorAction SilentlyContinue | ForEach-Object { $procs[[int]$_.Id] = $_.ProcessName }; Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue ${wherePort} | Sort-Object LocalPort | Select-Object @{N='Port';E={$_.LocalPort}},@{N='Address';E={$_.LocalAddress}},@{N='PID';E={$_.OwningProcess}},@{N='Process';E={$procs[[int]$_.OwningProcess]}} | Format-Table -AutoSize | Out-String`, 15000);
      return ok(r.trim() || "No listening TCP ports found.");
    } catch (e) { return err("port_owners failed: " + e.message); }
  },

  environment_snapshot: async () => {
    try {
      const bins = ["node", "rustc", "cargo", "rg", "git", "python", "gh", "cloudflared"];
      const checkCmd = process.platform === "win32" ? "where.exe" : "which";
      const found = {};
      await Promise.all(bins.map(b => new Promise(resolve => {
        execFile(checkCmd, [b], { windowsHide: true, timeout: 1500 }, (e, out) => {
          const line = String(out || "").split(/\r?\n/).map(s => s.trim()).find(Boolean);
          found[b] = (!e && line) ? line : null;
          resolve();
        });
      })));
      return ok(JSON.stringify({
        build: rt.BUILD,
        cwd: process.cwd(),
        serverDir: __dirname,
        platform: process.platform,
        arch: process.arch,
        cpus: os.cpus().length,
        freeRamMB: Math.round(os.freemem() / 1048576),
        totalRamMB: Math.round(os.totalmem() / 1048576),
        processElevated: await checkIsAdminProcess(),
        adminModeEnabled: isAdminEnabled(),
        adminSessionsActive: adminEnabledSessions.size,
        adminPasswordRequired: hasAdminPasswordConfigured(),
        nativeAccelerated: rt.hasNativeHelper(),
        toolchains: found
      }, null, 2));
    } catch (e) { return err("environment_snapshot failed: " + e.message); }
  }
};

// ─── Tool Definitions ────────────────────────────
const toolDefs = [
  // 🔐 1. ADMIN & SERVER ELEVATION CONTROL
  {
    name: "toggle_admin_mode",
    desc: "[🔐 ADMIN] Toggle Windows Administrator Elevation Mode (ON/OFF). When enabling (enable: true), ALWAYS ask the user for the admin password first and pass it in `password`.",
    schema: {
      enable: { type: "boolean" },
      password: { type: "string", format: "password", description: "Admin elevation password (ask user first; required when enabling and configured)" }
    },
    required: [],
    ro: false
  },
  {
    name: "tunnel_diagnostics",
    mcpName: "admin_tunnel_diagnostics",
    desc: "[🔐 ADMIN] Inspect live Cloudflare tunnel protocol, active connections, canary latency, watchdog state, recent incidents, and host elevation/native status.",
    schema: {},
    required: [],
    ro: true
  },
  {
    name: "check_admin_status",
    desc: "[🔐 ADMIN] Check current server Administrator status and elevation toggle state",
    schema: {},
    required: [],
    ro: true
  },
  {
    name: "get_mcpilot_logs",
    desc: "[🔐 ADMIN] View recent system logs of MCPilot (mcpilot.log) with request history & errors",
    schema: { lines: { type: "number", description: "Number of recent lines to retrieve (default: 100)" } },
    required: [],
    ro: true
  },

  // 🌐 2. WEB SCRAPING & DEEP RESEARCH SUITE
  {
    name: "scrape",
    desc: "[🌐 WEB SCRAPING] One honest web tool with public page fetch, same-origin crawl, up to five URL fetches, or search mode. Private network targets and unsafe redirects are blocked.",
    schema: {
      url: { type: "string", description: "Public page URL, or search phrase when action is search" },
      action: {
        type: "string",
        enum: ["fetch", "search", "crawl", "bulk"],
        description: "Mode (default: fetch): read a page, search, crawl the same site, or fetch up to five pages."
      },
      query: { type: "string", description: "Search phrase for search mode" },
      urls: { type: "array", items: { type: "string" }, description: "1 to 5 URLs for bulk mode" },
      max_pages: { type: "number", description: "Maximum same-origin pages for crawl mode (1–8, default 5)" },
      max_results: { type: "number", description: "Search result count for search mode (1–10, default 5)" },
      max_chars: { type: "number", description: "Maximum text per page (500–12000 characters)" },
      timeout_ms: { type: "number", description: "Request timeout in milliseconds" }
    },
    required: [],
    ro: true
  },
  {
    name: "deep_research_web",
    desc: "[🌐 WEB SCRAPING] Search multiple query variants, fetch up to eight source pages, and produce a cited excerpt report with HTTP status and source links. It does not independently verify claims.",
    schema: { query: { type: "string" }, max_results: { type: "number", description: "Max search result pages to analyze (default: 5)" } },
    required: ["query"],
    ro: true
  },
  {
    name: "convert_html_to_markdown",
    desc: "[🌐 WEB SCRAPING] Convert raw HTML code to clean, token-efficient Markdown",
    schema: { html: { type: "string" } },
    required: ["html"],
    ro: true
  },
  {
    name: "web_screenshot",
    mcpName: "web_screenshot",
    desc: "[🌐 WEB SCRAPING] Save a headless Chrome screenshot of a public web page. Requires admin scope because the browser can follow redirects and writes an image to the PC.",
    schema: { url: { type: "string" }, save_path: { type: "string" } },
    required: ["url"],
    ro: false
  },
  {
    name: "web_search",
    desc: "[🌐 WEB SCRAPING] Search with a keyless Bing RSS provider and DuckDuckGo Instant Answer fallback. Returns ranked titles, URLs, and snippets when providers have usable results.",
    schema: { query: { type: "string", description: "Search terms or a question (up to 500 characters)" }, max_results: { type: "number", description: "Number of results, from 1 to 10 (default 5)" }, timeout_ms: { type: "number", description: "Request timeout in milliseconds (default 15000)" } },
    required: ["query"],
    ro: true
  },
  {
    name: "web_fetch",
    desc: "[🌐 WEB SCRAPING] Fetch a public web page and return bounded plain text or cleaned Markdown for AI context. Private and reserved network targets are blocked.",
    schema: { url: { type: "string", description: "Public HTTP or HTTPS URL to read" }, max_chars: { type: "number", description: "Maximum returned characters (default 12000, max 50000)" }, timeout_ms: { type: "number", description: "Request timeout in milliseconds" } },
    required: ["url"],
    ro: true
  },
  // 📁 3. FILE SYSTEM & STORAGE MANAGEMENT
  { name: "read_files", desc: "[📁 FILE SYSTEM] Read text files (single path or paths array). Default cap max_bytes=60000 (pass max_bytes or unlimited:true for more); truncated files end with an offset hint.", schema: { path: { type: "string" }, paths: { type: "array", items: { type: "string" } }, max_bytes: { type: "number" }, offset: { type: "number" }, unlimited: { type: "boolean" } }, required: [], ro: true },
  { name: "read_file_lines", desc: "[📁 FILE SYSTEM] Read specific line ranges of a file (supports positive start_line/end_line, negative start_line e.g. -50 for last 50 lines, or head/tail).", schema: { path: { type: "string" }, start_line: { type: "number" }, end_line: { type: "number" }, head: { type: "number" }, tail: { type: "number" } }, required: ["path"], ro: true },
  { name: "write_file", desc: "[📁 FILE SYSTEM] Write/append content to a file", schema: { path: { type: "string" }, content: { type: "string" }, mode: { type: "string" } }, required: ["path", "content"], ro: false },
  { name: "replace_file_content", desc: "[📁 FILE SYSTEM] Surgical find-and-replace single contiguous block in a file", schema: { path: { type: "string" }, target: { type: "string" }, replacement: { type: "string" } }, required: ["path", "target", "replacement"], ro: false },
  { name: "edit_block", desc: "[📁 FILE SYSTEM] Replace text in a file. Matching ignores CRLF vs LF, so a multi-line old_string works on Windows files. old_string must match exactly once unless expected_replacements says how many.", schema: { file_path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" }, expected_replacements: { type: "number" } }, required: ["file_path", "old_string", "new_string"], ro: false },
  { name: "tree_view", desc: "[📁 FILE SYSTEM] Visual directory tree generator with depth control", schema: { path: { type: "string" }, max_depth: { type: "number" } }, required: [], ro: true },
  { name: "create_directory", desc: "[📁 FILE SYSTEM] Create directory recursively", schema: { path: { type: "string" } }, required: ["path"], ro: false },
  { name: "list_directory", desc: "[📁 FILE SYSTEM] List directory contents", schema: { path: { type: "string" }, depth: { type: "number" } }, required: ["path"], ro: true },
  { name: "move_file", desc: "[📁 FILE SYSTEM] Move or rename file", schema: { source: { type: "string" }, destination: { type: "string" } }, required: ["source", "destination"], ro: false },
  { name: "copy_file", desc: "[📁 FILE SYSTEM] Copy file", schema: { source: { type: "string" }, destination: { type: "string" } }, required: ["source", "destination"], ro: false },
  { name: "delete_file", desc: "[📁 FILE SYSTEM] Delete file or directory", schema: { path: { type: "string" }, recursive: { type: "boolean" } }, required: ["path"], ro: false },
  { name: "get_file_info", desc: "[📁 FILE SYSTEM] Get file/directory metadata", schema: { path: { type: "string" } }, required: ["path"], ro: true },
  { name: "search_files", desc: "[📁 FILE SYSTEM] Search by file name or content regex", schema: { path: { type: "string" }, pattern: { type: "string" }, searchType: { type: "string" }, ignoreCase: { type: "boolean" }, maxResults: { type: "number" } }, required: ["path", "pattern"], ro: true },
  { name: "count_lines", desc: "[📁 FILE SYSTEM] Count lines of code by extension", schema: { path: { type: "string" } }, required: ["path"], ro: true },
  { name: "find_functions", desc: "[📁 FILE SYSTEM] Find function definitions in source code", schema: { path: { type: "string" } }, required: ["path"], ro: true },
  { name: "extract_imports", desc: "[📁 FILE SYSTEM] Extract import statements from file", schema: { path: { type: "string" } }, required: ["path"], ro: true },
  { name: "get_dependencies", desc: "[📁 FILE SYSTEM] Get package dependencies", schema: { path: { type: "string" } }, required: ["path"], ro: true },
  { name: "get_file_hash", desc: "[📁 FILE SYSTEM] Calculate SHA-256 or MD5 checksum of any file via streaming with zero memory overhead", schema: { path: { type: "string" }, algorithm: { type: "string", description: "Hash algorithm: 'sha256' (default) or 'md5'" } }, required: ["path"], ro: true },
  { name: "read_file_binary_chunk", desc: "[📁 FILE SYSTEM] Read binary file safely in small Base64 chunks (1MB-4MB) with SHA-256 hash and EOF detection", schema: { path: { type: "string" }, offset: { type: "number", description: "Byte offset to start reading (default: 0)" }, chunk_size: { type: "number", description: "Bytes to read (default: 1048576, max: 4194304)" } }, required: ["path"], ro: true },
  { name: "write_file_binary_chunk", desc: "[📁 FILE SYSTEM] Write/append binary Base64 chunk to file at exact byte offset with SHA-256 validation", schema: { path: { type: "string" }, base64_data: { type: "string" }, offset: { type: "number" }, mode: { type: "string", description: "'write', 'append', or 'patch'" } }, required: ["path", "base64_data"], ro: false },
  { name: "transfer_file_tunnel", desc: "[📁 FILE SYSTEM] Direct machine-to-machine streaming file transfer between networked PCs (PC1 & PC2) over Cloudflare tunnels with automatic 40MB chunking and SHA-256 integrity check", schema: { action: { type: "string", enum: ["pull", "push"], description: "'pull' to download from remote to local; 'push' to upload from local to remote" }, remote_url: { type: "string", description: "Base URL of remote MCPilot server (e.g. 'https://pc2.kushalneedsmcp.online')" }, remote_path: { type: "string", description: "Absolute path on the remote machine" }, local_path: { type: "string", description: "Absolute path on the local machine" }, remote_token: { type: "string", description: "Bearer key for the remote server; never put it in a URL or log" }, overwrite: { type: "boolean", description: "Allow replacing an existing destination; false by default" }, chunk_size_mb: { type: "number", description: "Chunk size in MB for uploads >50MB (default: 40)" } }, required: ["action", "remote_url", "remote_path", "local_path"], ro: false },
  { name: "fast_compress", desc: "[📁 FILE SYSTEM] High-speed native directory or file compression using Windows native tar.exe (.zip or .tar.gz) — 10x faster than PowerShell Compress-Archive", schema: { source: { type: "string", description: "File or directory to compress" }, destination: { type: "string", description: "Path to output archive file (.zip or .tar.gz)" }, timeout_ms: { type: "number" } }, required: ["source", "destination"], ro: false },
  { name: "fast_extract", desc: "[📁 FILE SYSTEM] High-speed native archive extraction using Windows native tar.exe (.zip or .tar.gz)", schema: { source: { type: "string", description: "Path to archive to extract" }, destination: { type: "string", description: "Destination directory" }, timeout_ms: { type: "number" } }, required: ["source", "destination"], ro: false },
  {
    name: "file_exists",
    desc: "[📁 FILE SYSTEM] Fast file or directory existence check with metadata (exists, isDirectory, isFile, sizeBytes)",
    schema: { path: { type: "string", description: "Absolute or relative path to check" } },
    required: ["path"],
    ro: true
  },

  // ⚡ 4. COMMAND, TERMINAL & PROCESS MANAGEMENT
  { name: "execute_command", mcpName: "terminal_execute_command", desc: "[⚡ TERMINAL] Smart shell command runner: defaults to Windows PowerShell 5.1 and auto-switches to cmd.exe for cmd syntax (&&, %VAR%) or shell:'cmd'. UTF-8 output + exit code. Long commands move to a background session after soft_timeout_ms (55s).", schema: { command: { type: "string", description: "Command or multi-line script" }, cwd: { type: "string", description: "Working directory" }, shell: { type: "string", enum: ["auto", "powershell", "cmd"], description: "Default auto" }, soft_timeout_ms: { type: "number", description: "Wait this long before returning a PID (default 55000)" }, timeout_ms: { type: "number", description: "Hard kill limit in ms (default 600000)" }, elevated: { type: "boolean" } }, required: ["command"], ro: false },
  { name: "powershell_run", mcpName: "terminal_powershell", desc: "[⚡ TERMINAL] Explicitly run a Windows PowerShell 5.1 script (multi-line safe, UTF-8 in and out). After soft_timeout_ms returns a PID to poll via read_process_output.", schema: { command: { type: "string" }, cwd: { type: "string" }, soft_timeout_ms: { type: "number" }, timeout_ms: { type: "number" }, elevated: { type: "boolean" } }, required: ["command"], ro: false },
  { name: "cmd_run", mcpName: "terminal_cmd", desc: "[⚡ TERMINAL] Explicitly run commands or batch snippets in Windows Command Prompt (cmd.exe /d /c) with UTF-8 output and exit code.", schema: { command: { type: "string" }, cwd: { type: "string" }, soft_timeout_ms: { type: "number" }, timeout_ms: { type: "number" } }, required: ["command"], ro: false },
  { name: "start_process", desc: "[⚡ TERMINAL] Start a command in the background; returns its PID and the first output (waits until it exits, goes quiet for 0.4s, or timeout_ms up to 30s). Poll with read_process_output, send input with interact_with_process, stop with force_terminate. Finished sessions stay readable for 15 minutes.", schema: { command: { type: "string" }, cwd: { type: "string" }, shell: { type: "string", enum: ["auto", "powershell", "cmd"] }, timeout_ms: { type: "number" }, max_runtime_ms: { type: "number" }, elevated: { type: "boolean" } }, required: ["command"], ro: false },
  { name: "read_process_output", desc: "[⚡ TERMINAL] Return the NEW output of a session since the last read plus its status (running, or finished with exit code). Waits up to timeout_ms (default 5000, max 30000) only when nothing is pending. full:true re-reads the buffered history.", schema: { pid: { type: "number" }, timeout_ms: { type: "number" }, full: { type: "boolean" } }, required: ["pid"], ro: true },
  { name: "interact_with_process", desc: "[⚡ TERMINAL] Send stdin input to process", schema: { pid: { type: "number" }, input: { type: "string" }, timeout_ms: { type: "number" } }, required: ["pid", "input"], ro: false },
  { name: "force_terminate", desc: "[⚡ TERMINAL] Kill a process tree started by start_process / execute_command / powershell_run / cmd_run (use the PID from their reply)", schema: { pid: { type: "number" } }, required: ["pid"], ro: false },
  { name: "list_sessions", desc: "[⚡ TERMINAL] List managed process sessions", schema: {}, required: [], ro: true },
  { name: "list_processes", desc: "[⚡ TERMINAL] List active system processes", schema: { detailed: { type: "boolean" }, name: { type: "string" } }, required: [], ro: true },
  { name: "kill_process", desc: "[⚡ TERMINAL] Kill process by PID", schema: { pid: { type: "number" } }, required: ["pid"], ro: false },
  { name: "kill_port", desc: "[⚡ TERMINAL] Kill process occupying port", schema: { port: { type: "number" } }, required: ["port"], ro: false },

  // 🖥️ 4B. DESKTOP & GUI AUTOMATION
  { name: "launch_process", mcpName: "desktop_launch_process", desc: "[🖥️ DESKTOP] Launch an application, installer, or executable detached via Windows Start-Process (returns PID only, no stdout/stderr; supports window_style and elevation).", schema: { command: { type: "string" }, args: { type: "string" }, window_style: { type: "string", enum: ["Hidden", "Normal", "Minimized", "Maximized"] }, elevated: { type: "boolean" } }, required: ["command"], ro: false },
  { name: "app_control", desc: "[🖥️ DESKTOP] Launch/list/focus/close desktop apps", schema: { action: { type: "string" }, path: { type: "string" }, title: { type: "string" } }, required: [], ro: false },
  { name: "window_management", desc: "[🖥️ DESKTOP] List/focus/minimize/maximize/close windows", schema: { action: { type: "string" }, title: { type: "string" } }, required: [], ro: false },
  { name: "keyboard", desc: "[🖥️ DESKTOP] Type text or send hotkeys", schema: { action: { type: "string" }, text: { type: "string" }, keys: { type: "string" } }, required: [], ro: false },
  { name: "mouse", desc: "[🖥️ DESKTOP] Control mouse cursor and click", schema: { action: { type: "string" }, x: { type: "number" }, y: { type: "number" }, button: { type: "string" } }, required: [], ro: false },
  { name: "ui_tree", desc: "[🖥️ DESKTOP] Read UI element tree of window", schema: { window_title: { type: "string" } }, required: ["window_title"], ro: true },
  { name: "ui_find", desc: "[🖥️ DESKTOP] Find UI elements by name or type", schema: { window_title: { type: "string" }, name: { type: "string" }, control_type: { type: "string" } }, required: ["window_title"], ro: true },
  { name: "ui_click", desc: "[🖥️ DESKTOP] Click UI element by name", schema: { window_title: { type: "string" }, name: { type: "string" }, control_type: { type: "string" } }, required: ["window_title", "name"], ro: false },
  { name: "ui_read", desc: "[🖥️ DESKTOP] Read text values from window UI elements", schema: { window_title: { type: "string" } }, required: ["window_title"], ro: true },
  { name: "active_window", mcpName: "desktop_active_window", desc: "[🖥️ DESKTOP] Get the currently focused foreground window (PID, process name, title, className, screen rect) via sub-millisecond native Rust Win32 API.", schema: {}, required: [], ro: true },

  // 🖥️ 5. SYSTEM DIAGNOSTICS & OS HARDWARE
  { name: "system_info", desc: "[🖥️ SYSTEM] Get system specs & memory info", schema: {}, required: [], ro: true },
  { name: "network_info", desc: "[🖥️ SYSTEM] Get network interfaces & IP addresses", schema: {}, required: [], ro: true },
  { name: "disk_usage", desc: "[🖥️ SYSTEM] Check disk space usage", schema: { path: { type: "string" }, drive: { type: "string" } }, required: [], ro: true },
  { name: "startup_items", desc: "[🖥️ SYSTEM] List Windows startup programs", schema: {}, required: [], ro: true },
  { name: "event_log", desc: "[🖥️ SYSTEM] Read Windows event logs", schema: { log_name: { type: "string" }, max_events: { type: "number" } }, required: [], ro: true },
  { name: "port_scan", desc: "[🖥️ SYSTEM] Scan target network ports", schema: { host: { type: "string" }, ports: { type: "array", items: { type: "number" } } }, required: [], ro: true },
  { name: "display_info", desc: "[🖥️ SYSTEM] Monitor & screen resolution info", schema: {}, required: [], ro: true },
  { name: "network_connections", desc: "[🖥️ SYSTEM] Active TCP connections", schema: {}, required: [], ro: true },
  { name: "wifi_list", desc: "[🖥️ SYSTEM] Available WiFi networks", schema: {}, required: [], ro: true },
  { name: "bluetooth_list", desc: "[🖥️ SYSTEM] Paired Bluetooth devices", schema: {}, required: [], ro: true },
  { name: "taskbar_control", desc: "[🖥️ DESKTOP] Show or hide Windows taskbar", schema: { action: { type: "string" } }, required: [], ro: false },
  { name: "desktop_icons", desc: "[🖥️ DESKTOP] List icons on Desktop", schema: {}, required: [], ro: true },
  { name: "battery_info", desc: "[🖥️ SYSTEM] Read battery status", schema: {}, required: [], ro: true },
  { name: "registry_get", desc: "[🖥️ SYSTEM] Read Windows registry key", schema: { path: { type: "string" } }, required: ["path"], ro: true },
  { name: "registry_set", desc: "[🖥️ SYSTEM] Set Windows registry value", schema: { path: { type: "string" }, name: { type: "string" }, value: { type: "string" }, type: { type: "string" } }, required: ["path", "name", "value"], ro: false },
  { name: "registry_delete", desc: "[🖥️ SYSTEM] Delete Windows registry value", schema: { path: { type: "string" }, name: { type: "string" } }, required: ["path", "name"], ro: false },
  { name: "service_list", desc: "[🖥️ SYSTEM] List Windows services", schema: { name: { type: "string" } }, required: [], ro: true },
  { name: "service_start", desc: "[🖥️ SYSTEM] Start Windows service", schema: { name: { type: "string" } }, required: ["name"], ro: false },
  { name: "service_stop", desc: "[🖥️ SYSTEM] Stop Windows service", schema: { name: { type: "string" } }, required: ["name"], ro: false },
  { name: "env_get", desc: "[🖥️ SYSTEM] Get environment variables", schema: { name: { type: "string" }, scope: { type: "string" } }, required: [], ro: true },
  { name: "env_set", desc: "[🖥️ SYSTEM] Set environment variable", schema: { name: { type: "string" }, value: { type: "string" }, scope: { type: "string" } }, required: ["name", "value"], ro: false },
  { name: "scheduled_task_list", desc: "[🖥️ SYSTEM] List scheduled tasks", schema: { task_name: { type: "string" } }, required: [], ro: true },
  { name: "scheduled_task_create", desc: "[🖥️ SYSTEM] Create scheduled task", schema: { name: { type: "string" }, command: { type: "string" }, trigger: { type: "string" } }, required: ["name", "command"], ro: false },
  { name: "installed_apps", desc: "[🖥️ SYSTEM] List installed programs", schema: {}, required: [], ro: true },

  // 📦 6. UTILITIES, NETWORKING & OS CONTROLS
  { name: "http_request", desc: "[📦 UTILS] Make an HTTP request to a local or remote API. Requires admin scope because it can read or change arbitrary services.", schema: { url: { type: "string" }, method: { type: "string" }, headers: { type: "object" }, body: { type: "string" }, timeout_ms: { type: "number" } }, required: ["url"], ro: false },
  { name: "download_file", desc: "[📦 UTILS] Download file from URL", schema: { url: { type: "string" }, destination: { type: "string" }, timeout_ms: { type: "number" } }, required: ["url", "destination"], ro: false },
  { name: "open_url", desc: "[🖥️ DESKTOP] Open URL in default browser", schema: { url: { type: "string" } }, required: ["url"], ro: false },
  { name: "open_file", desc: "[🖥️ DESKTOP] Open file with associated application", schema: { path: { type: "string" } }, required: ["path"], ro: false },
  { name: "clipboard_control", desc: "[🖥️ DESKTOP] Read or write system clipboard", schema: { action: { type: "string" }, text: { type: "string" } }, required: [], ro: false },
  { name: "notification", desc: "[🖥️ DESKTOP] Display desktop notification popup", schema: { title: { type: "string" }, message: { type: "string" } }, required: ["title", "message"], ro: false },
  { name: "screenshot", desc: "[🖥️ DESKTOP] Capture primary Windows screen screenshot to a PNG file", schema: { output_path: { type: "string" } }, required: [], ro: false },
  { name: "git_control", desc: "[📦 UTILS] Run git status, log, diff --stat, or branch list", schema: { action: { type: "string", enum: ["status", "log", "diff", "branch"] }, path: { type: "string" }, limit: { type: "number" } }, required: ["path"], ro: true },
  { name: "zip_create", desc: "[📦 UTILS] Compress folder into zip archive", schema: { source: { type: "string" }, destination: { type: "string" } }, required: ["source", "destination"], ro: false },
  { name: "zip_extract", desc: "[📦 UTILS] Extract zip archive", schema: { source: { type: "string" }, destination: { type: "string" } }, required: ["source", "destination"], ro: false },
  { name: "base64_control", desc: "[📦 UTILS] Base64 encode or decode text", schema: { action: { type: "string" }, text: { type: "string" } }, required: ["text"], ro: true },
  { name: "json_format", desc: "[📦 UTILS] Pretty format JSON text", schema: { text: { type: "string" } }, required: ["text"], ro: true },
  { name: "uuid_generate", desc: "[📦 UTILS] Generate random UUID v4", schema: {}, required: [], ro: true },
  { name: "regex_test", desc: "[📦 UTILS] Test regex against text", schema: { pattern: { type: "string" }, text: { type: "string" }, flags: { type: "string" } }, required: ["pattern", "text"], ro: true },
  { name: "ping", desc: "[📦 UTILS] Health ping test", schema: {}, required: [], ro: true },
  {
    name: "time_now",
    desc: "[📦 UTILS] Get current system timestamp in ISO, UTC, local, and epoch formats with timezone offset",
    schema: {},
    required: [],
    ro: true
  },
  {
    name: "generate_hash",
    desc: "[📦 UTILS] Generate cryptographic hash (sha256, sha512, md5) of any text string",
    schema: {
      text: { type: "string", description: "Input string to hash" },
      algorithm: { type: "string", description: "Hash algorithm: 'sha256' (default), 'sha512', or 'md5'" }
    },
    required: ["text"],
    ro: true
  },
  {
    name: "dns_lookup",
    desc: "[📦 UTILS] Resolve domain name records (A, AAAA, CNAME, MX, TXT) via DNS",
    schema: {
      host: { type: "string", description: "Hostname or domain to resolve" },
      rrtype: { type: "string", description: "Record type: 'A' (default), 'AAAA', 'MX', 'TXT', 'CNAME', 'NS'" }
    },
    required: ["host"],
    ro: true
  },
  {
    name: "whois_query",
    desc: "[📦 UTILS] Query domain registration and RDAP/WHOIS metadata",
    schema: {
      domain: { type: "string", description: "Domain name to query (e.g. 'google.com')" }
    },
    required: ["domain"],
    ro: true
  },
  {
    name: "ip_geolocation",
    desc: "[📦 UTILS] Retrieve IP geolocation and ASN metadata for an IP address or hostname",
    schema: {
      ip: { type: "string", description: "Target IP or hostname (leave blank for local egress IP)" }
    },
    required: [],
    ro: true
  },
  {
    name: "batch_execute",
    mcpName: "utils_batch_execute",
    desc: "[📦 UTILS] Run up to 200 tool calls sequentially (default) or concurrently (parallel:true) during one request.",
    schema: {
      calls: {
        type: "array",
        items: {
          type: "object",
          properties: {
            tool: { type: "string", description: "Name of the MCPilot tool to call" },
            args: { type: "object", description: "Arguments for the tool" }
          },
          required: ["tool"]
        },
        description: "Array of tool calls to execute"
      },
      stop_on_error: {
        type: "boolean",
        description: "If true (default sequential), halts execution immediately if any step fails"
      },
      parallel: {
        type: "boolean",
        description: "If true, runs tool calls concurrently (default concurrency 8, max 24)"
      },
      concurrency: {
        type: "number",
        description: "Max concurrent tool calls when parallel=true (1-24)"
      }
    },
    required: ["calls"],
    ro: false
  },
  {
    name: "search_tools",
    mcpName: "utils_search_tools",
    desc: "[📦 UTILS] Discover available MCPilot tools by keyword, category, or read-only flag.",
    schema: {
      query: { type: "string", description: "Keyword substring to match in name or description" },
      category: { type: "string", description: "Filter by category: Admin, Web, Files, Terminal, Desktop, System, Utilities" },
      read_only: { type: "boolean", description: "Filter read-only tools only" },
      limit: { type: "number", description: "Maximum tools returned (default 30, max 200)" }
    },
    required: [],
    ro: true
  },
  {
    name: "port_owners",
    mcpName: "system_port_owners",
    desc: "[🖥️ SYSTEM] List listening TCP ports mapped to owning PIDs and process names",
    schema: {
      port: { type: "number", description: "Optional local TCP port number to filter" }
    },
    required: [],
    ro: true
  },
  {
    name: "environment_snapshot",
    mcpName: "system_environment_snapshot",
    desc: "[🖥️ SYSTEM] Inspect installed toolchains (node, rustc, cargo, rg, git, python, gh, cloudflared), host CPU/RAM, and native/admin status",
    schema: {},
    required: [],
    ro: true
  }
];

// ─── RESOURCES & PROMPTS DEFINITIONS ─────────────
const resources = [
  { uri: "system://info", name: "System Diagnostics", mimeType: "application/json", description: "Current OS, CPU, Memory, Admin Status, and System specs" },
  { uri: "system://logs", name: "MCPilot Active Logs", mimeType: "text/plain", description: "Latest stdout and stderr logs of MCPilot" }
];

const prompts = [
  {
    name: "system_diagnostics",
    description: "Run a full system check including disk, processes, admin status, and network info",
    arguments: []
  },
  {
    name: "code_review",
    description: "Analyze code lines and dependencies of a project directory",
    arguments: [{ name: "path", description: "Root path of project", required: true }]
  }
];

// ─── MCP PROTOCOL JSON-RPC HANDLER ───────────────
async function handleRpc(method, params, id) {
  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: { listChanged: false }, resources: {}, prompts: {} },
        serverInfo: { name: "mcpilot", version: VERSION }
      }
    };
  }

  if (String(method).startsWith("notifications/") || method === "cancelled") {
    return null;
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        tools: rt.filterToolDefs(toolDefs, describeToolCategory).map(t => {
          let prefix = "";
          if (t.desc.includes("[🔐 ADMIN]")) prefix = "admin_";
          else if (t.desc.includes("[🌐 WEB SCRAPING]")) prefix = "web_";
          else if (t.desc.includes("[📁 FILE SYSTEM]")) prefix = "file_";
          else if (t.desc.includes("[⚡ TERMINAL]")) prefix = "terminal_";
          else if (t.desc.includes("[🖥️ DESKTOP]")) prefix = "desktop_";
          else if (t.desc.includes("[🖥️ SYSTEM]")) prefix = "system_";
          else if (t.desc.includes("[📦 UTILS]")) prefix = "utils_";

          const namespacedName = t.mcpName || (t.name.startsWith(prefix) ? t.name : `${prefix}${t.name}`);
          return {
            name: namespacedName,
            description: t.desc,
            inputSchema: { type: "object", properties: t.schema, required: t.required || [] },
            annotations: {
              readOnlyHint: t.ro,
              destructiveHint: !t.ro,
              highRiskHint: t.name === "toggle_admin_mode",
              confidentialHint: t.name === "toggle_admin_mode"
            }
          };
        })
      }
    };
  }

  if (method === "tools/call") {
    const { name, arguments: args } = params || {};
    const cleanName = name ? String(name).toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/^_+|_+$/g, "") : "";
    const resolvedName = resolveToolName(name);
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
    return { jsonrpc: "2.0", id, result: { resources } };
  }

  if (method === "resources/read") {
    const { uri: targetUri } = params || {};
    if (targetUri === "system://info") {
      const res = await tools.system_info();
      return { jsonrpc: "2.0", id, result: { contents: [{ uri: targetUri, mimeType: "application/json", text: res.content[0].text }] } };
    }
    if (targetUri === "system://logs") {
      const rawText = fs.existsSync(LOG_FILE) ? fs.readFileSync(LOG_FILE, "utf-8") : "No log file found.";
      const text = redactSecrets(rawText);
      return { jsonrpc: "2.0", id, result: { contents: [{ uri: targetUri, mimeType: "text/plain", text }] } };
    }
    return { jsonrpc: "2.0", id, error: { code: -32602, message: `Resource not found: ${targetUri}` } };
  }

  if (method === "prompts/list") {
    return { jsonrpc: "2.0", id, result: { prompts } };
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

// ─── SSE SESSIONS MAP & SAFE SEND ─────────────────
const sseSessions = new Map(); // sessionId -> http.ServerResponse

function safeSendSse(sseRes, sessionId, dataStr) {
  if (!sseRes || sseRes.writableEnded || !sseRes.writable) {
    if (sessionId) sseSessions.delete(sessionId);
    return false;
  }
  try {
    sseRes.write(dataStr);
    return true;
  } catch (e) {
    logMessage("SSE_WRITE_ERR", e.message, { sessionId });
    if (sessionId) sseSessions.delete(sessionId);
    return false;
  }
}

function sendJson(res, statusCode, data, extraHeaders = {}) {
  try {
    const jsonStr = JSON.stringify(data);
    const buf = Buffer.from(jsonStr, "utf-8");
    res.writeHead(statusCode, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": buf.length,
      ...extraHeaders
    });
    res.end(buf);
  } catch (e) {
    res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: e.message }));
  }
}

function readRequestBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on("data", chunk => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        reject(Object.assign(new Error("Request body is too large."), { statusCode: 413 }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!settled) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", error => {
      if (!settled) reject(error);
    });
  });
}

function requestOrigin(req) {
  const host = String(req.headers.host || "").trim();
  if (!host || /[\r\n/\\]/.test(host)) return "";
  let protocol = req.socket?.encrypted ? "https" : "http";
  if (isTrustedProxy(req)) {
    const forwarded = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
    if (forwarded === "https" || forwarded === "http") {
      protocol = forwarded;
    } else if (req.headers["cf-visitor"]) {
      try {
        const visitor = JSON.parse(req.headers["cf-visitor"]);
        if (visitor && (visitor.scheme === "https" || visitor.scheme === "http")) {
          protocol = visitor.scheme.toLowerCase();
        }
      } catch {}
    } else if (String(req.headers["x-forwarded-ssl"] || "").toLowerCase() === "on") {
      protocol = "https";
    }
  }
  return protocol + "://" + host;
}

function setSecurityHeaders(req, res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  const origin = String(req.headers.origin || "");
  if (origin && (origin === requestOrigin(req) || ALLOWED_ORIGINS.has(origin))) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Mcp-Session-Id, X-MCP-Version, X-MCP-Transport, X-API-Key, X-Token, X-MCPilot-Token, X-Target-Path, X-SHA256, X-Chunk-SHA256, X-Transfer-Id, X-Transfer-Final, X-Confirm-Overwrite, Accept, Range, Content-Range");
    res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, Content-Type, Content-Length, Content-Range, Accept-Ranges, Content-Disposition");
    res.setHeader("Vary", "Origin");
  }
}

function setDashboardHeaders(res) {
  res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
}

function serveDashboardAsset(res, fileName) {
  const fileMap = {
    "/app": ["dashboard/index.html", "text/html; charset=utf-8"],
    "/dashboard": ["dashboard/index.html", "text/html; charset=utf-8"],
    "/assets/app.css": ["dashboard/app.css", "text/css; charset=utf-8"],
    "/assets/app.js": ["dashboard/app.js", "text/javascript; charset=utf-8"],
    "/health": ["dashboard/health.html", "text/html; charset=utf-8"],
    "/assets/health.css": ["dashboard/health.css", "text/css; charset=utf-8"],
    "/assets/health.js": ["dashboard/health.js", "text/javascript; charset=utf-8"],
    "/favicon.svg": ["dashboard/favicon.svg", "image/svg+xml"]
  };
  const entry = fileMap[fileName];
  if (!entry) return false;
  try {
    const body = fs.readFileSync(path.join(__dirname, entry[0]));
    setDashboardHeaders(res);
    res.writeHead(200, { "Content-Type": entry[1], "Content-Length": body.length });
    res.end(body);
  } catch (error) {
    sendJson(res, 500, { error: "Dashboard asset unavailable." });
  }
  return true;
}

function getWatchdogStatus(timeoutMs = 1200) {
  return new Promise(resolve => {
    const request = http.get("http://127.0.0.1:27878/status", { timeout: timeoutMs }, response => {
      let body = "";
      response.on("data", chunk => { if (body.length < 65536) body += chunk; });
      response.on("end", () => {
        try {
          if (response.statusCode !== 200) return resolve({ reachable: false });
          resolve(Object.assign({ reachable: true }, JSON.parse(body)));
        } catch { resolve({ reachable: false }); }
      });
    });
    request.on("error", () => resolve({ reachable: false }));
    request.on("timeout", () => { request.destroy(); resolve({ reachable: false }); });
  });
}

const _wdTunnelCache = { at: 0, inflight: null, data: null };
function sanitizeTunnelPublic(wd) {
  if (!wd || wd.reachable !== true || wd.tunnelEnabled !== true) return null;
  const ready = wd.tunnel && wd.tunnel.ready;
  const canary = wd.tunnel && wd.tunnel.canary;
  return {
    connected: !!(ready && ready.ok) && !!(wd.managedPids && wd.managedPids.tunnel),
    protocol: (wd.tunnel && wd.tunnel.protocol) || null,
    connections: ready && typeof ready.connections === "number" ? ready.connections : 0,
    networkUp: wd.tunnel ? wd.tunnel.networkUp === true : null,
    canaryOk: canary ? canary.ok === true : null,
    canaryMs: canary && typeof canary.lastMs === "number" ? Math.round(canary.lastMs * 10) / 10 : null
  };
}
function getPublicTunnelHealth(awaitFresh = false) {
  const fresh = Date.now() - _wdTunnelCache.at < 3000;
  if (fresh) return Promise.resolve(_wdTunnelCache.data);
  if (!_wdTunnelCache.inflight) {
    _wdTunnelCache.inflight = getWatchdogStatus(awaitFresh ? 350 : 120)
      .then(wd => {
        _wdTunnelCache.data = sanitizeTunnelPublic(wd);
        _wdTunnelCache.at = Date.now();
        return _wdTunnelCache.data;
      })
      .catch(() => _wdTunnelCache.data)
      .finally(() => { _wdTunnelCache.inflight = null; });
  }
  return awaitFresh ? _wdTunnelCache.inflight : Promise.resolve(_wdTunnelCache.data);
}

const LIVE_TRANSFER_MAX = 14;
let liveTransferSeq = 0;
const liveActiveCalls = new Map();
const liveRecentTransfers = [];

function beginLiveTransfer(toolName, transport) {
  const def = findToolDefinition(toolName);
  const resolved = def ? def.name : String(toolName || "unknown").slice(0, 64);
  const category = def ? describeToolCategory(def) : "Utilities";
  liveTransferSeq += 1;
  const seq = liveTransferSeq;
  liveActiveCalls.set(seq, {
    seq,
    startedAt: Date.now(),
    ts: new Date().toISOString(),
    tool: resolved,
    category,
    transport: transport || "http"
  });
  return seq;
}

function endLiveTransfer(seq, okFlag, byteCount = 0) {
  if (!seq) return;
  const entry = liveActiveCalls.get(seq);
  liveActiveCalls.delete(seq);
  if (!entry) return;
  liveRecentTransfers.unshift({
    seq: entry.seq,
    ts: new Date().toISOString(),
    tool: entry.tool,
    category: entry.category,
    transport: entry.transport,
    status: okFlag ? "ok" : "error",
    ms: Math.max(1, Date.now() - entry.startedAt),
    bytes: Math.max(0, Number(byteCount) || 0)
  });
  if (liveRecentTransfers.length > LIVE_TRANSFER_MAX) liveRecentTransfers.length = LIVE_TRANSFER_MAX;
}

function getLiveActivitySnapshot() {
  const now = Date.now();
  return {
    totalCalls: liveTransferSeq,
    activeCount: liveActiveCalls.size,
    active: Array.from(liveActiveCalls.values()).map(item => ({
      seq: item.seq,
      tool: item.tool,
      category: item.category,
      transport: item.transport,
      elapsedMs: Math.max(0, now - item.startedAt)
    })),
    recent: liveRecentTransfers.slice(0, LIVE_TRANSFER_MAX)
  };
}

function restartManagedServer() {
  return new Promise(resolve => {
    const request = http.request("http://127.0.0.1:27878/restart", {
      method: "POST",
      timeout: 1800,
      headers: { Authorization: "Bearer " + AUTH_TOKEN, "Content-Length": "0" }
    }, response => {
      let body = "";
      response.on("data", chunk => { if (body.length < 4096) body += chunk; });
      response.on("end", () => resolve({ statusCode: response.statusCode, body }));
    });
    request.on("error", error => resolve({ error: error.message }));
    request.on("timeout", () => { request.destroy(); resolve({ error: "The local watchdog did not respond." }); });
    request.end();
  });
}

function stopManagedServices() {
  return new Promise(resolve => {
    const request = http.request("http://127.0.0.1:27878/stop", {
      method: "POST",
      timeout: 1800,
      headers: { Authorization: "Bearer " + AUTH_TOKEN, "Content-Length": "0" }
    }, response => {
      let body = "";
      response.on("data", chunk => { if (body.length < 4096) body += chunk; });
      response.on("end", () => resolve({ statusCode: response.statusCode, body }));
    });
    request.on("error", error => resolve({ error: error.message }));
    request.on("timeout", () => { request.destroy(); resolve({ error: "The local watchdog did not respond." }); });
    request.end();
  });
}

function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    stream.on("data", chunk => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function replaceFileAtomically(sourcePath, targetPath) {
  try {
    fs.renameSync(sourcePath, targetPath);
    return;
  } catch (error) {
    if (!fs.existsSync(targetPath) || !["EEXIST", "EPERM", "ENOTEMPTY"].includes(error.code)) throw error;
  }
  const backup = targetPath + ".mcpilot-backup-" + crypto.randomBytes(6).toString("hex");
  fs.renameSync(targetPath, backup);
  try {
    fs.renameSync(sourcePath, targetPath);
    try { fs.unlinkSync(backup); } catch {}
  } catch (error) {
    try { fs.renameSync(backup, targetPath); } catch {}
    throw error;
  }
}

async function handleUpload(req, res, parsedUrl) {
  const maxUploadBytes = Number(process.env.MCPILOT_MAX_UPLOAD_BYTES) || APP_CONFIG.maxUploadBytes;
  const targetPath = parsedUrl.searchParams.get("path") || req.headers["x-target-path"];
  if (!targetPath || typeof targetPath !== "string") {
    sendJson(res, 400, { ok: false, error: "Provide a destination path." });
    return;
  }
  const resolvedPath = path.resolve(targetPath);
  const blockedUpload = rt.pathPolicy("overwrite", resolvedPath);
  if (blockedUpload) {
    sendJson(res, 403, { ok: false, error: blockedUpload });
    return;
  }
  try {
    const declared = Number(req.headers["content-length"]) || 0;
    const fsInfo = fs.statfsSync(path.parse(resolvedPath).root);
    const freeBytes = Number(fsInfo.bavail) * Number(fsInfo.bsize);
    if (declared && freeBytes - declared < 3 * 1024 * 1024 * 1024) { sendJson(res, 507, { ok: false, error: "Refused: this upload would leave less than 3 GB free on the target drive (free: " + Math.round(freeBytes / 1048576) + " MB)." }); return; }
  } catch {}
  const mode = parsedUrl.searchParams.get("mode") || "write";
  const transferId = String(req.headers["x-transfer-id"] || "");
  const legacySingleWrite = !transferId && mode === "write";
  const validTransferId = /^[A-Za-z0-9_-]{16,80}$/.test(transferId);
  if (!legacySingleWrite && !validTransferId) {
    sendJson(res, 400, { ok: false, error: "A valid X-Transfer-Id is required." });
    return;
  }
  const id = legacySingleWrite ? crypto.randomBytes(18).toString("base64url") : transferId;
  const finalChunk = legacySingleWrite || String(req.headers["x-transfer-final"] || "").toLowerCase() === "true";
  const offsetRaw = parsedUrl.searchParams.get("offset");
  const offset = offsetRaw == null ? 0 : Number(offsetRaw);
  if (!Number.isSafeInteger(offset) || offset < 0 || !["write", "append"].includes(mode) || (mode === "write" && offset !== 0)) {
    sendJson(res, 400, { ok: false, error: "Invalid transfer mode or byte offset." });
    return;
  }
  const tempPath = path.join(path.dirname(resolvedPath), "." + path.basename(resolvedPath) + ".mcpilot-" + id + ".part");
  const confirmOverwrite = String(req.headers["x-confirm-overwrite"] || "").toLowerCase() === "true";
  if (fs.existsSync(resolvedPath) && !confirmOverwrite) {
    sendJson(res, 409, { ok: false, error: "Destination exists. Confirm overwrite with X-Confirm-Overwrite: true." });
    return;
  }
  if (mode === "write") {
    try { fs.mkdirSync(path.dirname(resolvedPath), { recursive: true }); }
    catch { sendJson(res, 500, { ok: false, error: "Could not create the destination directory." }); return; }
    if (fs.existsSync(tempPath)) {
      sendJson(res, 409, { ok: false, error: "This transfer ID is already in use." });
      return;
    }
  } else {
    if (!fs.existsSync(tempPath)) {
      sendJson(res, 409, { ok: false, error: "The staged transfer is missing. Start again from byte zero." });
      return;
    }
    let currentSize = -1;
    try { currentSize = fs.statSync(tempPath).size; } catch {}
    if (currentSize !== offset) {
      sendJson(res, 409, { ok: false, error: "The supplied offset does not match the staged file size.", expectedOffset: currentSize });
      return;
    }
  }
  const contentLength = Number(req.headers["content-length"] || 0);
  if (contentLength > maxUploadBytes || offset + contentLength > maxUploadBytes) {
    sendJson(res, 413, { ok: false, error: "Upload exceeds the configured size limit." });
    return;
  }
  const streamOptions = mode === "write" ? { flags: "wx" } : { flags: "a" };
  let output;
  try { output = fs.createWriteStream(tempPath, streamOptions); }
  catch { sendJson(res, 500, { ok: false, error: "Could not open the staging file." }); return; }
  const chunkHash = crypto.createHash("sha256");
  let bytes = 0;
  let failed = false;
  req.on("data", chunk => {
    bytes += chunk.length;
    if (offset + bytes > maxUploadBytes && !failed) {
      failed = true;
      req.unpipe(output);
      output.destroy();
      req.resume();
      try { fs.unlinkSync(tempPath); } catch {}
      sendJson(res, 413, { ok: false, error: "Upload exceeds the configured size limit." });
      return;
    }
    chunkHash.update(chunk);
  });
  req.pipe(output);
  output.on("error", error => {
    if (failed) return;
    failed = true;
    logMessage("FILE_UPLOAD_ERR", "Staged upload failed: " + error.message);
    try { fs.unlinkSync(tempPath); } catch {}
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: "Could not write the staged upload." });
  });
  req.on("error", error => {
    if (failed) return;
    failed = true;
    logMessage("FILE_UPLOAD_ERR", "Upload stream interrupted: " + error.message);
    output.destroy();
    try { fs.unlinkSync(tempPath); } catch {}
  });
  output.on("finish", async () => {
    if (failed) return;
    const chunkSha256 = chunkHash.digest("hex");
    const expectedChunkSha = String(req.headers["x-chunk-sha256"] || "").trim().toLowerCase();
    if (expectedChunkSha && (!/^[a-f0-9]{64}$/.test(expectedChunkSha) || !safeEqual(expectedChunkSha, chunkSha256))) {
      try { fs.unlinkSync(tempPath); } catch {}
      sendJson(res, 422, { ok: false, error: "Chunk checksum verification failed. The staged transfer was discarded." });
      return;
    }
    let totalSize = 0;
    try { totalSize = fs.statSync(tempPath).size; } catch {}
    if (!finalChunk) {
      sendJson(res, 202, { ok: true, partial: true, transferId: id, bytesUploaded: bytes, totalFileSize: totalSize, chunkSha256 });
      return;
    }
    const expectedSha = String(req.headers["x-sha256"] || parsedUrl.searchParams.get("sha256") || "").trim().toLowerCase();
    if (expectedSha && !/^[a-f0-9]{64}$/.test(expectedSha)) {
      try { fs.unlinkSync(tempPath); } catch {}
      sendJson(res, 400, { ok: false, error: "X-SHA256 must be a 64-character SHA-256 digest." });
      return;
    }
    let wholeSha256;
    try { wholeSha256 = await hashFile(tempPath); }
    catch {
      try { fs.unlinkSync(tempPath); } catch {}
      sendJson(res, 500, { ok: false, error: "Could not verify the completed upload." });
      return;
    }
    if (expectedSha && !safeEqual(expectedSha, wholeSha256)) {
      try { fs.unlinkSync(tempPath); } catch {}
      logMessage("FILE_UPLOAD_REJECTED", "Upload checksum mismatch; staged file discarded.");
      sendJson(res, 422, { ok: false, error: "Checksum verification failed. Existing destination was preserved." });
      return;
    }
    try {
      if (fs.existsSync(resolvedPath) && !confirmOverwrite) {
        fs.unlinkSync(tempPath);
        sendJson(res, 409, { ok: false, error: "Destination exists. Confirm overwrite before completing the transfer." });
        return;
      }
      replaceFileAtomically(tempPath, resolvedPath);
    } catch (error) {
      try { fs.unlinkSync(tempPath); } catch {}
      logMessage("FILE_UPLOAD_ERR", "Could not commit staged upload: " + error.message);
      sendJson(res, 500, { ok: false, error: "Could not commit the completed upload." });
      return;
    }
    logMessage("FILE_UPLOAD", "Completed transfer " + id + " (" + bytes + " bytes in final request; total " + totalSize + " bytes).");
    sendJson(res, 200, { ok: true, path: resolvedPath, transferId: id, bytesUploaded: bytes, totalFileSize: totalSize, mode, sha256: wholeSha256, shaMatch: true });
  });
}

// ─── HTTP SERVER ─────────────────────────────────

// ─── BUILT-IN CONTROL CENTER DASHBOARD HTML ───

function startHttpServer(port) {
  const server = http.createServer(async (req, res) => {
    const startTime = Date.now();
    req.on("error", (e) => logMessage("REQ_SOCKET_ERR", e.message));
    res.on("error", (e) => logMessage("RES_SOCKET_ERR", e.message));

    setSecurityHeaders(req, res);
    if (req.method === "OPTIONS") {
      if (req.headers.origin && !res.hasHeader("Access-Control-Allow-Origin")) {
        sendJson(res, 403, { ok: false, error: "Origin is not allowed." });
        return;
      }
      res.writeHead(204);
      res.end();
      return;
    }

    const clientIp = getClientIp(req);
    if (!isAllowedHostHeader(req)) {
      logMessage("MISDIRECTED_HOST", "Rejected request with disallowed Host header", { host: String(req.headers.host || "").slice(0, 120), ip: clientIp });
      sendJson(res, 421, { ok: false, error: "Misdirected Request: disallowed Host header." });
      return;
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url, 'http://localhost');
    } catch (e) {
      logMessage("WARN", "Invalid URL request", { url: req.url, ip: clientIp });
      sendJson(res, 400, { error: "Invalid URL" });
      return;
    }
    const pathname = parsedUrl.pathname;
    const suppliedSessionId = String(req.headers["mcp-session-id"] || parsedUrl.searchParams.get("sessionId") || "");
    const clientSessionId = /^[A-Za-z0-9._~-]{1,128}$/.test(suppliedSessionId) ? suppliedSessionId : crypto.randomUUID();
    res.setHeader("Mcp-Session-Id", clientSessionId);

    res.once("finish", () => {
      if (!APP_CONFIG.requestLogging) return;
      const remote = isLoopback(clientIp) ? "loopback" : clientIp;
      if (remote === "loopback" && pathname === "/health" && res.statusCode === 200 && Date.now() - startTime < 1000) return;
      logMessage("HTTP_REQ", `${req.method} ${pathname} → ${res.statusCode} (${Date.now() - startTime}ms)`, { ip: remote });
    });

    res.once("close", () => {
      if (res.writableFinished) return;
      if (req.method === "GET" && (pathname === "/mcp" || pathname === "/sse")) return;
      logMessage("HTTP_ABORT", req.method + " " + pathname + " - connection closed before the response finished after " + (Date.now() - startTime) + "ms (client or tunnel dropped it)", { ip: isLoopback(clientIp) ? "loopback" : clientIp });
    });

    // 1. IP Security Lockout Check (enforced strictly before auth attempts on non-session requests)
    if (isIpLocked(clientIp) && !isBrowserSession(req)) {
      logLockoutOnce(clientIp);
      sendJson(res, 429, { ok: false, error: "Too many failed authentication attempts. IP temporarily locked out." }, { "Retry-After": "900" });
      return;
    }

    if (req.method === "POST" && pathname === "/api/session") {
      const th = checkAuthThrottle(clientIp, "login", 12, 60000);
      if (!th.allowed) {
        sendJson(res, 429, { ok: false, error: "Too many sign-in attempts. Wait before retrying." }, { "Retry-After": String(th.retryAfterSec) });
        return;
      }
      if (req.headers.origin && !res.hasHeader("Access-Control-Allow-Origin")) {
        sendJson(res, 403, { ok: false, error: "Origin is not allowed." });
        return;
      }
      let body;
      try { body = JSON.parse(await readRequestBody(req, 8192) || "{}"); }
      catch (error) {
        sendJson(res, error.statusCode || 400, { ok: false, error: error.statusCode === 413 ? error.message : "Invalid sign-in request." });
        return;
      }
      if (body.local === true && canAutoSignInLocalDashboard(req)) {
        createBrowserSession(res, req);
        res.setHeader("Cache-Control", "no-store");
        sendJson(res, 200, { authenticated: true, local: true, expiresInSeconds: Math.floor(SESSION_TTL_MS / 1000) });
        return;
      }
      if (typeof body.token !== "string" || !safeEqual(body.token.trim(), AUTH_TOKEN)) {
        registerAuthFailure(clientIp);
        sendJson(res, 401, { ok: false, error: "Invalid credentials." });
        return;
      }
      registerAuthSuccess(clientIp);
      createBrowserSession(res, req);
      res.setHeader("Cache-Control", "no-store");
      sendJson(res, 200, { authenticated: true, expiresInSeconds: Math.floor(SESSION_TTL_MS / 1000) });
      return;
    }

    if (pathname === "/api/session" && req.method === "GET") {
      if (!isBrowserSession(req)) {
        res.setHeader("Cache-Control", "no-store");
        sendJson(res, 200, { authenticated: false });
        return;
      }
      sendJson(res, 200, { authenticated: true, expiresInSeconds: Math.floor(SESSION_TTL_MS / 1000) });
      return;
    }

    if (pathname === "/api/session" && req.method === "DELETE") {
      clearBrowserSession(req, res);
      sendJson(res, 200, { authenticated: false });
      return;
    }

    if (req.method === "GET" && (pathname === "/app" || pathname === "/dashboard" || pathname === "/assets/app.css" || pathname === "/assets/app.js" || pathname === "/assets/health.css" || pathname === "/assets/health.js" || pathname === "/favicon.svg")) {
      if (serveDashboardAsset(res, pathname)) return;
    }

    if (req.method === "GET" && pathname === "/" && (req.headers.accept || "").includes("text/html")) {
      if (serveDashboardAsset(res, "/app")) return;
    }

    if (pathname === "/register" || pathname === "/authorize" || pathname === "/authorize/decision" || pathname === "/token") {
      const thOauth = checkAuthThrottle(clientIp, "oauth", 30, 60000);
      if (!thOauth.allowed) {
        sendJson(res, 429, { error: "temporarily_unavailable", error_description: "Too many OAuth requests. Slow down and retry." }, { "Retry-After": String(thOauth.retryAfterSec) });
        return;
      }
    }

    const oauthHandled = await oauth.handle(req, res, pathname, parsedUrl, {
      sendJson,
      logMessage,
      readBody: readRequestBody,
      requestOrigin: () => requestOrigin(req),
      allowedOrigins: ALLOWED_ORIGINS,
      checkAuth,
      getAccessClaims,
      clientIp,
      isIpLocked,
      registerAuthFailure,
      registerAuthSuccess
    });
    if (oauthHandled) return;

    const publicHealth = req.method === "GET" && (pathname === "/health" || pathname === "/");
    if (!publicHealth && !checkAuth(req)) {
      const thUnauth = checkAuthThrottle(clientIp, "unauth", 40, 60000);
      if (!thUnauth.allowed) {
        sendJson(res, 429, { ok: false, error: "Too many unauthorized requests." }, { "Retry-After": String(thUnauth.retryAfterSec) });
        return;
      }
      if (req.headers["authorization"] || req.headers["x-api-key"] || req.headers["x-token"] || req.headers["x-mcpilot-token"]) registerAuthFailure(clientIp);
      sendJson(res, 401, { ok: false, error: "Unauthorized." }, {
        "WWW-Authenticate": 'Bearer realm="mcpilot", resource_metadata="' + requestOrigin(req) + '/.well-known/oauth-protected-resource"'
      });
      return;
    }
    if (!publicHealth) registerAuthSuccess(clientIp);

    // ─── STREAMABLE HTTP & SSE GET/HEAD STREAMS ───
    if (req.method === "GET" || req.method === "HEAD") {
      const isSseReq = pathname === "/sse" || (pathname === "/mcp" && req.headers["accept"]?.includes("text/event-stream"));
      if (isSseReq) {
        if (sseSessions.size >= 200) {
          sendJson(res, 503, { ok: false, error: "Too many active SSE streams." });
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache, no-transform",
          "Connection": "keep-alive",
          "X-Accel-Buffering": "no"
        });
        sseSessions.set(clientSessionId, res);
        const sseBeat = setInterval(() => { if (!safeSendSse(res, clientSessionId, ": keepalive\n\n")) clearInterval(sseBeat); }, rt.SSE_KEEPALIVE_MS);
        req.on("close", () => { clearInterval(sseBeat); sseSessions.delete(clientSessionId); logMessage("SSE_CLOSE", `Session ${clientSessionId} closed`); });
        safeSendSse(res, clientSessionId, `event: endpoint\ndata: /message?sessionId=${clientSessionId}\n\n`);
        logMessage("SSE_CONNECT", `SSE session ${clientSessionId} opened on ${pathname}`);
        return;
      }

      // ── HIGH-SPEED STREAMING BINARY DOWNLOAD (/api/download) ──
      if (pathname === "/api/download" || pathname === "/download") {
        if (!hasScope(req, "read")) {
          registerAuthFailure(clientIp);
          sendJson(res, 403, { ok: false, error: "The read scope is required." });
          return;
        }

        const targetPath = parsedUrl.searchParams.get("path") || req.headers["x-target-path"];
        if (!targetPath) {
          sendJson(res, 400, { ok: false, error: "Missing 'path' query parameter or X-Target-Path header." });
          return;
        }

        const resolvedPath = path.resolve(targetPath);
        const secWhy = rt.secretReadPolicy("download", resolvedPath);
        if (secWhy) {
          sendJson(res, 403, { ok: false, error: secWhy });
          return;
        }
        if (!fs.existsSync(resolvedPath)) {
          sendJson(res, 404, { ok: false, error: `File not found: ${resolvedPath}` });
          return;
        }

        let stat;
        try {
          stat = fs.statSync(resolvedPath);
          if (stat.isDirectory()) {
            sendJson(res, 400, { ok: false, error: `Target path is a directory. Please use fast_compress or zip first: ${resolvedPath}` });
            return;
          }
        } catch (e) {
          sendJson(res, 500, { ok: false, error: `Failed to stat file: ${e.message}` });
          return;
        }

        const totalSize = stat.size;
        const range = req.headers["range"];
        const filename = path.basename(resolvedPath);

        if (range) {
          const parts = range.replace(/bytes=/, "").split("-");
          let start = parseInt(parts[0], 10);
          let end = parts[1] ? parseInt(parts[1], 10) : totalSize - 1;

          if (isNaN(start)) {
            start = totalSize - end;
            end = totalSize - 1;
          }
          if (start >= totalSize || end >= totalSize || start > end) {
            res.writeHead(416, {
              "Content-Range": `bytes */${totalSize}`,
            });
            res.end();
            return;
          }

          const chunkSize = end - start + 1;
          res.writeHead(206, {
            "Content-Range": `bytes ${start}-${end}/${totalSize}`,
            "Accept-Ranges": "bytes",
            "Content-Length": chunkSize,
            "Content-Type": "application/octet-stream",
          });

          if (req.method === "HEAD") { res.end(); return; }

          const readStream = fs.createReadStream(resolvedPath, { start, end, highWaterMark: 512 * 1024 });
          readStream.pipe(res);
          res.on("close", () => readStream.destroy());
          readStream.on("error", (e) => {
            logMessage("DOWNLOAD_STREAM_ERR", e.message);
            res.destroy();
          });
          return;
        }

        const asciiName = filename.replace(/[^A-Za-z0-9._-]/g, "_") || "download.bin";
        res.writeHead(200, {
          "Content-Length": totalSize,
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
          "Accept-Ranges": "bytes",
        });

        if (req.method === "HEAD") { res.end(); return; }

        const readStream = fs.createReadStream(resolvedPath, { highWaterMark: 512 * 1024 });
        readStream.pipe(res);
        res.on("close", () => readStream.destroy());
        readStream.on("error", (e) => {
          logMessage("DOWNLOAD_STREAM_ERR", e.message);
          res.destroy();
        });
        return;
      }

      if (pathname === "/api/status") {
        if (!hasScope(req, "read")) {
          sendJson(res, 403, { ok: false, error: "The read scope is required." });
          return;
        }
        const watchdog = await getWatchdogStatus();
        const tunnelKnown = !!watchdog.tunnelId;
        sendJson(res, 200, {
          status: "ok",
          service: "mcpilot",
          version: VERSION,
          protocol: "mcp-streamable-http",
          port,
          tools: toolDefs.length,
          uptimeSeconds: Math.floor(process.uptime()),
          build: rt.BUILD,
          ...(isLoopback(clientIp) ? { stats: rt.stats() } : {}),
          memoryMb: process.memoryUsage().rss / (1024 * 1024),
          adminModeEnabled: isAdminEnabled(resolveAdminSessionKey(req, suppliedSessionId)),
          adminSessionsActive: adminEnabledSessions.size,
          adminPasswordRequired: hasAdminPasswordConfigured(),
          nativeAccelerated: rt.hasNativeHelper(),
          canStopServices: isLoopback(req.socket?.remoteAddress) && isLoopbackHost(req.headers.host),
          processElevated: await checkIsAdminProcess(),
          watchdog: {
            reachable: watchdog.reachable === true,
            build: watchdog.build || null,
            pid: watchdog.pid || null,
            uptimeSeconds: watchdog.uptimeSeconds || null,
            mcpilotHealthy: watchdog.mcpilotHealthy === true,
            lastCheckAt: watchdog.lastHealthAt || null,
            restarts: watchdog.restarts || { server: 0, tunnel: 0 },
            managedPids: watchdog.managedPids || { mcpilot: null, tunnel: null },
            adoptedPids: watchdog.adoptedPids || { mcpilot: null, tunnel: null },
            lastError: watchdog.lastError || null
          },
          tunnel: {
            known: tunnelKnown,
            running: watchdog.reachable === true && watchdog.tunnelEnabled === true && !!(watchdog.managedPids && watchdog.managedPids.tunnel),
            external: watchdog.externalTunnelDetected === true,
            id: watchdog.tunnelId || null,
            protocol: watchdog.tunnel && watchdog.tunnel.protocol || null,
            everReady: !!(watchdog.tunnel && watchdog.tunnel.everReady),
            networkUp: watchdog.tunnel ? watchdog.tunnel.networkUp : null,
            ready: watchdog.tunnel ? watchdog.tunnel.ready : null,
            canary: watchdog.tunnel ? watchdog.tunnel.canary : null,
            processName: "Cloudflare Tunnel"
          }
        });
        return;
      }

      if (pathname === "/api/peer") {
        if (!hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
        const peer = readPeerProfile();
        sendJson(res, 200, { configured: !!peer, url: peer ? peer.url : "", label: peer ? peer.label : "PC2" });
        return;
      }

      if (pathname === "/api/peer/status") {
        if (!hasScope(req, "read")) { sendJson(res, 403, { ok: false, error: "The read scope is required." }); return; }
        const peer = readPeerProfile();
        if (!peer) { sendJson(res, 200, { configured: false, online: false, error: "Configure PC2 first." }); return; }
        const probeStarted = Date.now();
        try {
          const result = await peerRequest(peer, "health", { timeoutMs: 6000 });
          sendJson(res, 200, { configured: true, online: result.status === "ok", url: peer.url, version: result.version || null, latencyMs: Date.now() - probeStarted });
        } catch (error) {
          sendJson(res, 200, { configured: true, online: false, url: peer.url, latencyMs: Date.now() - probeStarted, error: error.message });
        }
        return;
      }

      if (pathname === "/api/peer/tools") {
        if (!hasScope(req, "read")) { sendJson(res, 403, { ok: false, error: "The read scope is required." }); return; }
        const peer = readPeerProfile();
        if (!peer) { sendJson(res, 409, { ok: false, error: "Configure PC2 first." }); return; }
        try { sendJson(res, 200, await peerRequest(peer, "api/tools", { timeoutMs: 15000 })); }
        catch (error) { sendJson(res, 502, { ok: false, error: "PC2 tool catalog unavailable: " + error.message }); }
        return;
      }

      if (pathname === "/api/settings") {
        if (!hasScope(req, "admin")) {
          sendJson(res, 403, { ok: false, error: "The admin scope is required." });
          return;
        }
        const envOrigins = (process.env.MCPILOT_ALLOWED_ORIGINS || "").split(",").map(value => value.trim()).filter(Boolean);
        const envUpload = Number(process.env.MCPILOT_MAX_UPLOAD_BYTES);
        sendJson(res, 200, {
          port,
          tokenSource: process.env.MCPILOT_TOKEN ? "environment variable" : "protected local key file",
          allowedOrigins: APP_CONFIG.allowedOrigins,
          effectiveAllowedOrigins: Array.from(new Set([...APP_CONFIG.allowedOrigins, ...envOrigins])),
          allowedOriginsEnvironmentOverride: envOrigins.length > 0,
          maxUploadBytes: Number.isSafeInteger(envUpload) && envUpload > 0 ? envUpload : APP_CONFIG.maxUploadBytes,
          maxUploadEnvironmentOverride: Number.isSafeInteger(envUpload) && envUpload > 0,
          logMaxBytes: APP_CONFIG.logMaxBytes,
          requestLogging: APP_CONFIG.requestLogging,
          logFile: LOG_FILE,
          sessionLifetimeHours: SESSION_TTL_MS / 3600000
        });
        return;
      }

      if (pathname === "/api/oauth/clients") {
        if (!hasScope(req, "admin")) {
          sendJson(res, 403, { ok: false, error: "The admin scope is required." });
          return;
        }
        sendJson(res, 200, { clients: oauth.listClients() });
        return;
      }

      if (pathname === "/api/logs") {
        if (!hasScope(req, "read")) {
          sendJson(res, 403, { ok: false, error: "The read scope is required." });
          return;
        }
        const count = Math.min(500, Math.max(1, parseInt(parsedUrl.searchParams.get("lines") || "250", 10) || 250));
        let lines = [];
        try {
          const logText = fs.existsSync(LOG_FILE) ? fs.readFileSync(LOG_FILE, "utf8") : "";
          lines = logText.split(/\r?\n/).filter(Boolean).slice(-count).map(line => redactSecrets(line));
        } catch {}
        sendJson(res, 200, { lines });
        return;
      }

      // ── FAST FILE METADATA CHECK (/api/file-info) ──
      if (pathname === "/api/file-info") {
        if (!hasScope(req, "read")) {
          sendJson(res, 403, { ok: false, error: "The read scope is required." });
          return;
        }
        const targetPath = parsedUrl.searchParams.get("path");
        if (!targetPath) { sendJson(res, 400, { ok: false, error: "Missing 'path' query parameter." }); return; }
        const resolvedPath = path.resolve(targetPath);
        if (!fs.existsSync(resolvedPath)) {
          sendJson(res, 404, { ok: false, exists: false, error: "File not found" });
          return;
        }
        try {
          const stat = fs.statSync(resolvedPath);
          const wantSha = parsedUrl.searchParams.get("sha256") === "true";
          let sha256 = null;
          if (wantSha && stat.isFile()) sha256 = await hashFile(resolvedPath);
          sendJson(res, 200, {
            ok: true,
            exists: true,
            path: resolvedPath,
            size: stat.size,
            sizeFormatted: (stat.size / (1024 * 1024)).toFixed(2) + " MB",
            isDirectory: stat.isDirectory(),
            isFile: stat.isFile(),
            mtime: stat.mtimeMs,
            sha256
          });
        } catch (e) {
          sendJson(res, 500, { ok: false, error: e.message });
        }
        return;
      }

      if (pathname === "/api/tools") {
        if (!hasScope(req, "read")) {
          sendJson(res, 403, { ok: false, error: "The read scope is required." });
          return;
        }
        sendJson(res, 200, {
          tools: toolDefs.map(tool => {
            const risk = describeToolRisk(tool);
            let prefix = "";
            if (tool.desc.includes("[🔐 ADMIN]")) prefix = "admin_";
            else if (tool.desc.includes("[🌐 WEB SCRAPING]")) prefix = "web_";
            else if (tool.desc.includes("[📁 FILE SYSTEM]")) prefix = "file_";
            else if (tool.desc.includes("[⚡ TERMINAL]")) prefix = "terminal_";
            else if (tool.desc.includes("[🖥️ DESKTOP]")) prefix = "desktop_";
            else if (tool.desc.includes("[🖥️ SYSTEM]")) prefix = "system_";
            else if (tool.desc.includes("[📦 UTILS]")) prefix = "utils_";
            const mcpName = tool.mcpName || (tool.name.startsWith(prefix) ? tool.name : `${prefix}${tool.name}`);
            return {
              name: tool.name,
              mcpName,
              description: tool.desc,
              category: describeToolCategory(tool),
              readOnly: !!tool.ro,
              riskLevel: risk.riskLevel,
              effects: risk.effects,
              inputSchema: { type: "object", properties: tool.schema || {}, required: tool.required || [] }
            };
          })
        });
        return;
      }

      const fmt = (parsedUrl.searchParams.get("format") || "").toLowerCase();
      const acceptHdr = String(req.headers.accept || "").toLowerCase();
      if (req.method === "GET" && pathname === "/health" && (fmt === "html" || (fmt !== "json" && acceptHdr.includes("text/html")))) {
        if (serveDashboardAsset(res, "/health")) return;
      }

      const wantLiveTunnel = parsedUrl.searchParams.get("live") === "1";
      const tunnelPublic = await getPublicTunnelHealth(wantLiveTunnel);

      // The public health response intentionally omits machine and privilege details.
      const transportMode = req.headers["cf-connecting-ip"]
        ? "cloudflare-tunnel"
        : (isLoopback(clientIp) ? "loopback" : "lan");
      sendJson(res, 200, {
        status: "ok",
        service: "mcpilot",
        version: VERSION,
        build: rt.BUILD,
        protocol: "mcp-streamable-http",
        tools: toolDefs.length,
        uptimeSeconds: Math.floor(process.uptime()),
        transport: transportMode,
        ...(tunnelPublic ? { tunnel: tunnelPublic } : {}),
        ...(wantLiveTunnel ? { activity: getLiveActivitySnapshot() } : {}),
        timestamp: new Date().toISOString(),
        ...(isLoopback(clientIp) && !req.headers["cf-connecting-ip"] ? { stats: rt.stats() } : {})
      }, { "Cache-Control": "no-store" });
      return;
    }

    if (req.method === "PUT" && pathname === "/api/peer") {
      if (!hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
      let body;
      try { body = JSON.parse(await readRequestBody(req, 8192) || "{}"); }
      catch (error) { sendJson(res, error.statusCode || 400, { ok: false, error: "Invalid PC2 configuration." }); return; }
      try {
        const token = typeof body.token === "string" && body.token ? body.token : (readPeerProfile()?.token || "");
        const peer = await savePeerProfile(body.url, token);
        logMessage("PEER_CONFIGURED", "PC2 connection profile saved.");
        sendJson(res, 200, { ok: true, configured: true, url: peer.url, label: peer.label });
      } catch (error) { sendJson(res, 400, { ok: false, error: error.message }); }
      return;
    }

    if (req.method === "DELETE" && pathname === "/api/peer") {
      if (!hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
      try { await fs.promises.unlink(PEER_PROFILE_FILE); } catch (error) { if (error.code !== "ENOENT") { sendJson(res, 500, { ok: false, error: "Could not remove the saved PC2 profile." }); return; } }
      logMessage("PEER_REMOVED", "PC2 connection profile removed.");
      sendJson(res, 200, { ok: true, configured: false });
      return;
    }

    if (req.method === "POST" && pathname === "/api/settings") {
      if (!hasScope(req, "admin")) {
        sendJson(res, 403, { ok: false, error: "The admin scope is required." });
        return;
      }
      let body;
      try { body = JSON.parse(await readRequestBody(req, 8192) || "{}"); }
      catch (error) {
        sendJson(res, error.statusCode || 400, { ok: false, error: error.statusCode === 413 ? error.message : "Invalid settings request." });
        return;
      }
      let nextConfig;
      try { nextConfig = normalizeAppConfig(Object.assign({}, APP_CONFIG, body)); }
      catch (error) {
        sendJson(res, 400, { ok: false, error: error.message });
        return;
      }
      const tempPath = APP_CONFIG_FILE + "." + crypto.randomBytes(8).toString("hex") + ".tmp";
      try {
        fs.writeFileSync(tempPath, JSON.stringify(nextConfig, null, 2) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
        replaceFileAtomically(tempPath, APP_CONFIG_FILE);
        if (process.platform === "win32") {
          const account = `${process.env.USERDOMAIN || os.hostname()}\\${process.env.USERNAME || os.userInfo().username}`;
          execFile("icacls.exe", [APP_CONFIG_FILE, "/inheritance:r", "/grant:r", `${account}:(F)`, "SYSTEM:(F)"], { windowsHide: true, timeout: 5000 }, () => {});
        }
        APP_CONFIG = nextConfig;
        ALLOWED_ORIGINS = new Set([...APP_CONFIG.allowedOrigins, ...ENV_ALLOWED_ORIGINS]);
        PUBLIC_ALLOWED_HOSTS = loadConfiguredPublicHosts();
        logMessage("SETTINGS_UPDATED", "Control room settings were updated.");
      } catch (error) {
        try { fs.unlinkSync(tempPath); } catch {}
        logMessage("SETTINGS_SAVE_ERR", "Could not save control room settings: " + error.message);
        sendJson(res, 500, { ok: false, error: "Could not save settings. Existing settings were preserved." });
        return;
      }
      sendJson(res, 200, { ok: true, settings: APP_CONFIG });
      return;
    }

    if (req.method === "DELETE" && pathname.startsWith("/api/oauth/clients/")) {
      if (!hasScope(req, "admin")) {
        sendJson(res, 403, { ok: false, error: "The admin scope is required." });
        return;
      }
      let clientId = "";
      try { clientId = decodeURIComponent(pathname.slice("/api/oauth/clients/".length)); } catch {}
      if (!/^mcpilot-[a-f0-9]{36}$/.test(clientId)) {
        sendJson(res, 400, { ok: false, error: "Invalid OAuth client identifier." });
        return;
      }
      if (!oauth.revokeClient(clientId)) {
        sendJson(res, 404, { ok: false, error: "The OAuth client was not found or could not be revoked." });
        return;
      }
      logMessage("OAUTH_CLIENT_REVOKED", "An OAuth client was revoked.");
      sendJson(res, 200, { ok: true, revoked: true });
      return;
    }

    if (req.method === "POST" && (pathname === "/api/upload" || pathname === "/upload")) {
      if (!hasScope(req, "write")) {
        sendJson(res, 403, { ok: false, error: "The write scope is required." });
        return;
      }
      await handleUpload(req, res, parsedUrl);
      return;
    }

    if (req.method === "POST" && pathname === "/api/admin/restart") {
      if (!hasScope(req, "admin")) {
        sendJson(res, 403, { ok: false, error: "The admin scope is required." });
        return;
      }
      const result = await restartManagedServer();
      if (result.error) {
        sendJson(res, 503, { ok: false, error: "The watchdog is unavailable; no process was restarted." });
        return;
      }
      sendJson(res, result.statusCode === 202 ? 202 : 502, result.statusCode === 202
        ? { ok: true, message: "Restart cycle started." }
        : { ok: false, error: "The watchdog rejected the restart request." });
      return;
    }

    if (req.method === "POST" && pathname === "/api/admin/stop") {
      if (!hasScope(req, "admin")) {
        sendJson(res, 403, { ok: false, error: "The admin scope is required." });
        return;
      }
      if (!isLoopback(req.socket?.remoteAddress) || !isLoopbackHost(req.headers.host)) {
        sendJson(res, 403, { ok: false, error: "Stopping services is available only from this PC's loopback control room." });
        return;
      }
      const result = await stopManagedServices();
      if (result.error) {
        sendJson(res, 503, { ok: false, error: "The watchdog is unavailable; no process was stopped." });
        return;
      }
      sendJson(res, result.statusCode === 202 ? 202 : 502, result.statusCode === 202
        ? { ok: true, message: "MCPilot, watchdog, and its managed tunnel are stopping." }
        : { ok: false, error: "The watchdog rejected the stop request." });
      return;
    }

    if (req.method === "POST" && (pathname === "/api/peer/call" || pathname === "/api/peer/transfer")) {
      let body;
      try { body = JSON.parse(await readRequestBody(req, 2 * 1024 * 1024) || "{}"); }
      catch (error) { sendJson(res, error.statusCode || 400, { ok: false, error: "Invalid PC2 operation request." }); return; }
      const peer = readPeerProfile();
      if (!peer) { sendJson(res, 409, { ok: false, error: "Configure PC2 first." }); return; }
      if (pathname === "/api/peer/call") {
        const toolName = String(body.tool || "");
        const args = body.args && typeof body.args === "object" && !Array.isArray(body.args) ? body.args : {};
        const scope = ["batch_execute", "batch_call"].includes(findToolDefinition(toolName)?.name) ? requiredScopeForBatch(args) : requiredScopeForTool(toolName);
        if (!hasScope(req, scope)) { sendJson(res, 403, { ok: false, error: `The ${scope} scope is required for this PC2 tool.` }); return; }
        if (!toolName) { sendJson(res, 400, { ok: false, error: "Choose a PC2 tool first." }); return; }
        try {
          const result = await peerRequest(peer, "api/call", { method: "POST", body: { tool: toolName, args }, timeoutMs: 120000 });
          logMessage("PEER_TOOL_CALL", `PC2 tool '${toolName}' completed (isError: ${!!result.isError}).`);
          sendJson(res, 200, result);
        } catch (error) { sendJson(res, 502, { ok: false, error: "PC2 tool call failed: " + error.message }); }
        return;
      }
      if (!hasScope(req, "write")) { sendJson(res, 403, { ok: false, error: "The write scope is required for file transfer." }); return; }
      const result = await tools.transfer_file_tunnel({
        action: body.action,
        remote_url: peer.url,
        remote_token: peer.token,
        local_path: body.local_path,
        remote_path: body.remote_path,
        overwrite: body.overwrite === true,
        chunk_size_mb: body.chunk_size_mb
      });
      const content = result.content && result.content[0] ? result.content[0].text : "Transfer completed.";
      logMessage("PEER_TRANSFER", `PC2 ${String(body.action || "transfer")} completed (isError: ${!!result.isError}).`);
      sendJson(res, result.isError ? 400 : 200, { ok: !result.isError, content, isError: !!result.isError });
      return;
    }

    if (req.method === "POST") {
      let payload;
      try {
        const body = await readRequestBody(req, 16 * 1024 * 1024);
        payload = JSON.parse(body || "{}");
      } catch (error) {
        sendJson(res, error.statusCode || 400, {
          jsonrpc: "2.0",
          error: { code: error.statusCode === 413 ? -32001 : -32700, message: error.statusCode === 413 ? error.message : "Invalid JSON request body." }
        });
        return;
      }

      if (pathname === "/api/call" && payload.tool) {
        const batchDefinition = findToolDefinition(payload.tool);
        if (!batchDefinition) {
          sendJson(res, 404, { ok: false, error: "Unknown tool. Use the registered tool catalog." });
          return;
        }
        const requiredScope = batchDefinition.name === "batch_execute"
          ? requiredScopeForBatch(payload.args || {})
          : requiredScopeForTool(payload.tool);
        if (!hasScope(req, requiredScope)) {
          sendJson(res, 403, { ok: false, error: "The " + requiredScope + " scope is required." });
          return;
        }
        const toolName = String(payload.tool);
        const cleanName = toolName.toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/^_+|_+$/g, "");
        const resolvedName = resolveToolName(toolName);
        const handler = rt.pickTool(tools, resolvedName, toolName, cleanName);
        if (!handler) {
          sendJson(res, 404, { ok: false, error: "Unknown tool." });
          return;
        }
        const reqArgs = payload.args || {};
        const maxResultChars = reqArgs.unlimited === true ? 0 : (Number(reqArgs.max_chars) > 0 ? Number(reqArgs.max_chars) : undefined);
        const isCanary = isLoopback(clientIp) && req.headers["x-mcpilot-canary"] === "1" && resolvedName === "ping";
        const auditId = isCanary ? null : rt.newId();
        if (!isCanary) {
          const callerContext = authContext(req) || {};
          const auditRec = { id: auditId, ip: isLoopback(clientIp) ? "loopback" : clientIp, auth: callerContext.type, client: callerContext.clientId, tool: toolName, args: rt.auditSummary(reqArgs) };
          logMessage("TOOL_AUDIT", auditRec.tool, auditRec);
          rt.audit({ ev: "call", ...auditRec });
        }
        const callStart = Date.now();
        const routeTransport = req.headers["cf-connecting-ip"] ? "tunnel" : (isLoopback(clientIp) ? "local" : "lan");
        const liveId = isCanary ? 0 : beginLiveTransfer(toolName, routeTransport);
        const adminSessionKey = resolveAdminSessionKey(req, suppliedSessionId);
        let result;
        try {
          result = await rt.withContext({ maxResultChars, unlimited: reqArgs.unlimited === true, clientIp, transport: "http", adminSessionKey }, async () => rt.capResult(await handler(reqArgs)));
        } catch (error) {
          result = { isError: true, content: [{ type: "text", text: error.message || "Tool execution failed." }] };
        }
        const text = result.content && result.content[0] ? result.content[0].text || "" : "";
        if (!isCanary) {
          endLiveTransfer(liveId, !result.isError, Buffer.byteLength(String(text), "utf8"));
          logMessage("TOOL_EXEC", "Tool '" + toolName + "' completed in " + (Date.now() - callStart) + "ms (isError: " + !!result.isError + ")");
          rt.audit({ ev: "done", id: auditId, tool: toolName, ms: Date.now() - callStart, ok: !result.isError });
        }
        sendJson(res, 200, { ok: !result.isError, content: text, isError: !!result.isError, error: result.isError ? text : undefined });
        return;
      }

      const rpcContextBase = {
        profile: String(parsedUrl.searchParams.get("profile") || req.headers["x-mcpilot-profile"] || ""),
        toolsets: String(parsedUrl.searchParams.get("toolsets") || req.headers["x-mcpilot-toolsets"] || req.headers["x-mcp-toolsets"] || "")
      };

      const executeSingleRpc = async (rpcItem, canSse) => {
        if (!rpcItem || typeof rpcItem !== "object" || (!rpcItem.jsonrpc && !rpcItem.method)) {
          return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
        }
        const method = String(rpcItem.method || "");
        let requiredScope = "";
        if (method === "tools/list" || method === "resources/list" || method === "resources/read" || method === "prompts/list" || method === "prompts/get") requiredScope = "read";
        if (method === "resources/read" && rpcItem.params && rpcItem.params.uri === "system://logs") requiredScope = "admin";
        if (method === "tools/call") {
          const tName = rpcItem.params && rpcItem.params.name;
          const definition = findToolDefinition(tName);
          requiredScope = definition && definition.name === "batch_execute"
            ? requiredScopeForBatch(rpcItem.params && rpcItem.params.arguments)
            : requiredScopeForTool(tName);
        }
        if (requiredScope && !hasScope(req, requiredScope)) {
          return { jsonrpc: "2.0", id: rpcItem.id ?? null, error: { code: -32003, message: "The " + requiredScope + " scope is required." } };
        }
        const rpcArgs = (rpcItem.params && rpcItem.params.arguments) || {};
        const maxResultChars = rpcArgs.unlimited === true ? 0 : (Number(rpcArgs.max_chars) > 0 ? Number(rpcArgs.max_chars) : undefined);
        let auditId = null;
        let liveId = 0;
        const routeTransport = req.headers["cf-connecting-ip"] ? "tunnel" : (isLoopback(clientIp) ? "local" : "lan");
        if (method === "tools/call") {
          const callerContext = authContext(req) || {};
          auditId = rt.newId();
          const calledName = String(rpcItem.params && rpcItem.params.name || "");
          const auditRec = { id: auditId, ip: isLoopback(clientIp) ? "loopback" : clientIp, auth: callerContext.type, client: callerContext.clientId, tool: calledName, args: rt.auditSummary(rpcArgs) };
          logMessage("TOOL_AUDIT", auditRec.tool, auditRec);
          rt.audit({ ev: "call", ...auditRec });
          liveId = beginLiveTransfer(calledName, routeTransport);
        }
        const adminSessionKey = resolveAdminSessionKey(req, suppliedSessionId);
        const callStart = Date.now();
        const resp = await rt.withContext({ ...rpcContextBase, sse: canSse, maxResultChars, unlimited: rpcArgs.unlimited === true, clientIp, transport: "http", adminSessionKey }, () => handleRpc(method, rpcItem.params || {}, rpcItem.id));
        if (method === "tools/call") {
          const okRpc = !(resp && (resp.error || (resp.result && resp.result.isError)));
          const rpcText = resp && resp.result && resp.result.content && resp.result.content[0] ? String(resp.result.content[0].text || "") : "";
          endLiveTransfer(liveId, okRpc, Buffer.byteLength(rpcText, "utf8"));
          logMessage("MCP_TOOL_CALL", "Tool '" + String(rpcItem.params && rpcItem.params.name || "") + "' executed in " + (Date.now() - callStart) + "ms");
          rt.audit({ ev: "done", id: auditId, tool: String(rpcItem.params && rpcItem.params.name || ""), ms: Date.now() - callStart, ok: okRpc });
        }
        return resp;
      };

      if (Array.isArray(payload)) {
        if (payload.length === 0 || payload.length > 200) {
          sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32600, message: "JSON-RPC batch array must have 1 to 200 items." } });
          return;
        }
        const responses = (await Promise.all(payload.map(item => executeSingleRpc(item, false)))).filter(Boolean);
        if (!responses.length) { res.writeHead(202); res.end(); return; }
        sendJson(res, 200, responses);
        return;
      }

      if (payload.jsonrpc || payload.method) {
        const method = String(payload.method || "");
        const isNotification = payload.id === undefined || payload.id === null;
        const canSse = !isNotification && method === "tools/call" && pathname !== "/message" && String(req.headers["accept"] || "").includes("text/event-stream");
        const work = executeSingleRpc(payload, canSse);
        let response;
        let streaming = false;
        if (canSse) {
          const early = await rt.raceTimeout(work, rt.SSE_SWITCH_MS);
          if (early.done) response = early.value;
          else {
            streaming = true;
            res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", "Connection": "keep-alive", "X-Accel-Buffering": "no" });
            const beat = setInterval(() => { try { res.write(": keepalive\n\n"); } catch {} }, rt.SSE_KEEPALIVE_MS);
            try { response = await work; } finally { clearInterval(beat); }
          }
        } else {
          response = await work;
        }
        if (pathname === "/message") {
          const sseRes = sseSessions.get(clientSessionId);
          if (sseRes && response) safeSendSse(sseRes, clientSessionId, "event: message\ndata: " + JSON.stringify(response) + "\n\n");
        }
        if (isNotification) { res.writeHead(202); res.end(); return; }
        if (streaming) { res.end("event: message\ndata: " + JSON.stringify(response || { jsonrpc: "2.0", id: payload.id, result: {} }) + "\n\n"); return; }
        sendJson(res, 200, response || { jsonrpc: "2.0", id: payload.id, result: {} });
        return;
      }

      sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: "Invalid JSON-RPC request body." } });
      return;
    }

    sendJson(res, 404, { error: "Not found", endpoints: ["/health", "/api/status", "/api/logs", "/api/tools", "/api/call", "/mcp", "/sse"] });

  });

  // 4.1: Node's 5s keep-alive closed sockets that cloudflared (90s pool) was about to reuse -> intermittent 502. Stay above it.
  server.keepAliveTimeout = 125000;
  server.headersTimeout = 130000;
  server.requestTimeout = 0;
  server.timeout = 0;
  const bindHost = process.env.MCPILOT_BIND || "127.0.0.1";
  ACTIVE_HTTP_PORT = port;
  server.listen(port, bindHost, () => {
    checkIsAdminProcess().catch(() => {});
    logMessage("SERVER_START", `MCPilot v${VERSION} running on http://${bindHost}:${port} (${toolDefs.length} tools)`);
  });
}

// ─── ENTRY POINT (STDIO vs HTTP) ─────────────────
const args = process.argv.slice(2);
if (args.includes("--self-check")) {
  const seen = new Set();
  const duplicateNames = [];
  const missingHandlers = [];
  const invalidSchemas = [];
  for (const definition of toolDefs) {
    if (seen.has(definition.name)) duplicateNames.push(definition.name);
    seen.add(definition.name);
    if (typeof tools[definition.name] !== "function") missingHandlers.push(definition.name);
    if (!definition.schema || typeof definition.schema !== "object" || Array.isArray(definition.schema)) {
      invalidSchemas.push(definition.name + ": schema must be an object");
      continue;
    }
    for (const key of definition.required || []) {
      if (!Object.prototype.hasOwnProperty.call(definition.schema, key)) invalidSchemas.push(definition.name + ": missing required schema field " + key);
    }
  }
  const result = {
    status: missingHandlers.length || duplicateNames.length || invalidSchemas.length ? "failed" : "ok",
    version: VERSION,
    registeredTools: toolDefs.length,
    implementedHandlers: toolDefs.length - missingHandlers.length,
    missingHandlers,
    duplicateNames,
    schemaIssues: invalidSchemas
  };
  process.stdout.write(JSON.stringify(result) + "\n");
  process.exit(result.status === "ok" ? 0 : 1);
} else if (args.includes("--http")) {
  const portIdx = args.indexOf("--port");
  const port = portIdx >= 0 ? parseInt(args[portIdx + 1]) : 7878;
  startHttpServer(port);
} else {
  const readline = require("readline");
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on("line", async line => {
    if (!line.trim()) return;
    try {
      const rpc = JSON.parse(line);
      const response = await rt.withContext({ clientIp: "127.0.0.1", transport: "stdio", adminSessionKey: "stdio" }, () => handleRpc(rpc.method, rpc.params || {}, rpc.id));
      if (response) {
        process.stdout.write(JSON.stringify(response) + "\n");
      }
    } catch (e) {
      console.error("Stdio JSON-RPC error:", e.message);
    }
  });
  console.error(`MCPilot v${VERSION} Stdio MCP server running (${toolDefs.length} tools)`);
}
