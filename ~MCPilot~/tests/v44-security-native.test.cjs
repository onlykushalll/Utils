"use strict";
// MCPilot 4.4 Red-Team Security, Password Gate, Rate-Limit, Self-Protection & Rust Native Suite.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "mcpilot-v44-sec-"));
const SANDBOX = path.join(TMP, "sandbox");
fs.mkdirSync(SANDBOX, { recursive: true });
const KEY = "v44-sec-key-" + "s".repeat(40);
const ADMIN_PASS = "mcpilot-test-" + crypto.randomBytes(6).toString("hex");
const HASH_FILE = path.join(TMP, ".mcpilot-admin-hash");
const salt = crypto.randomBytes(16).toString("hex");
const hash = crypto.scryptSync(ADMIN_PASS, Buffer.from(salt, "hex"), 64).toString("hex");
fs.writeFileSync(HASH_FILE, JSON.stringify({ algorithm: "scrypt", salt, hash }), "utf8");

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on("error", reject);
  });
}

let PORT = 0, BASE = "";
const AUTH = { Authorization: "Bearer " + KEY };
const sleep = ms => new Promise(r => setTimeout(r, ms));
let server;

async function call(tool, args = {}, extraHeaders = {}) {
  const r = await fetch(BASE + "/api/call", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...AUTH, ...extraHeaders },
    body: JSON.stringify({ tool, args })
  });
  const j = await r.json();
  return { status: r.status, headers: r.headers, ok: j.ok !== false && !j.isError, isError: j.ok === false || !!j.isError, text: String(j.content ?? j.error ?? "") };
}

before(async () => {
  PORT = await getFreePort();
  BASE = "http://127.0.0.1:" + PORT;
  server = spawn(process.execPath, [path.join(ROOT, "mcpilot.cjs"), "--http", "--port", String(PORT)], {
    cwd: ROOT, stdio: "ignore", windowsHide: true,
    env: {
      ...process.env,
      MCPILOT_TOKEN: KEY,
      MCPILOT_LOG_DIR: path.join(TMP, "logs"),
      MCPILOT_HOME: path.join(TMP, "home"),
      MCPILOT_POLICY_FILE: path.join(TMP, "policy.json"),
      MCPILOT_ADMIN_HASH_FILE: HASH_FILE
    }
  });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(BASE + "/health")).ok) return; } catch {} await sleep(200); }
  throw new Error("Server failed to start in v44 test");
});

after(async () => {
  try { server?.kill(); } catch {}
  await sleep(250);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
});

test("Rust native fast-path & zero rate limits across 60 concurrent/batched authenticated calls", async () => {
  const sys = await call("system_info");
  assert.equal(sys.ok, true);
  assert.equal(JSON.parse(sys.text).engine, "rust-native");

  const disp = await call("display_info");
  assert.equal(disp.ok, true);
  assert.match(disp.text, /DISPLAY|Primary=/i);

  const procs = await call("list_processes", { name: "node" });
  assert.equal(procs.ok, true);
  assert.match(procs.text, /node/i);

  const burst = await Promise.all(Array.from({ length: 30 }, () => call("ping")));
  assert.equal(burst.every(r => r.status === 200 && r.ok), true, "Zero throttling allowed on valid authenticated bursts");

  const batchPayload = Array.from({ length: 30 }, (_, i) => ({
    jsonrpc: "2.0", id: i + 1, method: "tools/call", params: { name: "uuid_generate", arguments: {} }
  }));
  const batchRes = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...AUTH },
    body: JSON.stringify(batchPayload)
  });
  assert.equal(batchRes.status, 200);
  const arr = await batchRes.json();
  assert.equal(arr.length, 30);

  // Uncapped read when unlimited: true
  const bigFile = path.join(SANDBOX, "uncapped.txt");
  const bigText = "B".repeat(120000);
  fs.writeFileSync(bigFile, bigText);
  const uncapped = await call("read_files", { paths: [bigFile], unlimited: true });
  assert.equal(uncapped.ok, true);
  assert.ok(uncapped.text.length >= 120000, "unlimited:true returned " + uncapped.text.length);
});

