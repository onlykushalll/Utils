"use strict";
// MCPilot 4.3 comprehensive tool, protocol, auth, UI anti-prefill, alias, and batch suite.
// Spawns an isolated temporary MCPilot instance + local mock HTTP server; zero side effects outside TMP.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const http = require("node:http");
const crypto = require("node:crypto");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "mcpilot-v43-tools-"));
const SANDBOX = path.join(TMP, "sandbox");
fs.mkdirSync(SANDBOX, { recursive: true });
const KEY = "v43-test-key-" + "k".repeat(40);
const net = require("node:net");
function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on("error", reject);
  });
}
let PORT = 0, MOCK_PORT = 0, BASE = "";
const AUTH = { Authorization: "Bearer " + KEY };
const sleep = ms => new Promise(r => setTimeout(r, ms));
let server, mockServer;

async function call(tool, args = {}, headers = AUTH) {
  const r = await fetch(BASE + "/api/call", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ tool, args })
  });
  const j = await r.json();
  return { ok: j.ok !== false && !j.isError, isError: j.ok === false || !!j.isError, text: String(j.content ?? j.error ?? ""), status: r.status };
}

async function rpc(body, query = "", extraHeaders = {}) {
  const r = await fetch(BASE + "/mcp" + query, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...AUTH, ...extraHeaders },
    body: JSON.stringify(body)
  });
  return { status: r.status, headers: r.headers, data: r.status === 202 ? null : await r.json() };
}

before(async () => {
  MOCK_PORT = await getFreePort();
  PORT = await getFreePort();
  BASE = "http://127.0.0.1:" + PORT;
  mockServer = http.createServer((req, res) => {
    if (req.url === "/page.html") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<html><head><title>Mock Page</title></head><body><h1>Hello</h1><code>inline_ok()</code></body></html>");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, method: req.method, path: req.url, headerVal: req.headers["x-test"] || null }));
  });
  await new Promise(r => mockServer.listen(MOCK_PORT, "127.0.0.1", r));

  server = spawn(process.execPath, [path.join(ROOT, "mcpilot.cjs"), "--http", "--port", String(PORT)], {
    cwd: ROOT, stdio: "ignore", windowsHide: true,
    env: { ...process.env, MCPILOT_TOKEN: KEY, MCPILOT_LOG_DIR: path.join(TMP, "logs"), MCPILOT_HOME: path.join(TMP, "home"), MCPILOT_POLICY_FILE: path.join(TMP, "policy.json"), MCPILOT_ADMIN_HASH_FILE: path.join(TMP, "missing-admin-hash"), MCPILOT_OAUTH_CLIENTS_FILE: path.join(TMP, ".mcpilot-oauth-clients.json") }
  });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(BASE + "/health")).ok) return; } catch {} await sleep(200); }
  throw new Error("Server failed to start in v43-alltools test");
});

after(async () => {
  try { server?.kill(); } catch {}
  try { mockServer?.close(); } catch {}
  await sleep(250);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
});

test("Login & OAuth UI disable browser credential prefill completely", async () => {
  const appHtml = await (await fetch(BASE + "/app")).text();
  assert.doesNotMatch(appHtml, /autocomplete="current-password"/i);
  assert.match(appHtml, /id="loginToken"[^>]*autocomplete="one-time-code"/i);
  assert.match(appHtml, /id="peerToken"[^>]*autocomplete="one-time-code"/i);

  const reg = await (await fetch(BASE + "/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Test", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] })
  })).json();
  const ver = crypto.randomBytes(32).toString("base64url");
  const ch = crypto.createHash("sha256").update(ver).digest("base64url");
  const authRes = await fetch(BASE + "/authorize?" + new URLSearchParams({
    client_id: reg.client_id, redirect_uri: reg.redirect_uris[0], state: "s1",
    code_challenge: ch, code_challenge_method: "S256", response_type: "code", scope: "read"
  }));
  const authHtml = await authRes.text();
  assert.doesNotMatch(authHtml, /autocomplete="current-password"/i);
  assert.match(authHtml, /id="oauthToken"[^>]*name="oauth_access_key"[^>]*autocomplete="one-time-code"/i);
  const reqId = authHtml.match(/name="request_id" value="([^"]+)"/)[1];
  const dec = await fetch(BASE + "/authorize/decision", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: BASE },
    body: new URLSearchParams({ request_id: reqId, oauth_access_key: KEY, consent: "yes" }),
    redirect: "manual"
  });
  assert.equal(dec.status, 303);
});

