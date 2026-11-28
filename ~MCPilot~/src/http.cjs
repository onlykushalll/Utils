"use strict";

const fs = require("fs");
const path = require("path");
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
  tools,
  setActiveHttpPort,
  handleRpc,
  shared,
  logMessage
}) {
  const { sendJson, readRequestBody, hashFile, replaceFileAtomically } = shared;
  const sseSessions = new Map();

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
      const body = fs.readFileSync(path.join(baseDir, entry[0]));
      setDashboardHeaders(res);
      res.writeHead(200, { "Content-Type": entry[1], "Content-Length": body.length });
      res.end(body);
    } catch {
      sendJson(res, 500, { error: "Dashboard asset unavailable." });
    }
    return true;
  }

  async function handleUpload(req, res, parsedUrl) {
    const appCfg = sec.getAppConfig();
    const maxUploadBytes = Number(process.env.MCPILOT_MAX_UPLOAD_BYTES) || appCfg.maxUploadBytes;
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

      if (req.method === "GET" && ["/app", "/dashboard", "/assets/app.css", "/assets/app.js", "/assets/health.css", "/assets/health.js", "/favicon.svg"].includes(pathname)) {
        if (serveDashboardAsset(res, pathname)) return;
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
          const resolvedPath = path.resolve(targetPath);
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
          const watchdog = await health.getWatchdogStatus();
          const tunnelKnown = !!watchdog.tunnelId;
          const sessionKey = sec.resolveAdminSessionKey(req, suppliedSessionId);
          const adminSessionState = sec.getAdminSessionStatus(sessionKey);
          const elevInfo = await sec.checkElevationInfo();
          sendJson(res, 200, {
            status: "ok",
            service: "mcpilot",
            version,
            protocol: "mcp-streamable-http",
            port,
            tools: catalog.toolDefs.length,
            uptimeSeconds: Math.floor(process.uptime()),
            build: rt.BUILD,
            ...(sec.isLoopback(clientIp) ? { stats: rt.stats() } : {}),
            memoryMb: process.memoryUsage().rss / (1024 * 1024),
            adminModeEnabled: adminSessionState.enabled,
            adminSessionExpiresInSec: adminSessionState.expiresInSec,
            adminIdleTimeoutMs: adminSessionState.idleTimeoutMs,
            sessionIsolationType: sec.getAdminSessionKind(sessionKey),
            adminSessionsActive: sec.adminEnabledSessions.size,
            adminPasswordRequired: sec.hasAdminPasswordConfigured(),
            nativeAccelerated: rt.hasNativeHelper(),
            canStopServices: sec.isLoopback(req.socket?.remoteAddress) && sec.isLoopbackHost(req.headers.host),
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
            sendJson(res, 200, { configured: true, online: result.status === "ok", url: p.url, version: result.version || null, latencyMs: Date.now() - probeStarted });
          } catch (error) {
            sendJson(res, 200, { configured: true, online: false, url: p.url, latencyMs: Date.now() - probeStarted, error: error.message });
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

        if (pathname === "/api/file-info") {
          if (!sec.hasScope(req, "read")) { sendJson(res, 403, { ok: false, error: "The read scope is required." }); return; }
          const targetPath = parsedUrl.searchParams.get("path");
          if (!targetPath) { sendJson(res, 400, { ok: false, error: "Missing 'path' query parameter." }); return; }
          const resolvedPath = path.resolve(targetPath);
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
            const result = await peer.peerRequest(p, "api/call", { method: "POST", body: { tool: toolName, args }, timeoutMs: 120000 });
            logMessage("PEER_TOOL_CALL", `PC2 tool '${toolName}' completed (isError: ${!!result.isError}).`);
            sendJson(res, 200, result);
          } catch (error) { sendJson(res, 502, { ok: false, error: "PC2 tool call failed: " + error.message }); }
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