test("Multi-AI concurrency: per-session admin isolation, same-file edit locks, & PowerShell CWD isolation", async () => {
  const aiAlpha = { "Mcp-Session-Id": "ai-alpha-session" };
  const aiBeta = { "Mcp-Session-Id": "ai-beta-session" };

  // 1. Unlocking admin in Alpha must NOT leak elevation to Beta, and Beta disabling must NOT disarm Alpha
  const alphaOn = await call("toggle_admin_mode", { enable: true, password: ADMIN_PASS }, aiAlpha);
  assert.equal(alphaOn.ok, true, alphaOn.text);
  const alphaStatus = JSON.parse((await call("check_admin_status", {}, aiAlpha)).text);
  const betaStatus = JSON.parse((await call("check_admin_status", {}, aiBeta)).text);
  assert.equal(alphaStatus.sessionIsolated, true);
  assert.equal(alphaStatus.adminModeEnabled, true);
  assert.equal(betaStatus.adminModeEnabled, false, "Other AI session must NOT inherit Admin Mode");

  const betaOff = await call("toggle_admin_mode", { enable: false }, aiBeta);
  assert.equal(betaOff.ok, true);
  const alphaStillOn = JSON.parse((await call("check_admin_status", {}, aiAlpha)).text);
  assert.equal(alphaStillOn.adminModeEnabled, true, "Disabling Admin in Beta must NOT disarm Alpha");
  await call("toggle_admin_mode", { enable: false }, aiAlpha);

  // 2. Concurrent edits to the same file must serialize cleanly without losing updates
  const sharedFile = path.join(SANDBOX, "shared-concurrent.txt");
  fs.writeFileSync(sharedFile, Array.from({ length: 8 }, (_, i) => `SLOT_${i}=pending`).join("\n") + "\n", "utf8");
  const edits = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      call("edit_block", { file_path: sharedFile, old_string: `SLOT_${i}=pending`, new_string: `SLOT_${i}=done` }, i % 2 === 0 ? aiAlpha : aiBeta)
    )
  );
  assert.equal(edits.every(r => r.ok), true, "All concurrent same-file edits must succeed");
  const finalBody = fs.readFileSync(sharedFile, "utf8");
  for (let i = 0; i < 8; i++) {
    assert.match(finalBody, new RegExp(`SLOT_${i}=done`), `Lost concurrent edit for SLOT_${i}`);
  }

  // 3. Concurrent PowerShell pool calls must run cleanly without state bleed
  const psBurst = await Promise.all([
    call("service_list", { name: "Spooler" }, aiAlpha),
    call("env_get", { name: "OS" }, aiBeta),
    call("disk_usage", { drive: "C" }, aiAlpha),
    call("registry_get", { path: "HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion" }, aiBeta)
  ]);
  assert.equal(psBurst.every(r => r.ok), true, "Multi-worker PowerShell pool burst failed");
});

test("Admin password gate (scrypt hash): enforces password on enable without burning attempts on prompt, scrubs secrets, locks globally", async () => {
  // Omitting password 6 times must prompt cleanly without consuming brute-force lockout quota
  for (let i = 0; i < 6; i++) {
    const noPass = await call("toggle_admin_mode", { enable: true });
    assert.equal(noPass.isError, true);
    assert.match(noPass.text, /ADMIN_PASSWORD_REQUIRED/);
  }

  const good = await call("toggle_admin_mode", { enable: true, password: ADMIN_PASS });
  assert.equal(good.ok, true, good.text);
  assert.match(good.text, /ADMIN MODE ENABLED/);

  const logs = await call("get_mcpilot_logs", { lines: 100 });
  assert.equal(logs.ok, true);
  assert.doesNotMatch(logs.text, new RegExp(ADMIN_PASS));
  const auditDay = new Date().toISOString().slice(0, 10);
  const auditTxt = fs.readFileSync(path.join(TMP, "logs", "audit-" + auditDay + ".jsonl"), "utf8");
  assert.doesNotMatch(auditTxt, new RegExp(ADMIN_PASS));

  const disable = await call("toggle_admin_mode", { enable: false });
  assert.equal(disable.ok, true);

  // Trigger 5 wrong password attempts across 5 different spoofed IPs -> global lockout must block even right password!
  for (let i = 1; i <= 5; i++) {
    const r = await call("toggle_admin_mode", { enable: true, password: "00000" + i }, { "X-Forwarded-For": `198.51.100.${10 + i}` });
    assert.equal(r.isError, true);
  }
  const blockedRight = await call("toggle_admin_mode", { enable: true, password: ADMIN_PASS }, { "X-Forwarded-For": "198.51.100.99" });
  assert.equal(blockedRight.isError, true);
  assert.match(blockedRight.text, /Too many invalid admin password attempts/i);
});

