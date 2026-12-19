"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const zlib = require("zlib");
const http = require("http");
const crypto = require("crypto");

function createHttpServerApp({
  version,
  baseDir,
  logFile,
  rt,
  catalog,
  sec,
  health,
  peer,
  shortcuts,
  tools,
  setActiveHttpPort,
  handleRpc,
  shared,
  logMessage
}) {
  const { sendJson, readRequestBody, hashFile, replaceFileAtomically } = shared;
  const sseSessions = new Map();
  const pc2Invites = new Map();
  const pc2ClaimThrottle = { badCount: 0, lockedUntil: 0 };

  function prunePc2Invites() {
    const now = Date.now();
    for (const [k, v] of pc2Invites) {
      if (!v || now >= v.expiresAt) pc2Invites.delete(k);
    }
  }

  function extractPrimaryTunnelId() {
    const mainCfg = [path.join(baseDir, "config.yml"), path.join(os.homedir(), ".cloudflared", "config.yml")].find(p => fs.existsSync(p));
    if (!mainCfg) return null;
    try {
      const m = fs.readFileSync(mainCfg, "utf8").match(/^\s*tunnel:\s*([a-f0-9-]{36})\s*$/im);
      return m ? m[1].toLowerCase() : null;
    } catch { return null; }
  }

  function findPc2TunnelBundle() {
    const primaryTid = extractPrimaryTunnelId();
    const cfgCandidates = [
      process.env.MCPILOT_PC2_CONFIG_FILE,
      path.join(baseDir, "MCPilot-Shareable", "config.yml")
    ].filter(Boolean);
    const cfgPath = cfgCandidates.find(p => fs.existsSync(p));
    if (!cfgPath) return null;
    let rawCfg = "";
    try { rawCfg = fs.readFileSync(cfgPath, "utf8"); } catch { return null; }
    const tidMatch = rawCfg.match(/^\s*tunnel:\s*([a-f0-9-]{36})\s*$/im);
    if (!tidMatch) return null;
    const tid = tidMatch[1].toLowerCase();
    // Never export PC1's active primary tunnel credentials onto PC2
    if (primaryTid && tid === primaryTid && !process.env.MCPILOT_PC2_CREDS_FILE) return null;

    const hosts = [];
    for (const line of rawCfg.split(/\r?\n/)) {
      const hm = line.match(/^\s*(?:-\s*)?hostname:\s*["']?([^"'\s#]+)["']?/i);
      if (hm) hosts.push(hm[1].trim());
    }
    const host = hosts.find(h => /^pc2\./i.test(h)) || hosts[0] || "pc2.kushalneedsmcp.online";
    const credLine = rawCfg.match(/^\s*credentials-file:\s*["']?([^"'\r\n]+)["']?\s*$/im);
    const credCandidates = [
      process.env.MCPILOT_PC2_CREDS_FILE,
      credLine ? path.resolve(path.dirname(cfgPath), credLine[1].trim()) : null,
      path.join(os.homedir(), ".cloudflared", `${tid}.json`)
    ].filter(Boolean);
    const credPath = credCandidates.find(p => fs.existsSync(p));
    if (!credPath) return null;
    let credsJson;
    try { credsJson = JSON.parse(fs.readFileSync(credPath, "utf8")); } catch { return null; }
    if (!credsJson || typeof credsJson !== "object" || String(credsJson.TunnelID || "").toLowerCase() !== tid) return null;

    const configYaml = [
      `tunnel: ${tid}`,
      "credentials-file: credentials.json",
      "protocol: quic",
      "originRequest:",
      "  connectTimeout: 10s",
      "  tcpKeepAlive: 15s",
      "  keepAliveTimeout: 90s",
      "  keepAliveConnections: 64",
      "  noHappyEyeballs: true",
      "",
      "ingress:",
      `  - hostname: ${host}`,
      "    service: http://127.0.0.1:7878",
      "  - service: http_status:404",
      ""
    ].join("\n");

    return { tunnelId: tid, host, credentials: credsJson, configYaml };
  }

  function readPc2AdminHash() {
    const p = process.env.MCPILOT_ADMIN_HASH_FILE || path.join(baseDir, ".mcpilot-admin-hash");
    try {
      if (!fs.existsSync(p)) return null;
      const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
      if (parsed && typeof parsed.salt === "string" && typeof parsed.hash === "string") {
        return { algorithm: parsed.algorithm || "scrypt", salt: parsed.salt, hash: parsed.hash };
      }
    } catch {}
    return null;
  }

  const CRC32_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      t[i] = c >>> 0;
    }
    return t;
  })();

  function computeCrc32(buf) {
    if (typeof zlib.crc32 === "function") return zlib.crc32(buf) >>> 0;
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  function buildPc2ZipBuffer(payload) {
    const zipPath = path.join(baseDir, "dist", "MCPilot-Portable.zip");
    if (!fs.existsSync(zipPath)) throw new Error("Portable package has not been built yet.");
    const baseBuf = fs.readFileSync(zipPath);
    let eocd = -1;
    for (let i = baseBuf.length - 22; i >= Math.max(0, baseBuf.length - 65560); i--) {
      if (baseBuf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("Invalid portable ZIP container.");
    const totalEntries = baseBuf.readUInt16LE(eocd + 10);
    const cdSize = baseBuf.readUInt32LE(eocd + 12);
    const cdOffset = baseBuf.readUInt32LE(eocd + 16);

    const extras = [];
    if (payload.appConfig) extras.push({ name: ".mcpilot-config.json", buf: Buffer.from(JSON.stringify(payload.appConfig, null, 2) + "\n", "utf8") });
    if (payload.adminHash) extras.push({ name: ".mcpilot-admin-hash", buf: Buffer.from(JSON.stringify(payload.adminHash, null, 2) + "\n", "utf8") });
    if (payload.tunnelCredentials) extras.push({ name: "credentials.json", buf: Buffer.from(JSON.stringify(payload.tunnelCredentials) + "\n", "utf8") });
    if (payload.tunnelConfigYaml) extras.push({ name: "config.yml", buf: Buffer.from(String(payload.tunnelConfigYaml), "utf8") });
    if (payload.hardenPower) extras.push({ name: ".mcpilot-harden-power", buf: Buffer.from("1\n", "utf8") });

    const now = new Date();
    const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
    const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);

    const localChunks = [];
    const cdChunks = [];
    let cursor = cdOffset;
    for (const item of extras) {
      const nameBuf = Buffer.from(item.name, "utf8");
      const crc = computeCrc32(item.buf);
      const len = item.buf.length;

      const lfh = Buffer.allocUnsafe(30 + nameBuf.length);
      lfh.writeUInt32LE(0x04034b50, 0);
      lfh.writeUInt16LE(20, 4);
      lfh.writeUInt16LE(0x0800, 6);
      lfh.writeUInt16LE(0, 8);
      lfh.writeUInt16LE(dosTime, 10);
      lfh.writeUInt16LE(dosDate, 12);
      lfh.writeUInt32LE(crc, 14);
      lfh.writeUInt32LE(len, 18);
      lfh.writeUInt32LE(len, 22);
      lfh.writeUInt16LE(nameBuf.length, 26);
      lfh.writeUInt16LE(0, 28);
      nameBuf.copy(lfh, 30);
      localChunks.push(lfh, item.buf);

      const cdfh = Buffer.allocUnsafe(46 + nameBuf.length);
      cdfh.writeUInt32LE(0x02014b50, 0);
      cdfh.writeUInt16LE(20, 4);
      cdfh.writeUInt16LE(20, 6);
      cdfh.writeUInt16LE(0x0800, 8);
      cdfh.writeUInt16LE(0, 10);
      cdfh.writeUInt16LE(dosTime, 12);
      cdfh.writeUInt16LE(dosDate, 14);
      cdfh.writeUInt32LE(crc, 16);
      cdfh.writeUInt32LE(len, 20);
      cdfh.writeUInt32LE(len, 24);
      cdfh.writeUInt16LE(nameBuf.length, 28);
      cdfh.writeUInt16LE(0, 30);
      cdfh.writeUInt16LE(0, 32);
      cdfh.writeUInt16LE(0, 34);
      cdfh.writeUInt16LE(0, 36);
      cdfh.writeUInt32LE(0, 38);
      cdfh.writeUInt32LE(cursor, 42);
      nameBuf.copy(cdfh, 46);
      cdChunks.push(cdfh);

      cursor += lfh.length + len;
    }

    const extraCdSize = cdChunks.reduce((acc, b) => acc + b.length, 0);
    const outEntries = totalEntries + extras.length;
    const outEocd = Buffer.alloc(22);
    outEocd.writeUInt32LE(0x06054b50, 0);
    outEocd.writeUInt16LE(outEntries, 8);
    outEocd.writeUInt16LE(outEntries, 10);
    outEocd.writeUInt32LE(cdSize + extraCdSize, 12);
    outEocd.writeUInt32LE(cursor, 16);

    return Buffer.concat([
      baseBuf.subarray(0, cdOffset),
      ...localChunks,
      baseBuf.subarray(cdOffset, cdOffset + cdSize),
      ...cdChunks,
      outEocd
    ]);
  }

  function lookupPc2Invite(rawCode, consume = false) {
    if (typeof rawCode !== "string" || !/^[A-Za-z0-9_-]{24,256}$/.test(rawCode.trim())) return null;
    prunePc2Invites();
    const codeHash = crypto.createHash("sha256").update(rawCode.trim()).digest("hex");
    const rec = pc2Invites.get(codeHash);
    if (!rec) return null;
    if (consume) {
      rec.claimsLeft = (typeof rec.claimsLeft === "number" ? rec.claimsLeft : 1) - 1;
      if (rec.claimsLeft <= 0) pc2Invites.delete(codeHash);
    }
    return rec;
  }

  function registerPc2BadAttempt() {
    pc2ClaimThrottle.badCount += 1;
    if (pc2ClaimThrottle.badCount >= 5) {
      pc2ClaimThrottle.lockedUntil = Date.now() + 15 * 60000;
      pc2Invites.clear();
    }
  }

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

  function setSecurityHeaders(req, res) {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    const origin = String(req.headers.origin || "");
    if (origin && (origin === sec.requestOrigin(req) || sec.getAllowedOrigins().has(origin))) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD");
      res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Mcp-Session-Id, X-MCP-Version, X-MCP-Transport, X-API-Key, X-Token, X-MCPilot-Token, X-Target-Path, X-Source-Name, X-SHA256, X-Chunk-SHA256, X-Transfer-Id, X-Transfer-Final, X-Confirm-Overwrite, Accept, Range, Content-Range");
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

  function serveDashboardAsset(res, fileName, headOnly = false) {
    const fileMap = {
      "/app": ["dashboard/index.html", "text/html; charset=utf-8"],
      "/dashboard": ["dashboard/index.html", "text/html; charset=utf-8"],
      "/assets/app.css": ["dashboard/app.css", "text/css; charset=utf-8"],
      "/assets/app.js": ["dashboard/app.js", "text/javascript; charset=utf-8"],
      "/assets/authorize.js": ["dashboard/authorize.js", "text/javascript; charset=utf-8"],
      "/health": ["dashboard/health.html", "text/html; charset=utf-8"],
      "/assets/health.css": ["dashboard/health.css", "text/css; charset=utf-8"],
      "/assets/health.js": ["dashboard/health.js", "text/javascript; charset=utf-8"],
      "/download": ["dashboard/download.html", "text/html; charset=utf-8"],
      "/assets/download.css": ["dashboard/download.css", "text/css; charset=utf-8"],
      "/assets/download.js": ["dashboard/download.js", "text/javascript; charset=utf-8"],
      "/pc2-portal": ["dashboard/pc2.html", "text/html; charset=utf-8"],
      "/assets/pc2.js": ["dashboard/pc2.js", "text/javascript; charset=utf-8"],
      "/favicon.svg": ["dashboard/favicon.svg", "image/svg+xml"]
    };
    const entry = fileMap[fileName];
    if (!entry) return false;
    try {
      const body = fs.readFileSync(path.join(baseDir, entry[0]));
      setDashboardHeaders(res);
      res.writeHead(200, { "Content-Type": entry[1], "Content-Length": body.length });
      if (headOnly) res.end();
      else res.end(body);
    } catch {
      sendJson(res, 500, { error: "Dashboard asset unavailable." });
    }
    return true;
  }

  let _portableShaCache = { sig: "", sha256: "" };
  function getPortableBundleMeta() {
    const zipPath = path.join(baseDir, "dist", "MCPilot-Portable.zip");
    const manifestPath = path.join(baseDir, "dist", "manifest.json");
    let manifest = null;
    try {
      if (fs.existsSync(manifestPath)) manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    } catch {}
    const files = [];
    if (fs.existsSync(zipPath)) {
      const st = fs.statSync(zipPath);
      const sig = `${st.size}:${Math.trunc(st.mtimeMs)}`;
      let sha256 = "";
      if (manifest && Array.isArray(manifest.files) && manifest.files[0]?.bytes === st.size && typeof manifest.files[0]?.sha256 === "string") {
        sha256 = manifest.files[0].sha256;
      } else if (_portableShaCache.sig === sig && _portableShaCache.sha256) {
        sha256 = _portableShaCache.sha256;
      } else {
        sha256 = crypto.createHash("sha256").update(fs.readFileSync(zipPath)).digest("hex");
        _portableShaCache = { sig, sha256 };
      }
      files.push({ name: "MCPilot-Portable.zip", bytes: st.size, sha256, url: "/download/MCPilot-Portable.zip" });
    }
    return {
      name: "MCPilot",
      version: version || "4.0.0",
      build: rt.BUILD || "4.4.0",
      tools: Array.isArray(catalog?.toolDefs) ? catalog.toolDefs.length : 104,
      author: "Kushal",
      license: "MIT",
      copyright: "Copyright (c) 2026 Kushal",
      sacSafe: true,
      zeroExe: true,
      files
    };
  }

  function handlePublicDownloadRoutes(req, res, pathname, parsedUrl) {
    if (req.method !== "GET" && req.method !== "HEAD") return false;
    const isHead = req.method === "HEAD";
    const hasTargetQuery = parsedUrl.searchParams.has("path") || Boolean(req.headers["x-target-path"]);
    if (pathname === "/download" && !hasTargetQuery) {
      return serveDashboardAsset(res, "/download", isHead);
    }
    if (pathname === "/download/info.json") {
      const payload = Buffer.from(JSON.stringify(getPortableBundleMeta(), null, 2) + "\n", "utf8");
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": payload.length,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      });
      if (isHead) res.end();
      else res.end(payload);
      return true;
    }
    if (pathname === "/download/MCPilot-Portable.zip" || pathname === "/download/MCPilot-Shareable.zip") {
      const zipPath = path.join(baseDir, "dist", "MCPilot-Portable.zip");
      if (!fs.existsSync(zipPath)) {
        sendJson(res, 404, { ok: false, error: "Portable package has not been built yet." });
        return true;
      }
      const st = fs.statSync(zipPath);
      res.writeHead(200, {
        "Content-Type": "application/zip",
        "Content-Length": st.size,
        "Content-Disposition": 'attachment; filename="MCPilot-Portable.zip"',
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      });
      if (isHead) {
        res.end();
        return true;
      }
      const stream = fs.createReadStream(zipPath);
      stream.on("error", () => { try { if (!res.headersSent) res.writeHead(500); res.end(); } catch {} });
      stream.pipe(res);
      return true;
    }
    if (pathname === "/download/MCPilot-Portable.zip.sha256") {
      const meta = getPortableBundleMeta();
      const f = meta.files[0];
      if (!f || !f.sha256) {
        sendJson(res, 404, { ok: false, error: "Portable package checksum unavailable." });
        return true;
      }
      const text = Buffer.from(`${f.sha256}  MCPilot-Portable.zip\n`, "utf8");
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Length": text.length,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      });
      if (isHead) res.end();
      else res.end(text);
      return true;
    }
    if (pathname === "/install.ps1" || pathname === "/install.sh") {
      return sendInstallScript(req, res, parsedUrl, pathname === "/install.ps1" ? "install.ps1" : "install.sh", "", isHead);
    }
    return false;
  }

  function sendInstallScript(req, res, parsedUrl, scriptName, claimCode, isHead, extraHeaders = {}) {
    const scriptFile = path.join(baseDir, "scripts", scriptName);
    if (!fs.existsSync(scriptFile)) return false;
    const rawOrigin = sec.requestOrigin(req);
    const safeOrigin = /^https?:\/\/[A-Za-z0-9._\-:\[\]]+$/.test(rawOrigin) ? rawOrigin : `http://127.0.0.1:${parsedUrl.port || 7878}`;
    // Strip any UTF-8 BOM before serving so Windows PowerShell `irm ... | iex` never fails on line 1 comments
    const body = fs.readFileSync(scriptFile, "utf8")
      .replace(/^\uFEFF/, "")
      .replace(/__MCPILOT_ORIGIN__/g, safeOrigin)
      .replace(/__MCPILOT_CLAIM__/g, claimCode || "");
    const buf = Buffer.from(body, "utf8");
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": buf.length,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders
    });
    if (isHead) res.end();
    else res.end(buf);
    return true;
  }

  function resolveUserFilePath(raw) {
    const expanded = rt.expandHostPath ? rt.expandHostPath(raw) : String(raw || "").trim();
    return path.resolve(expanded);
  }

  function sanitizeSourceFilename(raw) {
    if (!raw || typeof raw !== "string") return "";
    let decoded = raw;
    try { decoded = decodeURIComponent(raw); } catch {}
    const base = path.basename(decoded.replace(/[\\/\0]/g, path.sep)).trim();
    if (!base || base === "." || base === "..") return "";
    return base;
  }

  function buildFsRootsPayload() {
    const kf = rt.getKnownFolders ? rt.getKnownFolders() : { desktop: path.join(os.homedir(), "Desktop"), downloads: path.join(os.homedir(), "Downloads"), documents: path.join(os.homedir(), "Documents"), pictures: path.join(os.homedir(), "Pictures"), home: os.homedir(), workspace: process.cwd(), drives: [path.parse(os.homedir()).root] };
    const candidates = [
      { id: "desktop", label: "Desktop", path: kf.desktop },
      { id: "downloads", label: "Downloads", path: kf.downloads },
      { id: "documents", label: "Documents", path: kf.documents },
      { id: "pictures", label: "Pictures", path: kf.pictures },
      { id: "home", label: "User Home", path: kf.home },
      { id: "workspace", label: "MCPilot", path: kf.workspace }
    ];
    const seen = new Set();
    const roots = [];
    for (const c of candidates) {
      if (!c.path) continue;
      const key = c.path.toLowerCase();
      if (seen.has(key)) continue;
      try {
        if (fs.existsSync(c.path) && fs.statSync(c.path).isDirectory()) {
          seen.add(key);
          roots.push(c);
        }
      } catch {}
    }
    for (const drv of (kf.drives || [])) {
      if (!drv || seen.has(drv.toLowerCase())) continue;
      roots.push({ id: "drive-" + drv[0].toLowerCase(), label: drv, path: drv });
    }
    return {
      ok: true,
      host: os.hostname(),
      platform: process.platform,
      separator: path.sep,
      roots
    };
  }

  async function handleUpload(req, res, parsedUrl) {
    const appCfg = sec.getAppConfig();
    const maxUploadBytes = Number(process.env.MCPILOT_MAX_UPLOAD_BYTES) || appCfg.maxUploadBytes;
    const targetPath = parsedUrl.searchParams.get("path") || req.headers["x-target-path"];
    if (!targetPath || typeof targetPath !== "string") {
      sendJson(res, 400, { ok: false, error: "Provide a destination path." });
      return;
    }
    const expandedTarget = rt.expandHostPath ? rt.expandHostPath(targetPath) : targetPath;
    let resolvedPath = path.resolve(expandedTarget);
    const trailingSep = /[\\/]$/.test(String(expandedTarget).trim());
    const targetIsDir = trailingSep || (fs.existsSync(resolvedPath) && (() => { try { return fs.statSync(resolvedPath).isDirectory(); } catch { return false; } })());
    if (targetIsDir) {
      const srcName = sanitizeSourceFilename(req.headers["x-source-name"] || parsedUrl.searchParams.get("filename") || "");
      if (!srcName) {
        sendJson(res, 400, { ok: false, error: `Destination is a folder (${resolvedPath}); include a filename.` });
        return;
      }
      resolvedPath = path.join(resolvedPath, srcName);
    }
    const blockedUpload = rt.pathPolicy("overwrite", resolvedPath);
    if (blockedUpload) {
      sendJson(res, 403, { ok: false, error: blockedUpload });
      return;
    }
    try {
      const declared = Number(req.headers["content-length"]) || 0;
      const fsInfo = fs.statfsSync(path.parse(resolvedPath).root);
      const freeBytes = Number(fsInfo.bavail) * Number(fsInfo.bsize);
      if (declared && freeBytes - declared < 3 * 1024 * 1024 * 1024) {
        sendJson(res, 507, { ok: false, error: "Refused: this upload would leave less than 3 GB free on the target drive (free: " + Math.round(freeBytes / 1048576) + " MB)." });
        return;
      }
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
      if (expectedChunkSha && (!/^[a-f0-9]{64}$/.test(expectedChunkSha) || !shared.safeEqual(expectedChunkSha, chunkSha256))) {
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
      if (expectedSha && !shared.safeEqual(expectedSha, wholeSha256)) {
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

  async function runTrackedToolCall({ req, clientIp, toolName, reqArgs, suppliedSessionId, isCanary, ctxExtra, runner }) {
    const callerContext = sec.authContext(req) || {};
    const routeTransport = req.headers["cf-connecting-ip"] ? "tunnel" : (sec.isLoopback(clientIp) ? "local" : "lan");
    const adminSessionKey = sec.resolveAdminSessionKey(req, suppliedSessionId);
    const maxResultChars = reqArgs.unlimited === true ? 0 : (Number(reqArgs.max_chars) > 0 ? Number(reqArgs.max_chars) : undefined);

    let auditId = null;
    let liveId = 0;
    if (!isCanary) {
      auditId = rt.newId();
      const auditRec = {
        id: auditId,
        ip: sec.isLoopback(clientIp) ? "loopback" : clientIp,
        auth: callerContext.type,
        client: callerContext.clientId,
        tool: toolName,
        args: rt.auditSummary(reqArgs)
      };
      logMessage("TOOL_AUDIT", auditRec.tool, auditRec);
      rt.audit({ ev: "call", ...auditRec });
      liveId = health.beginLiveTransfer(toolName, routeTransport, callerContext.type || "api");
    }

    const callStart = Date.now();
    const out = await rt.withContext({
      ...ctxExtra,
      maxResultChars,
      unlimited: reqArgs.unlimited === true,
      clientIp,
      transport: "http",
      adminSessionKey
    }, runner);

    if (!isCanary) {
      const okFlag = ctxExtra && ctxExtra.isRpc
        ? !(out && (out.error || (out.result && out.result.isError)))
        : !(out && out.isError);
      const outText = ctxExtra && ctxExtra.isRpc
        ? (out && out.result && out.result.content && out.result.content[0] ? String(out.result.content[0].text || "") : String(out && out.error && out.error.message || ""))
        : (out && out.content && out.content[0] ? String(out.content[0].text || "") : "");
      let errHint = "";
      if (!okFlag) {
        if (/ADMIN_PASSWORD_REQUIRED/i.test(outText)) errHint = "ADMIN_PASSWORD_REQUIRED";
        else if (/ADMIN_MODE_REQUIRED/i.test(outText)) errHint = "ADMIN_MODE_REQUIRED";
        else if (/^Refused:/i.test(outText)) errHint = "POLICY_REFUSED";
        else if (/timed out/i.test(outText)) errHint = "TIMEOUT";
        else if (/scope is required/i.test(outText)) errHint = "SCOPE_DENIED";
        else errHint = "EXEC_ERROR";
      }
      health.endLiveTransfer(liveId, okFlag, Buffer.byteLength(outText, "utf8"), errHint);
      const tag = ctxExtra && ctxExtra.isRpc ? "MCP_TOOL_CALL" : "TOOL_EXEC";
      logMessage(tag, `Tool '${toolName}' executed in ${Date.now() - callStart}ms`);
      rt.audit({ ev: "done", id: auditId, tool: toolName, ms: Date.now() - callStart, ok: okFlag });
    }
    return out;
  }

  function startHttpServer(port) {
    const server = http.createServer(async (req, res) => {
      const startTime = Date.now();
      req.on("error", e => logMessage("REQ_SOCKET_ERR", e.message));
      res.on("error", e => logMessage("RES_SOCKET_ERR", e.message));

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

      const clientIp = sec.getClientIp(req);
      if (!sec.isAllowedHostHeader(req)) {
        logMessage("MISDIRECTED_HOST", "Rejected request with disallowed Host header", { host: String(req.headers.host || "").slice(0, 120), ip: clientIp });
        sendJson(res, 421, { ok: false, error: "Misdirected Request: disallowed Host header." });
        return;
      }

      let parsedUrl;
      try {
        parsedUrl = new URL(req.url, "http://localhost");
      } catch {
        logMessage("WARN", "Invalid URL request", { url: req.url, ip: clientIp });
        sendJson(res, 400, { error: "Invalid URL" });
        return;
      }

      const pathname = parsedUrl.pathname;
      const suppliedSessionId = String(req.headers["mcp-session-id"] || parsedUrl.searchParams.get("sessionId") || "");
      const clientSessionId = /^[A-Za-z0-9._~-]{1,128}$/.test(suppliedSessionId) ? suppliedSessionId : crypto.randomUUID();
      res.setHeader("Mcp-Session-Id", clientSessionId);

      res.once("finish", () => {
        if (!sec.getAppConfig().requestLogging) return;
        const remote = sec.isLoopback(clientIp) ? "loopback" : clientIp;
        if (remote === "loopback" && pathname === "/health" && res.statusCode === 200 && Date.now() - startTime < 1000) return;
        logMessage("HTTP_REQ", `${req.method} ${pathname} → ${res.statusCode} (${Date.now() - startTime}ms)`, { ip: remote });
      });

      res.once("close", () => {
        if (res.writableFinished) return;
        if (req.method === "GET" && (pathname === "/mcp" || pathname === "/sse")) return;
        logMessage("HTTP_ABORT", req.method + " " + pathname + " - connection closed before the response finished after " + (Date.now() - startTime) + "ms (client or tunnel dropped it)", { ip: sec.isLoopback(clientIp) ? "loopback" : clientIp });
      });

      if (sec.isIpLocked(clientIp) && !sec.isBrowserSession(req)) {
        sec.logLockoutOnce(clientIp);
        sendJson(res, 429, { ok: false, error: "Too many failed authentication attempts. IP temporarily locked out." }, { "Retry-After": "900" });
        return;
      }

      if (req.method === "POST" && pathname === "/api/session") {
        const th = sec.checkAuthThrottle(clientIp, "login", 12, 60000);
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
        if (body.local === true && sec.canAutoSignInLocalDashboard(req)) {
          sec.createBrowserSession(res, req);
          res.setHeader("Cache-Control", "no-store");
          sendJson(res, 200, { authenticated: true, local: true, expiresInSeconds: Math.floor(sec.SESSION_TTL_MS / 1000) });
          return;
        }
        if (typeof body.token !== "string" || !shared.safeEqual(body.token.trim(), sec.AUTH_TOKEN)) {
          sec.registerAuthFailure(clientIp);
          sendJson(res, 401, { ok: false, error: "Invalid credentials." });
          return;
        }
        sec.registerAuthSuccess(clientIp);
        sec.createBrowserSession(res, req);
        res.setHeader("Cache-Control", "no-store");
        sendJson(res, 200, { authenticated: true, expiresInSeconds: Math.floor(sec.SESSION_TTL_MS / 1000) });
        return;
      }

      if (pathname === "/api/session" && req.method === "GET") {
        if (!sec.isBrowserSession(req)) {
          res.setHeader("Cache-Control", "no-store");
          sendJson(res, 200, { authenticated: false });
          return;
        }
        sendJson(res, 200, { authenticated: true, expiresInSeconds: Math.floor(sec.SESSION_TTL_MS / 1000) });
        return;
      }

      if (pathname === "/api/session" && req.method === "DELETE") {
        sec.clearBrowserSession(req, res);
        sendJson(res, 200, { authenticated: false });
        return;
      }

      if ((req.method === "GET" || req.method === "HEAD") && ["/app", "/dashboard", "/assets/app.css", "/assets/app.js", "/assets/authorize.js", "/assets/health.css", "/assets/health.js", "/assets/download.css", "/assets/download.js", "/assets/pc2.js", "/favicon.svg"].includes(pathname)) {
        if (serveDashboardAsset(res, pathname, req.method === "HEAD")) return;
      }

      if (req.method === "GET" && pathname === "/" && (req.headers.accept || "").includes("text/html")) {
        if (serveDashboardAsset(res, "/app")) return;
      }

      if (["/register", "/authorize", "/authorize/decision", "/token"].includes(pathname)) {
        const thOauth = sec.checkAuthThrottle(clientIp, "oauth", 30, 60000);
        if (!thOauth.allowed) {
          sendJson(res, 429, { error: "temporarily_unavailable", error_description: "Too many OAuth requests. Slow down and retry." }, { "Retry-After": String(thOauth.retryAfterSec) });
          return;
        }
      }

      const oauthHandled = await sec.oauth.handle(req, res, pathname, parsedUrl, {
        sendJson,
        logMessage,
        readBody: readRequestBody,
        requestOrigin: () => sec.requestOrigin(req),
        allowedOrigins: sec.getAllowedOrigins(),
        checkAuth: sec.checkAuth,
        getAccessClaims: sec.getAccessClaims,
        clientIp,
        isIpLocked: sec.isIpLocked,
        registerAuthFailure: sec.registerAuthFailure,
        registerAuthSuccess: sec.registerAuthSuccess
      });
      if (oauthHandled) return;

      if (handlePublicDownloadRoutes(req, res, pathname, parsedUrl)) return;

      if (pathname.startsWith("/p/")) {
        const now = Date.now();
        if (pc2ClaimThrottle.lockedUntil > now) {
          const retry = Math.max(1, Math.ceil((pc2ClaimThrottle.lockedUntil - now) / 1000));
          sendJson(res, 429, { ok: false, error: "Private links are temporarily locked due to repeated invalid codes." }, { "Retry-After": String(retry), "Cache-Control": "no-store" });
          return;
        }
        const thLink = sec.checkAuthThrottle(clientIp, "pc2portal", 30, 60000);
        if (!thLink.allowed) {
          sendJson(res, 429, { ok: false, error: "Too many onboarding link requests." }, { "Retry-After": String(thLink.retryAfterSec), "Cache-Control": "no-store" });
          return;
        }
        const segs = pathname.slice(3).split("/");
        const linkCode = segs[0] || "";
        const subRoute = segs.slice(1).join("/");
        if (req.method !== "GET" && req.method !== "HEAD") {
          sendJson(res, 405, { ok: false, error: "Method not allowed." }, { Allow: "GET, HEAD", "Cache-Control": "no-store" });
          return;
        }
        const isHead = req.method === "HEAD";

        if (subRoute === "" || subRoute === "/") {
          res.setHeader("X-Robots-Tag", "noindex, nofollow");
          serveDashboardAsset(res, "/pc2-portal", isHead);
          return;
        }

        if (subRoute === "info.json") {
          const rec = lookupPc2Invite(linkCode, false);
          if (!rec) {
            registerPc2BadAttempt();
            sendJson(res, 404, { ok: false, error: "This private PC2 link is invalid, expired, or was already used." }, { "Cache-Control": "no-store" });
            return;
          }
          const origin = sec.requestOrigin(req);
          sendJson(res, 200, {
            ok: true,
            tunnelHost: rec.payload.tunnelHost || null,
            expiresAt: new Date(rec.expiresAt).toISOString(),
            portalUrl: `${origin}/p/${linkCode}`,
            zipUrl: `${origin}/p/${linkCode}/MCPilot-PC2.zip`,
            installUrl: `${origin}/p/${linkCode}/install.ps1`,
            command: `irm ${origin}/p/${linkCode}/install.ps1 | iex`,
            included: rec.included
          }, { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" });
          return;
        }

        if (subRoute === "install.ps1") {
          const rec = lookupPc2Invite(linkCode, false);
          if (!rec) {
            registerPc2BadAttempt();
            sendJson(res, 404, { ok: false, error: "Private link is invalid or expired." }, { "Cache-Control": "no-store" });
            return;
          }
          if (!sendInstallScript(req, res, parsedUrl, "install.ps1", linkCode.trim(), isHead, {
            "Referrer-Policy": "no-referrer",
            "X-Robots-Tag": "noindex, nofollow"
          })) {
            sendJson(res, 404, { ok: false, error: "Installer missing." });
          }
          return;
        }

        if (subRoute === "MCPilot-PC2.zip") {
          const rec = lookupPc2Invite(linkCode, !isHead);
          if (!rec) {
            registerPc2BadAttempt();
            sendJson(res, 404, { ok: false, error: "Private link is invalid, expired, or was already downloaded." }, { "Cache-Control": "no-store" });
            return;
          }
          try {
            const zipBuf = buildPc2ZipBuffer(rec.payload);
            if (!isHead) {
              pc2ClaimThrottle.badCount = 0;
              pc2ClaimThrottle.lockedUntil = 0;
              logMessage("PC2_INVITE_ZIP_CLAIMED", `Private PC2 ZIP claimed from ${sec.isLoopback(clientIp) ? "loopback" : "remote"}`);
            }
            res.writeHead(200, {
              "Content-Type": "application/zip",
              "Content-Length": zipBuf.length,
              "Content-Disposition": 'attachment; filename="MCPilot-PC2.zip"',
              "Cache-Control": "no-store",
              "Referrer-Policy": "no-referrer",
              "X-Robots-Tag": "noindex, nofollow",
              "X-Content-Type-Options": "nosniff"
            });
            if (isHead) res.end();
            else res.end(zipBuf);
          } catch (e) {
            sendJson(res, 500, { ok: false, error: "Could not assemble PC2 ZIP: " + e.message });
          }
          return;
        }

        sendJson(res, 404, { ok: false, error: "Not found." }, { "Cache-Control": "no-store" });
        return;
      }

      if (pathname === "/api/provision/claim") {
        if (req.method !== "POST") {
          sendJson(res, 405, { ok: false, error: "Use POST to claim a provisioning invite." }, { Allow: "POST", "Cache-Control": "no-store" });
          return;
        }
        const now = Date.now();
        if (pc2ClaimThrottle.lockedUntil > now) {
          const retry = Math.max(1, Math.ceil((pc2ClaimThrottle.lockedUntil - now) / 1000));
          sendJson(res, 429, { ok: false, error: "Provisioning claims are temporarily locked due to repeated invalid codes." }, { "Retry-After": String(retry), "Cache-Control": "no-store" });
          return;
        }
        const thClaim = sec.checkAuthThrottle(clientIp, "pc2claim", 20, 60000);
        if (!thClaim.allowed) {
          sendJson(res, 429, { ok: false, error: "Too many claim attempts." }, { "Retry-After": String(thClaim.retryAfterSec), "Cache-Control": "no-store" });
          return;
        }
        let body;
        try { body = JSON.parse(await readRequestBody(req, 4096) || "{}"); }
        catch { sendJson(res, 400, { ok: false, error: "Invalid provisioning claim request." }, { "Cache-Control": "no-store" }); return; }
        const rec = lookupPc2Invite(body.code, true);
        if (!rec) {
          registerPc2BadAttempt();
          sendJson(res, 404, { ok: false, error: "Provisioning link is invalid or expired." }, { "Cache-Control": "no-store" });
          return;
        }
        pc2ClaimThrottle.badCount = 0;
        pc2ClaimThrottle.lockedUntil = 0;
        logMessage("PC2_INVITE_CLAIMED", `One-time PC2 parity invite claimed from ${sec.isLoopback(clientIp) ? "loopback" : "remote"}`);
        sendJson(res, 200, rec.payload, { "Cache-Control": "no-store" });
        return;
      }

      const publicHealth = req.method === "GET" && (pathname === "/health" || pathname === "/");
      if (!publicHealth && !sec.checkAuth(req)) {
        const thUnauth = sec.checkAuthThrottle(clientIp, "unauth", 40, 60000);
        if (!thUnauth.allowed) {
          sendJson(res, 429, { ok: false, error: "Too many unauthorized requests." }, { "Retry-After": String(thUnauth.retryAfterSec) });
          return;
        }
        if (req.headers["authorization"] || req.headers["x-api-key"] || req.headers["x-token"] || req.headers["x-mcpilot-token"]) sec.registerAuthFailure(clientIp);
        sendJson(res, 401, { ok: false, error: "Unauthorized." }, {
          "WWW-Authenticate": 'Bearer realm="mcpilot", resource_metadata="' + sec.requestOrigin(req) + '/.well-known/oauth-protected-resource"'
        });
        return;
      }
      if (!publicHealth) sec.registerAuthSuccess(clientIp);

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

        if (pathname === "/api/download" || pathname === "/download") {
          if (!sec.hasScope(req, "read")) {
            sec.registerAuthFailure(clientIp);
            sendJson(res, 403, { ok: false, error: "The read scope is required." });
            return;
          }
          const targetPath = parsedUrl.searchParams.get("path") || req.headers["x-target-path"];
          if (!targetPath) {
            sendJson(res, 400, { ok: false, error: "Missing 'path' query parameter or X-Target-Path header." });
            return;
          }
          const resolvedPath = resolveUserFilePath(targetPath);
          const secWhy = rt.secretReadPolicy("download", resolvedPath);
          if (secWhy) { sendJson(res, 403, { ok: false, error: secWhy }); return; }
          if (!fs.existsSync(resolvedPath)) { sendJson(res, 404, { ok: false, error: `File not found: ${resolvedPath}` }); return; }
          let stat;
          try {
            stat = fs.statSync(resolvedPath);
            if (stat.isDirectory()) { sendJson(res, 400, { ok: false, error: `Target path is a directory. Please use fast_compress or zip first: ${resolvedPath}` }); return; }
          } catch (e) { sendJson(res, 500, { ok: false, error: `Failed to stat file: ${e.message}` }); return; }

          const totalSize = stat.size;
          const range = req.headers["range"];
          const filename = path.basename(resolvedPath);

          if (range) {
            const parts = range.replace(/bytes=/, "").split("-");
            let start = parseInt(parts[0], 10);
            let end = parts[1] ? parseInt(parts[1], 10) : totalSize - 1;
            if (isNaN(start)) { start = totalSize - end; end = totalSize - 1; }
            if (start >= totalSize || end >= totalSize || start > end) {
              res.writeHead(416, { "Content-Range": `bytes */${totalSize}` });
              res.end();
              return;
            }
            const chunkSize = end - start + 1;
            res.writeHead(206, {
              "Content-Range": `bytes ${start}-${end}/${totalSize}`,
              "Accept-Ranges": "bytes",
              "Content-Length": chunkSize,
              "Content-Type": "application/octet-stream"
            });
            if (req.method === "HEAD") { res.end(); return; }
            const readStream = fs.createReadStream(resolvedPath, { start, end, highWaterMark: 512 * 1024 });
            readStream.pipe(res);
            res.on("close", () => readStream.destroy());
            readStream.on("error", e => { logMessage("DOWNLOAD_STREAM_ERR", e.message); res.destroy(); });
            return;
          }

          const asciiName = filename.replace(/[^A-Za-z0-9._-]/g, "_") || "download.bin";
          res.writeHead(200, {
            "Content-Length": totalSize,
            "Content-Type": "application/octet-stream",
            "Content-Disposition": `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
            "Accept-Ranges": "bytes"
          });
          if (req.method === "HEAD") { res.end(); return; }
          const readStream = fs.createReadStream(resolvedPath, { highWaterMark: 512 * 1024 });
          readStream.pipe(res);
          res.on("close", () => readStream.destroy());
          readStream.on("error", e => { logMessage("DOWNLOAD_STREAM_ERR", e.message); res.destroy(); });
          return;
        }

        if (pathname === "/api/status") {
          if (!sec.hasScope(req, "read")) { sendJson(res, 403, { ok: false, error: "The read scope is required." }); return; }
          const isAdminScope = sec.hasScope(req, "admin");
          const watchdog = await health.getWatchdogStatus(1200, isAdminScope);
          const tunnelKnown = !!(watchdog.tunnelId || watchdog.tunnelEnabled || (watchdog.tunnel && watchdog.tunnel.mode && watchdog.tunnel.mode !== "none"));
          const sessionKey = sec.resolveAdminSessionKey(req, suppliedSessionId);
          const adminSessionState = sec.getAdminSessionStatus(sessionKey);
          const elevInfo = await sec.checkElevationInfo();
          const isLocalReq = sec.isLoopback(req.socket?.remoteAddress) && sec.isLoopbackHost(req.headers.host);
          const wt = (watchdog && watchdog.tunnel) || {};
          sendJson(res, 200, {
            status: "ok",
            service: "mcpilot",
            version,
            protocol: "mcp-streamable-http",
            port,
            tools: catalog.toolDefs.length,
            uptimeSeconds: Math.floor(process.uptime()),
            build: rt.BUILD,
            stats: rt.stats(),
            sseClients: sseSessions.size,
            memoryMb: process.memoryUsage().rss / (1024 * 1024),
            adminModeEnabled: adminSessionState.enabled,
            adminSessionExpiresInSec: adminSessionState.expiresInSec,
            adminIdleTimeoutMs: adminSessionState.idleTimeoutMs,
            sessionIsolationType: sec.getAdminSessionKind(sessionKey),
            adminSessionsActive: sec.adminEnabledSessions.size,
            adminPasswordRequired: sec.hasAdminPasswordConfigured(),
            nativeAccelerated: rt.hasNativeHelper(),
            canStopServices: isLocalReq,
            canControlTunnelMode: isLocalReq,
            processElevated: elevInfo.elevated,
            integrityLevel: elevInfo.integrityLevel,
            brokerElevated: !!(watchdog.reachable && watchdog.elevated),
            deelevated: process.env.MCPILOT_DEELEVATED === "1",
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
              healing: watchdog.healing || null,
              lastError: watchdog.lastError || null
            },
            tunnel: {
              known: tunnelKnown,
              enabled: watchdog.tunnelEnabled === true,
              running: watchdog.reachable === true && watchdog.tunnelEnabled === true && !!(watchdog.managedPids && watchdog.managedPids.tunnel),
              external: watchdog.externalTunnelDetected === true,
              id: watchdog.tunnelId || null,
              mode: wt.mode || null,
              protocol: wt.protocol || null,
              everReady: !!wt.everReady,
              networkUp: wt.networkUp,
              ready: wt.ready || null,
              publicHost: wt.publicHost || null,
              tunnelHostOverride: wt.tunnelHostOverride || null,
              tunnelUrl: wt.tunnelUrl || null,
              lastPublicProbe: wt.lastPublicProbe || null,
              unreadyForMs: wt.unreadyForMs || 0,
              activeMetrics: wt.activeMetrics || null,
              edges: Array.isArray(wt.edges) ? wt.edges : [],
              totalRequests: wt.totalRequests ?? null,
              requestErrors: wt.requestErrors ?? null,
              concurrentRequests: wt.concurrentRequests ?? null,
              haConnections: wt.haConnections ?? null,
              metricsScrapedAt: wt.metricsScrapedAt || null,
              canary: wt.canary || null,
              processName: "Cloudflare Tunnel"
            },
            ...(isAdminScope ? { incidents: Array.isArray(watchdog.incidents) ? watchdog.incidents : [] } : {})
          });
          return;
        }

        if (pathname === "/api/peer") {
          if (!sec.hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
          const p = peer.readPeerProfile();
          sendJson(res, 200, { configured: !!p, url: p ? p.url : "", label: p ? p.label : "PC2" });
          return;
        }

        if (pathname === "/api/peer/status") {
          if (!sec.hasScope(req, "read")) { sendJson(res, 403, { ok: false, error: "The read scope is required." }); return; }
          const p = peer.readPeerProfile();
          if (!p) { sendJson(res, 200, { configured: false, online: false, error: "Configure PC2 first." }); return; }
          const probeStarted = Date.now();
          try {
            const result = await peer.peerRequest(p, "health", { timeoutMs: 6000 });
            sendJson(res, 200, { configured: true, online: result.status === "ok", url: p.url, version: result.version || null, latencyMs: Date.now() - probeStarted, telemetry: peer.getPeerTelemetry() });
          } catch (error) {
            sendJson(res, 200, { configured: true, online: false, url: p.url, latencyMs: Date.now() - probeStarted, error: error.message, telemetry: peer.getPeerTelemetry() });
          }
          return;
        }

        if (pathname === "/api/peer/health") {
          if (!sec.hasScope(req, "read")) { sendJson(res, 403, { ok: false, error: "The read scope is required." }); return; }
          const p = peer.readPeerProfile();
          if (!p) { sendJson(res, 409, { ok: false, error: "Configure PC2 first." }); return; }
          const route = parsedUrl.searchParams.get("live") === "1" ? "health?live=1" : "health";
          try {
            const result = await peer.peerRequest(p, route, { timeoutMs: 10000 });
            sendJson(res, 200, result, { "Cache-Control": "no-store" });
          } catch (error) {
            sendJson(res, 502, { ok: false, transient: !!error.transient, error: "PC2 health check unavailable: " + error.message });
          }
          return;
        }

        if (pathname === "/api/peer/tools") {
          if (!sec.hasScope(req, "read")) { sendJson(res, 403, { ok: false, error: "The read scope is required." }); return; }
          const p = peer.readPeerProfile();
          if (!p) { sendJson(res, 409, { ok: false, error: "Configure PC2 first." }); return; }
          try { sendJson(res, 200, await peer.peerRequest(p, "api/tools", { timeoutMs: 15000 })); }
          catch (error) { sendJson(res, 502, { ok: false, error: "PC2 tool catalog unavailable: " + error.message }); }
          return;
        }

        if (pathname === "/api/fs/roots") {
          if (!sec.hasScope(req, "read")) { sendJson(res, 403, { ok: false, error: "The read scope is required." }); return; }
          sendJson(res, 200, buildFsRootsPayload(), { "Cache-Control": "no-store" });
          return;
        }

        if (pathname === "/api/fs/browse") {
          if (!sec.hasScope(req, "read")) { sendJson(res, 403, { ok: false, error: "The read scope is required." }); return; }
          const rawDir = parsedUrl.searchParams.get("path") || "";
          const onlyDirs = parsedUrl.searchParams.get("mode") === "dir";
          const kf = rt.getKnownFolders ? rt.getKnownFolders() : { desktop: os.homedir() };
          let resolvedDir = rawDir.trim() ? resolveUserFilePath(rawDir) : path.resolve(kf.desktop || os.homedir());
          const secWhy = rt.secretReadPolicy("list", resolvedDir);
          if (secWhy) { sendJson(res, 403, { ok: false, error: secWhy }); return; }
          let stat;
          let selectedPath = null;
          try { stat = fs.statSync(resolvedDir); }
          catch { sendJson(res, 404, { ok: false, error: `Folder not found: ${resolvedDir}` }); return; }
          if (!stat.isDirectory()) {
            selectedPath = resolvedDir;
            resolvedDir = path.dirname(resolvedDir);
            const parentSecWhy = rt.secretReadPolicy("list", resolvedDir);
            if (parentSecWhy) { sendJson(res, 403, { ok: false, error: parentSecWhy }); return; }
            try { stat = fs.statSync(resolvedDir); }
            catch { sendJson(res, 404, { ok: false, error: `Folder not found: ${resolvedDir}` }); return; }
            if (!stat.isDirectory()) { sendJson(res, 400, { ok: false, error: `Not a folder: ${resolvedDir}` }); return; }
          }
          let entries;
          try { entries = fs.readdirSync(resolvedDir, { withFileTypes: true }); }
          catch (e) { sendJson(res, 403, { ok: false, error: `Cannot read folder: ${e.message}` }); return; }
          const items = [];
          for (const ent of entries) {
            const name = ent.name;
            if (!name || /^\.mcpilot-(token|admin-hash|oauth|peer|config|policy)/i.test(name)) continue;
            const full = path.join(resolvedDir, name);
            if (rt.secretReadPolicy("read", full)) continue;
            const isDir = ent.isDirectory();
            const isFile = ent.isFile();
            if (onlyDirs && !isDir) continue;
            let size = null;
            let mtimeMs = null;
            try {
              const st = fs.statSync(full);
              if (st.isDirectory() && !isDir) continue;
              size = st.isFile() ? st.size : null;
              mtimeMs = st.mtimeMs;
            } catch {
              if (!isDir && !isFile) continue;
            }
            items.push({ name, path: full, isDirectory: isDir, isFile: !isDir, size, mtimeMs });
            if (items.length >= 500) break;
          }
          items.sort((a, b) => (a.isDirectory === b.isDirectory ? a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) : (a.isDirectory ? -1 : 1)));
          const parsedRoot = path.parse(resolvedDir);
          const parentPath = resolvedDir.toLowerCase() === parsedRoot.root.toLowerCase() ? null : path.dirname(resolvedDir);
          sendJson(res, 200, {
            ok: true,
            host: os.hostname(),
            path: resolvedDir,
            parentPath,
            separator: path.sep,
            ...(selectedPath ? { selectedPath } : {}),
            truncated: entries.length > items.length,
            items
          }, { "Cache-Control": "no-store" });
          return;
        }

        if (pathname === "/api/peer/roots") {
          if (!sec.hasScope(req, "read")) { sendJson(res, 403, { ok: false, error: "The read scope is required." }); return; }
          const p = peer.readPeerProfile();
          if (!p) { sendJson(res, 409, { ok: false, error: "Configure PC2 first." }); return; }
          try { sendJson(res, 200, await peer.peerRequest(p, "api/fs/roots", { timeoutMs: 12000 }), { "Cache-Control": "no-store" }); }
          catch (error) { sendJson(res, 502, { ok: false, error: "PC2 folders unavailable: " + error.message }); }
          return;
        }

        if (pathname === "/api/peer/browse") {
          if (!sec.hasScope(req, "read")) { sendJson(res, 403, { ok: false, error: "The read scope is required." }); return; }
          const p = peer.readPeerProfile();
          if (!p) { sendJson(res, 409, { ok: false, error: "Configure PC2 first." }); return; }
          const qs = parsedUrl.search || "";
          try { sendJson(res, 200, await peer.peerRequest(p, "api/fs/browse" + qs, { timeoutMs: 15000 }), { "Cache-Control": "no-store" }); }
          catch (error) { sendJson(res, 502, { ok: false, error: "Could not list PC2 folder: " + error.message }); }
          return;
        }

        if (pathname === "/api/shortcuts") {
          if (!sec.hasScope(req, "read")) { sendJson(res, 403, { ok: false, error: "The read scope is required." }); return; }
          sendJson(res, 200, { ok: true, shortcuts: shortcuts ? shortcuts.list() : [] }, { "Cache-Control": "no-store" });
          return;
        }

        if (pathname === "/api/peer/shortcuts") {
          if (!sec.hasScope(req, "read")) { sendJson(res, 403, { ok: false, error: "The read scope is required." }); return; }
          const p = peer.readPeerProfile();
          if (!p) { sendJson(res, 409, { ok: false, error: "Configure PC2 first." }); return; }
          try { sendJson(res, 200, await peer.peerRequest(p, "api/shortcuts", { timeoutMs: 12000 }), { "Cache-Control": "no-store" }); }
          catch (error) { sendJson(res, 502, { ok: false, error: "PC2 shortcuts unavailable: " + error.message }); }
          return;
        }

        if (pathname === "/api/settings") {
          if (!sec.hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
          const cfg = sec.getAppConfig();
          const envUpload = Number(process.env.MCPILOT_MAX_UPLOAD_BYTES);
          sendJson(res, 200, {
            port,
            tokenSource: process.env.MCPILOT_TOKEN ? "environment variable" : "protected local key file",
            allowedOrigins: cfg.allowedOrigins,
            effectiveAllowedOrigins: Array.from(new Set([...cfg.allowedOrigins, ...sec.ENV_ALLOWED_ORIGINS])),
            allowedOriginsEnvironmentOverride: sec.ENV_ALLOWED_ORIGINS.length > 0,
            maxUploadBytes: Number.isSafeInteger(envUpload) && envUpload > 0 ? envUpload : cfg.maxUploadBytes,
            maxUploadEnvironmentOverride: Number.isSafeInteger(envUpload) && envUpload > 0,
            logMaxBytes: cfg.logMaxBytes,
            requestLogging: cfg.requestLogging,
            logFile,
            sessionLifetimeHours: sec.SESSION_TTL_MS / 3600000
          });
          return;
        }

        if (pathname === "/api/oauth/clients") {
          if (!sec.hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
          sendJson(res, 200, { clients: sec.oauth.listClients() });
          return;
        }

        if (pathname === "/api/logs") {
          if (!sec.hasScope(req, "read")) { sendJson(res, 403, { ok: false, error: "The read scope is required." }); return; }
          const count = Math.min(500, Math.max(1, parseInt(parsedUrl.searchParams.get("lines") || "250", 10) || 250));
          let lines = [];
          try {
            const logText = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
            lines = logText.split(/\r?\n/).filter(Boolean).slice(-count).map(line => sec.redactSecrets(line));
          } catch {}
          sendJson(res, 200, { lines });
          return;
        }

        if (pathname === "/api/admin/sessions") {
          if (!sec.hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
          sendJson(res, 200, { ok: true, sessions: rt.listSessionsStructured(), stats: rt.stats() });
          return;
        }

        if (pathname === "/api/admin/pc2-invite") {
          if (!sec.hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
          prunePc2Invites();
          const bundle = findPc2TunnelBundle();
          const hasAdminHash = !!readPc2AdminHash();
          sendJson(res, 200, {
            ok: true,
            activeCount: pc2Invites.size,
            capabilities: {
              hasTunnel: !!bundle,
              tunnelHost: bundle ? bundle.host : null,
              hasAdminHash,
              hasAppConfig: true
            }
          }, { "Cache-Control": "no-store" });
          return;
        }

        if (pathname === "/api/admin/ops-logs") {
          if (!sec.hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
          const source = String(parsedUrl.searchParams.get("source") || "incidents").trim().toLowerCase();
          const count = Math.min(500, Math.max(1, parseInt(parsedUrl.searchParams.get("lines") || "150", 10) || 150));
          if (source === "mcpilot") {
            let lines = [];
            try {
              const logText = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
              lines = logText.split(/\r?\n/).filter(Boolean).slice(-count).map(line => sec.redactSecrets(line));
            } catch {}
            sendJson(res, 200, { ok: true, source, lines });
            return;
          }
          if (!["incidents", "cloudflared", "watchdog"].includes(source)) {
            sendJson(res, 400, { ok: false, error: "Invalid ops log source. Use incidents, cloudflared, watchdog, or mcpilot." });
            return;
          }
          const wdLogs = await health.getWatchdogLogs(source, count);
          if (!wdLogs.ok) {
            sendJson(res, wdLogs.statusCode || 503, { ok: false, error: (wdLogs.data && wdLogs.data.error) || wdLogs.error || "The watchdog logs are unavailable." });
            return;
          }
          const safeLines = Array.isArray(wdLogs.data?.lines) ? wdLogs.data.lines.map(l => sec.redactSecrets(String(l))) : [];
          let safeIncidents;
          if (Array.isArray(wdLogs.data?.incidents)) {
            safeIncidents = wdLogs.data.incidents.map(inc => {
              try { return JSON.parse(sec.redactSecrets(JSON.stringify(inc))); } catch { return inc; }
            });
          }
          sendJson(res, 200, { ok: true, source, lines: safeLines, ...(safeIncidents ? { incidents: safeIncidents } : {}) });
          return;
        }

        if (pathname === "/api/file-info") {
          if (!sec.hasScope(req, "read")) { sendJson(res, 403, { ok: false, error: "The read scope is required." }); return; }
          const targetPath = parsedUrl.searchParams.get("path");
          if (!targetPath) { sendJson(res, 400, { ok: false, error: "Missing 'path' query parameter." }); return; }
          const resolvedPath = resolveUserFilePath(targetPath);
          const secWhy = rt.secretReadPolicy("stat", resolvedPath);
          if (secWhy) { sendJson(res, 403, { ok: false, error: secWhy }); return; }
          if (!fs.existsSync(resolvedPath)) { sendJson(res, 404, { ok: false, exists: false, error: "File not found" }); return; }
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
          } catch (e) { sendJson(res, 500, { ok: false, error: e.message }); }
          return;
        }

        if (pathname === "/api/tools") {
          if (!sec.hasScope(req, "read")) { sendJson(res, 403, { ok: false, error: "The read scope is required." }); return; }
          sendJson(res, 200, { tools: catalog.toolDefs.map(catalog.formatToolForApi) });
          return;
        }

        const fmt = (parsedUrl.searchParams.get("format") || "").toLowerCase();
        const acceptHdr = String(req.headers.accept || "").toLowerCase();
        if (req.method === "GET" && pathname === "/health" && (fmt === "html" || (fmt !== "json" && acceptHdr.includes("text/html")))) {
          if (serveDashboardAsset(res, "/health")) return;
        }

        const wantLiveTunnel = parsedUrl.searchParams.get("live") === "1";
        const tunnelPublic = await health.getPublicTunnelHealth(wantLiveTunnel);
        const transportMode = req.headers["cf-connecting-ip"]
          ? "cloudflare-tunnel"
          : (sec.isLoopback(clientIp) ? "loopback" : "lan");
        sendJson(res, 200, {
          status: "ok",
          service: "mcpilot",
          version,
          build: rt.BUILD,
          protocol: "mcp-streamable-http",
          tools: catalog.toolDefs.length,
          uptimeSeconds: Math.floor(process.uptime()),
          transport: transportMode,
          ...(tunnelPublic ? { tunnel: tunnelPublic } : {}),
          ...(wantLiveTunnel ? { activity: health.getLiveActivitySnapshot() } : {}),
          timestamp: new Date().toISOString(),
          ...(sec.isLoopback(clientIp) && !req.headers["cf-connecting-ip"] ? { stats: rt.stats() } : {})
        }, { "Cache-Control": "no-store" });
        return;
      }

      if (req.method === "PUT" && pathname === "/api/peer") {
        if (!sec.hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
        let body;
        try { body = JSON.parse(await readRequestBody(req, 8192) || "{}"); }
        catch { sendJson(res, 400, { ok: false, error: "Invalid PC2 configuration." }); return; }
        try {
          const token = typeof body.token === "string" && body.token ? body.token : (peer.readPeerProfile()?.token || "");
          const p = await peer.savePeerProfile(body.url, token);
          logMessage("PEER_CONFIGURED", "PC2 connection profile saved.");
          sendJson(res, 200, { ok: true, configured: true, url: p.url, label: p.label });
        } catch (error) { sendJson(res, 400, { ok: false, error: error.message }); }
        return;
      }

      if (req.method === "DELETE" && pathname === "/api/peer") {
        if (!sec.hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
        try { await peer.deletePeerProfile(); }
        catch { sendJson(res, 500, { ok: false, error: "Could not remove the saved PC2 profile." }); return; }
        logMessage("PEER_REMOVED", "PC2 connection profile removed.");
        sendJson(res, 200, { ok: true, configured: false });
        return;
      }

      if (req.method === "POST" && pathname === "/api/shortcuts") {
        if (!sec.hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
        let body;
        try { body = JSON.parse(await readRequestBody(req, 131072) || "{}"); }
        catch (error) { sendJson(res, error.statusCode || 400, { ok: false, error: error.statusCode === 413 ? error.message : "Invalid shortcut payload." }); return; }
        try {
          const saved = shortcuts.save(body);
          logMessage("SHORTCUT_SAVED", `Saved shortcut '${saved.name}' (kind=${saved.kind})`);
          sendJson(res, 200, { ok: true, shortcut: saved, shortcuts: shortcuts.list() }, { "Cache-Control": "no-store" });
        } catch (error) {
          const code = /^Refused:/i.test(error.message) ? 403 : 400;
          sendJson(res, code, { ok: false, error: error.message });
        }
        return;
      }

      if (req.method === "DELETE" && pathname.startsWith("/api/shortcuts/")) {
        if (!sec.hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
        const rawId = decodeURIComponent(pathname.slice("/api/shortcuts/".length)).trim();
        if (!/^[a-z0-9_-]{3,48}$/i.test(rawId)) { sendJson(res, 400, { ok: false, error: "Invalid shortcut ID." }); return; }
        const removed = shortcuts.remove(rawId);
        if (!removed) { sendJson(res, 404, { ok: false, error: "Shortcut not found." }); return; }
        logMessage("SHORTCUT_DELETED", `Removed shortcut ${rawId}`);
        sendJson(res, 200, { ok: true, deleted: true, id: rawId, shortcuts: shortcuts.list() }, { "Cache-Control": "no-store" });
        return;
      }

      if (req.method === "POST" && pathname === "/api/peer/shortcuts") {
        if (!sec.hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
        const p = peer.readPeerProfile();
        if (!p) { sendJson(res, 409, { ok: false, error: "Configure PC2 first." }); return; }
        let body;
        try { body = JSON.parse(await readRequestBody(req, 131072) || "{}"); }
        catch (error) { sendJson(res, error.statusCode || 400, { ok: false, error: error.statusCode === 413 ? error.message : "Invalid PC2 shortcut payload." }); return; }
        try {
          const out = await peer.peerRequest(p, "api/shortcuts", { method: "POST", body, timeoutMs: 15000 });
          logMessage("PEER_SHORTCUT_SAVED", `Saved shortcut onto PC2 '${String(body.name || "").slice(0, 80)}'`);
          sendJson(res, 200, out, { "Cache-Control": "no-store" });
        } catch (error) { sendJson(res, 502, { ok: false, error: "Could not save shortcut on PC2: " + error.message }); }
        return;
      }

      if (req.method === "DELETE" && pathname.startsWith("/api/peer/shortcuts/")) {
        if (!sec.hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
        const p = peer.readPeerProfile();
        if (!p) { sendJson(res, 409, { ok: false, error: "Configure PC2 first." }); return; }
        const rawId = decodeURIComponent(pathname.slice("/api/peer/shortcuts/".length)).trim();
        if (!/^[a-z0-9_-]{3,48}$/i.test(rawId)) { sendJson(res, 400, { ok: false, error: "Invalid shortcut ID." }); return; }
        try {
          const out = await peer.peerRequest(p, "api/shortcuts/" + encodeURIComponent(rawId), { method: "DELETE", timeoutMs: 15000 });
          logMessage("PEER_SHORTCUT_DELETED", `Removed PC2 shortcut ${rawId}`);
          sendJson(res, 200, out, { "Cache-Control": "no-store" });
        } catch (error) { sendJson(res, 502, { ok: false, error: "Could not delete shortcut on PC2: " + error.message }); }
        return;
      }

      if (req.method === "POST" && pathname === "/api/settings") {
        if (!sec.hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
        let body;
        try { body = JSON.parse(await readRequestBody(req, 8192) || "{}"); }
        catch (error) { sendJson(res, error.statusCode || 400, { ok: false, error: error.statusCode === 413 ? error.message : "Invalid settings request." }); return; }
        let nextConfig;
        try {
          nextConfig = sec.updateAppConfig(body);
          logMessage("SETTINGS_UPDATED", "Control room settings were updated.");
        } catch (error) {
          if (/must be|invalid|allowed/i.test(error.message)) {
            sendJson(res, 400, { ok: false, error: error.message });
          } else {
            logMessage("SETTINGS_SAVE_ERR", "Could not save control room settings: " + error.message);
            sendJson(res, 500, { ok: false, error: "Could not save settings. Existing settings were preserved." });
          }
          return;
        }
        sendJson(res, 200, { ok: true, settings: nextConfig });
        return;
      }

      if (req.method === "DELETE" && pathname.startsWith("/api/oauth/clients/")) {
        if (!sec.hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
        let clientId = "";
        try { clientId = decodeURIComponent(pathname.slice("/api/oauth/clients/".length)); } catch {}
        if (!/^mcpilot-[a-f0-9]{36}$/.test(clientId)) { sendJson(res, 400, { ok: false, error: "Invalid OAuth client identifier." }); return; }
        if (!sec.oauth.revokeClient(clientId)) { sendJson(res, 404, { ok: false, error: "The OAuth client was not found or could not be revoked." }); return; }
        logMessage("OAUTH_CLIENT_REVOKED", "An OAuth client was revoked.");
        sendJson(res, 200, { ok: true, revoked: true });
        return;
      }

      if (req.method === "POST" && (pathname === "/api/upload" || pathname === "/upload")) {
        if (!sec.hasScope(req, "write")) { sendJson(res, 403, { ok: false, error: "The write scope is required." }); return; }
        await handleUpload(req, res, parsedUrl);
        return;
      }

      if (req.method === "POST" && pathname === "/api/admin/restart") {
        if (!sec.hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
        const result = await health.restartManagedServer();
        if (result.error) { sendJson(res, 503, { ok: false, error: "The watchdog is unavailable; no process was restarted." }); return; }
        sendJson(res, result.statusCode === 202 ? 202 : 502, result.statusCode === 202 ? { ok: true, message: "Restart cycle started." } : { ok: false, error: "The watchdog rejected the restart request." });
        return;
      }

      if (req.method === "POST" && pathname === "/api/admin/stop") {
        if (!sec.hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
        if (!sec.isLoopback(req.socket?.remoteAddress) || !sec.isLoopbackHost(req.headers.host)) {
          sendJson(res, 403, { ok: false, error: "Stopping services is available only from this PC's loopback control room." });
          return;
        }
        const result = await health.stopManagedServices();
        if (result.error) { sendJson(res, 503, { ok: false, error: "The watchdog is unavailable; no process was stopped." }); return; }
        sendJson(res, result.statusCode === 202 ? 202 : 502, result.statusCode === 202 ? { ok: true, message: "MCPilot, watchdog, and its managed tunnel are stopping." } : { ok: false, error: "The watchdog rejected the stop request." });
        return;
      }

      if (req.method === "POST" && pathname === "/api/admin/tunnel/protocol") {
        if (!sec.hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
        let body;
        try { body = JSON.parse(await readRequestBody(req, 8192) || "{}"); }
        catch { sendJson(res, 400, { ok: false, error: "Invalid tunnel protocol request." }); return; }
        const result = await health.switchTunnelProtocol(body.protocol);
        if (!result.ok) {
          sendJson(res, result.statusCode || 502, { ok: false, error: (result.data && result.data.error) || result.error || "Could not switch tunnel protocol." });
          return;
        }
        logMessage("TUNNEL_PROTOCOL_SWITCH", `Tunnel protocol set to '${result.data.protocol}' (changed=${!!result.data.changed})`);
        sendJson(res, 200, result.data);
        return;
      }

      if (req.method === "POST" && pathname === "/api/admin/tunnel/rollover") {
        if (!sec.hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
        const result = await health.rolloverTunnel();
        if (!result.ok) {
          sendJson(res, result.statusCode || 502, { ok: false, error: (result.data && result.data.error) || result.error || "Could not reconnect Cloudflare tunnel." });
          return;
        }
        logMessage("TUNNEL_ROLLOVER", `Manual tunnel reconnect completed (pid=${result.data.pid || "none"}, protocol=${result.data.protocol || "unknown"})`);
        sendJson(res, 200, result.data);
        return;
      }

      if (req.method === "POST" && pathname === "/api/admin/tunnel/probe") {
        if (!sec.hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
        const result = await health.probeTunnelNow();
        if (!result.ok) {
          sendJson(res, result.statusCode || 502, { ok: false, error: (result.data && result.data.error) || result.error || "Watchdog tunnel probe failed." });
          return;
        }
        sendJson(res, 200, result.data);
        return;
      }

      if (req.method === "POST" && pathname === "/api/admin/tunnel/mode") {
        if (!sec.hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
        if (!sec.isLoopback(req.socket?.remoteAddress) || !sec.isLoopbackHost(req.headers.host)) {
          sendJson(res, 403, { ok: false, error: "Changing tunnel mode is restricted to this PC's loopback control room to prevent accidental remote disconnect." });
          return;
        }
        let body;
        try { body = JSON.parse(await readRequestBody(req, 32768) || "{}"); }
        catch { sendJson(res, 400, { ok: false, error: "Invalid tunnel mode request." }); return; }
        const payload = { mode: body.mode };
        if (body.hostname !== undefined) payload.hostname = body.hostname;
        if (typeof body.token === "string" && body.token.trim()) payload.token = body.token.trim();
        const result = await health.setTunnelMode(payload);
        if (!result.ok) {
          sendJson(res, result.statusCode || 502, { ok: false, error: (result.data && result.data.error) || result.error || "Could not update tunnel mode." });
          return;
        }
        logMessage("TUNNEL_MODE_CHANGE", `Tunnel mode updated to '${result.data.mode}' (host=${result.data.publicHost || "none"})`);
        sendJson(res, 200, result.data);
        return;
      }

      if (req.method === "POST" && pathname === "/api/admin/self-check") {
        if (!sec.hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
        const missingTools = [];
        for (const def of catalog.toolDefs) {
          const resolvedName = catalog.resolveToolName(def.name);
          const cleanName = def.name.toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/^_+|_+$/g, "");
          const handler = rt.pickTool(tools, resolvedName, def.name, cleanName);
          if (!handler) missingTools.push(def.name);
        }
        const watchdog = await health.getWatchdogStatus(1200, true);
        const elevInfo = await sec.checkElevationInfo();
        sendJson(res, 200, {
          ok: missingTools.length === 0,
          checkedAt: new Date().toISOString(),
          toolCount: catalog.toolDefs.length,
          resolvedTools: catalog.toolDefs.length - missingTools.length,
          missingTools,
          runtime: rt.stats(),
          sseClients: sseSessions.size,
          oauthClients: sec.oauth.listClients().length,
          watchdogReachable: watchdog.reachable === true,
          tunnelRunning: watchdog.reachable === true && watchdog.tunnelEnabled === true && !!(watchdog.managedPids && watchdog.managedPids.tunnel),
          elevation: elevInfo
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/admin/pc2-invite") {
        if (!sec.hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
        let body;
        try { body = JSON.parse(await readRequestBody(req, 8192) || "{}"); }
        catch { sendJson(res, 400, { ok: false, error: "Invalid PC2 invite request." }); return; }
        prunePc2Invites();
        const includeTunnel = body.includeTunnel !== false;
        const includeConfig = body.includeConfig !== false;
        const includeAdminHash = body.includeAdminHash !== false;
        const hardenPower = body.hardenPower !== false;
        const ttlMinutes = Math.min(120, Math.max(1, Number(body.ttlMinutes) || 30));
        const maxClaims = Math.min(5, Math.max(1, Number(body.maxClaims) || 1));

        const tunnelBundle = includeTunnel ? findPc2TunnelBundle() : null;
        const adminHash = includeAdminHash ? readPc2AdminHash() : null;
        const appCfg = includeConfig ? sec.getAppConfig() : null;

        const code = crypto.randomBytes(32).toString("base64url");
        const codeHash = crypto.createHash("sha256").update(code).digest("hex");
        const createdAt = Date.now();
        const expiresAt = createdAt + ttlMinutes * 60000;
        while (pc2Invites.size >= 10) {
          const oldest = pc2Invites.keys().next().value;
          if (!oldest) break;
          pc2Invites.delete(oldest);
        }

        const origin = sec.requestOrigin(req);
        const included = {
          tunnelHost: tunnelBundle ? tunnelBundle.host : null,
          appConfig: !!appCfg,
          adminHash: !!adminHash,
          hardenPower
        };
        pc2Invites.set(codeHash, {
          createdAt,
          expiresAt,
          claimsLeft: maxClaims,
          included,
          payload: {
            ok: true,
            sourceHost: os.hostname(),
            tunnelHost: tunnelBundle ? tunnelBundle.host : null,
            tunnelConfigYaml: tunnelBundle ? tunnelBundle.configYaml : null,
            tunnelCredentials: tunnelBundle ? tunnelBundle.credentials : null,
            appConfig: appCfg ? {
              allowedOrigins: appCfg.allowedOrigins,
              maxUploadBytes: appCfg.maxUploadBytes,
              logMaxBytes: appCfg.logMaxBytes,
              requestLogging: appCfg.requestLogging
            } : null,
            adminHash: adminHash || null,
            hardenPower
          }
        });
        logMessage("PC2_INVITE_CREATED", `Created single-use PC2 invite (ttl=${ttlMinutes}m, tunnel=${tunnelBundle ? tunnelBundle.host : "none"})`);
        const portalUrl = `${origin}/p/${code}`;
        const zipUrl = `${origin}/p/${code}/MCPilot-PC2.zip`;
        const installUrl = `${origin}/p/${code}/install.ps1`;
        const command = `irm ${installUrl} | iex`;
        sendJson(res, 200, {
          ok: true,
          expiresAt: new Date(expiresAt).toISOString(),
          ttlMinutes,
          activeCount: pc2Invites.size,
          portalUrl,
          zipUrl,
          installUrl,
          command,
          included
        }, { "Cache-Control": "no-store" });
        return;
      }

      if (req.method === "DELETE" && pathname === "/api/admin/pc2-invite") {
        if (!sec.hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
        const cleared = pc2Invites.size;
        pc2Invites.clear();
        logMessage("PC2_INVITE_CLEARED", `Revoked ${cleared} active PC2 invite(s)`);
        sendJson(res, 200, { ok: true, cleared });
        return;
      }

      if (req.method === "DELETE" && pathname.startsWith("/api/admin/sessions/")) {
        if (!sec.hasScope(req, "admin")) { sendJson(res, 403, { ok: false, error: "The admin scope is required." }); return; }
        const rawPid = pathname.slice("/api/admin/sessions/".length).trim();
        if (!/^-?\d+$/.test(rawPid)) { sendJson(res, 400, { ok: false, error: "Invalid session PID." }); return; }
        const targetPid = Number(rawPid);
        if (!Number.isSafeInteger(targetPid) || targetPid === 0) { sendJson(res, 400, { ok: false, error: "Invalid session PID." }); return; }
        const watchdog = await health.getWatchdogStatus(800);
        const corePids = new Set([watchdog.pid, watchdog.managedPids?.mcpilot, watchdog.managedPids?.tunnel].filter(Boolean));
        if (rt.protectedPid(targetPid) || corePids.has(targetPid)) {
          sendJson(res, 403, { ok: false, error: `Refused: PID ${targetPid} belongs to MCPilot, Watchdog, or Cloudflare Tunnel.` });
          return;
        }
        const msg = rt.killSession(targetPid);
        if (/^No such PID/i.test(msg)) { sendJson(res, 404, { ok: false, error: msg }); return; }
        if (/^Refused:/i.test(msg)) { sendJson(res, 403, { ok: false, error: msg }); return; }
        logMessage("SESSION_TERMINATED", `Admin terminated managed command session PID ${targetPid}`);
        sendJson(res, 200, { ok: true, pid: targetPid, message: msg });
        return;
      }

      if (req.method === "POST" && (pathname === "/api/peer/call" || pathname === "/api/peer/transfer")) {
        let body;
        try { body = JSON.parse(await readRequestBody(req, 2 * 1024 * 1024) || "{}"); }
        catch { sendJson(res, 400, { ok: false, error: "Invalid PC2 operation request." }); return; }
        const p = peer.readPeerProfile();
        if (!p) { sendJson(res, 409, { ok: false, error: "Configure PC2 first." }); return; }
        const maxBatch = Number(rt.getPolicy().maxBatchCalls) || 200;
        if (pathname === "/api/peer/call") {
          const toolName = String(body.tool || "");
          const args = body.args && typeof body.args === "object" && !Array.isArray(body.args) ? body.args : {};
          const scope = ["batch_execute", "batch_call"].includes(catalog.findToolDefinition(toolName)?.name) ? catalog.requiredScopeForBatch(args, maxBatch) : catalog.requiredScopeForTool(toolName);
          if (!sec.hasScope(req, scope)) { sendJson(res, 403, { ok: false, error: `The ${scope} scope is required for this PC2 tool.` }); return; }
          if (!toolName) { sendJson(res, 400, { ok: false, error: "Choose a PC2 tool first." }); return; }
          try {
            const def = catalog.findToolDefinition(toolName);
            const isReadSafe = scope === "read" && (!def || !["run_code", "batch_execute", "batch_call"].includes(def.name));
            const peerTimeout = Math.min(300000, Math.max(120000, (Number(args?.timeout_ms) || 60000) + 15000));
            const result = await peer.peerRequest(p, "api/call", { method: "POST", body: { tool: toolName, args }, timeoutMs: peerTimeout, retryable: isReadSafe });
            logMessage("PEER_TOOL_CALL", `PC2 tool '${toolName}' completed (isError: ${!!result.isError}).`);
            sendJson(res, 200, result);
          } catch (error) { sendJson(res, 502, { ok: false, transient: !!error.transient, error: "PC2 tool call failed: " + error.message }); }
          return;
        }
        if (!sec.hasScope(req, "write")) { sendJson(res, 403, { ok: false, error: "The write scope is required for file transfer." }); return; }
        const result = await tools.transfer_file_tunnel({
          action: body.action,
          remote_url: p.url,
          remote_token: p.token,
          local_path: body.local_path,
          remote_path: body.remote_path,
          overwrite: body.overwrite === true,
          chunk_size_mb: body.chunk_size_mb
        });
        const content = result.content && result.content[0] ? result.content[0].text : "Transfer completed.";
        const statusCode = result.isError ? (result.meta?.statusCode || (result.meta?.code === "EEXIST" ? 409 : 400)) : 200;
        logMessage("PEER_TRANSFER", `PC2 ${String(body.action || "transfer")} completed (isError: ${!!result.isError}).`);
        sendJson(res, statusCode, { ok: !result.isError, ...(result.isError ? { error: content } : {}), content, isError: !!result.isError, ...(result.meta || {}) });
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

        const maxBatch = Number(rt.getPolicy().maxBatchCalls) || 200;
        if (pathname === "/api/call" && payload.tool) {
          const batchDefinition = catalog.findToolDefinition(payload.tool);
          if (!batchDefinition) { sendJson(res, 404, { ok: false, error: "Unknown tool. Use the registered tool catalog." }); return; }
          const requiredScope = batchDefinition.name === "batch_execute" ? catalog.requiredScopeForBatch(payload.args || {}, maxBatch) : catalog.requiredScopeForTool(payload.tool);
          if (!sec.hasScope(req, requiredScope)) { sendJson(res, 403, { ok: false, error: "The " + requiredScope + " scope is required." }); return; }
          const toolName = String(payload.tool);
          const cleanName = toolName.toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/^_+|_+$/g, "");
          const resolvedName = catalog.resolveToolName(toolName);
          const handler = rt.pickTool(tools, resolvedName, toolName, cleanName);
          if (!handler) { sendJson(res, 404, { ok: false, error: "Unknown tool." }); return; }
          const reqArgs = payload.args || {};
          const isCanary = sec.isLoopback(clientIp) && req.headers["x-mcpilot-canary"] === "1" && resolvedName === "ping";
          let result;
          try {
            result = await runTrackedToolCall({
              req,
              clientIp,
              toolName,
              reqArgs,
              suppliedSessionId,
              isCanary,
              ctxExtra: { isRpc: false },
              runner: async () => rt.capResult(await handler(reqArgs))
            });
          } catch (error) {
            result = { isError: true, content: [{ type: "text", text: error.message || "Tool execution failed." }] };
          }
          const text = result.content && result.content[0] ? result.content[0].text || "" : "";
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
          if (["tools/list", "resources/list", "resources/read", "prompts/list", "prompts/get"].includes(method)) requiredScope = "read";
          if (method === "resources/read" && rpcItem.params && rpcItem.params.uri === "system://logs") requiredScope = "admin";
          if (method === "tools/call") {
            const tName = rpcItem.params && rpcItem.params.name;
            const definition = catalog.findToolDefinition(tName);
            requiredScope = definition && definition.name === "batch_execute"
              ? catalog.requiredScopeForBatch(rpcItem.params && rpcItem.params.arguments, maxBatch)
              : catalog.requiredScopeForTool(tName);
          }
          if (requiredScope && !sec.hasScope(req, requiredScope)) {
            return { jsonrpc: "2.0", id: rpcItem.id ?? null, error: { code: -32003, message: "The " + requiredScope + " scope is required." } };
          }
          const rpcArgs = (rpcItem.params && rpcItem.params.arguments) || {};
          if (method === "tools/call") {
            const calledName = String((rpcItem.params && rpcItem.params.name) || "");
            return runTrackedToolCall({
              req,
              clientIp,
              toolName: calledName,
              reqArgs: rpcArgs,
              suppliedSessionId,
              isCanary: false,
              ctxExtra: { ...rpcContextBase, sse: canSse, isRpc: true },
              runner: () => handleRpc(method, rpcItem.params || {}, rpcItem.id)
            });
          }
          const adminSessionKey = sec.resolveAdminSessionKey(req, suppliedSessionId);
          if (method === "initialize" || method === "tools/list" || method === "resources/list" || method === "prompts/list") {
            const authCtx = sec.authContext(req) || {};
            logMessage("MCP_RPC", method, {
              ip: sec.isLoopback(clientIp) ? "loopback" : clientIp,
              auth: authCtx.type || "unknown",
              client: authCtx.clientId || undefined,
              profile: rpcContextBase.profile || undefined
            });
          }
          return rt.withContext({
            ...rpcContextBase,
            sse: canSse,
            clientIp,
            transport: "http",
            adminSessionKey
          }, () => handleRpc(method, rpcItem.params || {}, rpcItem.id));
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

    // 4.1: Node's 5s keep-alive closed sockets that cloudflared (90s pool) was about to reuse -> intermittent 502.
    server.keepAliveTimeout = 125000;
    server.headersTimeout = 130000;
    server.requestTimeout = 0;
    server.timeout = 0;
    const bindHost = process.env.MCPILOT_BIND || "127.0.0.1";
    setActiveHttpPort(port);
    server.listen(port, bindHost, () => {
      sec.checkIsAdminProcess().catch(() => {});
      logMessage("SERVER_START", `MCPilot v${version} running on http://${bindHost}:${port} (${catalog.toolDefs.length} tools)`);
    });
  }

  return { startHttpServer };
}

module.exports = { createHttpServerApp };
