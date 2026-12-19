"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createOAuth } = require("../mcpilot-oauth.cjs");

const AUTH_TOKEN = "oauth-origin-test-secret";

async function readBody(req, limit) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > limit) throw Object.assign(new Error("too large"), { statusCode: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function createHarness(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mcpilot-oauth-origin-"));
  let publicOrigin = "";
  const oauth = createOAuth(AUTH_TOKEN, {
    clientsFile: path.join(directory, "clients.json"),
    authorizePage: path.join(__dirname, "..", "dashboard", "authorize.html")
  });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, publicOrigin || "http://127.0.0.1");
    const handled = await oauth.handle(req, res, url.pathname, url, {
      sendJson(response, status, value) {
        response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        response.end(JSON.stringify(value));
      },
      readBody,
      requestOrigin: () => publicOrigin,
      allowedOrigins: new Set(),
      getAccessClaims: req => {
        const authorization = String(req.headers.authorization || "");
        return authorization.startsWith("Bearer ") ? oauth.read(authorization.slice(7), "access") : null;
      },
      clientIp: "127.0.0.1",
      isIpLocked: () => false,
      registerAuthFailure() {},
      registerAuthSuccess() {}
    });
    if (!handled && !res.writableEnded) res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  publicOrigin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    oauth.handle.close?.();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { base: publicOrigin };
}

async function beginAuthorization(base) {
  const registration = await fetch(base + "/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Claude",
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback"]
    })
  });
  assert.equal(registration.status, 201);
  const client = await registration.json();
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const state = "test-state-" + crypto.randomBytes(8).toString("hex");
  const authorizeUrl = new URL(base + "/authorize");
  authorizeUrl.search = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: client.redirect_uris[0],
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    response_type: "code",
    scope: "read"
  });
  const page = await fetch(authorizeUrl);
  assert.equal(page.status, 200);
  const html = await page.text();
  const requestId = html.match(/name="request_id" value="([A-Za-z0-9_-]+)"/)[1];
  return {
    requestId,
    client,
    verifier,
    state,
    contentSecurityPolicy: page.headers.get("content-security-policy")
  };
}

test("allows the registered OAuth callback through the consent form redirect CSP", async t => {
  const { base } = await createHarness(t);
  const { contentSecurityPolicy } = await beginAuthorization(base);

  assert.match(contentSecurityPolicy, /form-action 'self' https:\/\/claude\.ai(?:\s|;|$)/);
  assert.doesNotMatch(contentSecurityPolicy, /evil\.example/);
});

test("accepts an opaque Origin only with a valid pending OAuth request", async t => {
  const { base } = await createHarness(t);
  const { requestId } = await beginAuthorization(base);
  const body = new URLSearchParams({ request_id: requestId, token: AUTH_TOKEN, consent: "yes" });

  const response = await fetch(base + "/authorize/decision", {
    method: "POST",
    headers: { Origin: "null", "Content-Type": "application/x-www-form-urlencoded" },
    body,
    redirect: "manual"
  });

  assert.equal(response.status, 303, await response.text());
  assert.match(response.headers.get("location"), /[?&]code=/);
});

test("shows a clear restart message for opaque-Origin consent without a valid pending request", async t => {
  const { base } = await createHarness(t);
  const body = new URLSearchParams({ request_id: "forged", token: AUTH_TOKEN, consent: "yes" });

  const response = await fetch(base + "/authorize/decision", {
    method: "POST",
    headers: { Origin: "null", "Content-Type": "application/x-www-form-urlencoded" },
    body
  });

  assert.equal(response.status, 410);
  assert.match(await response.text(), /Return to Claude and start .*Connect/);
});

test("still rejects a foreign non-opaque Origin", async t => {
  const { base } = await createHarness(t);
  const { requestId } = await beginAuthorization(base);
  const body = new URLSearchParams({ request_id: requestId, token: AUTH_TOKEN, consent: "yes" });

  const response = await fetch(base + "/authorize/decision", {
    method: "POST",
    headers: { Origin: "https://attacker.example", "Content-Type": "application/x-www-form-urlencoded" },
    body
  });

  assert.equal(response.status, 403);
});

test("replays the same redirect for a duplicate consent POST without minting a second code", async t => {
  const { base } = await createHarness(t);
  const { requestId, client, verifier, state } = await beginAuthorization(base);
  const body = new URLSearchParams({ request_id: requestId, token: AUTH_TOKEN, consent: "yes" });
  const options = {
    method: "POST",
    headers: { Origin: "null", "Content-Type": "application/x-www-form-urlencoded" },
    body,
    redirect: "manual"
  };

  const first = await fetch(base + "/authorize/decision", options);
  const firstLocation = first.headers.get("location");
  assert.equal(first.status, 303);
  const second = await fetch(base + "/authorize/decision", options);
  assert.equal(second.status, 303);
  assert.equal(second.headers.get("location"), firstLocation);

  const callback = new URL(firstLocation);
  assert.equal(callback.searchParams.get("state"), state);
  const code = callback.searchParams.get("code");
  const tokenResponse = await fetch(base + "/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client.client_id,
      client_secret: client.client_secret,
      redirect_uri: client.redirect_uris[0],
      code,
      code_verifier: verifier
    })
  });
  const tokenText = await tokenResponse.text();
  assert.equal(tokenResponse.status, 200, tokenText);
  const tokenData = JSON.parse(tokenText);
  assert.ok(tokenData.access_token);
  assert.ok(tokenData.refresh_token);
  assert.equal(tokenData.scope, "read");

  const userinfo = await fetch(base + "/userinfo", {
    headers: { Authorization: "Bearer " + tokenData.access_token }
  });
  assert.equal(userinfo.status, 200);
  assert.equal((await userinfo.json()).sub, client.client_id);
});