test("Red-team pentest: self-protection, SSRF, DNS-rebinding, auto-login spoof, scope check, & lockouts", async () => {
  // 1. Protect MCPilot core & secrets against overwrite / upload
  for (const target of [
    path.join(ROOT, ".mcpilot-token"),
    path.join(ROOT, ".mcpilot-admin-hash"),
    path.join(ROOT, ".mcpilot-oauth-clients.json"),
    path.join(ROOT, ".mcpilot-policy.json"),
    path.join(ROOT, "mcpilot.cjs")
  ]) {
    const w = await call("write_file", { path: target, content: "pwned" });
    assert.equal(w.isError, true, "write_file must block " + target);
    const wb = await call("write_file_binary_chunk", { path: target, mode: "write", offset: 0, base64_data: Buffer.from("pwned").toString("base64") });
    assert.equal(wb.isError, true, "binary_chunk must block " + target);
    const up = await fetch(BASE + "/api/upload?path=" + encodeURIComponent(target), {
      method: "POST",
      headers: { ...AUTH, "X-Confirm-Overwrite": "true" },
      body: "pwned"
    });
    assert.equal(up.status, 403, "/api/upload must block " + target);
  }

  // 1b. Secret read/download/hash/copy protection blocks reading credentials & tokens via MCP tools
  for (const secretTarget of [
    path.join(ROOT, ".mcpilot-token"),
    path.join(ROOT, ".mcpilot-admin-hash"),
    path.join(ROOT, ".mcpilot-oauth-clients.json"),
    path.join(ROOT, ".mcpilot-policy.json")
  ]) {
    const rf = await call("read_files", { paths: [secretTarget] });
    assert.match(rf.text, /Refused:/i, "read_files must block " + secretTarget);
    const rfl = await call("read_file_lines", { path: secretTarget, start_line: 1, end_line: 5 });
    assert.equal(rfl.isError, true, "read_file_lines must block " + secretTarget);
    const rb = await call("read_file_binary_chunk", { path: secretTarget, offset: 0, chunk_size: 32 });
    assert.equal(rb.isError, true, "read_file_binary_chunk must block " + secretTarget);
    const gh = await call("get_file_hash", { path: secretTarget });
    assert.equal(gh.isError, true, "get_file_hash must block " + secretTarget);
    const cp = await call("copy_file", { source: secretTarget, destination: path.join(SANDBOX, "leaked.txt") });
    assert.equal(cp.isError, true, "copy_file must block " + secretTarget);
    const zp = await call("zip_create", { source: secretTarget, destination: path.join(SANDBOX, "leaked.zip") });
    assert.equal(zp.isError, true, "zip_create must block " + secretTarget);
    const dl = await fetch(BASE + "/api/download?path=" + encodeURIComponent(secretTarget), { headers: AUTH });
    assert.equal(dl.status, 403, "/api/download must block " + secretTarget);
  }

  // 2. http_request SSRF guards (including IPv4-mapped IPv6 and 0.0.0.0 aliases)
  for (const ssrfUrl of [
    "http://169.254.169.254/latest/meta-data/",
    "http://[::ffff:169.254.169.254]/latest/meta-data/",
    "http://127.0.0.1:27878/stop",
    "http://[::ffff:127.0.0.1]:27878/status",
    "http://0.0.0.0:27878/admin/ps",
    `${BASE}/api/session`
  ]) {
    const res = await call("http_request", { url: ssrfUrl, method: "POST", body: "{}" });
    assert.equal(res.isError, true, "http_request must block " + ssrfUrl);
  }

  // 3. DNS-rebinding / disallowed Host header rejected with 421
  await new Promise((resolve, reject) => {
    const sock = net.connect(PORT, "127.0.0.1", () => {
      sock.write("GET /health HTTP/1.1\r\nHost: evil-rebind.example:7878\r\nConnection: close\r\n\r\n");
    });
    let raw = "";
    sock.on("data", d => { raw += d.toString(); });
    sock.on("end", () => {
      assert.match(raw, /^HTTP\/1\.1 421\b/);
      resolve();
    });
    sock.on("error", reject);
  });

  // 4. Local auto-signin rejects proxy headers or cross-site Sec-Fetch-Site
  const spoofProxy = await fetch(BASE + "/api/session", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: BASE, "X-Forwarded-For": "203.0.113.5" },
    body: JSON.stringify({ local: true })
  });
  assert.equal(spoofProxy.status, 401);

  const crossSite = await fetch(BASE + "/api/session", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: BASE, "Sec-Fetch-Site": "cross-site" },
    body: JSON.stringify({ local: true })
  });
  assert.equal(crossSite.status, 401);

  // 5. Write-only OAuth scope cannot read /api/peer/status
  const reg = await (await fetch(BASE + "/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "WriteOnlyTest", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] })
  })).json();
  const ver = crypto.randomBytes(32).toString("base64url");
  const ch = crypto.createHash("sha256").update(ver).digest("base64url");
  const authPage = await (await fetch(BASE + "/authorize?" + new URLSearchParams({
    client_id: reg.client_id, redirect_uri: reg.redirect_uris[0], state: "w1",
    code_challenge: ch, code_challenge_method: "S256", response_type: "code", scope: "write"
  }))).text();
  const reqId = authPage.match(/name="request_id" value="([^"]+)"/)[1];
  const dec = await fetch(BASE + "/authorize/decision", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: BASE },
    body: new URLSearchParams({ request_id: reqId, oauth_access_key: KEY, consent: "yes" }),
    redirect: "manual"
  });
  const code = new URL(dec.headers.get("location")).searchParams.get("code");
  const tokRes = await (await fetch(BASE + "/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code", client_id: reg.client_id, client_secret: reg.client_secret,
      redirect_uri: reg.redirect_uris[0], code, code_verifier: ver
    })
  })).json();
  const peerProbe = await fetch(BASE + "/api/peer/status", { headers: { Authorization: "Bearer " + tokRes.access_token } });
  assert.equal(peerProbe.status, 403);

  // 6. Unauthenticated probing without Authorization triggers 429 rate limit
  let got429Unauth = false;
  for (let i = 0; i < 45; i++) {
    const r = await fetch(BASE + "/api/tools", { headers: { "X-Forwarded-For": "203.0.113.44" } });
    if (r.status === 429) { got429Unauth = true; break; }
  }
  assert.equal(got429Unauth, true, "Unauthenticated enumeration must hit 429 rate limit");

  // 7. Bad token lockout enforces 429 even when right key is later tried during lockout
  const badIp = { "X-Forwarded-For": "203.0.113.77" };
  for (let i = 0; i < 5; i++) {
    const r = await fetch(BASE + "/api/tools", { headers: { Authorization: "Bearer wrong-key-" + i, ...badIp } });
    assert.equal(r.status, 401);
  }
  const lockedTry = await fetch(BASE + "/api/tools", { headers: { ...AUTH, ...badIp } });
  assert.equal(lockedTry.status, 429, "Locked IP must be blocked even on valid key until lockout expires");
});