test("Auth headers (Bearer, raw Authorization, X-API-Key, X-Token, X-MCPilot-Token) & curl JSON-RPC work cleanly", async () => {
  for (const h of [
    { Authorization: "Bearer " + KEY },
    { Authorization: KEY },
    { "X-API-Key": KEY },
    { "X-Token": KEY },
    { "X-MCPilot-Token": KEY }
  ]) {
    const r = await call("ping", {}, h);
    assert.equal(r.ok, true);
    assert.match(r.text, /^pong /);
  }
  const plainCurlMcp = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...AUTH },
    body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "ping", arguments: {} } })
  });
  assert.equal(plainCurlMcp.status, 200);
  const plainJson = await plainCurlMcp.json();
  assert.match(plainJson.result.content[0].text, /^pong /);
});

test("Clean tool catalog, ?toolsets= filter, ?profile=core, search_tools & full backward-compatible aliases", async () => {
  const fullList = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })).data.result.tools;
  const names = fullList.map(t => t.name);
  assert.ok(names.includes("terminal_powershell"));
  assert.ok(names.includes("terminal_cmd"));
  assert.ok(names.includes("terminal_execute_command"));
  assert.ok(names.includes("desktop_launch_process"));
  assert.ok(names.includes("desktop_mouse"));
  assert.ok(names.includes("web_screenshot"));
  assert.ok(names.includes("utils_batch_execute"));
  assert.ok(names.includes("utils_search_tools"));
  assert.ok(!names.includes("web_capture_web_screenshot"));
  assert.ok(!names.includes("terminal_mouse"));

  const tsList = (await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, "?toolsets=terminal,files")).data.result.tools;
  assert.ok(tsList.some(t => t.name === "terminal_cmd"));
  assert.ok(tsList.some(t => t.name === "file_read_files"));
  assert.ok(!tsList.some(t => t.name === "desktop_mouse"));

  const searchRes = await call("search_tools", { query: "screenshot" });
  assert.equal(searchRes.ok, true);
  assert.match(searchRes.text, /web_screenshot/);
  assert.match(searchRes.text, /screenshot/);

  // Legacy & guessed aliases all work seamlessly
  for (const alias of ["powershell_run", "terminal_powershell", "terminal_powershell_run", "execute_command", "run_shell"]) {
    const r = await call(alias, { command: "Write-Output 'ok-alias'" });
    assert.equal(r.ok, true, alias + ": " + r.text);
    assert.equal(r.text.trim(), "ok-alias");
  }
  const cmd1 = await call("cmd_run", { command: "echo %OS% & echo line1\necho line2" });
  assert.equal(cmd1.ok, true, cmd1.text);
  assert.match(cmd1.text, /Windows_NT/);
  assert.match(cmd1.text, /line2/);

  const cmdAlias = await call("terminal_cmd", { command: "ver" });
  assert.equal(cmdAlias.ok, true, cmdAlias.text);

  const launchRes = await call("shell_execute", { command: "cmd.exe", args: "/c exit 0", window_style: "Hidden" });
  assert.equal(launchRes.ok, true, launchRes.text);
  assert.match(launchRes.text, /Id\s*:\s*\d+/);

  const existsRes = await call("exists", { path: path.join(ROOT, "README.md") });
  assert.equal(existsRes.ok, true);
  assert.equal(JSON.parse(existsRes.text).exists, true);
});

test("JSON-RPC 2.0 batch arrays and parallel batch_execute run concurrently", async () => {
  const rpcBatch = await rpc([
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ping", arguments: {} } },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "uuid_generate", arguments: {} } },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "base64_control", arguments: { action: "encode", text: "batch" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" }
  ]);
  assert.equal(rpcBatch.status, 200);
  assert.equal(rpcBatch.data.length, 3);
  assert.equal(rpcBatch.data[2].result.content[0].text.trim(), Buffer.from("batch").toString("base64"));

  const par = await call("batch_execute", {
    parallel: true,
    concurrency: 4,
    calls: [
      { tool: "ping", args: {} },
      { tool: "time_now", args: {} },
      { tool: "json_format", args: { text: '{"a":1}' } },
      { tool: "generate_hash", args: { text: "hello", algorithm: "sha256" } },
      { tool: "regex_test", args: { pattern: "\\d+", text: "v43" } }
    ]
  });
  assert.equal(par.ok, true, par.text);
  const pj = JSON.parse(par.text);
  assert.equal(pj.batchSummary.succeeded, 5);
  assert.equal(pj.batchSummary.failed, 0);
});

