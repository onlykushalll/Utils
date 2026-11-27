"use strict";
// MCPilot 4.2 tests. Run from the project folder:  node --test tests/v42.test.cjs
// Own throwaway server, policy file, undo vault and logs in a temp folder; never touches your real instance.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "mcpilot-v42-"));
const PROTECTED = path.join(TMP, "protected");
fs.mkdirSync(PROTECTED);
fs.writeFileSync(path.join(PROTECTED, "keep.txt"), "keep");
fs.writeFileSync(path.join(TMP, "policy.json"), JSON.stringify({ protectedPaths: [PROTECTED], maxRunning: 2 }));
process.env.MCPILOT_POLICY_FILE = path.join(TMP, "policy.json");
process.env.MCPILOT_HOME = path.join(TMP, "home");
const rt = require(path.join(ROOT, "mcpilot-runtime.cjs"));

const KEY = "test-key-" + "k".repeat(40);
const PORT = 20000 + Math.floor(Math.random() * 20000);
const BASE = "http://127.0.0.1:" + PORT;
const AUTH = { Authorization: "Bearer " + KEY };
const sleep = ms => new Promise(r => setTimeout(r, ms));
let server;

async function tool(name, args) {
  const r = await fetch(BASE + "/api/call", { method: "POST", headers: { "Content-Type": "application/json", ...AUTH }, body: JSON.stringify({ tool: name, args }) });
  const j = await r.json();
  return { text: String(j.content ?? j.error ?? ""), isError: j.ok === false || !!j.isError };
}
function vaultFiles() {
  const root = path.join(TMP, "home", "MCPilot", "undo");
  const out = [];
  try { for (const d of fs.readdirSync(root)) for (const f of fs.readdirSync(path.join(root, d))) if (!f.endsWith(".json")) out.push(path.join(root, d, f)); } catch {}
  return out;
}

before(async () => {
  server = spawn(process.execPath, [path.join(ROOT, "mcpilot.cjs"), "--http", "--port", String(PORT)], {
    cwd: ROOT, stdio: "ignore", windowsHide: true,
    env: { ...process.env, MCPILOT_TOKEN: KEY, MCPILOT_LOG_DIR: path.join(TMP, "logs") }
  });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(BASE + "/health")).ok) return; } catch {} await sleep(250); }
  throw new Error("server did not start");
});
after(() => { try { server.kill(); } catch {} try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {} });

test("pathPolicy refuses catastrophic targets and allows normal ones", () => {
  assert.match(rt.pathPolicy("delete", "C:\\"), /drive root/);
  assert.match(rt.pathPolicy("delete", (process.env.SystemRoot || "C:\\Windows") + "\\System32\\drivers\\etc\\hosts"), /Refused/);
  assert.match(rt.pathPolicy("delete", os.homedir()), /protected folder/);
  assert.match(rt.pathPolicy("delete", path.join(os.homedir(), ".ssh", "id_rsa")), /credentials/);
  assert.match(rt.pathPolicy("delete", PROTECTED), /protected folder/);
  assert.equal(rt.pathPolicy("delete", path.join(PROTECTED, "keep.txt")), null);
  assert.equal(rt.pathPolicy("delete", path.join(TMP, "x.txt")), null);
});

test("commandPolicy blocks catastrophic commands, not everyday ones", () => {
  for (const bad of ["Format-Volume -DriveLetter E", "rd /s /q C:\\", "Remove-Item C:\\ -Recurse -Force", "Remove-Item -Recurse -Force C:\\Windows", "vssadmin delete shadows /all", "taskkill /f /im lsass.exe", "diskpart /s clean.txt && echo clean"]) {
    assert.match(String(rt.commandPolicy(bad)), /Refused/, bad);
  }
  for (const good of ["Remove-Item -Recurse -Force C:\\tmp\\build", "Get-ChildItem C:\\ -Recurse | Measure-Object", "git clean -fdx", "rd /s /q build", "Format-Table -AutoSize", "Stop-Process -Name notepad", "del C:\\tmp\\x.txt", "Get-ChildItem C:\\Users"]) {
    assert.equal(rt.commandPolicy(good), null, good);
  }
});

test("static-key allowlist: log-only by default, enforce on request, loopback and OAuth exempt", () => {
  const env = { isLoopback: ip => ip === "127.0.0.1", log: () => {}, policy: { mode: "enforce", cidrs: ["203.0.113.0/24", "2001:db8::/32"] } };
  const ctx = { type: "static", scopes: ["read"] };
  assert.equal(rt.applyStaticKeyPolicy(ctx, "203.0.113.9", env), ctx);
  assert.equal(rt.applyStaticKeyPolicy(ctx, "::ffff:203.0.113.9", env), ctx);
  assert.equal(rt.applyStaticKeyPolicy(ctx, "2001:db8::5", env), ctx);
  assert.equal(rt.applyStaticKeyPolicy(ctx, "198.51.100.7", env), null);
  assert.equal(rt.applyStaticKeyPolicy(ctx, "127.0.0.1", env), ctx);
  assert.equal(rt.applyStaticKeyPolicy({ type: "oauth" }, "198.51.100.7", env).type, "oauth");
  env.policy.mode = "log";
  assert.equal(rt.applyStaticKeyPolicy(ctx, "198.51.100.7", env), ctx);
  env.policy.cidrs = [];
  assert.equal(rt.applyStaticKeyPolicy(ctx, "198.51.100.7", env), ctx);
});

