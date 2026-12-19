"use strict";
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn, execFileSync } = require("node:child_process");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const { createPeerService } = require("../src/peer.cjs");

const ROOT = path.resolve(__dirname, "..");
const SLEEP = ms => new Promise(r => setTimeout(r, ms));
const CLEANUP_DIRS = [];
const CLEANUP_PIDS = [];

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

function killTree(pid) {
  if (!pid) return;
  try { execFileSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch {}
}

async function waitFor(fn, ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { if (await fn()) return true; } catch {}
    await SLEEP(200);
  }
  return false;
}

after(() => {
  for (const pid of CLEANUP_PIDS) killTree(pid);
  for (const dir of CLEANUP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test("Peer client auto-heals GET/idempotent requests on transient 502 & ECONNRESET without duplicating mutating POSTs", async () => {
  const [port] = await getFreePorts(1);
  let healthHits = 0;
  let resetHits = 0;
  let postHits = 0;
  const srv = http.createServer((req, res) => {
    if (req.url === "/health") {
      healthHits += 1;
      if (healthHits === 1) {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("Bad Gateway");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", attempt: healthHits }));
      return;
    }
    if (req.url === "/api/tools") {
      resetHits += 1;
      if (resetHits === 1) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ tools: [] }));
      return;
    }
    if (req.url === "/api/call" && req.method === "POST") {
      postHits += 1;
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "transient upstream 502" }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(r => srv.listen(port, "127.0.0.1", r));

  try {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mcpilot-peer-heal-"));
    CLEANUP_DIRS.push(tmp);
    const peer = createPeerService({
      peerProfileFile: path.join(tmp, ".mcpilot-peer.json"),
      isPrivateNetworkIp: () => false,
      safeEqual: (a, b) => a === b,
      hashFile: async () => "",
      replaceFileAtomically: (s, d) => fs.renameSync(s, d),
      ok: t => ({ ok: true, content: [{ type: "text", text: t }] }),
      err: t => ({ ok: false, isError: true, content: [{ type: "text", text: t }] })
    });
    const profile = { url: `http://127.0.0.1:${port}`, token: "test-peer-token-1234", label: "PC2" };

    const h = await peer.peerRequest(profile, "health", { timeoutMs: 8000 });
    assert.equal(h.status, "ok");
    assert.equal(healthHits, 2);

    const t = await peer.peerRequest(profile, "api/tools", { timeoutMs: 8000 });
    assert.deepEqual(t.tools, []);
    assert.equal(resetHits, 2);

    await assert.rejects(
      () => peer.peerRequest(profile, "api/call", { method: "POST", body: { tool: "write_file" }, timeoutMs: 5000 }),
      /transient upstream 502/
    );
    assert.equal(postHits, 1, "Non-idempotent POST must not auto-retry");

    const tel = peer.getPeerTelemetry();
    assert.ok(tel.retries >= 2);
    assert.ok(tel.transientErrors >= 3);
  } finally {
    try { srv.closeAllConnections(); srv.close(); } catch {}
  }
});

test("Watchdog holds tunnel steady when origin is down on 502 and blocks duplicate watchdog child spawn", { timeout: 45000 }, async () => {
  const LAB = fs.mkdtempSync(path.join(os.tmpdir(), "mcpilot-wd-heal-"));
  CLEANUP_DIRS.push(LAB);
  const KEY = "wd-heal-key-" + "z".repeat(40);
  const FAKECF = path.join(LAB, `fakecf-heal-${process.pid}.exe`);
  const FAKELOG = path.join(LAB, "fake-cf.log");
  const BROKEN_SRV = path.join(LAB, "broken-server.cjs");
  const [mcpPort, wdPort, metricsBase, _altMetrics, netPort, pubPort] = await getFreePorts(6);

  fs.mkdirSync(path.join(LAB, "fakehome", ".cloudflared"), { recursive: true });
  fs.mkdirSync(path.join(LAB, "logs"), { recursive: true });
  fs.copyFileSync(process.execPath, FAKECF);
  fs.writeFileSync(path.join(LAB, "tunnel"), "setInterval(function(){}, 1 << 29);");
  fs.writeFileSync(path.join(LAB, ".mcpilot-token"), KEY);
  fs.writeFileSync(path.join(LAB, "cred.json"), "{}");
  fs.writeFileSync(BROKEN_SRV, "process.exit(1);\n");
  fs.writeFileSync(
    path.join(LAB, "fakehome", ".cloudflared", "config.yml"),
    `tunnel: 33333333-3333-3333-3333-333333333333\ncredentials-file: ${path.join(LAB, "cred.json")}\nprotocol: http2\ningress:\n  - hostname: heal.example.com\n    service: http://127.0.0.1:${mcpPort}\n  - service: http_status:404\n`
  );
  fs.writeFileSync(path.join(LAB, "fake-cf-preload.cjs"), [
    'const path = require("path"), fs = require("fs"), http = require("http");',
    'if (path.basename(process.execPath).toLowerCase().startsWith("fakecf-heal-")) {',
    '  const args = process.argv.slice(1); const arg = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : ""; };',
    '  const protocol = arg("--protocol"), metrics = arg("--metrics");',
    '  fs.appendFileSync(process.env.FAKE_CF_LOG, JSON.stringify({ t: Date.now(), pid: process.pid, protocol, metrics }) + "\\n");',
    '  const [host, port] = metrics.split(":");',
    '  http.createServer((req, res) => {',
    '    res.writeHead(200, { "Content-Type": "application/json" });',
    '    res.end(JSON.stringify({ status: 200, readyConnections: 4 }));',
    '  }).listen(Number(port), host);',
    '  setInterval(() => {}, 1 << 29);',
    '}'
  ].join("\n"));

  const netSrv = http.createServer((q, s) => s.end("ok"));
  const pubSrv = http.createServer((q, s) => {
    s.writeHead(502, { "Content-Type": "application/json" });
    s.end(JSON.stringify({ status: "bad_gateway" }));
  });
  await new Promise(r => netSrv.listen(netPort, "127.0.0.1", r));
  await new Promise(r => pubSrv.listen(pubPort, "127.0.0.1", r));

  let wd1 = null;
  let wd2 = null;
  const env = {
    ...process.env,
    MCPILOT_TOKEN: KEY,
    MCPILOT_LOG_DIR: path.join(LAB, "logs"),
    MCPILOT_SERVER_FILE: BROKEN_SRV,
    USERPROFILE: path.join(LAB, "fakehome"),
    MCPILOT_PORT: String(mcpPort),
    MCPILOT_WATCHDOG_PORT: String(wdPort),
    MCPILOT_CF_EXE: FAKECF,
    MCPILOT_CF_IMAGE: path.basename(FAKECF),
    MCPILOT_CF_CWD: LAB,
    MCPILOT_TUNNEL_METRICS: `127.0.0.1:${metricsBase}`,
    MCPILOT_SUPERVISE_MS: "800",
    MCPILOT_TUNNEL_GRACE_S: "2",
    MCPILOT_TUNNEL_UNREADY_S: "5",
    MCPILOT_NET_PROBE_URL: `http://127.0.0.1:${netPort}/trace`,
    MCPILOT_PUBLIC_PROBE_URL: `http://127.0.0.1:${pubPort}/health`,
    NODE_OPTIONS: "--require " + path.join(LAB, "fake-cf-preload.cjs"),
    FAKE_CF_LOG: FAKELOG
  };

  try {
    wd1 = spawn(process.execPath, [path.join(ROOT, "watchdog.cjs")], { cwd: LAB, env, stdio: "ignore", windowsHide: true });
    CLEANUP_PIDS.push(wd1.pid);

    let lastStatus = null;
    const ready = await waitFor(async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${wdPort}/status`, { headers: { Authorization: "Bearer " + KEY }, signal: AbortSignal.timeout(1500) });
        lastStatus = await r.json();
        return lastStatus?.tunnel?.everReady && (lastStatus?.healing?.originDownSkips || 0) >= 1;
      } catch { return false; }
    }, 15000);
    if (!ready) {
      const wdLog = fs.existsSync(path.join(LAB, "logs", "watchdog.log")) ? fs.readFileSync(path.join(LAB, "logs", "watchdog.log"), "utf8") : "(no log)";
      assert.ok(ready, "watchdog booted tunnel and detected origin down while edge returned 502; status=" + JSON.stringify(lastStatus) + "\nLOG:\n" + wdLog);
    }

    await SLEEP(2200);
    const status = await (await fetch(`http://127.0.0.1:${wdPort}/status`, { headers: { Authorization: "Bearer " + KEY } })).json();
    if (status?.managedPids?.tunnel) CLEANUP_PIDS.push(status.managedPids.tunnel);
    assert.equal(status.tunnel.protocol, "http2", "must NOT switch protocol when local origin is offline");
    assert.equal(status.healing.holdingTunnel, true);
    assert.ok(["holding-tunnel", "backoff"].includes(status.healing.mode));
    assert.ok(status.healing.originDownSkips >= 1);

    const cfRuns = fs.readFileSync(FAKELOG, "utf8").trim().split("\n").filter(Boolean);
    assert.equal(cfRuns.length, 1, "tunnel must NOT be restarted or rolled over while origin is down");

    const incLines = fs.readFileSync(path.join(LAB, "logs", "incidents.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
    assert.equal(incLines.some(i => i.kind === "protocol-switch"), false, "no spurious protocol-switch when origin down");
    assert.equal(incLines.some(i => i.kind === "tunnel-rollover"), false, "no spurious tunnel-rollover when origin down");

    // Duplicate watchdog spawn check: must exit cleanly due to EADDRINUSE without spawning another tunnel/server
    wd2 = spawn(process.execPath, [path.join(ROOT, "watchdog.cjs")], { cwd: LAB, env, stdio: "ignore", windowsHide: true });
    const wd2Exit = await new Promise(resolve => {
      const timer = setTimeout(() => resolve("timeout"), 8000);
      wd2.once("exit", code => { clearTimeout(timer); resolve(code); });
    });
    assert.notEqual(wd2Exit, "timeout", "duplicate watchdog exited rather than running concurrently");
    assert.equal(wd2Exit, 0, "duplicate watchdog exited cleanly (0) without displacing active supervisor");
    const cfRunsAfterDup = fs.readFileSync(FAKELOG, "utf8").trim().split("\n").filter(Boolean);
    assert.equal(cfRunsAfterDup.length, 1, "duplicate watchdog must NOT spawn a child tunnel before binding port");
  } finally {
    if (wd2?.pid) killTree(wd2.pid);
    if (wd1?.pid) killTree(wd1.pid);
    try { execFileSync("taskkill.exe", ["/IM", path.basename(FAKECF), "/F"], { stdio: "ignore", windowsHide: true }); } catch {}
    try { netSrv.closeAllConnections(); netSrv.close(); } catch {}
    try { pubSrv.closeAllConnections(); pubSrv.close(); } catch {}
  }
});

test("StopMCPilot -WhatIf & UpdateMCPilot SHA verification abort safely without modifying target", () => {
  const whatIfOut = execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(ROOT, "StopMCPilot.ps1"), "-WhatIf"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15000
  });
  assert.match(whatIfOut, /What if:|already stopped/i);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mcpilot-upd-guard-"));
  CLEANUP_DIRS.push(tmp);
  const sentinel = path.join(tmp, "mcpilot.cjs");
  const zip = path.join(tmp, "dummy.zip");
  fs.writeFileSync(sentinel, "// sentinel");
  fs.writeFileSync(zip, "not-a-valid-zip");

  let failed = false;
  try {
    execFileSync("powershell.exe", [
      "-NoProfile", "-ExecutionPolicy", "Bypass",
      "-File", path.join(ROOT, "UpdateMCPilot.ps1"),
      "-TargetDir", tmp,
      "-ZipPath", zip,
      "-ExpectedSha256", "0".repeat(64)
    ], { encoding: "utf8", windowsHide: true, timeout: 15000, stdio: "pipe" });
  } catch (e) {
    failed = true;
    assert.match(String(e.stderr || e.stdout || e.message), /SHA-256 verification failed/i);
  }
  assert.equal(failed, true, "UpdateMCPilot must abort before modifying target when SHA-256 mismatches");
  assert.equal(fs.readFileSync(sentinel, "utf8"), "// sentinel", "Target file must remain untouched on SHA failure");

  // Full atomic update pass on isolated temp install (verifies tokenless staged --self-check & secret preservation)
  const srcPkg = fs.mkdtempSync(path.join(os.tmpdir(), "mcpilot-upd-src-"));
  const tgtDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpilot-upd-tgt-"));
  CLEANUP_DIRS.push(srcPkg, tgtDir);
  const pkgZip = path.join(srcPkg, "pkg.zip");
  const pkgStage = path.join(srcPkg, "build");
  fs.mkdirSync(path.join(pkgStage, "src"), { recursive: true });
  fs.mkdirSync(path.join(pkgStage, "dashboard"), { recursive: true });
  fs.writeFileSync(path.join(pkgStage, "mcpilot.cjs"), 'const fs=require("fs"),path=require("path"); if (process.argv.includes("--self-check")) { const tok=process.env.MCPILOT_TOKEN||(fs.existsSync(path.join(__dirname,".mcpilot-token"))?fs.readFileSync(path.join(__dirname,".mcpilot-token"),"utf8"):""); if (!tok) process.exit(2); console.log(JSON.stringify({ status: "ok", registeredTools: 104, updated: true })); }\n');
  fs.writeFileSync(path.join(pkgStage, "watchdog.cjs"), "// updated watchdog\n");
  fs.writeFileSync(path.join(pkgStage, "StopMCPilot.ps1"), "param([switch]$WhatIf)\nexit 0\n");
  fs.writeFileSync(path.join(pkgStage, "src", "mod.cjs"), "// updated\n");
  fs.writeFileSync(path.join(pkgStage, "dashboard", "index.html"), "<html>updated</html>\n");
  execFileSync("powershell.exe", ["-NoProfile", "-Command", `Compress-Archive -Path '${pkgStage}\\*' -DestinationPath '${pkgZip}' -Force`], { windowsHide: true, timeout: 15000 });

  fs.writeFileSync(path.join(tgtDir, "mcpilot.cjs"), "// old\n");
  fs.writeFileSync(path.join(tgtDir, ".mcpilot-token"), "keep-me-token-12345");
  fs.writeFileSync(path.join(tgtDir, ".mcpilot-admin-hash"), '{"salt":"aa","hash":"bb"}');
  const updOut = execFileSync("powershell.exe", [
    "-NoProfile", "-ExecutionPolicy", "Bypass",
    "-File", path.join(ROOT, "UpdateMCPilot.ps1"),
    "-TargetDir", tgtDir,
    "-ZipPath", pkgZip,
    "-NoRestart"
  ], { encoding: "utf8", windowsHide: true, timeout: 25000 });
  const updRes = JSON.parse(updOut.trim());
  assert.equal(updRes.ok, true);
  assert.equal(fs.readFileSync(path.join(tgtDir, ".mcpilot-token"), "utf8"), "keep-me-token-12345");
  assert.equal(fs.readFileSync(path.join(tgtDir, ".mcpilot-admin-hash"), "utf8"), '{"salt":"aa","hash":"bb"}');
  assert.match(fs.readFileSync(path.join(tgtDir, "mcpilot.cjs"), "utf8"), /updated: true/);
});

test("FS browse API & directory auto-join uploads/transfers protect secrets and resolve folder destinations", { timeout: 30000 }, async () => {
  const [port] = await getFreePorts(1);
  const KEY = "fs-browse-key-" + "m".repeat(36);
  const LAB = fs.mkdtempSync(path.join(os.tmpdir(), "mcpilot-fs-easy-"));
  const uploadDir = path.join(LAB, "up-folder");
  const pullDir = path.join(LAB, "pull-folder");
  const pushDestDir = path.join(LAB, "push-folder");
  const sampleSrc = path.join(LAB, "vacation.jpg");
  const samplePushSrc = path.join(LAB, "local.jpg");
  CLEANUP_DIRS.push(LAB);
  fs.mkdirSync(uploadDir, { recursive: true });
  fs.mkdirSync(pullDir, { recursive: true });
  fs.mkdirSync(pushDestDir, { recursive: true });
  fs.writeFileSync(sampleSrc, Buffer.from("fake-jpg-payload-1"));
  fs.writeFileSync(samplePushSrc, Buffer.from("fake-jpg-payload-2"));

  const srv = spawn(process.execPath, [path.join(ROOT, "mcpilot.cjs"), "--http", "--port", String(port)], {
    cwd: ROOT, stdio: "ignore", windowsHide: true,
    env: { ...process.env, MCPILOT_TOKEN: KEY, MCPILOT_LOG_DIR: path.join(LAB, "logs") }
  });
  CLEANUP_PIDS.push(srv.pid);

  try {
    const up = await waitFor(async () => {
      try { return (await fetch(`http://127.0.0.1:${port}/health`)).ok; } catch { return false; }
    }, 15000);
    assert.ok(up, "test server started");

    const authHdr = { Authorization: "Bearer " + KEY };
    const rootsRes = await fetch(`http://127.0.0.1:${port}/api/fs/roots`, { headers: authHdr });
    assert.equal(rootsRes.status, 200);
    const rootsJson = await rootsRes.json();
    assert.ok(Array.isArray(rootsJson.roots) && rootsJson.roots.some(r => r.id === "desktop"));

    const browseRes = await fetch(`http://127.0.0.1:${port}/api/fs/browse?path=${encodeURIComponent(ROOT)}`, { headers: authHdr });
    assert.equal(browseRes.status, 200);
    const browseJson = await browseRes.json();
    assert.ok(browseJson.items.some(i => i.name === "mcpilot.cjs"));
    assert.equal(browseJson.items.some(i => /^\.mcpilot-(token|admin-hash)/i.test(i.name)), false, "secrets must stay hidden in browse");

    const blockedSsh = await fetch(`http://127.0.0.1:${port}/api/fs/browse?path=${encodeURIComponent(path.join(os.homedir(), ".ssh"))}`, { headers: authHdr });
    assert.equal(blockedSsh.status, 403, "credential folder must remain forbidden");

    // Passing a file path to /api/fs/browse returns parent directory + selectedPath instead of 400
    const browseFileRes = await fetch(`http://127.0.0.1:${port}/api/fs/browse?path=${encodeURIComponent(sampleSrc)}`, { headers: authHdr });
    assert.equal(browseFileRes.status, 200);
    const browseFileJson = await browseFileRes.json();
    assert.equal(browseFileJson.path, path.dirname(sampleSrc));
    assert.equal(browseFileJson.selectedPath, sampleSrc);

    // /api/file-info also respects secretReadPolicy
    const blockedInfoRes = await fetch(`http://127.0.0.1:${port}/api/file-info?path=${encodeURIComponent(path.join(ROOT, ".mcpilot-token"))}`, { headers: authHdr });
    assert.equal(blockedInfoRes.status, 403);

    // Upload targeting an existing directory with X-Source-Name auto-joins basename cleanly (even with traversal prefix)
    const payloadBuf = Buffer.from("uploaded-image-bytes");
    const upRes = await fetch(`http://127.0.0.1:${port}/api/upload?mode=write`, {
      method: "POST",
      headers: {
        ...authHdr,
        "Content-Type": "application/octet-stream",
        "X-Target-Path": uploadDir,
        "X-Source-Name": encodeURIComponent("../../shot.jpg"),
        "X-Transfer-Id": "easy_upload_test_0001",
        "X-Transfer-Final": "true"
      },
      body: payloadBuf
    });
    assert.equal(upRes.status, 200);
    const upJson = await upRes.json();
    assert.equal(upJson.path, path.join(uploadDir, "shot.jpg"));
    assert.equal(fs.readFileSync(upJson.path, "utf8"), "uploaded-image-bytes");

    // Peer pull & push auto-joining folder destinations
    const crypto = require("crypto");
    const peer = createPeerService({
      peerProfileFile: path.join(LAB, "peer.json"),
      isPrivateNetworkIp: () => false,
      safeEqual: (a, b) => a === b,
      hashFile: f => Promise.resolve(crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex")),
      replaceFileAtomically: (s, d) => fs.renameSync(s, d),
      ok: (t) => ({ ok: true, content: [{ type: "text", text: t }] }),
      err: (t) => ({ ok: false, isError: true, content: [{ type: "text", text: t }] })
    });

    const pullRes = await peer.transfer_file_tunnel({
      action: "pull",
      remote_url: `http://127.0.0.1:${port}`,
      remote_token: KEY,
      remote_path: sampleSrc,
      local_path: pullDir
    });
    assert.equal(pullRes.isError, undefined);
    assert.equal(pullRes.meta.localPath, path.join(pullDir, "vacation.jpg"));
    assert.equal(fs.readFileSync(path.join(pullDir, "vacation.jpg"), "utf8"), "fake-jpg-payload-1");

    const pushRes = await peer.transfer_file_tunnel({
      action: "push",
      remote_url: `http://127.0.0.1:${port}`,
      remote_token: KEY,
      local_path: samplePushSrc,
      remote_path: pushDestDir
    });
    assert.equal(pushRes.isError, undefined);
    assert.equal(pushRes.meta.remotePath, path.join(pushDestDir, "local.jpg"));
    assert.equal(fs.readFileSync(path.join(pushDestDir, "local.jpg"), "utf8"), "fake-jpg-payload-2");

    // Overwrite conflict surfaces EEXIST + statusCode 409 cleanly on both pull and push
    const pullConflict = await peer.transfer_file_tunnel({
      action: "pull",
      remote_url: `http://127.0.0.1:${port}`,
      remote_token: KEY,
      remote_path: sampleSrc,
      local_path: path.join(pullDir, "vacation.jpg")
    });
    assert.equal(pullConflict.isError, true);
    assert.equal(pullConflict.meta.code, "EEXIST");
    assert.equal(pullConflict.meta.statusCode, 409);

    const pushConflict = await peer.transfer_file_tunnel({
      action: "push",
      remote_url: `http://127.0.0.1:${port}`,
      remote_token: KEY,
      local_path: samplePushSrc,
      remote_path: path.join(pushDestDir, "local.jpg")
    });
    assert.equal(pushConflict.isError, true);
    assert.equal(pushConflict.meta.code, "EEXIST");
    assert.equal(pushConflict.meta.statusCode, 409);

    // Saved peer profile fallback works without explicit remote_url/remote_token,
    // while strictly refusing to send the saved token to a different origin.
    await peer.savePeerProfile(`http://127.0.0.1:${port}`, KEY);
    const defaultPullRes = await peer.transfer_file_tunnel({
      action: "pull",
      remote_path: sampleSrc,
      local_path: pullDir,
      overwrite: true
    });
    assert.equal(defaultPullRes.isError, undefined);
    const aliasPushRes = await peer.transfer_file_tunnel({
      action: "push",
      remote_url: "pc2",
      local_path: samplePushSrc,
      remote_path: pushDestDir,
      overwrite: true
    });
    assert.equal(aliasPushRes.isError, undefined);

    const thirdPartyNoToken = await peer.transfer_file_tunnel({
      action: "pull",
      remote_url: `http://127.0.0.1:${port + 1}`,
      remote_path: sampleSrc,
      local_path: pullDir
    });
    assert.equal(thirdPartyNoToken.isError, true);
    assert.match(thirdPartyNoToken.content[0].text, /remote_token is required/i);

    // Runtime & tools resolve @workspace / ~/Desktop / %TEMP% consistently
    const callTool = async (tool, args) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/call`, {
        method: "POST",
        headers: { ...authHdr, "Content-Type": "application/json" },
        body: JSON.stringify({ tool, args })
      });
      return res.json();
    };
    const existsWs = await callTool("file_exists", { path: "@workspace\\mcpilot.cjs" });
    assert.equal(existsWs.isError, false);
    assert.equal(JSON.parse(existsWs.content).exists, true);
    const tempFileRel = `%TEMP%\\${path.relative(os.tmpdir(), sampleSrc)}`;
    const existsTemp = await callTool("file_exists", { path: tempFileRel });
    assert.equal(existsTemp.isError, false);
    assert.equal(JSON.parse(existsTemp.content).exists, true);
    const readTemp = await callTool("read_files", { path: tempFileRel });
    assert.equal(readTemp.isError, false);
    assert.match(readTemp.content, /fake-jpg-payload-1/);
    const blockedAlias = await callTool("read_file_lines", { path: "@mcpilot\\.mcpilot-token" });
    assert.equal(blockedAlias.isError, true);
    assert.match(blockedAlias.content, /Refused:/i);

    // UI Control Room elements check
    const html = fs.readFileSync(path.join(ROOT, "dashboard", "index.html"), "utf8");
    for (const id of ["fsPickerDialog", "toolsQuickStrip", "peerDirPullBtn", "peerDirPushBtn", "peerBrowseLocalBtn", "peerBrowseRemoteBtn", "uploadBrowseDestBtn", "downloadBrowseSrcBtn"]) {
      assert.match(html, new RegExp(`id="${id}"`), `dashboard/index.html missing ${id}`);
    }

    // Status exposes boolean elevation flags cleanly
    const stRes = await fetch(`http://127.0.0.1:${port}/api/status`, { headers: authHdr });
    assert.equal(stRes.status, 200);
    const stJson = await stRes.json();
    assert.equal(typeof stJson.processElevated, "boolean");
    assert.equal(typeof stJson.brokerElevated, "boolean");

    // Multi-step automation batch_execute with step labels & {{prev}} chaining executes cleanly
    const batchRes = await fetch(`http://127.0.0.1:${port}/api/call`, {
      method: "POST",
      headers: { ...authHdr, "Content-Type": "application/json" },
      body: JSON.stringify({
        tool: "batch_execute",
        args: {
          stop_on_error: true,
          parallel: false,
          calls: [
            { label: "Health Ping", tool: "ping", args: {} },
            { label: "Echo Format", tool: "json_format", args: { text: "{\"chained\":\"{{prev}}\"}" } }
          ]
        }
      })
    });
    assert.equal(batchRes.status, 200);
    const batchJson = await batchRes.json();
    const parsedBatch = JSON.parse(batchJson.content);
    assert.equal(parsedBatch.batchSummary.succeeded, 2);
    assert.equal(parsedBatch.batchSummary.failed, 0);
    assert.equal(parsedBatch.results[0].label, "Health Ping");
    assert.match(parsedBatch.results[1].output, /pong /i);
  } finally {
    killTree(srv.pid);
  }
});

test("Visual Automations Studio UI hygiene & labeled shortcut persistence", () => {
  const html = fs.readFileSync(path.join(ROOT, "dashboard", "index.html"), "utf8");
  const js = fs.readFileSync(path.join(ROOT, "dashboard", "app.js"), "utf8");
  const css = fs.readFileSync(path.join(ROOT, "dashboard", "app.css"), "utf8");

  assert.ok(!/\bstyle\s*=/i.test(html) && !/<style\b/i.test(html) && !/<script(?![^>]*\bsrc=)/i.test(html));
  for (const id of [
    "toolsViewAutomations", "localAutomationsView", "autoSourceLocal", "autoSourcePeer",
    "autoTemplateSelect", "autoNewButton", "autoRecipesStrip", "autoBuilderCard",
    "autoName", "autoDescription", "autoSaveTarget", "autoStop", "autoParallel", "autoElevated",
    "autoStepsList", "autoQuickAddBar", "autoAddStepBtn", "autoTestLocalBtn", "autoTestPeerBtn",
    "autoSaveButton", "autoSearch", "autoList", "autoResultWrap", "autoClearResult",
    "peerViewAutomations", "peerAutomationsPane", "peerAutoSourceLocal", "peerAutoSourcePeer",
    "peerAutoRecipesStrip", "peerAutoSearch", "peerAutoNewButton", "peerAutoList", "peerAutoResultWrap",
    "scKindFilters", "scToolSearch", "scToolForm", "scToolJsonToggle", "scFileBrowseBtn", "scCwdBrowseBtn", "scTestLocalBtn", "scTestPeerBtn", "scClearResult",
    "localCodeQuickBar", "localFilePreviewBar", "localLoadToCodeBtn", "localHidePreviewBtn", "localRunnerClear",
    "peerCodeQuickBar", "peerFilePreviewBar", "peerLoadToCodeBtn", "peerHidePreviewBtn", "peerRunnerClear",
    "fsPickerRefreshBtn", "fsPickerMkdirBtn", "fsPickerMkdirRow", "peerVerifyDestBtn"
  ]) {
    assert.ok(html.includes(`id="${id}"`), `dashboard/index.html missing #${id}`);
  }
  for (const fn of ["renderSchemaFields", "collectSchemaFields", "addStepRowToList", "collectAutomationStepsFrom", "STARTER_AUTOMATION_RECIPES", "openAutomationStudio", "saveAutomationFromStudio", "renderAutomationsViews", "renderShortcutToolForm", "testShortcutFromComposer", "RUNNER_QUICK_SNIPPETS"]) {
    assert.ok(js.includes(fn), `dashboard/app.js missing ${fn}`);
  }
  assert.ok(js.includes("label: s.label.trim()"), "shortcutToCallPayload must forward step label to batch_execute");
  assert.ok(js.includes('clipboard_control: { action: "write", text: "{{prev}}" }'), "clipboard preset must use valid action:write & text keys");
  assert.ok(js.includes('download_file: { url: "", destination: "@downloads" }'), "download preset must use destination key");
  assert.ok(js.includes("errObj.status = response.status"), "api() must attach HTTP status for 409 overwrite prompt");
  assert.ok(css.includes(".auto-step-card") && css.includes(".auto-step-fields") && css.includes(".auto-quick-add") && css.includes(".sc-filter-pills") && css.includes(".runner-preview-bar"));

  const { createShortcutsService } = require(path.join(ROOT, "src", "shortcuts.cjs"));
  const rt = require(path.join(ROOT, "mcpilot-runtime.cjs"));
  const kf = rt.getKnownFolders();
  assert.equal(rt.expandHostPath("~/Desktop/sample.jpg"), path.join(kf.desktop, "sample.jpg"));
  assert.equal(rt.expandHostPath("@desktop\\sample.jpg"), path.join(kf.desktop, "sample.jpg"));
  const catalog = require(path.join(ROOT, "src", "catalog.cjs"));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpilot-auto-sc-"));
  CLEANUP_DIRS.push(tmpDir);
  const store = createShortcutsService({
    shortcutsFile: path.join(tmpDir, ".mcpilot-shortcuts.json"),
    rt,
    catalog,
    replaceFileAtomically: (s, d) => fs.renameSync(s, d)
  });

  const saved = store.save({
    name: "Labeled Multi-Step Flow",
    description: "Verifies step label & nested guard",
    kind: "automation",
    stopOnError: true,
    parallel: false,
    steps: [
      { label: "Check Host", tool: "system_info", args: {} },
      { label: "Ping Test", tool: "ping", args: {} }
    ]
  });
  assert.equal(saved.kind, "automation");
  assert.equal(saved.steps.length, 2);
  assert.equal(saved.steps[0].label, "Check Host");

  assert.throws(() => store.save({
    name: "Unsafe Nested Batch",
    kind: "automation",
    steps: [{ tool: "batch_execute", args: { calls: [] } }]
  }), /Nested batch_execute/i);

  assert.throws(() => store.save({
    name: "Unsafe Secret Step",
    kind: "automation",
    steps: [{ tool: "toggle_admin_mode", args: { admin_password: "secret" } }]
  }), /passwords, tokens, and secrets/i);
});

test("Catalog resolveToolName round-trips all tools cleanly and tool handlers handle BOM/validation bugs", async () => {
  const catalog = require(path.join(ROOT, "src", "catalog.cjs"));
  for (const t of catalog.toolDefs) {
    assert.equal(catalog.resolveToolName(t.name), t.name, `resolveToolName(${t.name}) must keep exact tool name`);
    assert.equal(catalog.resolveToolName(catalog.deriveMcpName(t)), t.name, `deriveMcpName(${t.name}) must round-trip cleanly`);
  }
  assert.equal(catalog.resolveToolName("web_screenshot"), "web_screenshot");
  assert.equal(catalog.resolveToolName("desktop_screenshot"), "screenshot");

  const [port] = await getFreePorts(1);
  const KEY = "tool-audit-secret-key-9876";
  const lab = fs.mkdtempSync(path.join(os.tmpdir(), "mcpilot-audit-"));
  CLEANUP_DIRS.push(lab);
  const bomPkgDir = path.join(lab, "bompkg");
  fs.mkdirSync(bomPkgDir, { recursive: true });
  fs.writeFileSync(path.join(bomPkgDir, "package.json"), "\uFEFF" + JSON.stringify({ name: "bom", dependencies: { zod: "^3.23.0" } }), "utf8");

  const srv = spawn(process.execPath, [path.join(ROOT, "mcpilot.cjs"), "--http", "--port", String(port)], {
    cwd: ROOT, stdio: "ignore", windowsHide: true,
    env: { ...process.env, MCPILOT_TOKEN: KEY, MCPILOT_ADMIN_PASSWORD: "audit-admin-pass-1", MCPILOT_LOG_DIR: path.join(lab, "logs") }
  });
  CLEANUP_PIDS.push(srv.pid);

  try {
    const up = await waitFor(async () => {
      try { return (await fetch(`http://127.0.0.1:${port}/health`)).ok; } catch { return false; }
    }, 15000);
    assert.ok(up);

    const call = async (tool, args = {}) => {
      const r = await fetch(`http://127.0.0.1:${port}/api/call`, {
        method: "POST",
        headers: { Authorization: "Bearer " + KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ tool, args })
      });
      return r.json();
    };

    // web_screenshot must route to web_screenshot (requiring url), NOT silently take a desktop screenshot
    const webShotNoUrl = await call("web_screenshot", { save_path: path.join(lab, "shot.png") });
    assert.equal(webShotNoUrl.isError, true);
    assert.match(webShotNoUrl.content, /url parameter is required/i);

    // UTF-8 BOM handling
    const deps = await call("get_dependencies", { path: bomPkgDir });
    assert.equal(deps.isError, false, deps.content);
    assert.match(deps.content, /zod/);
    const jsonBom = await call("json_format", { text: "\uFEFF{\"ok\":true}" });
    assert.equal(jsonBom.isError, false, jsonBom.content);
    assert.match(jsonBom.content, /"ok": true/);

    // Input validation invariants on base64_control, mouse, keyboard, open_file, open_url, notification
    const b64Err = await call("base64_control", { action: "encode" });
    assert.equal(b64Err.isError, true);
    assert.match(b64Err.content, /Missing required 'text'/i);
    const b64Upper = await call("base64_control", { action: "ENCODE", text: "ok" });
    assert.equal(b64Upper.isError, false);
    assert.equal(b64Upper.content, "b2s=");

    const mouseBad = await call("mouse", { action: "move", x: "bad", y: 10 });
    assert.equal(mouseBad.isError, true);
    const kbEmpty = await call("keyboard", { action: "type", text: "" });
    assert.equal(kbEmpty.isError, true);
    const openMissing = await call("open_file", { path: path.join(lab, "missing.txt") });
    assert.equal(openMissing.isError, true);
    const urlBad = await call("open_url", { url: "file:///C:/Windows/win.ini" });
    assert.equal(urlBad.isError, true);
    const notifEmpty = await call("notification", { title: "MCPilot", message: "" });
    assert.equal(notifEmpty.isError, true);

    // Admin unlock + Process env_set/env_get + validation guards (without triggering OS UAC)
    const unlockRes = await call("toggle_admin_mode", { enable: true, password: "audit-admin-pass-1" });
    assert.equal(unlockRes.isError, false, unlockRes.content);
    const envBad = await call("env_set", { name: "MCPILOT_AUDIT_ENV", scope: "Process" });
    assert.equal(envBad.isError, true);
    const envSetRes = await call("env_set", { name: "MCPILOT_AUDIT_ENV", value: "hello-env", scope: "Process" });
    assert.equal(envSetRes.isError, false, envSetRes.content);
    const envGetRes = await call("env_get", { name: "MCPILOT_AUDIT_ENV", scope: "Process" });
    assert.equal(envGetRes.isError, false);
    assert.equal(envGetRes.content.trim(), "MCPILOT_AUDIT_ENV=hello-env");
    const regBadType = await call("registry_set", { path: "HKCU:\\Software\\MCPilot", name: "X", value: "1", type: "InvalidType" });
    assert.equal(regBadType.isError, true);
    const svcMissing = await call("service_start", {});
    assert.equal(svcMissing.isError, true);
    const taskBadTrig = await call("scheduled_task_create", { name: "T", command: "cmd.exe", trigger: "hourly" });
    assert.equal(taskBadTrig.isError, true);
    await call("toggle_admin_mode", { enable: false });
  } finally {
    killTree(srv.pid);
  }
});
