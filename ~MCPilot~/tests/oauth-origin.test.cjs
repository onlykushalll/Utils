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