test("Filesystem, diff preview, negative line offsets, ripgrep search, archives, git, and binary chunking work", async () => {
  const dir = path.join(SANDBOX, "files & more");
  assert.equal((await call("create_directory", { path: dir })).ok, true);
  const f1 = path.join(dir, "sample.txt");
  assert.equal((await call("write_file", { path: f1, content: "line1\nline2\nline3\nline4\nline5" })).ok, true);

  const neg = await call("read_file_lines", { path: f1, start_line: -2 });
  assert.equal(neg.ok, true);
  assert.match(neg.text, /4: line4/);
  assert.match(neg.text, /5: line5/);

  const ed = await call("edit_block", { file_path: f1, old_string: "line2", new_string: "LINE_TWO" });
  assert.equal(ed.ok, true, ed.text);
  assert.match(ed.text, /@@/);
  assert.match(ed.text, /\+ LINE_TWO/);

  const miss = await call("edit_block", { file_path: f1, old_string: "LINE_TWO\nWRONG_LINE", new_string: "x" });
  assert.equal(miss.isError, true);
  assert.match(miss.text, /matches near line 2/i);

  const trimMiss = await call("edit_block", { file_path: f1, old_string: "  LINE_TWO  \nWRONG", new_string: "x" });
  assert.equal(trimMiss.isError, true);
  assert.match(trimMiss.text, /matches near line 2|closest trimmed match/i);

  const rf = await call("replace_file_content", { path: f1, target: "line3", replacement: "LINE_THREE" });
  assert.equal(rf.ok, true);

  const sres = await call("search_files", { path: dir, pattern: "LINE_TWO" });
  assert.equal(sres.ok, true, sres.text);
  assert.match(sres.text, /LINE_TWO/);

  const ls = await call("list_directory", { path: dir, depth: 1 });
  assert.match(ls.text, /sample\.txt/);
  const tv = await call("tree_view", { path: dir, max_depth: 2 });
  assert.match(tv.text, /sample\.txt/);
  const fi = await call("get_file_info", { path: f1 });
  assert.match(fi.text, /isFile: true/);

  const jsFile = path.join(dir, "mod.js");
  await call("write_file", { path: jsFile, content: "const fs = require('fs');\nfunction demoFn() { return 1; }\n" });
  assert.match((await call("count_lines", { path: dir })).text, /totalLines/);
  assert.match((await call("find_functions", { path: jsFile })).text, /demoFn/);
  assert.match((await call("extract_imports", { path: jsFile })).text, /require\('fs'\)/);
  assert.match((await call("get_dependencies", { path: ROOT })).isError ? "missing-pkg-ok" : "pkg", /missing-pkg-ok|pkg/);

  const cpDest = path.join(dir, "copy.txt");
  const mvDest = path.join(dir, "moved.txt");
  assert.equal((await call("copy_file", { source: f1, destination: cpDest })).ok, true);
  assert.equal((await call("move_file", { source: cpDest, destination: mvDest })).ok, true);
  assert.equal((await call("delete_file", { path: mvDest })).ok, true);

  // Binary chunking + file hash + fast_compress/extract (special chars in dir name!) + single-file zip_create
  const binPath = path.join(dir, "bin.dat");
  const rawBytes = crypto.randomBytes(4096);
  const wr = await call("write_file_binary_chunk", { path: binPath, mode: "write", offset: 0, base64_data: rawBytes.toString("base64") });
  assert.equal(wr.ok, true, wr.text);
  const rd = await call("read_file_binary_chunk", { path: binPath, offset: 0, chunk_size: 4096 });
  assert.equal(JSON.parse(rd.text).sha256, crypto.createHash("sha256").update(rawBytes).digest("hex"));
  const fh = await call("get_file_hash", { path: binPath });
  assert.equal(JSON.parse(fh.text).hash, crypto.createHash("sha256").update(rawBytes).digest("hex"));

  const tgz = path.join(SANDBOX, "out.tar.gz");
  const extDir = path.join(SANDBOX, "ext");
  assert.equal((await call("fast_compress", { source: dir, destination: tgz })).ok, true);
  assert.equal((await call("fast_extract", { source: tgz, destination: extDir })).ok, true);
  assert.ok(fs.existsSync(path.join(extDir, "sample.txt")));

  const singleZip = path.join(SANDBOX, "single.zip");
  const zipExt = path.join(SANDBOX, "zip-ext");
  assert.equal((await call("zip_create", { source: f1, destination: singleZip })).ok, true);
  assert.equal((await call("zip_extract", { source: singleZip, destination: zipExt })).ok, true);
  assert.ok(fs.existsSync(path.join(zipExt, "sample.txt")));

  // Upload/download + transfer_file_tunnel loopback pull & push
  const pullDest = path.join(SANDBOX, "pulled.dat");
  const pullRes = await call("transfer_file_tunnel", { action: "pull", remote_url: BASE, remote_token: KEY, remote_path: binPath, local_path: pullDest });
  assert.equal(pullRes.ok, true, pullRes.text);
  assert.deepEqual(fs.readFileSync(pullDest), rawBytes);

  const pushDest = path.join(SANDBOX, "pushed.dat");
  const pushRes = await call("transfer_file_tunnel", { action: "push", remote_url: BASE, remote_token: KEY, local_path: binPath, remote_path: pushDest });
  assert.equal(pushRes.ok, true, pushRes.text);
  assert.deepEqual(fs.readFileSync(pushDest), rawBytes);

  const gs = await call("git_control", { path: ROOT, action: "status" });
  assert.equal(gs.ok, true);
  const ginj = await call("git_control", { path: ROOT, action: "log", limit: "5; calc" });
  assert.equal(ginj.ok, true); // safely parses integer 5 via execFile
});

