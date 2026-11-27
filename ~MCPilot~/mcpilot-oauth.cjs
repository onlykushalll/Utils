"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");
const { execFile } = require("child_process");

function createOAuth(authToken, options = {}) {
  const clientsFile = options.clientsFile || path.join(__dirname, ".mcpilot-oauth-clients.json");
  const authorizePage = options.authorizePage || path.join(__dirname, "dashboard", "authorize.html");
  const clients = new Map();
  const codes = new Map();
  const pending = new Map();
  const completedDecisions = new Map();
  const registrationAttempts = new Map();
  const allowedScopes = new Set(["read", "write", "admin"]);
  const safeEqual = options.safeEqual || ((left, right) => {
    if (typeof left !== "string" || typeof right !== "string" || !left || !right) return false;
    const a = crypto.createHash("sha256").update(left).digest();
    const b = crypto.createHash("sha256").update(right).digest();
    return crypto.timingSafeEqual(a, b);
  });

  function loadClients() {
    try {
      const data = JSON.parse(fs.readFileSync(clientsFile, "utf8"));
      for (const client of Array.isArray(data) ? data : []) {
        if (client && typeof client.client_id === "string" && Array.isArray(client.redirect_uris) && typeof client.secret_hash === "string") {
          if (client.last_used === undefined) client.last_used = client.created_at || Date.now();
          clients.set(client.client_id, client);
        }
      }
    } catch {}
  }

  function saveClients() {
    const temp = clientsFile + ".tmp";
    fs.writeFileSync(temp, JSON.stringify(Array.from(clients.values()), null, 2), { encoding: "utf8", mode: 0o600 });
    try { fs.renameSync(temp, clientsFile); }
    catch { fs.copyFileSync(temp, clientsFile); fs.unlinkSync(temp); }
    try { fs.chmodSync(clientsFile, 0o600); } catch {}
    if (process.platform === "win32") {
      try {
        const account = `${process.env.USERDOMAIN || os.hostname()}\\${process.env.USERNAME || os.userInfo().username}`;
        execFile("icacls.exe", [clientsFile, "/inheritance:r", "/grant:r", `${account}:(F)`, "SYSTEM:(F)"], { windowsHide: true, timeout: 5000 }, () => {});
      } catch {}
    }
  }

  function issue(type, claims, seconds) {
    const now = Math.floor(Date.now() / 1000);
    const payload = Buffer.from(JSON.stringify(Object.assign({}, claims, { typ: type, iat: now, exp: now + seconds }))).toString("base64url");
    const signature = crypto.createHmac("sha256", authToken).update(payload).digest("base64url");
    return "mcpo." + payload + "." + signature;
  }

  function read(token, expectedType) {
    if (typeof token !== "string" || !token.startsWith("mcpo.")) return null;
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== "mcpo") return null;
    const signature = crypto.createHmac("sha256", authToken).update(parts[1]).digest("base64url");
    if (!safeEqual(signature, parts[2])) return null;
    try {
      const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
      if (claims.typ !== expectedType || !Number.isFinite(claims.exp) || claims.exp <= Math.floor(Date.now() / 1000)) return null;
      if (typeof claims.client_id !== "string" || !clients.has(claims.client_id)) return null;
      return claims;
    } catch { return null; }
  }

  function normalizeScopes(value) {
    const requested = String(value || "read").split(/\s+/).filter(Boolean);
    if (!requested.length || requested.some(scope => !allowedScopes.has(scope))) return null;
    return Array.from(new Set(requested)).sort();
  }

  function validRedirectUri(value) {
    if (typeof value !== "string" || value.length > 2048) return false;
    try {
      const uri = new URL(value);
      if (uri.username || uri.password || uri.hash) return false;
      if (uri.protocol === "https:") return true;
      if (uri.protocol !== "http:") return false;
      return ["localhost", "127.0.0.1", "[::1]", "::1"].includes(uri.hostname.toLowerCase());
    } catch { return false; }
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, char => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"
    })[char]);
  }

  function parseForm(body) {
    const result = {};
    for (const [key, value] of new URLSearchParams(body)) {
      if (!(key in result)) result[key] = value;
    }
    return result;
  }

  function sendOAuthError(sendJson, res, status, error, description) {
    sendJson(res, status, { error, error_description: description });
  }

  function sendExpiredConsent(res) {
    const html = "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Authorization expired · MCPilot</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#eef3f1;color:#193b37;font:16px/1.6 Segoe UI,Arial,sans-serif}.card{max-width:460px;margin:20px;padding:32px;border:1px solid #dce8e2;border-radius:20px;background:white;box-shadow:0 18px 55px #183b3717}h1{font-size:25px;line-height:1.2}p{color:#617772}</style><main class=\"card\"><h1>This authorization page is no longer current</h1><p>It may have already been submitted, or the request expired. Return to Claude and start <strong>Connect</strong> again. You do not need to remove the connector.</p></main></html>";
    res.writeHead(410, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "DENY"
    });
    res.end(html);
  }

  function rememberDecision(requestId, location) {
    const now = Date.now();
    for (const [key, value] of completedDecisions) {
      if (value.expiresAt <= now) completedDecisions.delete(key);
    }
    while (completedDecisions.size >= 1000) {
      const oldest = completedDecisions.keys().next().value;
      if (!oldest) break;
      completedDecisions.delete(oldest);
    }
    completedDecisions.set(requestId, { location, expiresAt: now + 2 * 60 * 1000 });
  }

  function noStore(res) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");
  }

  function allowRegistration(ip) {
    const now = Date.now();
    if (registrationAttempts.size > 10000) {
      for (const [key, entry] of registrationAttempts) {
        if (now - entry.startedAt >= 60 * 60 * 1000) registrationAttempts.delete(key);
      }
    }
    const previous = registrationAttempts.get(ip);
    const current = !previous || now - previous.startedAt >= 60 * 60 * 1000
      ? { startedAt: now, count: 0 }
      : previous;
    current.count += 1;
    registrationAttempts.set(ip, current);
    for (const [staleId, stale] of clients) if (stale.last_used === null && Date.now() - (stale.created_at || 0) > 86400000) clients.delete(staleId);
    return current.count <= 10 && clients.size < 500;
  }

  function issuePair(clientId, scopes) {
    const claims = { client_id: clientId, sub: clientId, scope: scopes.join(" ") };
    return {
      access_token: issue("access", claims, 3600),
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: issue("refresh", claims, 30 * 24 * 60 * 60),
      scope: scopes.join(" ")
    };
  }

  function listClients() {
    return Array.from(clients.values()).map(client => ({
      clientId: client.client_id,
      name: client.client_name,
      redirectUris: client.redirect_uris,
      createdAt: client.created_at
    })).sort((left, right) => right.createdAt - left.createdAt);
  }

  function revokeClient(clientId) {
    if (!clients.has(clientId)) return false;
    const previous = clients.get(clientId);
    clients.delete(clientId);
    try { saveClients(); }
    catch { clients.set(clientId, previous); return false; }
    for (const [key, entry] of pending) if (entry.clientId === clientId) pending.delete(key);
    for (const [key, entry] of codes) if (entry.clientId === clientId) codes.delete(key);
    return true;
  }

  async function handle(req, res, pathname, parsedUrl, helpers) {
    const { sendJson, readBody, requestOrigin, getAccessClaims, clientIp, isIpLocked, registerAuthFailure, registerAuthSuccess } = helpers;
    const origin = requestOrigin(req);
    const baseUrl = origin || "";

    if (pathname === "/.well-known/oauth-protected-resource" || pathname.startsWith("/.well-known/oauth-protected-resource/")) {
      if (!baseUrl) { sendOAuthError(sendJson, res, 400, "invalid_request", "A valid request host is required."); return true; }
      sendJson(res, 200, {
        resource: baseUrl + "/mcp",
        authorization_servers: [baseUrl],
        scopes_supported: ["read", "write", "admin"],
        bearer_methods_supported: ["header"]
      });
      return true;
    }

    if (pathname === "/.well-known/oauth-authorization-server" || pathname === "/.well-known/openid-configuration") {
      if (!baseUrl) { sendOAuthError(sendJson, res, 400, "invalid_request", "A valid request host is required."); return true; }
      sendJson(res, 200, {
        issuer: baseUrl,
        authorization_endpoint: baseUrl + "/authorize",
        token_endpoint: baseUrl + "/token",
        registration_endpoint: baseUrl + "/register",
        userinfo_endpoint: baseUrl + "/userinfo",
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_post"],
        scopes_supported: ["read", "write", "admin"]
      });
      return true;
    }

    if (pathname === "/register" && req.method === "POST") {
      if (isIpLocked(clientIp)) {
        sendOAuthError(sendJson, res, 429, "temporarily_unavailable", "Too many failed attempts. Try again later.");
        return true;
      }
      if (!allowRegistration(clientIp)) {
        sendOAuthError(sendJson, res, 429, "temporarily_unavailable", "Registration limit reached. Try again later or remove unused clients.");
        return true;
      }
      let body;
      try {
        const raw = await readBody(req, 16384);
        if (!String(req.headers["content-type"] || "").toLowerCase().startsWith("application/json")) {
          sendOAuthError(sendJson, res, 415, "unsupported_media_type", "Send a JSON dynamic client registration request.");
          return true;
        }
        body = JSON.parse(raw || "{}");
      } catch (error) {
        sendOAuthError(sendJson, res, error.statusCode || 400, "invalid_client_metadata", "The registration request is invalid.");
        return true;
      }
      const redirectUris = Array.isArray(body.redirect_uris) ? Array.from(new Set(body.redirect_uris)) : [];
      if (!redirectUris.length || redirectUris.length > 12 || redirectUris.some(uri => !validRedirectUri(uri))) {
        sendOAuthError(sendJson, res, 400, "invalid_redirect_uri", "Provide one or more HTTPS redirect URIs, or loopback HTTP URIs for a local client.");
        return true;
      }
      const clientId = "mcpilot-" + crypto.randomBytes(18).toString("hex");
      const clientSecret = crypto.randomBytes(32).toString("base64url");
      const clientName = String(body.client_name || body.client_uri || "MCP client").slice(0, 100);
      const client = {
        client_id: clientId,
        secret_hash: crypto.createHash("sha256").update(clientSecret).digest("hex"),
        client_name: clientName,
        redirect_uris: redirectUris,
        created_at: Date.now(),
        last_used: null
      };
      clients.set(clientId, client);
      try { saveClients(); }
      catch {
        clients.delete(clientId);
        sendOAuthError(sendJson, res, 500, "server_error", "The client registration could not be saved.");
        return true;
      }
      noStore(res);
      sendJson(res, 201, {
        client_id: clientId,
        client_secret: clientSecret,
        client_name: clientName,
        redirect_uris: redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "client_secret_post",
        client_id_issued_at: Math.floor(client.created_at / 1000),
        client_secret_expires_at: 0
      });
      return true;
    }

    if (pathname === "/authorize" && req.method === "GET") {
      if (isIpLocked(clientIp)) {
        sendOAuthError(sendJson, res, 429, "access_denied", "Too many failed attempts. Try again later.");
        return true;
      }
      const clientId = parsedUrl.searchParams.get("client_id") || "";
      const client = clients.get(clientId);
      const redirectUri = parsedUrl.searchParams.get("redirect_uri") || "";
      const state = parsedUrl.searchParams.get("state") || "";
      const challenge = parsedUrl.searchParams.get("code_challenge") || "";
      const method = parsedUrl.searchParams.get("code_challenge_method") || "";
      const responseType = parsedUrl.searchParams.get("response_type") || "";
      const scopes = normalizeScopes(parsedUrl.searchParams.get("scope"));
      if (!client || !client.redirect_uris.includes(redirectUri) || !validRedirectUri(redirectUri) ||
          responseType !== "code" || !state || state.length > 4096 ||
          method !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge) || !scopes) {
        sendOAuthError(sendJson, res, 400, "invalid_request", "The authorization request is incomplete or does not match a registered client.");
        return true;
      }
      if (pending.size >= 1000) {
        sendOAuthError(sendJson, res, 429, "temporarily_unavailable", "Too many authorization requests are waiting for consent.");
        return true;
      }
      const requestId = crypto.randomBytes(32).toString("base64url");
      pending.set(requestId, { clientId, redirectUri, state, challenge, scopes, expiresAt: Date.now() + 5 * 60 * 1000 });
      try {
        let html = fs.readFileSync(authorizePage, "utf8");
        html = html.replace("__REQUEST_ID__", escapeHtml(requestId))
          .replace("__CLIENT_NAME__", escapeHtml(client.client_name))
          .replace("__CLIENT_ID__", escapeHtml(client.client_id))
          .replace("__REDIRECT_HOST__", escapeHtml(new URL(redirectUri).host))
          .replace("__SCOPES__", escapeHtml(scopes.join(" · ").toUpperCase()));
        const callbackOrigin = new URL(redirectUri).origin;
        noStore(res);
        res.setHeader("Content-Security-Policy", `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' ${callbackOrigin}`);
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("X-Frame-Options", "DENY");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
      } catch {
        pending.delete(requestId);
        sendOAuthError(sendJson, res, 500, "server_error", "The authorization screen could not be loaded.");
      }
      return true;
    }

    if (pathname === "/authorize/decision" && req.method === "POST") {
      const reqOrigin = String(req.headers.origin || "").trim();
      const opaqueOrigin = reqOrigin === "null";
      let originAllowed = !reqOrigin || reqOrigin === origin;
      if (!originAllowed && reqOrigin && !opaqueOrigin) {
        try {
          const reqHost = new URL(reqOrigin).hostname.toLowerCase();
          const expHost = origin ? new URL(origin).hostname.toLowerCase() : "";
          const headerHost = String(req.headers.host || "").split(":")[0].toLowerCase();
          if (reqHost === expHost || reqHost === headerHost) originAllowed = true;
          if (helpers.allowedOrigins && helpers.allowedOrigins.has(reqOrigin)) originAllowed = true;
          if (reqHost === "claude.ai" || reqHost.endsWith(".claude.ai") || reqHost === "anthropic.com" || reqHost.endsWith(".anthropic.com")) originAllowed = true;
        } catch {}
      }
      const logOriginRejection = () => {
        if (typeof helpers.logMessage === "function") {
          let requestOriginLabel = reqOrigin || "<missing>";
          try { requestOriginLabel = new URL(reqOrigin).origin; } catch { requestOriginLabel = requestOriginLabel.slice(0, 160); }
          helpers.logMessage("OAUTH_ORIGIN_REJECT", "Rejected OAuth consent POST origin", {
            requestOrigin: requestOriginLabel,
            expectedOrigin: origin || "<unavailable>",
            requestHost: String(req.headers.host || "").slice(0, 160)
          });
        }
      };
      if (!originAllowed && !opaqueOrigin) {
        logOriginRejection();
        sendOAuthError(sendJson, res, 403, "invalid_request", "The request origin is not allowed.");
        return true;
      }
      if (opaqueOrigin) {
        let hostMatches = false;
        try {
          const requestHost = new URL("http://" + String(req.headers.host || "")).host.toLowerCase();
          const expectedHost = new URL(origin).host.toLowerCase();
          hostMatches = requestHost === expectedHost;
        } catch {}
        if (!hostMatches) {
          logOriginRejection();
          sendOAuthError(sendJson, res, 403, "invalid_request", "The request origin is not allowed.");
          return true;
        }
      }
      if (isIpLocked(clientIp)) {
        sendOAuthError(sendJson, res, 429, "access_denied", "Too many failed attempts. Try again later.");
        return true;
      }
      let form;
      try { form = parseForm(await readBody(req, 8192)); }
      catch (error) {
        sendOAuthError(sendJson, res, error.statusCode || 400, "invalid_request", "The authorization form is invalid.");
        return true;
      }
      const requestId = String(form.request_id || "");
      const request = pending.get(requestId);
      if (!request || request.expiresAt <= Date.now()) {
        pending.delete(requestId);
        const completed = completedDecisions.get(requestId);
        if (completed && completed.expiresAt > Date.now()) {
          res.writeHead(303, { Location: completed.location, "Cache-Control": "no-store" });
          res.end();
          return true;
        }
        sendExpiredConsent(res);
        return true;
      }
      if (opaqueOrigin) {
        if (typeof helpers.logMessage === "function") {
          helpers.logMessage("OAUTH_OPAQUE_ORIGIN_ACCEPT", "Accepted opaque-origin consent POST after validating pending request", {
            requestHost: String(req.headers.host || "").slice(0, 160)
          });
        }
      }
      if (form.consent !== "yes") {
        pending.delete(requestId);
        const target = new URL(request.redirectUri);
        target.searchParams.set("error", "access_denied");
        target.searchParams.set("state", request.state);
        const location = target.toString();
        rememberDecision(requestId, location);
        res.writeHead(303, { Location: location, "Cache-Control": "no-store" });
        res.end();
        return true;
      }
      const suppliedToken = typeof form.oauth_access_key === "string" && form.oauth_access_key ? form.oauth_access_key : form.token;
      if (typeof suppliedToken !== "string" || !safeEqual(suppliedToken.trim(), authToken)) {
        registerAuthFailure(clientIp);
        sendOAuthError(sendJson, res, 401, "access_denied", "The key was not accepted. Return to the client and retry authorization.");
        return true;
      }
      registerAuthSuccess(clientIp);
      pending.delete(requestId);
      const code = crypto.randomBytes(32).toString("base64url");
      codes.set(code, {
        clientId: request.clientId,
        redirectUri: request.redirectUri,
        challenge: request.challenge,
        scopes: request.scopes,
        expiresAt: Date.now() + 5 * 60 * 1000
      });
      const target = new URL(request.redirectUri);
      target.searchParams.set("code", code);
      target.searchParams.set("state", request.state);
      const location = target.toString();
      rememberDecision(requestId, location);
      res.writeHead(303, { Location: location, "Cache-Control": "no-store" });
      res.end();
      return true;
    }

    if (pathname === "/token" && req.method === "POST") {
      if (isIpLocked(clientIp)) {
        sendOAuthError(sendJson, res, 429, "access_denied", "Too many failed attempts. Try again later.");
        return true;
      }
      if (codes.size > 1000) {
        const now = Date.now();
        for (const [key, entry] of codes) if (entry.expiresAt <= now) codes.delete(key);
        if (codes.size > 1000) {
          sendOAuthError(sendJson, res, 429, "temporarily_unavailable", "Too many authorization codes are pending.");
          return true;
        }
      }
      let form;
      try { form = parseForm(await readBody(req, 16384)); }
      catch (error) {
        sendOAuthError(sendJson, res, error.statusCode || 400, "invalid_request", "The token request is invalid.");
        return true;
      }
      const client = clients.get(String(form.client_id || ""));
      const suppliedHash = typeof form.client_secret === "string" ? crypto.createHash("sha256").update(form.client_secret).digest("hex") : "";
      if (!client || !safeEqual(suppliedHash, client.secret_hash)) {
        registerAuthFailure(clientIp);
        sendOAuthError(sendJson, res, 401, "invalid_client", "Client authentication failed.");
        return true;
      }
      registerAuthSuccess(clientIp);
      let result;
      if (form.grant_type === "authorization_code") {
        const record = codes.get(String(form.code || ""));
        codes.delete(String(form.code || ""));
        const verifier = String(form.code_verifier || "");
        const calculated = crypto.createHash("sha256").update(verifier).digest("base64url");
        if (!record || record.expiresAt <= Date.now() || record.clientId !== client.client_id ||
            record.redirectUri !== form.redirect_uri || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
            !safeEqual(calculated, record.challenge)) {
          registerAuthFailure(clientIp);
          sendOAuthError(sendJson, res, 400, "invalid_grant", "The code, redirect URI, or PKCE verifier is invalid or expired.");
          return true;
        }
        client.last_used = Date.now();
        try { saveClients(); } catch {}
        result = issuePair(client.client_id, record.scopes);
      } else if (form.grant_type === "refresh_token") {
        const refresh = read(String(form.refresh_token || ""), "refresh");
        if (!refresh || refresh.client_id !== client.client_id) {
          registerAuthFailure(clientIp);
          sendOAuthError(sendJson, res, 400, "invalid_grant", "The refresh token is invalid or expired.");
          return true;
        }
        result = issuePair(client.client_id, String(refresh.scope || "").split(/\s+/).filter(scope => allowedScopes.has(scope)));
      } else {
        sendOAuthError(sendJson, res, 400, "unsupported_grant_type", "Use authorization_code or refresh_token.");
        return true;
      }
      noStore(res);
      sendJson(res, 200, result);
      return true;
    }

    if (pathname === "/userinfo" && (req.method === "GET" || req.method === "POST")) {
      const claims = getAccessClaims(req);
      if (!claims) {
        sendOAuthError(sendJson, res, 401, "invalid_token", "A valid access token is required.");
        return true;
      }
      sendJson(res, 200, { sub: claims.client_id, scope: claims.scope });
      return true;
    }

    return false;
  }

  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of pending) if (entry.expiresAt <= now) pending.delete(key);
    for (const [key, entry] of codes) if (entry.expiresAt <= now) codes.delete(key);
    for (const [key, entry] of completedDecisions) if (entry.expiresAt <= now) completedDecisions.delete(key);
    for (const [key, entry] of registrationAttempts) if (now - entry.startedAt >= 60 * 60 * 1000) registrationAttempts.delete(key);
  }, 60 * 1000);
  cleanupTimer.unref();

  loadClients();
  return { handle, read, listClients, revokeClient };
}

module.exports = { createOAuth };
