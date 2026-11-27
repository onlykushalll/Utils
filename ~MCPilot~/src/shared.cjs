"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { exec, execFile } = require("child_process");

const ok = t => ({ content: [{ type: "text", text: t }], isError: false });
const err = t => ({ content: [{ type: "text", text: t }], isError: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));

function escapePsString(s) {
  if (s === undefined || s === null) return "";
  return String(s).replace(/'/g, "''");
}

// Constant-time string comparison (hash both sides so lengths never leak).
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function execAsync(cmd, opts = {}) {
  return new Promise((resolve, reject) => {
    exec(cmd, { windowsHide: true, maxBuffer: 104857600, ...opts }, (e, stdout, stderr) => {
      const result = { stdout: stdout || "", stderr: stderr || "" };
      if (e) {
        const message = [result.stderr.trim(), result.stdout.trim(), e.message].filter(Boolean).join("\n");
        reject(Object.assign(new Error(message), { code: e.code, signal: e.signal, stdout: result.stdout, stderr: result.stderr }));
        return;
      }
      resolve(result);
    });
  });
}

function execFileAsync(file, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, maxBuffer: 50 * 1024 * 1024, ...opts }, (error, stdout, stderr) => {
      if (error) {
        const message = [stderr && stderr.trim(), stdout && stdout.trim(), error.message].filter(Boolean).join("\n");
        reject(Object.assign(new Error(message), { code: error.code, signal: error.signal }));
      } else {
        resolve({ stdout: stdout || "", stderr: stderr || "" });
      }
    });
  });
}

function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    stream.on("data", chunk => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function replaceFileAtomically(sourcePath, targetPath) {
  try {
    fs.renameSync(sourcePath, targetPath);
    return;
  } catch (error) {
    if (!fs.existsSync(targetPath) || !["EEXIST", "EPERM", "ENOTEMPTY"].includes(error.code)) throw error;
  }
  const backup = targetPath + ".mcpilot-backup-" + crypto.randomBytes(6).toString("hex");
  fs.renameSync(targetPath, backup);
  try {
    fs.renameSync(sourcePath, targetPath);
    try { fs.unlinkSync(backup); } catch {}
  } catch (error) {
    try { fs.renameSync(backup, targetPath); } catch {}
    throw error;
  }
}

function sendJson(res, statusCode, data, extraHeaders = {}) {
  try {
    const jsonStr = JSON.stringify(data);
    const buf = Buffer.from(jsonStr, "utf-8");
    res.writeHead(statusCode, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": buf.length,
      ...extraHeaders
    });
    res.end(buf);
  } catch (e) {
    res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: e.message }));
  }
}

function readRequestBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on("data", chunk => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        reject(Object.assign(new Error("Request body is too large."), { statusCode: 413 }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!settled) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", error => {
      if (!settled) reject(error);
    });
  });
}

function createLogger(logDir, getMaxBytes = () => 5 * 1024 * 1024) {
  const LOG_DIR = path.resolve(logDir);
  if (!fs.existsSync(LOG_DIR)) {
    try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch {}
  }
  const LOG_FILE = path.join(LOG_DIR, "mcpilot.log");
  let queuedLogLines = [];
  let queuedLogBytes = 0;
  let droppedLogLines = 0;
  let logFlushScheduled = false;
  let logWritePending = false;
  const MAX_QUEUED_LOG_BYTES = 4 * 1024 * 1024;

  function flushLogQueue() {
    logFlushScheduled = false;
    if (logWritePending || (!queuedLogLines.length && !droppedLogLines)) return;
    const dropped = droppedLogLines;
    droppedLogLines = 0;
    const batch = (dropped ? `[${new Date().toISOString()}] [WARN] Dropped ${dropped} queued log lines because the log writer was saturated.\n` : "") + queuedLogLines.join("");
    queuedLogLines = [];
    queuedLogBytes = 0;
    logWritePending = true;
    (async () => {
      let currentSize = 0;
      try { currentSize = (await fs.promises.stat(LOG_FILE)).size; }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      if (currentSize + Buffer.byteLength(batch, "utf8") > (Number(getMaxBytes()) || 5 * 1024 * 1024)) {
        const backupFile = path.join(LOG_DIR, "mcpilot.old.log");
        try { await fs.promises.unlink(backupFile); } catch (error) { if (error.code !== "ENOENT") throw error; }
        try { await fs.promises.rename(LOG_FILE, backupFile); } catch (error) { if (error.code !== "ENOENT") throw error; }
      }
      await fs.promises.appendFile(LOG_FILE, batch, { encoding: "utf8" });
    })().catch(() => {}).finally(() => {
      logWritePending = false;
      if ((queuedLogLines.length || droppedLogLines) && !logFlushScheduled) {
        logFlushScheduled = true;
        setImmediate(flushLogQueue);
      }
    });
  }

  function queueLogLine(line) {
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (queuedLogBytes + lineBytes > MAX_QUEUED_LOG_BYTES) {
      droppedLogLines++;
      if (!logFlushScheduled && !logWritePending) {
        logFlushScheduled = true;
        setImmediate(flushLogQueue);
      }
      return;
    }
    queuedLogLines.push(line);
    queuedLogBytes += lineBytes;
    if (!logFlushScheduled && !logWritePending) {
      logFlushScheduled = true;
      setImmediate(flushLogQueue);
    }
  }

  function logMessage(level, message, details = null) {
    const timestamp = new Date().toISOString();
    let logLine = `[${timestamp}] [${level}] ${message}`;
    if (details !== null && details !== undefined) {
      if (typeof details === "object") {
        try { logLine += " " + JSON.stringify(details); } catch { logLine += " " + String(details); }
      } else {
        logLine += " " + String(details);
      }
    }
    logLine += "\n";
    console.error(logLine.trim());
    queueLogLine(logLine);
  }

  return { LOG_DIR, LOG_FILE, logMessage };
}

module.exports = {
  ok,
  err,
  sleep,
  escapePsString,
  safeEqual,
  execAsync,
  execFileAsync,
  hashFile,
  replaceFileAtomically,
  sendJson,
  readRequestBody,
  createLogger
};
