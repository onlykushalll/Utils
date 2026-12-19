"use strict";
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const net = require("node:net");

const ROOT = path.resolve(__dirname, "..");
const LAB = fs.mkdtempSync(path.join(os.tmpdir(), "mcpilot-ops-ctl-"));
const KEY = "ops-ctl-key-" + "z".repeat(40);
const FAKECF = path.join(LAB, "fakecfo-" + process.pid + ".exe");
const FAKELOG = path.join(LAB, "fake-cf.log");
const sleep = ms => new Promise(r => setTimeout(r, ms));

function getFreePorts(n) {
  const ports = [];
  const next = () => new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on("error", reject);
  });
  return (async () => {
    for (let i = 0; i < n; i++) ports.push(await next());
    return ports;
  })();
}

fs.mkdirSync(path.join(LAB, "fakehome", ".cloudflared"), { recursive: true });
fs.mkdirSync(path.join(LAB, "logs"), { recursive: true });
fs.copyFileSync(process.execPath, FAKECF);
fs.writeFileSync(path.join(LAB, "tunnel"), "setInterval(function(){}, 1 << 29);");
fs.writeFileSync(path.join(LAB, "cred.json"), "{}");
fs.writeFileSync(path.join(LAB, ".mcpilot-token"), KEY);

fs.writeFileSync(path.join(LAB, "fake-cf-preload.cjs"), [
  'const path = require("path"), fs = require("fs"), http = require("http");',
  'if (path.basename(process.execPath).toLowerCase().startsWith("fakecfo-")) {',
  '  const args = process.argv.slice(1); const arg = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : ""; };',
  '  const protocol = arg("--protocol") || "quic", metrics = arg("--metrics");',
  '  fs.appendFileSync(process.env.FAKE_CF_LOG, JSON.stringify({ t: Date.now(), pid: process.pid, protocol, metrics, args }) + "\\n");',
  '  const [host, port] = metrics.split(":");',
  '  http.createServer((req, res) => {',
  '    if (req.url === "/metrics") {',
  '      res.writeHead(200, { "Content-Type": "text/plain" });',
  '      res.end([',
  '        "cloudflared_tunnel_ha_connections 4",',
  '        "cloudflared_tunnel_total_requests 77",',
  '        "cloudflared_tunnel_request_errors 2",',
  '        "cloudflared_tunnel_concurrent_requests_per_tunnel 0",',
  '        "cloudflared_tunnel_server_locations{connection_id=\\"0\\",edge_location=\\"old99\\"} 0",',
  '        "cloudflared_tunnel_server_locations{connection_id=\\"0\\",edge_location=\\"del06\\"} 1",',
  '        "cloudflared_tunnel_server_locations{connection_id=\\"1\\",edge_location=\\"del01\\"} 1",',
  '        "cloudflared_tunnel_server_locations{connection_id=\\"2\\",edge_location=\\"del03\\"} 1",',
  '        "cloudflared_tunnel_server_locations{connection_id=\\"3\\",edge_location=\\"del01\\"} 1"',
  '      ].join("\\n") + "\\n");',
  '      return;',
  '    }',
  '    res.writeHead(200, { "Content-Type": "application/json" });',
  '    res.end(JSON.stringify({ status: 200, readyConnections: 4 }));',
  '  }).listen(Number(port), host);',
  '  setInterval(() => {}, 1 << 29);',
  '}'
].join("\n"));

let wd = null;
let netSrv = null;
let pubSrv = null;
let WD_PORT = 0;
let MCP_PORT = 0;

function killTree(pid) {
  if (!pid) return;
  try { execFileSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch {}
}

function rawReq(method, port, pathname, headers = {}, bodyObj = null) {
  return new Promise((resolve, reject) => {
    const raw = bodyObj == null ? "" : JSON.stringify(bodyObj);
    const reqHeaders = { ...headers };
    if (bodyObj != null) {
      reqHeaders["Content-Type"] = "application/json";
      reqHeaders["Content-Length"] = Buffer.byteLength(raw);
    }
    const req = http.request({ host: "127.0.0.1", port, path: pathname, method, headers: reqHeaders, timeout: 20000 }, res => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", c => { body += c; });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(body); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body, json });
      });
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("Request timeout")));
    if (raw) req.write(raw);
    req.end();
  });
}