test("New v4.4 tools & /api/tools mcpName searchability", async () => {
  const toolsRes = await fetch(BASE + "/api/tools", { headers: AUTH });
  assert.equal(toolsRes.status, 200);
  const toolsJson = await toolsRes.json();
  assert.equal(toolsJson.tools.length, 103);
  const cmdTool = toolsJson.tools.find(t => t.name === "cmd_run");
  assert.equal(cmdTool?.mcpName, "terminal_cmd");
  for (const name of ["tunnel_diagnostics", "active_window", "port_owners", "environment_snapshot"]) {
    assert.ok(toolsJson.tools.some(t => t.name === name), "Missing tool metadata for " + name);
  }

  const diag = await call("tunnel_diagnostics", {});
  assert.equal(diag.ok, true, diag.text);
  const diagObj = JSON.parse(diag.text);
  assert.equal(diagObj.build, "4.4.0");
  assert.equal(diagObj.nativeAccelerated, true);

  const envSnap = await call("environment_snapshot", {});
  assert.equal(envSnap.ok, true, envSnap.text);
  const snapObj = JSON.parse(envSnap.text);
  assert.ok(snapObj.toolchains && snapObj.toolchains.node, "node toolchain missing");

  const aw = await call("active_window", {});
  assert.equal(aw.ok, true, aw.text);
  const awObj = JSON.parse(aw.text);
  assert.equal(typeof awObj.active, "boolean");

  const po = await call("port_owners", { port: PORT });
  assert.equal(po.ok, true, po.text);
});