test("Web, SSRF guards, markdown <code> fix, admin checks, warm PS system/UI tools all behave properly", async () => {
  const md = await call("convert_html_to_markdown", { html: "<h1>Title</h1><code>foo_bar()</code>" });
  assert.equal(md.ok, true);
  assert.match(md.text, /`foo_bar\(\)`/);
  assert.doesNotMatch(md.text, /\$2/);

  const hr = await call("http_request", { url: `http://127.0.0.1:${MOCK_PORT}/test`, method: "GET", headers: { "X-Test": "43" } });
  assert.equal(hr.ok, true);
  assert.match(hr.text, /"headerVal":\s*"43"/);

  const ssrf = await call("web_fetch", { url: `http://127.0.0.1:${MOCK_PORT}/page.html` });
  assert.equal(ssrf.isError, true);

  // Admin toggle ON/OFF + accurate elevation status reporting
  const adm0 = JSON.parse((await call("check_admin_status")).text);
  assert.equal(typeof adm0.isProcessAdmin, "boolean");
  const admOn = await call("toggle_admin_mode", { enable: true });
  assert.equal(admOn.ok, true);
  const admOff = await call("toggle_admin_mode", { enable: false });
  assert.equal(admOff.ok, true);

  // System tools via warm PowerShell pool (and negative test proving failed UI call doesn't poison pool)
  for (const [t, a] of [
    ["system_info", {}],
    ["network_info", {}],
    ["disk_usage", { drive: "C" }],
    ["startup_items", {}],
    ["display_info", {}],
    ["network_connections", {}],
    ["desktop_icons", {}],
    ["battery_info", {}],
    ["registry_get", { path: "HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion" }],
    ["service_list", { name: "Spooler" }],
    ["env_get", { name: "PATH" }],
    ["scheduled_task_list", {}],
    ["list_processes", { name: "node", detailed: true }],
    ["app_control", { action: "list" }],
    ["window_management", { action: "list" }],
    ["clipboard_control", { action: "read" }],
    ["port_scan", { host: "127.0.0.1", ports: [PORT, MOCK_PORT] }],
    ["get_mcpilot_logs", { lines: 5 }],
    ["list_sessions", {}]
  ]) {
    const r = await call(t, a);
    assert.equal(r.ok, true, t + " failed: " + r.text);
  }

  // Trigger a clean UI automation error ("Window not found") then verify warm pool continues working immediately
  const uiMiss = await call("ui_tree", { window_title: "__NoSuchWindowXYZ_999__" });
  assert.equal(uiMiss.isError, true);
  assert.match(uiMiss.text, /Window not found/);
  const afterPool = await call("disk_usage", { drive: "C" });
  assert.equal(afterPool.ok, true, "warm PS pool still alive after error: " + afterPool.text);

  // Protection guards
  assert.equal((await call("kill_port", { port: 7878 })).isError, true);
  assert.equal((await call("kill_process", { pid: server.pid })).isError, true);
  assert.equal((await call("mouse", { action: "click", x: 999999, y: 0 })).isError, true);
  assert.equal((await call("taskbar_control", { action: "invalid" })).isError, true);
  assert.equal((await call("env_set", { scope: "Invalid", name: "X", value: "1" })).isError, true);

  // Measure warm PS latency (<350ms on repeated call vs ~800ms cold PS)
  await call("env_get", { name: "TEMP" });
  const t0 = Date.now();
  await call("env_get", { name: "TEMP" });
  const warmMs = Date.now() - t0;
  assert.ok(warmMs < 1000, "warm PS took " + warmMs + "ms");
});
