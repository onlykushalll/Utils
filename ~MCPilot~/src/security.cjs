"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const http = require("http");
const net = require("net");
const crypto = require("crypto");
const { execFile } = require("child_process");
const { createOAuth } = require("../mcpilot-oauth.cjs");

const DEFAULT_APP_CONFIG = Object.freeze({
  allowedOrigins: [],
  maxUploadBytes: 20 * 1024 * 1024 * 1024,
  logMaxBytes: 5 * 1024 * 1024,
  requestLogging: true
});

function createSecurity({ baseDir, rt, safeEqual, replaceFileAtomically, logMessage }) {
  const TOKEN_FILE = path.join(baseDir, ".mcpilot-token");
  const ADMIN_HASH_FILE = process.env.MCPILOT_ADMIN_HASH_FILE || path.join(baseDir, ".mcpilot-admin-hash");
  const APP_CONFIG_FILE = path.join(baseDir, ".mcpilot-config.json");

  const SESSION_COOKIE = "mcpilot_session";
  const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
  const TRUSTED_PROXIES = new Set((process.env.MCPILOT_TRUSTED_PROXIES || "").split(",").map(v => v.trim()).filter(Boolean));
  const ENV_ALLOWED_ORIGINS = (process.env.MCPILOT_ALLOWED_ORIGINS || "").split(",").map(value => value.trim()).filter(Boolean);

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
    if (!Number.isSafeInteger(maxUploadBytes) || maxUploadBytes < 1024 * 1024 || maxUploadBytes > 20 * 1024 * 1024 * 1024) {
      throw new Error("Maximum upload size must be between 1 MiB and 20 GiB.");
    }
    if (!Number.isSafeInteger(logMaxBytes) || logMaxBytes < 1024 * 1024 || logMaxBytes > 50 * 1024 * 1024) {
      throw new Error("Log rotation size must be between 1 MiB and 50 MiB.");
    }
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

  let APP_CONFIG = loadAppConfig();
  let ALLOWED_ORIGINS = new Set([...APP_CONFIG.allowedOrigins, ...ENV_ALLOWED_ORIGINS]);
  const AUTH_TOKEN = loadAuthToken();
  const browserSessions = new Map();

  const oauth = createOAuth(AUTH_TOKEN, {
    clientsFile: process.env.MCPILOT_OAUTH_CLIENTS_FILE || path.join(baseDir, ".mcpilot-oauth-clients.json"),
    authorizePage: path.join(baseDir, "dashboard", "authorize.html"),
    safeEqual,
    logMessage
  });

  function loadConfiguredPublicHosts() {
    const hosts = new Set();
    const envHosts = (process.env.MCPILOT_PUBLIC_HOSTS || "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
    for (const h of envHosts) hosts.add(h);
    for (const origin of ALLOWED_ORIGINS) {
      try { hosts.add(new URL(origin).hostname.toLowerCase()); } catch {}
    }
    const cfCandidates = [
      path.join(baseDir, "config.yml"),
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

  function updateAppConfig(patch) {
    const nextConfig = normalizeAppConfig(Object.assign({}, APP_CONFIG, patch));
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
      return APP_CONFIG;
    } catch (error) {
      try { fs.unlinkSync(tempPath); } catch {}
      throw error;
    }
  }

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

  const failedAttempts = new Map();
  const authThrottle = new Map();
  const adminPassLockout = { globalCount: 0, globalLockUntil: 0, globalStrikes: 0, byIp: new Map() };
  const __lockLogged = new Map();

  function normalizeIp(ip) {
    let value = String(ip || "").trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
    if (!value) return "";
    const v4Mapped = value.match(/^(?:(?:0{1,4}:){5}|::)ffff:([a-f0-9.]+(?::[a-f0-9]+)?)$/i);
    if (v4Mapped) {
      const tail = v4Mapped[1];
      if (net.isIPv4(tail)) return tail;
      const hexParts = tail.split(":");
      if (hexParts.length === 2) {
        const hi = parseInt(hexParts[0], 16);
        const lo = parseInt(hexParts[1], 16);
        if (Number.isInteger(hi) && Number.isInteger(lo) && hi <= 0xffff && lo <= 0xffff) {
          return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        }
      }
    }
    if (value === "::ffff:0:0" || value === "::" || value === "0:0:0:0:0:0:0:0") return "::";
    if (value === "::1" || value === "0:0:0:0:0:0:0:1") return "::1";
    return value;
  }

  function isLoopback(ip) {
    const value = normalizeIp(ip);
    return value === "127.0.0.1" || value === "::1" || value === "localhost" || value.startsWith("127.");
  }

  function getHostName(hostHeader) {
    try {
      const parsed = new URL("http://" + String(hostHeader || ""));
      if (parsed.username || parsed.password) return "";
      return parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    } catch { return ""; }
  }

  function isPrivateNetworkIp(ip) {
    const value = normalizeIp(ip);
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

  function isTrustedProxy(req) {
    const remote = req.socket?.remoteAddress || "";
    return isLoopback(remote) || TRUSTED_PROXIES.has(remote);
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
    return !!(record && record.lockUntil && Date.now() < record.lockUntil);
  }

  function logLockoutOnce(ip) {
    const now = Date.now();
    if (now - (__lockLogged.get(ip) || 0) < 300000) return;
    __lockLogged.set(ip, now);
    logMessage("LOCKOUT", "Blocking requests from locked IP " + ip + " (repeats suppressed for 5 min)");
  }

  function registerAuthFailure(ip) {
    const key = String(ip || "127.0.0.1").replace(/^::ffff:/, "");
    const record = failedAttempts.get(key) || { count: 0, lockUntil: 0, strikes: 0 };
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
    pruneExpiredAdminSessions();
  }, 60 * 1000);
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

  function authContext(req) {
    if (req.__authCtx !== undefined) return req.__authCtx;
    const ctx = authContextRaw(req);
    req.__authCtx = rt.applyStaticKeyPolicy(ctx, getClientIp(req), { isLoopback, log: logMessage });
    return req.__authCtx;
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

  const adminEnabledSessions = new Map();
  let isProcAdminCached = null;
  let elevationInfoCached = null;
  const WATCHDOG_PORT = Number(process.env.MCPILOT_WATCHDOG_PORT) || 27878;
  const TOKEN_FINGERPRINT = crypto.createHash("sha256").update(AUTH_TOKEN).digest("hex").slice(0, 16);
  const _brokerCache = { at: 0, available: false, elevated: false, inflight: null };

  function getAdminIdleTimeoutMs() {
    const raw = Number(process.env.MCPILOT_ADMIN_IDLE_MS) || Number((rt.getPolicy && rt.getPolicy().adminIdleTimeoutMs)) || (15 * 60 * 1000);
    if (!Number.isFinite(raw)) return 15 * 60 * 1000;
    return Math.min(86400000, Math.max(1000, Math.round(raw)));
  }

  function watchdogCall(route, bodyObj = undefined, timeoutMs = 15000) {
    return new Promise(resolve => {
      const payload = bodyObj === undefined ? null : Buffer.from(JSON.stringify(bodyObj), "utf8");
      const req = http.request(`http://127.0.0.1:${WATCHDOG_PORT}${route}`, {
        method: payload ? "POST" : "GET",
        timeout: timeoutMs,
        headers: {
          Authorization: "Bearer " + AUTH_TOKEN,
          ...(payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {})
        }
      }, res => {
        let out = "";
        res.on("data", c => { if (out.length < 10 * 1024 * 1024) out += c; });
        res.on("end", () => {
          try { resolve({ statusCode: res.statusCode, data: JSON.parse(out || "{}") }); }
          catch { resolve({ statusCode: res.statusCode, error: "Invalid watchdog JSON response." }); }
        });
      });
      req.on("error", err => resolve({ error: err.message }));
      req.on("timeout", () => { req.destroy(); resolve({ error: "Watchdog broker request timed out." }); });
      if (payload) req.write(payload);
      req.end();
    });
  }

  async function canUseElevatedBroker(forceRefresh = false) {
    if (process.platform !== "win32") return false;
    const now = Date.now();
    if (!forceRefresh && now - _brokerCache.at < 2000) return _brokerCache.available;
    if (_brokerCache.inflight) return _brokerCache.inflight;
    _brokerCache.inflight = watchdogCall("/status", undefined, 500).then(r => {
      const ok = !!(r && r.statusCode === 200 && r.data && r.data.elevated === true && r.data.tokenFingerprint === TOKEN_FINGERPRINT);
      _brokerCache.available = ok;
      _brokerCache.elevated = !!(r && r.data && r.data.elevated);
      _brokerCache.at = Date.now();
      return ok;
    }).catch(() => {
      _brokerCache.available = false;
      _brokerCache.at = Date.now();
      return false;
    }).finally(() => { _brokerCache.inflight = null; });
    return _brokerCache.inflight;
  }

  function revokeWatchdogLease(sessionKey, leaseToken) {
    if (!leaseToken && !sessionKey) return;
    watchdogCall("/admin/lock", { sessionKey, leaseToken }, 1500).catch(() => {});
  }

  function pruneExpiredAdminSessions() {
    const now = Date.now();
    for (const [k, entry] of adminEnabledSessions) {
      if (!entry || now >= entry.expiresAt) {
        adminEnabledSessions.delete(k);
        if (entry && entry.leaseToken) revokeWatchdogLease(k, entry.leaseToken);
      }
    }
  }

  function getAdminSessionKey() {
    return String(rt.getContext().adminSessionKey || "global");
  }

  function getAdminSessionKind(explicitKey) {
    const k = String(explicitKey || getAdminSessionKey());
    if (k.startsWith("mcp:")) return "mcp-session";
    if (k.startsWith("oauth:")) return "oauth-client";
    if (k.startsWith("browser:")) return "browser-session";
    if (k.startsWith("client:")) return "client-header";
    if (k === "stdio") return "stdio";
    return "shared-static";
  }

  function getAdminSessionStatus(explicitKey) {
    pruneExpiredAdminSessions();
    const k = explicitKey || getAdminSessionKey();
    const entry = adminEnabledSessions.get(k);
    const idleTimeoutMs = entry ? entry.idleTimeoutMs : getAdminIdleTimeoutMs();
    if (!entry) {
      return { enabled: false, expiresAt: null, expiresInSec: 0, idleTimeoutMs, hasBrokerLease: false };
    }
    const remMs = Math.max(0, entry.expiresAt - Date.now());
    return {
      enabled: true,
      expiresAt: entry.expiresAt,
      expiresInSec: Math.ceil(remMs / 1000),
      idleTimeoutMs,
      hasBrokerLease: !!entry.leaseToken
    };
  }

  function isAdminEnabled(explicitKey) {
    pruneExpiredAdminSessions();
    const k = explicitKey || getAdminSessionKey();
    const entry = adminEnabledSessions.get(k);
    if (!entry) return false;
    const now = Date.now();
    entry.lastUsedAt = now;
    entry.expiresAt = now + (entry.idleTimeoutMs || getAdminIdleTimeoutMs());
    return true;
  }

  function getAdminSessionLease(explicitKey) {
    pruneExpiredAdminSessions();
    const entry = adminEnabledSessions.get(explicitKey || getAdminSessionKey());
    return entry && entry.leaseToken ? entry.leaseToken : null;
  }

  function setAdminEnabled(enable, explicitKey, meta = {}) {
    const k = explicitKey || getAdminSessionKey();
    const prev = adminEnabledSessions.get(k);
    if (enable) {
      const now = Date.now();
      const idleTimeoutMs = Number(meta.idleTimeoutMs) > 0 ? Number(meta.idleTimeoutMs) : getAdminIdleTimeoutMs();
      adminEnabledSessions.set(k, {
        enabledAt: now,
        lastUsedAt: now,
        expiresAt: now + idleTimeoutMs,
        idleTimeoutMs,
        leaseToken: meta.leaseToken || null
      });
    } else {
      adminEnabledSessions.delete(k);
      if (prev && prev.leaseToken) revokeWatchdogLease(k, prev.leaseToken);
    }
  }

  async function unlockAdminSession(adminKey, { password = "", callerIp = "127.0.0.1" } = {}) {
    const idleTimeoutMs = getAdminIdleTimeoutMs();
    const requirePassword = hasAdminPasswordConfigured();
    if (requirePassword) {
      const lock = checkAdminPassLockout(callerIp);
      if (lock.locked) return { ok: false, error: `Too many invalid admin password attempts. Try again in ${lock.retryAfterSec}s.` };
      if (!password) {
        logMessage("ADMIN_PASS_PROMPT", "Blocked toggle_admin_mode without password; instructed caller to ask user", { ip: isLoopback(callerIp) ? "loopback" : callerIp });
        return { ok: false, error: "ADMIN_PASSWORD_REQUIRED: Enabling Admin Mode requires the admin unlock password. You MUST ask the user to provide the admin password right now, then retry toggle_admin_mode with { enable: true, password: \"<user-provided-password>\" }. Never guess the password." };
      }
    }

    const useBroker = await canUseElevatedBroker(true);
    if (useBroker) {
      const bRes = await watchdogCall("/admin/unlock", { sessionKey: adminKey, password, clientIp: callerIp, idleTimeoutMs }, 5000);
      if (bRes && bRes.statusCode === 200 && bRes.data && bRes.data.ok) {
        registerAdminPassSuccess(callerIp);
        setAdminEnabled(true, adminKey, { idleTimeoutMs: bRes.data.idleTimeoutMs || idleTimeoutMs, leaseToken: bRes.data.leaseToken });
        return { ok: true, brokerElevated: !!bRes.data.brokerElevated, idleTimeoutMs: bRes.data.idleTimeoutMs || idleTimeoutMs };
      }
      if (bRes && bRes.statusCode === 429) {
        return { ok: false, error: bRes.data?.error || "Too many invalid admin password attempts." };
      }
      if (bRes && bRes.statusCode === 403 && bRes.data) {
        if (bRes.data.code === "ADMIN_PASSWORD_REQUIRED") return { ok: false, error: bRes.data.error };
        registerAdminPassFailure(callerIp);
        logMessage("ADMIN_PASS_FAIL", "Rejected toggle_admin_mode attempt (broker verified invalid password)", { ip: isLoopback(callerIp) ? "loopback" : callerIp });
        return { ok: false, error: bRes.data.error || "Admin password invalid." };
      }
    }

    if (requirePassword) {
      if (!verifyAdminPassword(password)) {
        registerAdminPassFailure(callerIp);
        logMessage("ADMIN_PASS_FAIL", "Rejected toggle_admin_mode attempt due to invalid admin password", { ip: isLoopback(callerIp) ? "loopback" : callerIp });
        return { ok: false, error: "Admin password invalid. Repeated invalid attempts are rate-limited globally and per IP." };
      }
      registerAdminPassSuccess(callerIp);
    }
    setAdminEnabled(true, adminKey, { idleTimeoutMs, leaseToken: null });
    return { ok: true, brokerElevated: false, idleTimeoutMs };
  }

  function lockAdminSession(adminKey) {
    setAdminEnabled(false, adminKey);
  }

  async function callAdminBroker(route, payload, timeoutMs = 120000) {
    const sessionKey = getAdminSessionKey();
    const leaseToken = getAdminSessionLease(sessionKey);
    if (!leaseToken) {
      return { ok: false, code: "ADMIN_LEASE_EXPIRED", error: "ADMIN_MODE_REQUIRED: Admin Mode is not unlocked for this session." };
    }
    const res = await watchdogCall(route, { sessionKey, leaseToken, ...(payload || {}), timeoutMs }, timeoutMs + 5000);
    if (res && res.statusCode === 403 && res.data && res.data.code === "ADMIN_LEASE_EXPIRED") {
      adminEnabledSessions.delete(sessionKey);
      return { ok: false, code: "ADMIN_LEASE_EXPIRED", error: res.data.error };
    }
    if (res && res.statusCode === 200 && res.data) return res.data;
    return { ok: false, stdout: "", stderr: res?.data?.error || res?.error || "Elevated broker execution failed.", code: 1 };
  }

  async function runElevatedBrokerPs(command, timeoutMs = 120000) {
    return callAdminBroker("/admin/ps", { command }, timeoutMs);
  }

  async function runElevatedBrokerCode(spec = {}, timeoutMs = 120000) {
    return callAdminBroker("/admin/run", spec, timeoutMs);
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

  async function probeWin32WhoamiElevation() {
    try {
      const r = await rt.raceTimeout(
        rt.runCommand("whoami.exe", ["/groups"], { windowsHide: true }),
        4000,
        "whoami elevation check"
      );
      if (!r || r.error || r.exitCode !== 0 || !r.stdout) return null;
      const out = String(r.stdout);
      const elevated = /S-1-16-(12288|16384)\b/i.test(out);
      const adminSidEnabled = /S-1-5-32-544\b/i.test(out) && elevated;
      const integrityLevel = /S-1-16-16384\b/i.test(out) ? "system" : (elevated ? "high" : "medium");
      return { elevated, integrityLevel, adminSidEnabled };
    } catch {
      return null;
    }
  }

  async function checkElevationInfo() {
    if (process.platform !== "win32") {
      const elevated = typeof process.geteuid === "function" && process.geteuid() === 0;
      return { elevated, integrityLevel: elevated ? "root" : "user", adminSidEnabled: elevated };
    }
    if (elevationInfoCached !== null) return elevationInfoCached;
    if (rt.hasNativeHelper()) {
      try {
        const info = await rt.runNative("elevation_info", {}, 3000);
        if (info && typeof info.elevated === "boolean") {
          elevationInfoCached = info;
          isProcAdminCached = info.elevated;
          return info;
        }
      } catch {}
    }
    const whoamiInfo = await probeWin32WhoamiElevation();
    if (whoamiInfo) {
      elevationInfoCached = whoamiInfo;
      isProcAdminCached = whoamiInfo.elevated;
      return elevationInfoCached;
    }
    const elevated = await checkIsAdminProcess();
    if (isProcAdminCached !== null) {
      elevationInfoCached = { elevated, integrityLevel: elevated ? "high" : "medium", adminSidEnabled: elevated };
    }
    return elevationInfoCached || { elevated, integrityLevel: elevated ? "high" : "unknown", adminSidEnabled: elevated };
  }

  async function checkIsAdminProcess() {
    if (process.platform !== "win32") return typeof process.geteuid === "function" && process.geteuid() === 0;
    if (isProcAdminCached !== null) return isProcAdminCached;
    if (rt.hasNativeHelper()) {
      try {
        const info = await rt.runNative("elevation_status", {}, 3000);
        if (info && typeof info.elevated === "boolean") {
          elevationInfoCached = info;
          isProcAdminCached = info.elevated;
          return isProcAdminCached;
        }
      } catch {}
    }
    const whoamiInfo = await probeWin32WhoamiElevation();
    if (whoamiInfo) {
      elevationInfoCached = whoamiInfo;
      isProcAdminCached = whoamiInfo.elevated;
      return isProcAdminCached;
    }
    try {
      const r = await rt.runPsPooled(
        "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
        12000
      );
      if (!r.error) {
        isProcAdminCached = String(r.stdout || "").toLowerCase().includes("true");
        return isProcAdminCached;
      }
      return false;
    } catch {
      return false;
    }
  }

  return {
    AUTH_TOKEN,
    SESSION_TTL_MS,
    ENV_ALLOWED_ORIGINS,
    oauth,
    getAppConfig: () => APP_CONFIG,
    getAllowedOrigins: () => ALLOWED_ORIGINS,
    getPublicAllowedHosts: () => PUBLIC_ALLOWED_HOSTS,
    updateAppConfig,
    hasAdminPasswordConfigured,
    verifyAdminPassword,
    redactSecrets,
    isLoopback,
    normalizeIp,
    isPrivateNetworkIp,
    isLoopbackHost,
    isPrivateNetworkHost,
    isAllowedHostHeader,
    isTrustedProxy,
    requestOrigin,
    canAutoSignInLocalDashboard,
    getClientIp,
    isIpLocked,
    logLockoutOnce,
    registerAuthFailure,
    registerAuthSuccess,
    checkAuthThrottle,
    checkAdminPassLockout,
    registerAdminPassFailure,
    registerAdminPassSuccess,
    isBrowserSession,
    createBrowserSession,
    clearBrowserSession,
    authContext,
    checkAuth,
    getAccessClaims,
    hasScope,
    adminEnabledSessions,
    getAdminIdleTimeoutMs,
    getAdminSessionKey,
    getAdminSessionKind,
    getAdminSessionStatus,
    getAdminSessionLease,
    isAdminEnabled,
    setAdminEnabled,
    unlockAdminSession,
    lockAdminSession,
    canUseElevatedBroker,
    runElevatedBrokerPs,
    runElevatedBrokerCode,
    resolveAdminSessionKey,
    checkElevationInfo,
    checkIsAdminProcess,
    isProcAdminCached: () => isProcAdminCached
  };
}

module.exports = { createSecurity };