test("Stdio transport enforces toggle_admin_mode password gate", async () => {
  const child = spawn(process.execPath, [path.join(ROOT, "mcpilot.cjs")], {
    env: {
      ...process.env,
      MCPILOT_TOKEN: KEY,
      MCPILOT_HOME: path.join(TMP, "stdio-home"),
      MCPILOT_POLICY_FILE: path.join(TMP, "policy.json"),
      MCPILOT_ADMIN_HASH_FILE: HASH_FILE,
      MCPILOT_LOG_DIR: path.join(TMP, "stdio-logs")
    },
    stdio: ["pipe", "pipe", "pipe"]
  });

  const replies = new Map();
  let buf = "";
  const waitReply = id => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("Timed out waiting for stdio id=" + id)), 10000);
    const check = () => {
      if (replies.has(id)) {
        clearTimeout(t);
        const val = replies.get(id);
        replies.delete(id);
        resolve(val);
      } else {
        setTimeout(check, 20);
      }
    };
    check();
  });

  child.stdout.on("data", chunk => {
    buf += chunk.toString("utf8");
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined) replies.set(msg.id, msg);
      } catch {}
    }
  });

  try {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }) + "\n");
    const init = await waitReply(1);
    assert.ok(init.result?.serverInfo?.name === "mcpilot");

    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "toggle_admin_mode", arguments: { enable: true } } }) + "\n");
    const noPass = await waitReply(2);
    assert.equal(noPass.result?.isError, true);
    assert.match(noPass.result?.content?.[0]?.text || "", /ADMIN_PASSWORD_REQUIRED/);

    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "toggle_admin_mode", arguments: { enable: true, password: ADMIN_PASS } } }) + "\n");
    const goodPass = await waitReply(3);
    assert.notEqual(goodPass.result?.isError, true);
    assert.match(goodPass.result?.content?.[0]?.text || "", /ADMIN MODE ENABLED/);
  } finally {
    child.kill();
  }
});

test("Health endpoint serves animated HTML to browsers and JSON to API/curl/tunnel probes", async () => {
  const apiJson = await fetch(BASE + "/health", { headers: { Accept: "application/json" } });
  assert.equal(apiJson.status, 200);
  assert.match(apiJson.headers.get("content-type") || "", /application\/json/);
  const jsonBody = await apiJson.json();
  assert.equal(jsonBody.status, "ok");
  assert.equal(jsonBody.build, "4.4.0");
  assert.equal(jsonBody.tools, 103);

  const curlLike = await fetch(BASE + "/health", { headers: { Accept: "*/*", "User-Agent": "curl/8.7.1" } });
  assert.equal(curlLike.status, 200);
  assert.match(curlLike.headers.get("content-type") || "", /application\/json/);

  const forcedJson = await fetch(BASE + "/health?format=json&live=1", { headers: { Accept: "text/html,application/xhtml+xml" } });
  assert.equal(forcedJson.status, 200);
  assert.match(forcedJson.headers.get("content-type") || "", /application\/json/);

  const htmlRes = await fetch(BASE + "/health", { headers: { Accept: "text/html,application/xhtml+xml" } });
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get("content-type") || "", /text\/html/);
  const htmlText = await htmlRes.text();
  assert.match(htmlText, /id="conduitGroup"/);
  assert.match(htmlText, /id="carrierLayer"/);
  assert.match(htmlText, /id="flightLayer"/);
  assert.ok(htmlText.indexOf('id="flightLayer"') > htmlText.indexOf("MCPILOT"), "flightLayer must render above node boxes");
  assert.match(htmlText, /id="transferFeed"/);
  assert.match(htmlText, /\/assets\/health\.js/);

  // Real tool execution must show up in ?live=1 activity without leaking sensitive args
  const secretMarker = "secret-marker-" + crypto.randomBytes(4).toString("hex");
  const probeCall = await call("base64_control", { action: "encode", text: secretMarker });
  assert.equal(probeCall.ok, true);
  const liveHealth = await (await fetch(BASE + "/health?format=json&live=1", { headers: { Accept: "application/json" } })).json();
  assert.ok(liveHealth.activity && liveHealth.activity.totalCalls >= 1);
  assert.ok(liveHealth.activity.recent.some(ev => ev.tool === "base64_control" && ev.status === "ok" && typeof ev.ms === "number"));
  assert.doesNotMatch(JSON.stringify(liveHealth), new RegExp(secretMarker));

  const cssRes = await fetch(BASE + "/assets/health.css");
  assert.equal(cssRes.status, 200);
  const jsRes = await fetch(BASE + "/assets/health.js");
  assert.equal(jsRes.status, 200);
  const healthJs = await jsRes.text();
  assert.doesNotMatch(healthJs, /startAmbientCarrier/);
  assert.match(healthJs, /launchCompletedCallFlow/);
  assert.match(healthJs, /is-error/);
  assert.ok(liveHealth.activity.summary && typeof liveHealth.activity.summary.okCalls === "number");

  const initRpc = await (await fetch(BASE + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...AUTH },
    body: JSON.stringify({ jsonrpc: "2.0", id: 77, method: "initialize", params: { protocolVersion: "2024-11-05" } })
  })).json();
  assert.match(String(initRpc.result?.instructions || ""), /terminal_powershell/);

  const psStrTimeout = await call("terminal_powershell_run", { command: "Write-Output ok-str-ms", timeout_ms: "15000" });
  assert.equal(psStrTimeout.ok, true, psStrTimeout.text);
  assert.equal(psStrTimeout.text.trim(), "ok-str-ms");

  const appJs = await (await fetch(BASE + "/assets/app.js")).text();
  assert.match(appJs, /byId\("toolForm"\)\.addEventListener\("submit"/);
  assert.match(appJs, /ADMIN_MODE_REQUIRED/);
});

