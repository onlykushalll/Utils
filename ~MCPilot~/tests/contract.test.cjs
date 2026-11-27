"use strict";
// MCPilot 4.1 contract tests. Run from the project folder:  node --test tests/contract.test.cjs
// Starts its own server (random port, temp log dir, throwaway key); never touches your real instance, logs or token.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");

const KEY = "test-key-" + "k".repeat(40);
const PORT = 20000 + Math.floor(Math.random() * 20000);
const BASE = "http://127.0.0.1:" + PORT;
const ROOT = path.resolve(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "mcpilot-test-"));
const AUTH = { Authorization: "Bearer " + KEY };
const sleep = ms => new Promise(r => setTimeout(r, ms));
let server;

function rpc(method, params, id = 1) {
  return fetch(BASE + "/mcp", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...AUTH }, body: JSON.stringify({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method, params }) });
}
async function tool(name, args) {
  const r = await fetch(BASE + "/api/call", { method: "POST", headers: { "Content-Type": "application/json", ...AUTH }, body: JSON.stringify({ tool: name, args }) });
  const j = await r.json();
  return { text: String(j.content ?? j.error ?? ""), isError: j.ok === false || !!j.isError, status: r.status };
}

before(async () => {
  server = spawn(process.execPath, [path.join(ROOT, "mcpilot.cjs"), "--http", "--port", String(PORT)], {
    cwd: ROOT, stdio: "ignore", windowsHide: true,
    env: { ...process.env, MCPILOT_TOKEN: KEY, MCPILOT_LOG_DIR: path.join(TMP, "logs"), MCPILOT_SSE_KEEPALIVE_MS: "700", MCPILOT_SSE_SWITCH_MS: "1500" }
  });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(BASE + "/health")).ok) return; } catch {} await sleep(250); }
  throw new Error("server did not start");
});
after(() => { try { server.kill(); } catch {} try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {} });

test("health is public; unauthenticated /mcp is 401 with an OAuth discovery hint", async () => {
  assert.equal((await fetch(BASE + "/health")).status, 200);
  const r = await fetch(BASE + "/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(r.status, 401);
  assert.match(r.headers.get("www-authenticate") || "", /Bearer/i);
});

test("notifications (incl. notifications/cancelled) get 202 and no body", async () => {
  for (const m of ["notifications/initialized", "notifications/cancelled"]) {
    const r = await rpc(m, {}, null);
    assert.equal(r.status, 202, m);
    assert.equal(await r.text(), "");
  }
});

test("initialize only advertises what exists; prototype names are not tools", async () => {
  const init = await (await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } })).json();
  assert.equal(init.result.capabilities.resources.subscribe, undefined);
  assert.equal(init.result.capabilities.logging, undefined);
  const list = await (await rpc("tools/list", {})).json();
  assert.ok(list.result.tools.length >= 90);
  for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    const j = await (await rpc("tools/call", { name, arguments: {} })).json();
    assert.ok(j.error || (j.result && j.result.isError), name + " must not run");
  }
});

test("binds to loopback only (no LAN exposure, no LAN auto sign-in)", async () => {
  const lan = Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === "IPv4" && !i.internal).map(i => i.address);
  for (const addr of lan) {
    const result = await new Promise(resolve => {
      const s = net.connect({ host: addr, port: PORT, timeout: 2000 });
      s.on("connect", () => { s.destroy(); resolve("open"); });
      s.on("error", e => resolve(e.code));
      s.on("timeout", () => { s.destroy(); resolve("timeout"); });
    });
    assert.notEqual(result, "open", "port " + PORT + " is reachable on " + addr);
  }
});

test("idle keep-alive sockets survive 7s (Node's 5s default caused 502s behind cloudflared)", async () => {
  const sock = net.connect(PORT, "127.0.0.1");
  let closed = false;
  sock.on("close", () => { closed = true; });
  sock.on("end", () => { closed = true; });
  await new Promise(r => sock.once("connect", r));
  sock.write("GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n");
  await new Promise(r => sock.once("data", r));
  await sleep(7000);
  assert.equal(closed, false);
  sock.destroy();
});

test("execute_command: PowerShell by default, cmd syntax auto-detected, exit codes reported", async () => {
  const a = await tool("execute_command", { command: "$PSVersionTable.PSVersion.Major" });
  assert.equal(a.isError, false, a.text);
  assert.equal(a.text.trim(), "5");
  const b = await tool("execute_command", { command: "echo %OS% && echo ok" });
  assert.match(b.text, /Windows_NT/);
  assert.match(b.text, /ok/);
  const c = await tool("execute_command", { command: "exit 3" });
  assert.equal(c.isError, true);
  assert.match(c.text, /exit code 3/);
});