async function wdStatus() {
  try {
    const r = await rawReq("GET", WD_PORT, "/status", { Authorization: "Bearer " + KEY });
    return r.status === 200 ? r.json : null;
  } catch { return null; }
}

async function waitFor(fn, ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { if (await fn()) return true; } catch {}
    await sleep(250);
  }
  return false;
}

after(async () => {
  try {
    const s = await wdStatus();
    if (s?.managedPids?.mcpilot) killTree(s.managedPids.mcpilot);
    if (s?.managedPids?.tunnel) killTree(s.managedPids.tunnel);
  } catch {}
  if (wd?.pid) killTree(wd.pid);
  try { execFileSync("taskkill.exe", ["/IM", path.basename(FAKECF), "/F"], { stdio: "ignore", windowsHide: true }); } catch {}
  if (netSrv) try { netSrv.closeAllConnections(); netSrv.close(); } catch {}
  if (pubSrv) try { pubSrv.closeAllConnections(); pubSrv.close(); } catch {}
  await sleep(300);
  try { fs.rmSync(LAB, { recursive: true, force: true }); } catch {}
});

test("dashboard assets keep strict CSP hygiene and wire #page-ops controls", () => {
  const html = fs.readFileSync(path.join(ROOT, "dashboard", "index.html"), "utf8");
  const js = fs.readFileSync(path.join(ROOT, "dashboard", "app.js"), "utf8");
  const css = fs.readFileSync(path.join(ROOT, "dashboard", "app.css"), "utf8");
  assert.ok(!/\bstyle\s*=/i.test(html), "dashboard/index.html must not contain inline style= attributes");
  assert.ok(!/<style\b/i.test(html), "dashboard/index.html must not contain inline <style> blocks");
  assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html), "dashboard/index.html must not contain inline <script> blocks");
  for (const id of [
    "page-ops", "navOpsDot", "opsProtoQuic", "opsProtoHttp2", "opsRolloverButton", "opsProbeButton", "opsSelfCheckButton", "opsTunnelModeForm", "opsSessionsList", "opsOAuthClientsList", "opsLogOutput", "opsGenerateInviteBtn", "opsInviteOutputBox", "opsInviteUrl", "opsCopyInviteUrlBtn", "opsInviteCmd", "opsInviteTunnel", "opsInviteAdminHash",
    "toolsViewLibrary", "toolsViewRunner", "toolsViewShortcuts", "localRunnerView", "localRunnerCode", "localRunnerFile", "localInspectFileButton", "localRunnerStructured", "localRunnerSaveShortcut",
    "localShortcutsView", "scComposerCard", "scName", "scKind", "scRuntime", "scSaveTarget", "scCode", "scFilePath", "scToolSelect", "scAutoWrap", "scAddStepBtn", "scAutoStepsList", "scList", "scResultWrap",
    "peerViewTools", "peerViewRunner", "peerViewShortcuts", "peerRunnerPane", "peerRunnerCode", "peerRunnerFile", "peerInspectFileButton", "peerRunnerStructured", "peerRunnerSaveShortcut", "peerShortcutsPane", "peerScList", "peerScResultWrap"
  ]) {
    assert.ok(html.includes(`id="${id}"`), `dashboard/index.html missing #${id}`);
  }
  const pc2Html = fs.readFileSync(path.join(ROOT, "dashboard", "pc2.html"), "utf8");
  assert.ok(!/\bstyle\s*=/i.test(pc2Html) && !/<style\b/i.test(pc2Html) && !/<script(?![^>]*\bsrc=)/i.test(pc2Html), "pc2.html keeps strict CSP hygiene");
  assert.ok(js.includes("/api/admin/tunnel/protocol") && js.includes("/api/admin/ops-logs") && js.includes("/api/admin/sessions") && js.includes("/api/admin/pc2-invite"));
  assert.ok(js.includes("createRunnerController") && js.includes("renderExecutionOutput") && js.includes("isMultilineSchemaField"));
  assert.ok(js.includes("/api/shortcuts") && js.includes("/api/peer/shortcuts") && js.includes("executeShortcut"));
  assert.ok(css.includes(".ops-edge-chip") && css.includes(".nav-ops-dot") && css.includes(".ops-invite-cmd") && css.includes(".runner-editor") && css.includes(".exec-pane.err") && css.includes(".sc-card"));
});