test("Adaptive profiles (?profile=dev/web), src/ self-protection & pool observability", async () => {
  const listByProfile = async q => {
    const r = await fetch(BASE + "/mcp" + q, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", ...AUTH },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
    });
    assert.equal(r.status, 200);
    return (await r.json()).result.tools.map(t => t.name);
  };
  const devTools = await listByProfile("?profile=dev");
  const webTools = await listByProfile("?profile=web");
  assert.ok(devTools.length > 20 && devTools.length < 70, "dev profile count=" + devTools.length);
  assert.ok(devTools.includes("file_read_files") && devTools.includes("terminal_execute_command"));
  assert.ok(webTools.length >= 15 && webTools.length < 40, "web profile count=" + webTools.length);
  assert.ok(webTools.includes("web_fetch") && webTools.includes("web_search"));

  const srcOverwrite = await call("write_file", { path: path.join(ROOT, "src", "catalog.cjs"), content: "// pwned" });
  assert.equal(srcOverwrite.ok, false);
  assert.match(srcOverwrite.text, /Refused/i);

  const h = await (await fetch(BASE + "/health", { headers: { Accept: "application/json" } })).json();
  assert.equal(typeof h.stats?.psWorkers, "number");
  assert.equal(typeof h.stats?.psBusy, "number");
  assert.equal(typeof h.stats?.psQueueDepth, "number");
  assert.equal(typeof h.stats?.activeLocks, "number");
  assert.equal(typeof h.stats?.nativeAlive, "boolean");
});

