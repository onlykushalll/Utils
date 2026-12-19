"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const http = require("node:http");
const net = require("node:net");
const crypto = require("node:crypto");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");

const KEY = "dl-test-key-" + "d".repeat(40);
let PORT = 0;
let BASE = "";
const ROOT = path.resolve(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "mcpilot-dl-test-"));
const OAUTH_CLIENTS = path.join(TMP, "oauth-clients.json");
const sleep = ms => new Promise(r => setTimeout(r, ms));
let server;

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
    s.on("error", reject);
  });
}

function listZipEntries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65560); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  assert.ok(eocd >= 0, "EOCD record missing in ZIP");
  const total = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const names = [];
  let pos = cdOffset;
  for (let i = 0; i < total; i++) {
    assert.equal(buf.readUInt32LE(pos), 0x02014b50, "Invalid central directory header");
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    names.push(buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8"));
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

before(async () => {
  PORT = await getFreePort();
  BASE = "http://127.0.0.1:" + PORT;
  server = spawn(process.execPath, [path.join(ROOT, "mcpilot.cjs"), "--http", "--port", String(PORT)], {
    cwd: ROOT, stdio: "ignore", windowsHide: true,
    env: { ...process.env, MCPILOT_TOKEN: KEY, MCPILOT_LOG_DIR: path.join(TMP, "logs"), MCPILOT_OAUTH_CLIENTS_FILE: OAUTH_CLIENTS }
  });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(BASE + "/health")).ok) return; } catch {} await sleep(200); }
  throw new Error("server did not start");
});

after(() => {
  try { server.kill(); } catch {}
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
});

test("public GET /download serves zero-secret portal with Kushal authorship & strict CSP", async () => {
  const res = await fetch(BASE + "/download");
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(res.headers.get("content-security-policy") || "", /script-src 'self'/);
  assert.match(html, /Kushal/);
  assert.match(html, /MCPilot-Portable\.zip/);
  assert.ok(!html.includes(KEY), "Portal HTML must never expose server token");

  const css = await fetch(BASE + "/assets/download.css");
  assert.equal(css.status, 200);
  const js = await fetch(BASE + "/assets/download.js");
  assert.equal(js.status, 200);
});

test("public /download/info.json, /download/MCPilot-Portable.zip, and .sha256 match and contain zero exes/secrets", async () => {
  const infoRes = await fetch(BASE + "/download/info.json");
  assert.equal(infoRes.status, 200);
  const info = await infoRes.json();
  assert.equal(info.author, "Kushal");
  assert.equal(info.sacSafe, true);
  assert.equal(info.zeroExe, true);
  assert.ok(Array.isArray(info.files) && info.files.length >= 1);
  const fileMeta = info.files[0];

  const headRes = await fetch(BASE + "/download/MCPilot-Portable.zip", { method: "HEAD" });
  assert.equal(headRes.status, 200);
  assert.equal(Number(headRes.headers.get("content-length")), fileMeta.bytes);

  const zipRes = await fetch(BASE + "/download/MCPilot-Portable.zip");
  assert.equal(zipRes.status, 200);
  assert.match(zipRes.headers.get("content-disposition") || "", /MCPilot-Portable\.zip/);
  const zipBuf = Buffer.from(await zipRes.arrayBuffer());
  assert.equal(zipBuf.length, fileMeta.bytes);

  const actualSha = crypto.createHash("sha256").update(zipBuf).digest("hex");
  assert.equal(actualSha, fileMeta.sha256);

  const shaRes = await fetch(BASE + "/download/MCPilot-Portable.zip.sha256");
  assert.equal(shaRes.status, 200);
  assert.match(await shaRes.text(), new RegExp("^" + actualSha + "\\s+MCPilot-Portable\\.zip"));

  const aliasRes = await fetch(BASE + "/download/MCPilot-Shareable.zip", { method: "HEAD" });
  assert.equal(aliasRes.status, 200);

  const entries = listZipEntries(zipBuf);
  assert.ok(entries.includes("SETUP.cmd"), "Missing SETUP.cmd launcher");
  assert.ok(entries.includes("setup.sh"), "Missing setup.sh cross-OS launcher");
  assert.ok(entries.includes("SetupMCPilot.ps1"), "Missing SetupMCPilot.ps1");
  assert.ok(entries.includes("Harden-Windows.ps1"), "Missing Harden-Windows.ps1");
  assert.ok(entries.includes("LICENSE"), "Missing LICENSE");
  for (const name of entries) {
    const base = path.posix.basename(name).toLowerCase();
    assert.ok(!base.endsWith(".exe"), "Forbidden binary in SAC-safe portable ZIP: " + name);
    assert.ok(!base.startsWith(".mcpilot-"), "Forbidden secret file in ZIP: " + name);
    assert.ok(!["credentials.json", "config.yml", "peer.json", "mcpilot_claude_config.json"].includes(base), "Forbidden credential in ZIP: " + name);
    assert.ok(!name.startsWith("logs/"), "Forbidden log in ZIP: " + name);
  }
});