test("delete_file refuses a protected folder and keeps it; MCPilot's own PID and ports are protected", async () => {
  const r = await tool("delete_file", { path: PROTECTED, recursive: true });
  assert.equal(r.isError, true);
  assert.match(r.text, /Refused/);
  assert.ok(fs.existsSync(path.join(PROTECTED, "keep.txt")));
  const k = await tool("kill_process", { pid: server.pid });
  assert.equal(k.isError, true);
  assert.match(k.text, /Refused/);
  assert.match((await tool("kill_port", { port: 7878 })).text, /Refused/);
});

test("write_file, edit_block and delete_file leave undo snapshots with the previous content", async () => {
  const f = path.join(TMP, "a.txt");
  assert.equal((await tool("write_file", { path: f, content: "v1" })).isError, false);
  const w = await tool("write_file", { path: f, content: "v2" });
  assert.match(w.text, /undo snapshot/);
  assert.equal((await tool("edit_block", { file_path: f, old_string: "v2", new_string: "v3" })).isError, false);
  const d = await tool("delete_file", { path: f });
  assert.match(d.text, /undo snapshot/);
  const contents = vaultFiles().filter(p => p.endsWith("-a.txt")).map(p => fs.readFileSync(p, "utf8")).sort();
  assert.deepEqual(contents, ["v1", "v2", "v3"]);
});

test("PowerShell scripts may start with param()/#requires/using; exit codes and unicode survive", async () => {
  assert.equal((await tool("powershell_run", { command: "param([string]$x = 'ok')\nWrite-Output $x" })).text.trim(), "ok");
  assert.equal((await tool("powershell_run", { command: "#requires -Version 3\nWrite-Output 'req'" })).text.trim(), "req");
  assert.equal((await tool("powershell_run", { command: "using namespace System.Text\n[Encoding]::UTF8.GetByteCount('x')" })).text.trim(), "1");
  const c = await tool("powershell_run", { command: "exit 4" });
  assert.equal(c.isError, true);
  assert.match(c.text, /exit code 4/);
  assert.equal((await tool("powershell_run", { command: "throw 'boom'" })).isError, true);
  assert.equal((await tool("powershell_run", { command: "Write-Output ('a' + [char]0x2192)" })).text.trim(), "a\u2192");
});

test("running-process cap (policy maxRunning=2)", async () => {
  const pids = [];
  for (let i = 0; i < 2; i++) { const r = await tool("start_process", { command: "Start-Sleep 25", timeout_ms: 300 }); assert.equal(r.isError, false, r.text); pids.push(Number(/PID (\d+)/.exec(r.text)[1])); }
  const third = await tool("start_process", { command: "Start-Sleep 25", timeout_ms: 300 });
  assert.equal(third.isError, true);
  assert.match(third.text, /Too many running processes/);
  for (const pid of pids) await tool("force_terminate", { pid });
});

test("?profile=core returns a short tool list; the default list is unchanged", async () => {
  const list = async q => (await (await fetch(BASE + "/mcp" + q, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...AUTH }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) })).json()).result.tools.map(t => t.name);
  const core = await list("?profile=core");
  const all = await list("");
  assert.ok(core.length >= 15 && core.length <= 40, "core=" + core.length);
  assert.ok(core.some(n => /execute_command$/.test(n)));
  assert.ok(all.length >= 90, "all=" + all.length);
});

test("audit log has a call and a done record per tool call; /health shows build and stats on loopback", async () => {
  const r = await tool("execute_command", { command: "Write-Output audit42" });
  assert.equal(r.isError, false);
  await sleep(300);
  const day = new Date().toISOString().slice(0, 10);
  const lines = fs.readFileSync(path.join(TMP, "logs", "audit-" + day + ".jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  const call = lines.filter(l => l.ev === "call" && l.tool === "execute_command").pop();
  const done = lines.find(l => l.ev === "done" && call && l.id === call.id);
  assert.ok(call && done && done.ok === true && typeof done.ms === "number");
  assert.match(call.args.command, /audit42/);
  const h = await (await fetch(BASE + "/health")).json();
  assert.match(String(h.build), /^4\.[23]\.\d+$/);
  assert.ok(h.stats && typeof h.stats.rssMB === "number" && typeof h.stats.lagP99ms === "number");
});

test("tree_view works and list_directory caps huge folders", async () => {
  const big = path.join(TMP, "big");
  fs.mkdirSync(path.join(big, "sub"), { recursive: true });
  for (let i = 0; i < 2300; i++) fs.writeFileSync(path.join(big, "f" + i + ".txt"), "");
  const t = await tool("tree_view", { path: path.join(TMP, "protected") });
  assert.equal(t.isError, false, t.text);
  const l = await tool("list_directory", { path: big, depth: 1 });
  assert.match(l.text, /listing truncated at 2000 entries/);
});