test("Strict Admin Mode gate, banned offensive commands, idle auto-relock & native de-elevation", async () => {
  // 1. Admin mutation tools and elevated shell flags MUST be blocked while Admin Mode is OFF
  const blockedCalls = [
    ["registry_set", { path: "HKCU:\\Software\\MCPilotTest", name: "X", value: "1" }],
    ["registry_delete", { path: "HKCU:\\Software\\MCPilotTest", name: "X" }],
    ["service_start", { name: "Spooler" }],
    ["service_stop", { name: "Spooler" }],
    ["env_set", { name: "MCPILOT_TEST_VAR", value: "1", scope: "User" }],
    ["scheduled_task_create", { name: "MCPilotTest", command: "cmd.exe" }],
    ["kill_port", { port: 64999 }],
    ["kill_process", { pid: 999999 }],
    ["execute_command", { command: "Write-Output nope", elevated: true }],
    ["powershell_run", { command: "Write-Output nope", elevated: true }],
    ["launch_process", { command: "notepad.exe", elevated: true }]
  ];
  for (const [tName, tArgs] of blockedCalls) {
    const r = await call(tName, tArgs, { "X-AI-Client": "strict-gate-check" });
    assert.equal(r.isError, true, `${tName} must fail when Admin Mode is OFF`);
    assert.match(r.text, /ADMIN_MODE_REQUIRED/, `${tName} must prompt Admin Mode unlock`);
  }

  // 2. Normal non-admin execution remains fast and unblocked when Admin Mode is OFF
  const normalExec = await call("execute_command", { command: "Write-Output fast-ok" }, { "X-AI-Client": "strict-gate-check" });
  assert.equal(normalExec.ok, true);
  assert.equal(normalExec.text.trim(), "fast-ok");

  // 3. Dangerous / offensive shell commands & secret exfiltration attempts are banned by commandPolicy
  const bannedCmds = [
    "Set-MpPreference -DisableRealtimeMonitoring $true",
    "netsh advfirewall set allprofiles state off",
    "reg save HKLM\\SAM C:\\temp\\sam.hiv",
    "Get-Content .mcpilot-token",
    "schtasks /delete /tn MCPilot_Watchdog /f",
    "Stop-Process -Name cloudflared -Force",
    "taskkill /IM mcpilot-native.exe /F"
  ];
  for (const cmd of bannedCmds) {
    const r = await call("execute_command", { command: cmd });
    assert.equal(r.isError, true, `Banned command must be blocked: ${cmd}`);
    assert.match(r.text, /Refused:/, `Missing Refused prefix on: ${cmd}`);
  }

  // 4. Native Win32 --run-deelevated launches child cleanly at Medium integrity without Administrators SID
  const nativeBin = path.join(ROOT, "bin", "mcpilot-native.exe");
  if (fs.existsSync(nativeBin)) {
    const markerFile = path.join(TMP, "deelev-out.json");
    const script = "const cp=require('child_process'),fs=require('fs');fs.writeFileSync(process.argv[2],cp.execFileSync(process.argv[1],['--elevation-info']));";
    const runOut = await new Promise((resolve, reject) => {
      const { execFile } = require("child_process");
      execFile(nativeBin, ["--run-deelevated", process.execPath, "-e", script, nativeBin, markerFile], { windowsHide: true, timeout: 10000 }, (err, stdout) => {
        if (err) reject(err); else resolve(stdout);
      });
    });
    assert.match(runOut, /__DEELEVATED_PID__:\d+/);
    const info = JSON.parse(fs.readFileSync(markerFile, "utf8").trim());
    assert.equal(info.integrityLevel, "medium");
    assert.equal(info.adminSidEnabled, false);
    assert.equal(info.elevated, false);
  }

  // 5. Admin idle timeout automatically locks session back down after inactivity
  const idlePort = await new Promise((resolve, reject) => {
    const net = require("net");
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on("error", reject);
  });
  const idleServer = spawn(process.execPath, [path.join(ROOT, "mcpilot.cjs"), "--http", "--port", String(idlePort)], {
    env: {
      ...process.env,
      MCPILOT_TOKEN: KEY,
      MCPILOT_ADMIN_HASH_FILE: HASH_FILE,
      MCPILOT_ADMIN_IDLE_MS: "1200",
      MCPILOT_LOG_DIR: path.join(TMP, "idle-logs")
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  try {
    const idleBase = "http://127.0.0.1:" + idlePort;
    for (let i = 0; i < 40; i++) {
      try { const r = await fetch(idleBase + "/health"); if (r.ok) break; } catch {}
      await new Promise(r => setTimeout(r, 150));
    }
    const callIdle = (tool, args) => fetch(idleBase + "/api/call", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH, "X-AI-Client": "idle-test" },
      body: JSON.stringify({ tool, args })
    }).then(r => r.json());

    const unlocked = await callIdle("toggle_admin_mode", { enable: true, password: ADMIN_PASS });
    assert.equal(unlocked.ok, true, unlocked.content);
    const activeStatus = JSON.parse((await callIdle("check_admin_status", {})).content);
    assert.equal(activeStatus.adminModeEnabled, true);
    assert.equal(activeStatus.adminIdleTimeoutMs, 1200);

    await new Promise(r => setTimeout(r, 1500));
    const expiredStatus = JSON.parse((await callIdle("check_admin_status", {})).content);
    assert.equal(expiredStatus.adminModeEnabled, false);
    const gatedAgain = await callIdle("kill_port", { port: 64998 });
    assert.equal(gatedAgain.isError, true);
    assert.match(gatedAgain.content, /ADMIN_MODE_REQUIRED/);
  } finally {
    idleServer.kill();
  }
});

test("End-to-end Watchdog Broker: de-elevated MCPilot, password unlock, elevated execution, & immediate lock", async () => {
  const { execFileSync } = require("child_process");
  const nativeBin = path.join(ROOT, "bin", "mcpilot-native.exe");
  const hostElev = fs.existsSync(nativeBin)
    ? JSON.parse(execFileSync(nativeBin, ["--elevation-info"], { windowsHide: true, encoding: "utf8" }).trim())
    : { elevated: false };

  const wdPort = await getFreePort();
  const mcpPort = await getFreePort();
  const wdLogs = path.join(TMP, "wd-broker-logs");
  const wdHome = path.join(TMP, "wd-broker-home");
  fs.mkdirSync(wdLogs, { recursive: true });
  fs.mkdirSync(wdHome, { recursive: true });

  const wdProc = spawn(process.execPath, [path.join(ROOT, "watchdog.cjs")], {
    cwd: ROOT,
    stdio: "ignore",
    windowsHide: true,
    env: {
      ...process.env,
      MCPILOT_TOKEN: KEY,
      MCPILOT_PORT: String(mcpPort),
      MCPILOT_WATCHDOG_PORT: String(wdPort),
      MCPILOT_LOG_DIR: wdLogs,
      MCPILOT_HOME: wdHome,
      USERPROFILE: wdHome,
      MCPILOT_ADMIN_HASH_FILE: HASH_FILE,
      MCPILOT_CF_EXE: path.join(TMP, "disabled-cf.exe"),
      MCPILOT_SUPERVISE_MS: "500",
      MCPILOT_FORCE_DEELEVATE: "1"
    }
  });

  try {
    const wdBase = `http://127.0.0.1:${wdPort}`;
    const mcpBase = `http://127.0.0.1:${mcpPort}`;
    let wdStatus = null;
    for (let i = 0; i < 60; i++) {
      try {
        const s = await (await fetch(wdBase + "/status", { headers: AUTH })).json();
        if (s && s.mcpilotHealthy && (await fetch(mcpBase + "/health")).ok) {
          wdStatus = s;
          break;
        }
      } catch {}
      await sleep(250);
    }
    assert.ok(wdStatus && wdStatus.mcpilotHealthy, "Broker watchdog & de-elevated server became healthy");
    assert.equal(wdStatus.deelevatedChildren, true, "Watchdog must spawn MCPilot via --run-deelevated");
    assert.equal(wdStatus.elevated, !!hostElev.elevated);
    assert.equal(wdStatus.activeAdminLeases, 0);

    const callBroker = (tool, args = {}) => fetch(mcpBase + "/api/call", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH, "X-AI-Client": "broker-e2e" },
      body: JSON.stringify({ tool, args })
    }).then(r => r.json());

    const lockedStatus = JSON.parse((await callBroker("check_admin_status")).content);
    assert.equal(lockedStatus.deelevated, true);
    assert.equal(lockedStatus.integrityLevel, "medium");
    assert.equal(lockedStatus.isProcessAdmin, false);
    assert.equal(lockedStatus.adminModeEnabled, false);
    assert.equal(lockedStatus.brokerElevated, !!hostElev.elevated);

    const normCheck = await callBroker("execute_command", {
      command: "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)"
    });
    assert.equal(normCheck.ok, true, normCheck.content);
    assert.equal(String(normCheck.content).trim().toLowerCase(), "false", "Normal execute_command MUST NOT run as Administrator");

    const blockedElev = await callBroker("execute_command", { command: "Write-Output blocked", elevated: true });
    assert.equal(blockedElev.isError, true);
    assert.match(String(blockedElev.content), /ADMIN_MODE_REQUIRED/);

    const badPass = await callBroker("toggle_admin_mode", { enable: true, password: "wrong-password" });
    assert.equal(badPass.isError, true);

    const unlocked = await callBroker("toggle_admin_mode", { enable: true, password: ADMIN_PASS });
    assert.equal(unlocked.ok, true, unlocked.content);

    const unlockedStatus = JSON.parse((await callBroker("check_admin_status")).content);
    assert.equal(unlockedStatus.adminModeEnabled, true);

    if (hostElev.elevated) {
      const wdAfterUnlock = await (await fetch(wdBase + "/status", { headers: AUTH })).json();
      assert.ok(wdAfterUnlock.activeAdminLeases >= 1, "Watchdog broker must hold active admin lease");

      const elevExec = await callBroker("execute_command", {
        command: "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
        elevated: true
      });
      assert.equal(elevExec.ok, true, elevExec.content);
      assert.equal(String(elevExec.content).trim().toLowerCase(), "true", "Unlocked elevated execute_command MUST run as Administrator via broker");
    }

    const relocked = await callBroker("toggle_admin_mode", { enable: false });
    assert.equal(relocked.ok, true, relocked.content);

    const wdAfterLock = await (await fetch(wdBase + "/status", { headers: AUTH })).json();
    assert.equal(wdAfterLock.activeAdminLeases, 0, "Locking must revoke Watchdog broker leases immediately");

    const blockedAgain = await callBroker("execute_command", { command: "Write-Output blocked-again", elevated: true });
    assert.equal(blockedAgain.isError, true);
    assert.match(String(blockedAgain.content), /ADMIN_MODE_REQUIRED/);
  } finally {
    try { await fetch(`http://127.0.0.1:${wdPort}/stop`, { method: "POST", headers: AUTH }); } catch {}
    await sleep(900);
    if (wdProc.exitCode === null) {
      try { execFileSync("taskkill.exe", ["/PID", String(wdProc.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch {}
    }
  }
});