test("supports AJAX JSON consent flow (preserving pending request on bad key), HTTP Basic auth, public PKCE, loopback ports, and OIDC wrapper scopes", async t => {
  const { base } = await createHarness(t);

  // 1. Confidential client using client_secret_basic + loopback ephemeral port + wrapper scopes
  const basicReg = await (await fetch(base + "/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Google",
      token_endpoint_auth_method: "client_secret_basic",
      redirect_uris: ["http://127.0.0.1/callback"]
    })
  })).json();
  assert.equal(basicReg.token_endpoint_auth_method, "client_secret_basic");

  const ver1 = crypto.randomBytes(32).toString("base64url");
  const ch1 = crypto.createHash("sha256").update(ver1).digest("base64url");
  const ephemeralRedirect = "http://127.0.0.1:54321/callback";
  const authRes = await fetch(base + "/authorize?" + new URLSearchParams({
    client_id: basicReg.client_id,
    redirect_uri: ephemeralRedirect,
    state: "st-basic",
    code_challenge: ch1,
    code_challenge_method: "S256",
    response_type: "code",
    scope: "read openid offline_access"
  }));
  assert.equal(authRes.status, 200);
  assert.equal(authRes.headers.get("referrer-policy"), "same-origin");
  const authHtml = await authRes.text();
  const requestId = authHtml.match(/name="request_id" value="([A-Za-z0-9_-]+)"/)[1];

  // Wrong key returns inline JSON 401 without deleting pending request
  const badKeyRes = await fetch(base + "/authorize/decision", {
    method: "POST",
    headers: { Origin: base, "Content-Type": "application/x-www-form-urlencoded", "X-MCPilot-OAuth": "json" },
    body: new URLSearchParams({ request_id: requestId, oauth_access_key: "wrong-key", consent: "yes" })
  });
  assert.equal(badKeyRes.status, 401);
  const badKeyJson = await badKeyRes.json();
  assert.equal(badKeyJson.ok, false);

  // Retry with the valid key on the same request_id returns JSON redirect_to (for top-level JS navigation)
  const goodKeyRes = await fetch(base + "/authorize/decision", {
    method: "POST",
    headers: { Origin: base, "Content-Type": "application/x-www-form-urlencoded", "X-MCPilot-OAuth": "json" },
    body: new URLSearchParams({ request_id: requestId, oauth_access_key: AUTH_TOKEN, consent: "yes" })
  });
  assert.equal(goodKeyRes.status, 200);
  const goodKeyJson = await goodKeyRes.json();
  assert.equal(goodKeyJson.ok, true);
  const code1 = new URL(goodKeyJson.redirect_to).searchParams.get("code");

  // Exchange using Authorization: Basic (client_secret_basic)
  const basicCreds = Buffer.from(encodeURIComponent(basicReg.client_id) + ":" + encodeURIComponent(basicReg.client_secret)).toString("base64");
  const tok1 = await (await fetch(base + "/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: "Basic " + basicCreds },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      redirect_uri: ephemeralRedirect,
      code: code1,
      code_verifier: ver1
    })
  })).json();
  assert.ok(tok1.access_token);
  assert.equal(tok1.scope, "read");

  // 2. Public PKCE client (token_endpoint_auth_method: "none")
  const pubReg = await (await fetch(base + "/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "NativeCLI",
      token_endpoint_auth_method: "none",
      redirect_uris: ["http://localhost:41234/cb"]
    })
  })).json();
  assert.equal(pubReg.client_secret, undefined);
  assert.equal(pubReg.token_endpoint_auth_method, "none");

  const ver2 = crypto.randomBytes(32).toString("base64url");
  const ch2 = crypto.createHash("sha256").update(ver2).digest("base64url");
  const authHtml2 = await (await fetch(base + "/authorize?" + new URLSearchParams({
    client_id: pubReg.client_id,
    redirect_uri: "http://localhost:41234/cb",
    state: "st-pub",
    code_challenge: ch2,
    code_challenge_method: "S256",
    response_type: "code"
  }))).text();
  const reqId2 = authHtml2.match(/name="request_id" value="([A-Za-z0-9_-]+)"/)[1];
  const dec2 = await (await fetch(base + "/authorize/decision", {
    method: "POST",
    headers: { Origin: base, "Content-Type": "application/x-www-form-urlencoded", "X-MCPilot-OAuth": "json" },
    body: new URLSearchParams({ request_id: reqId2, oauth_access_key: AUTH_TOKEN, consent: "yes" })
  })).json();
  const code2 = new URL(dec2.redirect_to).searchParams.get("code");

  const tok2Res = await fetch(base + "/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: pubReg.client_id,
      redirect_uri: "http://localhost:41234/cb",
      code: code2,
      code_verifier: ver2
    })
  });
  assert.equal(tok2Res.status, 200);
  const tok2 = await tok2Res.json();
  assert.ok(tok2.access_token);
});
