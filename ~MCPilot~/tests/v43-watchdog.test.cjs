"use strict";
// MCPilot 4.3 Smart Watchdog chaos & self-healing suite.
// Uses isolated temp workspace, fake cloudflared binary, mock net probe, and dedicated ports.
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");

const ROOT = path.resolve(__dirname, "..");
const LAB = fs.mkdtempSync(path.join(os.tmpdir(), "mcpilot-v43-wd-"));
const net = require("node:net");
function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on("error", reject);
  });
}
const KEY = "wd-test-key-" + "x".repeat(40);
let MCP_PORT = 0, WD_PORT = 0, METRICS_PORT = 0, NET_PORT = 0;
const CTL = path.join(LAB, "fake-cf-control.json");
const FAKELOG = path.join(LAB, "fake-cf-starts.log");
const FAKECF = path.join(LAB, "fakecf-" + process.pid + ".exe");
const sleep = ms => new Promise(r => setTimeout(r, ms));

fs.mkdirSync(path.join(LAB, "fakehome", ".cloudflared"), { recursive: true });
fs.mkdirSync(path.join(LAB, "logs"), { recursive: true });
fs.copyFileSync(process.execPath, FAKECF);
fs.writeFileSync(path.join(LAB, "tunnel"), "setInterval(function(){}, 1 << 29);");
fs.writeFileSync(path.join(LAB, "cred.json"), "{}");
fs.writeFileSync(path.join(LAB, ".mcpilot-token"), KEY);
fs.writeFileSync(path.join(LAB, "fakehome", ".cloudflared", "config.yml"),
  "tunnel: 11111111-1111-1111-1111-111111111111\ncredentials-file: " + path.join(LAB, "cred.json") + "\ningress:\n  - service: http_status:404\n");

fs.writeFileSync(path.join(LAB, "fake-cf-preload.cjs"), [
  'const path = require("path"), fs = require("fs"), http = require("http");',
  'if (path.basename(process.execPath).toLowerCase().startsWith("fakecf-")) {',
  '  const ctl = () => { try { return JSON.parse(fs.readFileSync(process.env.FAKE_CF_CONTROL, "utf8")); } catch { return { mode: "ready" }; } };',
  '  const args = process.argv.slice(1); const arg = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : ""; };',
  '  const protocol = arg("--protocol"), metrics = arg("--metrics"); const t0 = Date.now();',
  '  fs.appendFileSync(process.env.FAKE_CF_LOG, new Date().toISOString() + " start protocol=" + protocol + " pid=" + process.pid + "\\n");',
  '  const [host, port] = metrics.split(":");',
  '  http.createServer((req, res) => {',
  '    const c = ctl(); const age = Date.now() - t0; let ready = false;',
  '    if (c.mode === "ready") ready = age > 400;',
  '    else if (c.mode === "slow") ready = age > (c.readyAfterMs || 4500);',
  '    else if (c.mode === "http2-blocked") ready = protocol === "quic" && age > 400;',
  '    res.writeHead(ready ? 200 : 503, { "Content-Type": "application/json" });',
  '    res.end(JSON.stringify({ status: ready ? 200 : 503, readyConnections: ready ? 4 : 0 }));',
  '  }).listen(Number(port), host);',
  '  setInterval(() => {}, 1 << 29);',
  '}'
].join("\n"));