test("authenticated file download (/download?path=... and /api/download) remains strictly protected", async () => {
  const sampleFile = path.join(ROOT, "README.md");
  const unauthPath = await fetch(BASE + "/download?path=" + encodeURIComponent(sampleFile));
  assert.equal(unauthPath.status, 401);

  const unauthHdr = await fetch(BASE + "/download", { headers: { "X-Target-Path": sampleFile } });
  assert.equal(unauthHdr.status, 401);

  const unauthApi = await fetch(BASE + "/api/download?path=" + encodeURIComponent(sampleFile));
  assert.equal(unauthApi.status, 401);

  const authedSecret = await fetch(BASE + "/download?path=" + encodeURIComponent(path.join(ROOT, ".mcpilot-token")), {
    headers: { Authorization: "Bearer " + KEY }
  });
  assert.equal(authedSecret.status, 403);
});

function rawGet(pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: PORT, path: pathname, method: "GET", headers }, res => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", c => { body += c; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("public /install.ps1 and /install.sh inject valid request origin cleanly without breaking placeholder checks", async () => {
  const psRes = await rawGet("/install.ps1", { "X-Forwarded-Proto": "https", Host: "mcp.kushalneedsmcp.online" });
  assert.equal(psRes.status, 200);
  assert.ok(!psRes.body.startsWith("\uFEFF"), "/install.ps1 must never start with UTF-8 BOM (breaks Windows PowerShell irm | iex)");
  assert.match(psRes.body, /\$ServerUrl = "https:\/\/mcp\.kushalneedsmcp\.online"/);
  assert.match(psRes.body, /\*MCPILOT_ORIGIN\*/);
  assert.match(psRes.body, /\*MCPILOT_CLAIM\*/);
  assert.match(psRes.body, /-ExecutionPolicy",\s*"Bypass"/);
  assert.match(psRes.body, /\/api\/provision\/claim/);
  assert.ok(!psRes.body.includes("$ServerUrl -eq \"https://mcp.kushalneedsmcp.online\""), "Guard must not break after injection");
  assert.ok(!psRes.body.includes("__MCPILOT_ORIGIN__"));
  assert.ok(!psRes.body.includes("__MCPILOT_CLAIM__"));

  const setupPs = fs.readFileSync(path.join(ROOT, "packaging", "SetupMCPilot.ps1"), "utf8");
  assert.match(setupPs, /SHASUMS256\.txt/);
  assert.match(setupPs, /Invoke-WingetSafe/);
  assert.match(setupPs, /\*S-1-5-18/);
  assert.match(setupPs, /\$\{sysSid\}:\(F\)/);
  assert.match(setupPs, /schtasks\.exe/);
  assert.match(setupPs, /New-ScheduledTaskTrigger\s+-AtLogOn\s+-User\s+\$me/);
  assert.match(setupPs, /-RestartCount\s+999/);
  assert.match(setupPs, /\/RU\s+\$me/);
  assert.match(setupPs, /BurntSushi\/ripgrep\/releases\/latest/);

  const shRes = await rawGet("/install.sh", { "X-Forwarded-Proto": "https", Host: "mcp.kushalneedsmcp.online" });
  assert.equal(shRes.status, 200);
  assert.match(shRes.body, /__ORIGIN|https:\/\/mcp\.kushalneedsmcp\.online/);
  assert.match(shRes.body, /\*MCPILOT_ORIGIN\*/);
  assert.ok(!shRes.body.includes("__MCPILOT_ORIGIN__"));
});
