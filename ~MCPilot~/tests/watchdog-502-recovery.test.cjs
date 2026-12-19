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
const LAB = fs.mkdtempSync(path.join(os.tmpdir(), "mcpilot-wd-502-"));
const KEY = "wd-502-key-" + "y".repeat(40);
const FAKECF = path.join(LAB, "fakecf-" + process.pid + ".exe");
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
fs.writeFileSync(
  path.join(LAB, "fakehome", ".cloudflared", "config.yml"),
  "tunnel: 22222222-2222-2222-2222-222222222222\ncredentials-file: " + path.join(LAB, "cred.json") + "\nprotocol: quic\ningress:\n  - hostname: test.example.com\n    service: http://127.0.0.1:7878\n  - service: http_status:404\n"
);

fs.writeFileSync(path.join(LAB, "fake-cf-preload.cjs"), [
  'const path = require("path"), fs = require("fs"), http = require("http");',
  'if (path.basename(process.execPath).toLowerCase().startsWith("fakecf-")) {',
  '  const args = process.argv.slice(1); const arg = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : ""; };',
  '  const protocol = arg("--protocol"), metrics = arg("--metrics"), grace = arg("--grace-period");',
  '  fs.appendFileSync(process.env.FAKE_CF_LOG, JSON.stringify({ t: Date.now(), pid: process.pid, protocol, metrics, grace }) + "\\n");',
  '  const [host, port] = metrics.split(":");',
  '  http.createServer((req, res) => {',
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

function killTree(pid) {
  if (!pid) return;
  try { execFileSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch {}
}

async function wdStatus() {
  try {
    const r = await fetch(`http://127.0.0.1:${WD_PORT}/status`, {
      headers: { Authorization: "Bearer " + KEY },
      signal: AbortSignal.timeout(2000)
    });
    return await r.json();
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

test("watchdog honors protocol: quic config, handles edge 502 with rapid protocol failover & zero-gap rollover", { timeout: 45000 }, async () => {
  const [mcpPort, wdPort, metricsBase, _altMetricsReserved, netPort, pubPort] = await getFreePorts(6);
  WD_PORT = wdPort;
  let pubCode = 200;

  netSrv = http.createServer((q, s) => s.end("ok"));
  await new Promise(r => netSrv.listen(netPort, "127.0.0.1", r));

  pubSrv = http.createServer((q, s) => {
    s.writeHead(pubCode, { "Content-Type": "application/json" });
    s.end(JSON.stringify({ status: pubCode === 200 ? "ok" : "bad_gateway" }));
  });
  await new Promise(r => pubSrv.listen(pubPort, "127.0.0.1", r));

  const env = {
    ...process.env,
    MCPILOT_TOKEN: KEY,
    MCPILOT_LOG_DIR: path.join(LAB, "logs"),
    MCPILOT_SERVER_FILE: path.join(ROOT, "mcpilot.cjs"),
    USERPROFILE: path.join(LAB, "fakehome"),
    MCPILOT_PORT: String(mcpPort),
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
    const s = await wdStatus();
    return s?.mcpilotHealthy && s?.tunnel?.everReady && s?.tunnel?.protocol === "quic";
  }, 15000);
  if (!booted) {
    const wdLog = fs.existsSync(path.join(LAB, "logs", "watchdog.log")) ? fs.readFileSync(path.join(LAB, "logs", "watchdog.log"), "utf8") : "(no watchdog.log)";
    const cfLog = fs.existsSync(FAKELOG) ? fs.readFileSync(FAKELOG, "utf8") : "(no fake-cf.log)";
    assert.ok(booted, "booted initially with config.yml protocol: quic\nSTATUS=" + JSON.stringify(await wdStatus()) + "\nWD_LOG:\n" + wdLog + "\nCF_LOG:\n" + cfLog);
  }

  const startLines = () => fs.readFileSync(FAKELOG, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
  const firstRun = startLines();
  assert.equal(firstRun[0].protocol, "quic");
  assert.equal(firstRun[0].grace, "5s");
  const initialPid = firstRun[0].pid;

  // Inject Cloudflare Edge 502 while local uplink remains healthy; confirm rapid handover & protocol switch without waiting 180s
  pubCode = 502;
  const switched = await waitFor(async () => {
    const s = await wdStatus();
    return s?.tunnel?.protocol === "http2" && s?.managedPids?.tunnel && s.managedPids.tunnel !== initialPid;
  }, 20000);
  assert.ok(switched, "watchdog failed over rapidly on confirmed Edge 502");

  pubCode = 200;
  const runs = startLines();
  assert.ok(runs.length >= 2, "spawned rollover child");
  assert.equal(runs[1].protocol, "http2");
  assert.equal(runs[1].metrics, `127.0.0.1:${metricsBase + 1}`, "rollover used alternate metrics port before stopping old child");

  const readIncidents = () => {
    try { return fs.readFileSync(path.join(LAB, "logs", "incidents.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(JSON.parse); }
    catch { return []; }
  };
  await waitFor(() => readIncidents().some(i => i.kind === "tunnel-rollover"), 5000);
  const incidents = readIncidents();
  assert.ok(incidents.some(i => i.kind === "tunnel-rollover"), "recorded zero-gap tunnel-rollover incident");
  assert.ok(incidents.some(i => i.kind === "protocol-switch" && i.from === "quic" && i.to === "http2"), "recorded protocol failover on edge 502");
});