test("unicode survives in both directions", async () => {
  const a = await tool("powershell_run", { command: "Write-Output ('a' + [char]0x2192 + 'b')" });
  assert.equal(a.text.trim(), "a\u2192b");
  const b = await tool("powershell_run", { command: "Write-Output 'x\u2192y'" });
  assert.equal(b.text.trim(), "x\u2192y");
});

test("long commands become background sessions and their output stays readable after exit", async () => {
  const a = await tool("execute_command", { command: "Start-Sleep 3; Write-Output done-marker", soft_timeout_ms: 1200 });
  assert.match(a.text, /Still running/);
  const pid = Number(/PID (\d+)/.exec(a.text)[1]);
  const b = await tool("read_process_output", { pid, timeout_ms: 10000 });
  assert.match(b.text, /done-marker/);
  assert.match(b.text, /finished: exit code 0/);
  const c = await tool("read_process_output", { pid, timeout_ms: 100 });
  assert.equal(c.isError, false, c.text);
  assert.match(c.text, /finished/);
});

test("force_terminate kills the whole process tree", async () => {
  const a = await tool("start_process", { command: "& powershell.exe -NoProfile -Command \"Start-Sleep 141\"; Write-Output after", timeout_ms: 1500 });
  const pid = Number(/PID (\d+)/.exec(a.text)[1]);
  const k = await tool("force_terminate", { pid });
  assert.match(k.text, /Terminated/);
  await sleep(800);
  const left = await tool("execute_command", { command: "(Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.CommandLine -match 'Start-Sleep 141' }).Count" });
  assert.equal(left.text.trim(), "0");
});

test("edit_block: LF multi-line old_string works on a CRLF file; replace_file_content keeps $ literal", async () => {
  const f = path.join(TMP, "crlf.txt");
  fs.writeFileSync(f, "a\r\nline1\r\nline2\r\nz\r\n");
  const r = await tool("edit_block", { file_path: f, old_string: "line1\nline2", new_string: "X\nY$&" });
  assert.equal(r.isError, false, r.text);
  assert.equal(fs.readFileSync(f, "utf8"), "a\r\nX\r\nY$&\r\nz\r\n");
  assert.equal((await tool("edit_block", { file_path: f, old_string: "nope", new_string: "x" })).isError, true);
  const g = path.join(TMP, "dollar.txt");
  fs.writeFileSync(g, "x TARGET y");
  await tool("replace_file_content", { path: g, target: "TARGET", replacement: "$& $1 $$" });
  assert.equal(fs.readFileSync(g, "utf8"), "x $& $1 $$ y");
});

test("read_files caps big files and says how to continue", async () => {
  const f = path.join(TMP, "big.txt");
  fs.writeFileSync(f, "line\n".repeat(80000));
  const r = await tool("read_files", { paths: [f] });
  assert.match(r.text, /TRUNCATED at byte \d+ of 400000/);
  assert.ok(r.text.length < 95000, "length " + r.text.length);
});

test("dns_lookup works even when c-ares cannot reach the system resolver", async () => {
  const r = await tool("dns_lookup", { host: "example.com" });
  assert.equal(r.isError, false, r.text);
});

test("long tool calls stream keep-alive comments to SSE-capable clients", async () => {
  const r = await rpc("tools/call", { name: "execute_command", arguments: { command: "Start-Sleep 4; Write-Output streamed-ok", soft_timeout_ms: 30000 } });
  assert.match(r.headers.get("content-type") || "", /text\/event-stream/);
  const body = await r.text();
  assert.match(body, /: keepalive/);
  assert.match(body, /event: message/);
  assert.match(body, /streamed-ok/);
});

test("GET /mcp stream sends keep-alive comments", async () => {
  const got = await new Promise((resolve, reject) => {
    const req = http.get(BASE + "/mcp", { headers: { Accept: "text/event-stream", ...AUTH } }, res => {
      let s = "";
      res.on("data", d => { s += d; });
      setTimeout(() => { req.destroy(); resolve(s); }, 2500);
    });
    req.on("error", reject);
  });
  assert.match(got, /: keepalive/);
});

test("every tool call is written to the audit log", async () => {
  await tool("execute_command", { command: "Write-Output audit-me" });
  const log = fs.readFileSync(path.join(TMP, "logs", "mcpilot.log"), "utf8");
  assert.match(log, /TOOL_AUDIT/);
});