test("Ops API + subdomain preference + Prometheus edges + live protocol/mode/session controls work end-to-end", { timeout: 60000 }, async () => {
  const [mcpPort, wdPort, metricsBase, _altReserved, netPort, pubPort] = await getFreePorts(6);
  MCP_PORT = mcpPort;
  WD_PORT = wdPort;

  fs.writeFileSync(
    path.join(LAB, "fakehome", ".cloudflared", "config.yml"),
    [
      "tunnel: 33333333-3333-3333-3333-333333333333",
      "credentials-file: " + path.join(LAB, "cred.json"),
      "protocol: quic",
      "ingress:",
      "  - hostname: legacy.example.com",
      `    service: http://127.0.0.1:${MCP_PORT}`,
      "  - hostname: mcp.kushalneedsmcp.online",
      `    service: http://127.0.0.1:${MCP_PORT}`,
      "  - service: http_status:404"
    ].join("\n") + "\n"
  );

  netSrv = http.createServer((q, s) => s.end("ok"));
  await new Promise(r => netSrv.listen(netPort, "127.0.0.1", r));

  pubSrv = http.createServer((q, s) => {
    s.writeHead(200, { "Content-Type": "application/json" });
    s.end(JSON.stringify({ status: "ok" }));
  });
  await new Promise(r => pubSrv.listen(pubPort, "127.0.0.1", r));

  const pc2Tid = "44444444-4444-4444-4444-444444444444";
  const pc2CfgPath = path.join(LAB, "pc2-config.yml");
  const pc2CredsPath = path.join(LAB, "pc2-creds.json");
  const pc2HashPath = path.join(LAB, "test-admin-hash");
  fs.writeFileSync(pc2CfgPath, `tunnel: ${pc2Tid}\ncredentials-file: ${pc2CredsPath}\ningress:\n  - hostname: pc2.kushalneedsmcp.online\n    service: http://127.0.0.1:7878\n  - service: http_status:404\n`);
  fs.writeFileSync(pc2CredsPath, JSON.stringify({ AccountTag: "test-acct", TunnelSecret: "dGVzdC1zZWNyZXQ=", TunnelID: pc2Tid }));
  fs.writeFileSync(pc2HashPath, JSON.stringify({ algorithm: "scrypt", salt: "aa".repeat(16), hash: "bb".repeat(32) }));

  const env = {
    ...process.env,
    MCPILOT_TOKEN: KEY,
    MCPILOT_LOG_DIR: path.join(LAB, "logs"),
    MCPILOT_TUNNEL_STATE_DIR: LAB,
    MCPILOT_PC2_CONFIG_FILE: pc2CfgPath,
    MCPILOT_PC2_CREDS_FILE: pc2CredsPath,
    MCPILOT_ADMIN_HASH_FILE: pc2HashPath,
    MCPILOT_SERVER_FILE: path.join(ROOT, "mcpilot.cjs"),
    USERPROFILE: path.join(LAB, "fakehome"),
    MCPILOT_PORT: String(MCP_PORT),
    MCPILOT_WATCHDOG_PORT: String(WD_PORT),
    MCPILOT_CF_EXE: FAKECF,
    MCPILOT_CF_IMAGE: path.basename(FAKECF),
    MCPILOT_CF_CWD: LAB,
    MCPILOT_TUNNEL_METRICS: `127.0.0.1:${metricsBase}`,
    MCPILOT_SUPERVISE_MS: "1000",
    MCPILOT_TUNNEL_GRACE_S: "2",
    MCPILOT_TUNNEL_UNREADY_S: "6",
    MCPILOT_NET_PROBE_URL: `http://127.0.0.1:${netPort}/trace`,
    MCPILOT_PUBLIC_PROBE_URL: `http://127.0.0.1:${pubPort}/health`,
    NODE_OPTIONS: "--require " + path.join(LAB, "fake-cf-preload.cjs"),
    FAKE_CF_LOG: FAKELOG
  };

  wd = spawn(process.execPath, [path.join(ROOT, "watchdog.cjs")], { cwd: LAB, env, stdio: "ignore", windowsHide: true });

  const booted = await waitFor(async () => {
    const r = await rawReq("GET", MCP_PORT, "/api/status", { Authorization: "Bearer " + KEY, Host: `127.0.0.1:${MCP_PORT}` });
    return r.status === 200 && r.json?.watchdog?.reachable && r.json?.tunnel?.edges?.length === 4;
  }, 20000);
  assert.ok(booted, "MCPilot + Watchdog + fake cloudflared metrics booted");

  const stRes = await rawReq("GET", MCP_PORT, "/api/status", { Authorization: "Bearer " + KEY, Host: `127.0.0.1:${MCP_PORT}` });
  assert.equal(stRes.status, 200);
  assert.equal(stRes.json.tunnel.publicHost, "mcp.kushalneedsmcp.online", "findPublicHost prefers mcp.* over other hostnames");
  assert.equal(stRes.json.tunnel.totalRequests, 77);
  assert.equal(stRes.json.tunnel.requestErrors, 2);
  assert.deepEqual(stRes.json.tunnel.edges.map(e => e.location), ["del06", "del01", "del03", "del01"]);
  assert.equal(stRes.json.canControlTunnelMode, true);

  // Trigger manual probe & verify latency/metrics/canary
  const probeRes = await rawReq("POST", MCP_PORT, "/api/admin/tunnel/probe", { Authorization: "Bearer " + KEY, Host: `127.0.0.1:${MCP_PORT}` }, {});
  assert.equal(probeRes.status, 200);
  assert.equal(probeRes.json.publicProbe.ok, true);
  assert.equal(probeRes.json.canary.ok, true);
  assert.equal(probeRes.json.metrics.haConnections, 4);

  // Switch protocol to HTTP/2 and verify zero-gap handover + persisted protocol
  const protoRes = await rawReq("POST", MCP_PORT, "/api/admin/tunnel/protocol", { Authorization: "Bearer " + KEY, Host: `127.0.0.1:${MCP_PORT}` }, { protocol: "http2" });
  assert.equal(protoRes.status, 200);
  assert.equal(protoRes.json.protocol, "http2");
  assert.equal(fs.readFileSync(path.join(LAB, "logs", "supervisor.protocol"), "utf8").trim(), "http2");

  // Trigger manual rollover
  const rollRes = await rawReq("POST", MCP_PORT, "/api/admin/tunnel/rollover", { Authorization: "Bearer " + KEY, Host: `127.0.0.1:${MCP_PORT}` }, {});
  assert.equal(rollRes.status, 200);
  assert.equal(rollRes.json.rollover, true);

  // Run server self-check
  const scRes = await rawReq("POST", MCP_PORT, "/api/admin/self-check", { Authorization: "Bearer " + KEY, Host: `127.0.0.1:${MCP_PORT}` }, {});
  assert.equal(scRes.status, 200);
  assert.equal(scRes.json.ok, true);
  assert.equal(scRes.json.missingTools.length, 0);

  // Remote Host header cannot switch tunnel mode; invalid mode rejected with 400 on loopback
  const remoteModeRes = await rawReq("POST", MCP_PORT, "/api/admin/tunnel/mode", { Authorization: "Bearer " + KEY, Host: "mcp.kushalneedsmcp.online" }, { mode: "off" });
  assert.equal(remoteModeRes.status, 403);
  const badHostRes = await rawReq("POST", MCP_PORT, "/api/admin/tunnel/mode", { Authorization: "Bearer " + KEY, Host: `127.0.0.1:${MCP_PORT}` }, { mode: "config", hostname: "bad host!!" });
  assert.equal(badHostRes.status, 400);

  // Switch cleanly to off & back to config (verifying clean stop/start inside isolated LAB state dir)
  const offRes = await rawReq("POST", MCP_PORT, "/api/admin/tunnel/mode", { Authorization: "Bearer " + KEY, Host: `127.0.0.1:${MCP_PORT}` }, { mode: "off" });
  assert.equal(offRes.status, 200);
  assert.equal(offRes.json.mode, "none");
  const cfgBackRes = await rawReq("POST", MCP_PORT, "/api/admin/tunnel/mode", { Authorization: "Bearer " + KEY, Host: `127.0.0.1:${MCP_PORT}` }, { mode: "config", hostname: "mcp.kushalneedsmcp.online" });
  assert.equal(cfgBackRes.status, 200);
  assert.equal(cfgBackRes.json.mode, "config");
  assert.equal(cfgBackRes.json.publicHost, "mcp.kushalneedsmcp.online");

  // Ops logs allowlist & secret redaction check
  fs.appendFileSync(path.join(LAB, "logs", "watchdog.log"), "[2026-12-05T00:00:00Z] test leak " + KEY + " --token secret_tunnel_tok\n");
  const badLogRes = await rawReq("GET", MCP_PORT, "/api/admin/ops-logs?source=etc", { Authorization: "Bearer " + KEY, Host: `127.0.0.1:${MCP_PORT}` });
  assert.equal(badLogRes.status, 400);
  const wdLogRes = await rawReq("GET", MCP_PORT, "/api/admin/ops-logs?source=watchdog&lines=50", { Authorization: "Bearer " + KEY, Host: `127.0.0.1:${MCP_PORT}` });
  assert.equal(wdLogRes.status, 200);
  const joinedWdLog = wdLogRes.json.lines.join("\n");
  assert.ok(!joinedWdLog.includes(KEY), "ops-logs must redact server key");
  assert.ok(!joinedWdLog.includes("secret_tunnel_tok"), "ops-logs must redact cloudflared --token");

  // Start background session, inspect /api/admin/sessions, guard core PID, kill user session
  const startRes = await rawReq("POST", MCP_PORT, "/api/call", { Authorization: "Bearer " + KEY, Host: `127.0.0.1:${MCP_PORT}` }, {
    tool: "start_process",
    args: { command: "Start-Sleep -Seconds 30", timeout_ms: 400 }
  });
  assert.equal(startRes.status, 200);
  const pidMatch = String(startRes.json?.content || "").match(/PID\s+(\d+)/i);
  assert.ok(pidMatch, "start_process returned a PID: " + startRes.json?.content);
  const childPid = Number(pidMatch[1]);

  const sessRes = await rawReq("GET", MCP_PORT, "/api/admin/sessions", { Authorization: "Bearer " + KEY, Host: `127.0.0.1:${MCP_PORT}` });
  assert.equal(sessRes.status, 200);
  assert.ok(sessRes.json.sessions.some(s => s.pid === childPid && s.running));

  const coreKillRes = await rawReq("DELETE", MCP_PORT, `/api/admin/sessions/${stRes.json.watchdog.managedPids.mcpilot}`, { Authorization: "Bearer " + KEY, Host: `127.0.0.1:${MCP_PORT}` });
  assert.equal(coreKillRes.status, 403);

  const killRes = await rawReq("DELETE", MCP_PORT, `/api/admin/sessions/${childPid}`, { Authorization: "Bearer " + KEY, Host: `127.0.0.1:${MCP_PORT}` });
  assert.equal(killRes.status, 200);
  assert.equal(killRes.json.pid, childPid);

  // PC2 URL provisioning invite + single-use claim flow
  const unauthInvite = await rawReq("POST", MCP_PORT, "/api/admin/pc2-invite", { Host: `127.0.0.1:${MCP_PORT}` }, {});
  assert.equal(unauthInvite.status, 401);

  const capRes = await rawReq("GET", MCP_PORT, "/api/admin/pc2-invite", { Authorization: "Bearer " + KEY, Host: `127.0.0.1:${MCP_PORT}` });
  assert.equal(capRes.status, 200);
  assert.equal(capRes.json.capabilities.hasTunnel, true);
  assert.equal(capRes.json.capabilities.tunnelHost, "pc2.kushalneedsmcp.online");
  assert.equal(capRes.json.capabilities.hasAdminHash, true);

  const invRes = await rawReq("POST", MCP_PORT, "/api/admin/pc2-invite", {
    Authorization: "Bearer " + KEY,
    Host: "mcp.kushalneedsmcp.online",
    "X-Forwarded-Proto": "https"
  }, { includeTunnel: true, includeConfig: true, includeAdminHash: true, hardenPower: true, ttlMinutes: 10 });
  assert.equal(invRes.status, 200);
  assert.match(invRes.json.portalUrl, /^https:\/\/mcp\.kushalneedsmcp\.online\/p\/[A-Za-z0-9_-]{32,}$/);
  assert.match(invRes.json.zipUrl, /^https:\/\/mcp\.kushalneedsmcp\.online\/p\/[A-Za-z0-9_-]{32,}\/MCPilot-PC2\.zip$/);
  assert.match(invRes.json.command, /^irm https:\/\/mcp\.kushalneedsmcp\.online\/p\/[A-Za-z0-9_-]{32,}\/install\.ps1 \| iex$/);
  const claimMatch = invRes.json.portalUrl.match(/\/p\/([^/]+)$/);
  assert.ok(claimMatch);
  const claimCode = claimMatch[1];

  // Check private portal HTML, info.json, and pre-filled install.ps1 (none consume the single-use invite)
  const portalRes = await rawReq("GET", MCP_PORT, `/p/${claimCode}`, { Host: "mcp.kushalneedsmcp.online", "X-Forwarded-Proto": "https" });
  assert.equal(portalRes.status, 200);
  assert.match(portalRes.headers["content-security-policy"] || "", /script-src 'self'/);
  assert.ok(!portalRes.body.includes(KEY));

  const pInfoRes = await rawReq("GET", MCP_PORT, `/p/${claimCode}/info.json`, { Host: "mcp.kushalneedsmcp.online", "X-Forwarded-Proto": "https" });
  assert.equal(pInfoRes.status, 200);
  assert.equal(pInfoRes.json.tunnelHost, "pc2.kushalneedsmcp.online");

  const pPsRes = await rawReq("GET", MCP_PORT, `/p/${claimCode}/install.ps1`, { Host: "mcp.kushalneedsmcp.online", "X-Forwarded-Proto": "https" });
  assert.equal(pPsRes.status, 200);
  assert.ok(!pPsRes.body.startsWith("\uFEFF"), "private install.ps1 must have no UTF-8 BOM");
  assert.ok(pPsRes.body.includes(claimCode));
  assert.ok(!pPsRes.body.includes("__MCPILOT_CLAIM__"));
  assert.ok(!pPsRes.body.includes("__MCPILOT_ORIGIN__"));
  const pPsPath = path.join(LAB, "check-install.ps1");
  fs.writeFileSync(pPsPath, pPsRes.body, "utf8");
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$raw=[IO.File]::ReadAllText('" + pPsPath + "'); $errs=$null; [System.Management.Automation.Language.Parser]::ParseInput($raw,[ref]$null,[ref]$errs)|Out-Null; if($errs.Count -gt 0){ $errs|Write-Error; exit 1 }"], { windowsHide: true });

  const getClaimRes = await rawReq("GET", MCP_PORT, "/api/provision/claim?code=" + encodeURIComponent(claimCode), { Host: `127.0.0.1:${MCP_PORT}` });
  assert.equal(getClaimRes.status, 405, "GET must be refused so claim codes stay out of URL query strings");

  const claimOk = await rawReq("POST", MCP_PORT, "/api/provision/claim", { Host: "mcp.kushalneedsmcp.online" }, { code: claimCode });
  assert.equal(claimOk.status, 200);
  assert.equal(claimOk.json.tunnelHost, "pc2.kushalneedsmcp.online");
  assert.match(claimOk.json.tunnelConfigYaml, /protocol:\s*quic/);
  assert.equal(claimOk.json.tunnelCredentials.TunnelID, pc2Tid);
  assert.equal(claimOk.json.adminHash.salt, "aa".repeat(16));
  assert.ok(!JSON.stringify(claimOk.json).includes(KEY), "Claim response must never leak PC1's .mcpilot-token");

  const replayRes = await rawReq("POST", MCP_PORT, "/api/provision/claim", { Host: `127.0.0.1:${MCP_PORT}` }, { code: claimCode });
  assert.equal(replayRes.status, 404, "Claim code must be strictly single-use");

  // Mint another invite, verify HEAD /p/:code/MCPilot-PC2.zip does not consume it, download ZIP, extract with Windows Expand-Archive, and confirm 404 replay
  const invZip = await rawReq("POST", MCP_PORT, "/api/admin/pc2-invite", { Authorization: "Bearer " + KEY, Host: `127.0.0.1:${MCP_PORT}` }, {});
  assert.equal(invZip.status, 200);
  const zipCode = invZip.json.portalUrl.match(/\/p\/([^/]+)$/)[1];
  const zipHead = await fetch(`http://127.0.0.1:${MCP_PORT}/p/${zipCode}/MCPilot-PC2.zip`, { method: "HEAD" });
  assert.equal(zipHead.status, 200);
  const zipGet = await fetch(`http://127.0.0.1:${MCP_PORT}/p/${zipCode}/MCPilot-PC2.zip`);
  assert.equal(zipGet.status, 200);
  const zipBytes = Buffer.from(await zipGet.arrayBuffer());
  const pc2ZipFile = path.join(LAB, "MCPilot-PC2.zip");
  const pc2ExtractDir = path.join(LAB, "pc2-extracted");
  fs.writeFileSync(pc2ZipFile, zipBytes);
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Expand-Archive -LiteralPath '${pc2ZipFile}' -DestinationPath '${pc2ExtractDir}' -Force`], { windowsHide: true });
  assert.ok(fs.existsSync(path.join(pc2ExtractDir, "SETUP.cmd")));
  assert.ok(fs.existsSync(path.join(pc2ExtractDir, "mcpilot.cjs")));
  assert.match(fs.readFileSync(path.join(pc2ExtractDir, "config.yml"), "utf8"), /hostname:\s*pc2\.kushalneedsmcp\.online/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(pc2ExtractDir, "credentials.json"), "utf8")).TunnelID, pc2Tid);
  assert.ok(fs.existsSync(path.join(pc2ExtractDir, ".mcpilot-config.json")));
  assert.ok(fs.existsSync(path.join(pc2ExtractDir, ".mcpilot-harden-power")));
  assert.ok(!fs.existsSync(path.join(pc2ExtractDir, ".mcpilot-token")), "PC2 ZIP must never carry PC1's .mcpilot-token");
  const zipReplay = await fetch(`http://127.0.0.1:${MCP_PORT}/p/${zipCode}/MCPilot-PC2.zip`);
  assert.equal(zipReplay.status, 404, "PC2 ZIP download must be single-use by default");

  // maxClaims=2 allows 2 fetches cleanly before returning 404 on the 3rd
  const invMulti = await rawReq("POST", MCP_PORT, "/api/admin/pc2-invite", { Authorization: "Bearer " + KEY, Host: `127.0.0.1:${MCP_PORT}` }, { maxClaims: 2 });
  assert.equal(invMulti.status, 200);
  const mCode = invMulti.json.portalUrl.match(/\/p\/([^/]+)$/)[1];
  assert.equal((await fetch(`http://127.0.0.1:${MCP_PORT}/p/${mCode}/MCPilot-PC2.zip`)).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${MCP_PORT}/p/${mCode}/MCPilot-PC2.zip`)).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${MCP_PORT}/p/${mCode}/MCPilot-PC2.zip`)).status, 404);

  // Claim a fresh invite to reset badCount=0, then confirm 5 invalid attempts trigger global lockout (429)
  const invReset = await rawReq("POST", MCP_PORT, "/api/admin/pc2-invite", { Authorization: "Bearer " + KEY, Host: `127.0.0.1:${MCP_PORT}` }, {});
  assert.equal(invReset.status, 200);
  const codeReset = invReset.json.portalUrl.match(/\/p\/([^/]+)$/)[1];
  const claimReset = await rawReq("POST", MCP_PORT, "/api/provision/claim", { Host: `127.0.0.1:${MCP_PORT}` }, { code: codeReset });
  assert.equal(claimReset.status, 200);

  const inv2 = await rawReq("POST", MCP_PORT, "/api/admin/pc2-invite", { Authorization: "Bearer " + KEY, Host: `127.0.0.1:${MCP_PORT}` }, {});
  assert.equal(inv2.status, 200);
  const code2 = inv2.json.portalUrl.match(/\/p\/([^/]+)$/)[1];
  for (let i = 0; i < 5; i++) {
    const bad = await rawReq("POST", MCP_PORT, "/api/provision/claim", { Host: `127.0.0.1:${MCP_PORT}` }, { code: "wrong-code-" + "x".repeat(30) });
    assert.equal(bad.status, 404);
  }
  const locked = await rawReq("POST", MCP_PORT, "/api/provision/claim", { Host: `127.0.0.1:${MCP_PORT}` }, { code: code2 });
  assert.equal(locked.status, 429);
});