const ctl = o => fs.writeFileSync(CTL, JSON.stringify(o));
const starts = () => { try { return fs.readFileSync(FAKELOG, "utf8").trim().split("\n").filter(Boolean); } catch { return []; } };
const incidents = () => { try { return fs.readFileSync(path.join(LAB, "logs", "incidents.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(JSON.parse); } catch { return []; } };
async function wdStatus() { try { const r = await fetch(`http://127.0.0.1:${WD_PORT}/status`, { signal: AbortSignal.timeout(2000) }); return await r.json(); } catch { return null; } }
async function waitFor(fn, ms) { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (await fn()) return true; } catch {} await sleep(350); } return false; }

let netSrv = null;
const netUp = () => new Promise(r => { netSrv = http.createServer((q, s) => s.end("ok")).listen(NET_PORT, "127.0.0.1", r); });
const netDown = () => new Promise(r => { if (!netSrv) return r(); try { netSrv.closeAllConnections(); } catch {} netSrv.close(() => { netSrv = null; r(); }); });
let wd = null;

function killTree(pid) {
  if (!pid) return;
  try { execFileSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch {}
}

after(async () => {
  try {
    const s = await wdStatus();
    if (s?.managedPids?.mcpilot) killTree(s.managedPids.mcpilot);
    if (s?.managedPids?.tunnel) killTree(s.managedPids.tunnel);
    const st = JSON.parse(fs.readFileSync(path.join(LAB, "logs", "supervisor.state.json"), "utf8"));
    if (st?.serverPid) killTree(st.serverPid);
    if (st?.tunnelPid) killTree(st.tunnelPid);
  } catch {}
  if (wd?.pid) killTree(wd.pid);
  try { execFileSync("taskkill.exe", ["/IM", path.basename(FAKECF), "/F"], { stdio: "ignore", windowsHide: true }); } catch {}
  await netDown();
  await sleep(300);
  try { fs.rmSync(LAB, { recursive: true, force: true }); } catch {}
});

test("watchdog v4.3: grace period, unready threshold, network pause, http2->quic fallback, canary, incidents, and orphan adoption", { timeout: 140000 }, async () => {
  MCP_PORT = await getFreePort();
  WD_PORT = await getFreePort();
  METRICS_PORT = await getFreePort();
  NET_PORT = await getFreePort();
  ctl({ mode: "ready" });
  await netUp();

  const env = {
    ...process.env,
    MCPILOT_TOKEN: KEY,
    MCPILOT_LOG_DIR: path.join(LAB, "logs"),
    MCPILOT_SERVER_FILE: path.join(ROOT, "mcpilot.cjs"),
    USERPROFILE: path.join(LAB, "fakehome"),
    MCPILOT_PORT: String(MCP_PORT),
    MCPILOT_WATCHDOG_PORT: String(WD_PORT),
    MCPILOT_CF_EXE: FAKECF,
    MCPILOT_CF_IMAGE: path.basename(FAKECF),
    MCPILOT_CF_CWD: LAB,
    MCPILOT_TUNNEL_METRICS: `127.0.0.1:${METRICS_PORT}`,
    MCPILOT_SUPERVISE_MS: "1000",
    MCPILOT_TUNNEL_GRACE_S: "5",
    MCPILOT_TUNNEL_UNREADY_S: "7",
    MCPILOT_NET_PROBE_URL: `http://127.0.0.1:${NET_PORT}/trace`,
    MCPILOT_CANARY_MS: "1500",
    NODE_OPTIONS: "--require " + path.join(LAB, "fake-cf-preload.cjs"),
    FAKE_CF_CONTROL: CTL,
    FAKE_CF_LOG: FAKELOG
  };

  wd = spawn(process.execPath, [path.join(ROOT, "watchdog.cjs")], { cwd: LAB, env, stdio: "ignore", windowsHide: true });

  // A1 + A2: boot & remain healthy without spurious restarts
  const okA = await waitFor(async () => { const s = await wdStatus(); return s?.tunnel?.everReady && s?.mcpilotHealthy; }, 25000);
  assert.ok(okA, "tunnel and server became ready");
  await sleep(3000);
  assert.equal(starts().length, 1, "no restarts while healthy");

  // B1 + B2: respects unready threshold (7s) & spaces restarts
  const nB = starts().length, tB = Date.now();
  ctl({ mode: "never" });
  await sleep(20000);
  const sB = starts().slice(nB).map(l => Date.parse(l.split(" ")[0]));
  assert.ok(sB.length === 0 || sB[0] - tB >= 6500, "not restarted before unready threshold: " + JSON.stringify(sB.map(t => t - tB)));
  assert.ok(sB.length <= 3, "restarts spaced out, count=" + sB.length);

  // C1: recovers when ready returns
  ctl({ mode: "ready" });
  assert.ok(await waitFor(async () => (await wdStatus())?.tunnel?.ready?.ok, 15000), "recovered when connections returned");

  // D1 + D2 + D3: pauses restarts while internet is down, recovers cleanly when internet returns
  const nD = starts().length;
  await netDown();
  ctl({ mode: "never" });
  await sleep(16000);
  assert.equal(starts().length, nD, "zero restarts while network is down");
  assert.ok(incidents().some(i => i.kind === "network-down"), "network-down incident recorded");

  await netUp();
  ctl({ mode: "ready" });
  const okD = await waitFor(async () => { const s = await wdStatus(); return s?.tunnel?.networkUp && s?.tunnel?.ready?.ok; }, 15000);
  assert.ok(okD, "network restored cleanly");
  assert.equal(starts().length, nD, "no restart when tunnel self-recovers after network returns");

  // E1: slow-starting tunnel is not killed within grace period (5s)
  ctl({ mode: "slow", readyAfterMs: 3800 });
  const nE = starts().length;
  let st = await wdStatus();
  killTree(st.managedPids.tunnel);
  const okE = await waitFor(async () => { const s = await wdStatus(); return s?.tunnel?.ready?.ok && starts().length === nE + 1; }, 20000);
  if (!okE) {
    const logTail = fs.existsSync(path.join(LAB, "logs", "watchdog.log")) ? fs.readFileSync(path.join(LAB, "logs", "watchdog.log"), "utf8").split("\n").slice(-20).join("\n") : "";
    assert.ok(okE, "slow tunnel survived startup grace period; nE=" + nE + " starts=" + starts().length + " status=" + JSON.stringify(await wdStatus()) + "\nLOG:\n" + logTail);
  }

  // F1: http2 blocked -> automatic switch to quic
  ctl({ mode: "http2-blocked" });
  const nF = starts().length;
  st = await wdStatus();
  killTree(st.managedPids.tunnel);
  const okF = await waitFor(async () => { const s = await wdStatus(); return s?.tunnel?.protocol === "quic" && s?.tunnel?.ready?.ok; }, 65000);
  const protos = starts().slice(nF).map(l => /protocol=(\S+)/.exec(l)[1]);
  assert.ok(okF, "switched from http2 to quic, seq=" + protos.join(","));

  // G1: canary measured end-to-end tool call path (ping)
  const okG = await waitFor(async () => {
    const s = await wdStatus();
    return s?.tunnel?.canary?.ok === true && s?.tunnel?.canary?.fails === 0 && s?.tunnel?.canary?.ewmaMs > 0;
  }, 10000);
  assert.ok(okG, "tool-path canary recorded ewmaMs > 0");

  // H1: incidents log contains all expected event kinds
  const kinds = new Set(incidents().map(i => i.kind));
  for (const k of ["tunnel-ready", "tunnel-restart", "network-down", "network-up", "protocol-switch"]) {
    assert.ok(kinds.has(k), "missing incident kind: " + k + " (saw " + [...kinds].join(",") + ")");
  }

  // I1: Orphan adoption when watchdog process restarts cleanly while children remain alive
  const prePidServer = (await wdStatus()).managedPids.mcpilot;
  const prePidTunnel = (await wdStatus()).managedPids.tunnel;
  assert.ok(prePidServer && prePidTunnel);
  try { execFileSync("taskkill.exe", ["/PID", String(wd.pid), "/F"], { stdio: "ignore", windowsHide: true }); } catch {}
  await sleep(350);
  wd = spawn(process.execPath, [path.join(ROOT, "watchdog.cjs")], { cwd: LAB, env, stdio: "ignore", windowsHide: true });
  const adoptedOk = await waitFor(async () => {
    const s = await wdStatus();
    return s && s.adoptedPids?.mcpilot === prePidServer && s.adoptedPids?.tunnel === prePidTunnel && s.mcpilotHealthy && s.tunnel?.ready?.ok;
  }, 25000);
  assert.ok(adoptedOk, "restarted watchdog adopted its existing orphaned server & tunnel cleanly; status=" + JSON.stringify(await wdStatus()));
});
