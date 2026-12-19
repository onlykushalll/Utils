"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const { execFile } = require("child_process");

function createPeerService({ peerProfileFile, isPrivateNetworkIp, safeEqual, hashFile, replaceFileAtomically, expandHostPath = p => String(p || "").trim(), getKnownFolders = null, ok, err }) {
  const PEER_HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 24, maxFreeSockets: 8, timeout: 60000 });
  const PEER_HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 24, maxFreeSockets: 8, timeout: 60000 });
  const TRANSIENT_NET_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "ECONNABORTED"]);
  const TRANSIENT_HTTP_STATUS = new Set([502, 503, 504, 520, 521, 522, 523, 524, 530]);
  const peerTelemetry = {
    totalRequests: 0,
    retries: 0,
    transientErrors: 0,
    failures: 0,
    consecutiveFails: 0,
    ewmaLatencyMs: 0,
    lastOkAt: null,
    lastErrAt: null,
    lastStatusCode: null,
    lastError: null
  };
  function getPeerTelemetry() {
    return { ...peerTelemetry };
  }

  function normalizePeerBaseUrl(value) {
    let parsed;
    try { parsed = new URL(String(value || "").trim()); }
    catch { throw new Error("Enter a valid PC2 URL."); }
    const localHost = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(parsed.hostname.toLowerCase());
    const privateHost = isPrivateNetworkIp(parsed.hostname) || parsed.hostname.toLowerCase().endsWith(".local");
    if (parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && (localHost || privateHost)))) {
      throw new Error("Use HTTPS for public PC2 URLs. HTTP is allowed only for a loopback or private LAN address; do not put credentials in the URL.");
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  }

  function readPeerProfile() {
    try {
      const data = JSON.parse(fs.readFileSync(peerProfileFile, "utf8"));
      if (!data || typeof data.url !== "string" || typeof data.token !== "string" || !data.token) return null;
      return { url: normalizePeerBaseUrl(data.url), token: data.token, label: typeof data.label === "string" ? data.label.slice(0, 64) : "PC2" };
    } catch { return null; }
  }

  async function protectPeerProfileDirectory(directory) {
    if (process.platform === "win32") {
      const account = `${process.env.USERDOMAIN || os.hostname()}\\${process.env.USERNAME || os.userInfo().username}`;
      await new Promise((resolve, reject) => {
        execFile("icacls.exe", [directory, "/inheritance:r", "/grant:r", `${account}:(OI)(CI)F`], { windowsHide: true, timeout: 10000 }, (error, stdout, stderr) => {
          if (error) reject(new Error("Could not restrict PC2 credential file permissions: " + (stderr || error.message).trim()));
          else resolve(stdout);
        });
      });
      return;
    }
    await fs.promises.chmod(directory, 0o700);
  }

  async function savePeerProfile(urlValue, tokenValue) {
    const baseUrl = normalizePeerBaseUrl(urlValue);
    if (typeof tokenValue !== "string" || tokenValue.length < 8 || tokenValue.length > 4096 || /[\r\n]/.test(tokenValue)) {
      throw new Error("Enter the PC2 server key (8–4096 characters).");
    }
    const directory = path.dirname(peerProfileFile);
    await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
    await protectPeerProfileDirectory(directory);
    const temporaryPath = peerProfileFile + "." + crypto.randomBytes(8).toString("hex") + ".tmp";
    try {
      await fs.promises.writeFile(temporaryPath, JSON.stringify({ url: baseUrl, token: tokenValue, label: "PC2" }) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
      if (process.platform !== "win32") await fs.promises.chmod(temporaryPath, 0o600);
      replaceFileAtomically(temporaryPath, peerProfileFile);
      if (process.platform === "win32") await protectPeerProfileDirectory(directory);
    } catch (error) {
      try { await fs.promises.unlink(temporaryPath); } catch {}
      throw error;
    }
    return { url: baseUrl, label: "PC2" };
  }

  async function deletePeerProfile() {
    try { await fs.promises.unlink(peerProfileFile); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }

  function peerRequestOnce(target, client, profile, method, body, timeoutMs, useFreshSocket) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => { if (!settled) { settled = true; fn(value); } };
      const headers = {
        Authorization: "Bearer " + profile.token,
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json", "Content-Length": body.length } : {}),
        ...(useFreshSocket ? { Connection: "close" } : {})
      };
      const request = client.request(target, {
        method,
        agent: useFreshSocket ? false : (target.protocol === "https:" ? PEER_HTTPS_AGENT : PEER_HTTP_AGENT),
        headers
      }, response => {
        const chunks = [];
        let size = 0;
        response.on("data", chunk => {
          size += chunk.length;
          if (size > 2 * 1024 * 1024) {
            response.destroy(new Error("PC2 response exceeded the 2 MB safety limit."));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          const code = Number(response.statusCode || 0);
          const text = Buffer.concat(chunks).toString("utf8");
          let payload;
          try { payload = text ? JSON.parse(text) : {}; }
          catch {
            const errObj = new Error(`PC2 returned invalid JSON (HTTP ${code}).`);
            errObj.statusCode = code;
            errObj.transient = TRANSIENT_HTTP_STATUS.has(code);
            return finish(reject, errObj);
          }
          if (code < 200 || code >= 300) {
            const message = typeof payload.error === "string" ? payload.error.slice(0, 1000) : `PC2 returned HTTP ${code}.`;
            const errObj = new Error(message);
            errObj.statusCode = code;
            errObj.transient = TRANSIENT_HTTP_STATUS.has(code);
            return finish(reject, errObj);
          }
          finish(resolve, payload);
        });
        response.on("error", error => finish(reject, error));
      });
      request.setTimeout(timeoutMs, () => {
        const toErr = new Error("PC2 request timed out.");
        toErr.code = "ETIMEDOUT";
        toErr.transient = true;
        request.destroy(toErr);
      });
      request.on("error", error => {
        if (TRANSIENT_NET_CODES.has(error.code) || /socket hang up/i.test(error.message || "")) {
          error.transient = true;
        }
        finish(reject, error);
      });
      if (body) request.write(body);
      request.end();
    });
  }

  async function peerRequest(profile, route, options = {}) {
    const target = new URL(route.replace(/^\//, ""), profile.url.replace(/\/$/, "") + "/");
    const client = target.protocol === "https:" ? https : http;
    const method = String(options.method || "GET").toUpperCase();
    const body = options.body === undefined ? null : Buffer.from(JSON.stringify(options.body));
    const totalBudgetMs = Math.min(Math.max(Number(options.timeoutMs) || 15000, 1000), 300000);
    const idempotent = method === "GET" || method === "HEAD" || options.retryable === true;
    const maxRetries = idempotent ? Math.min(2, Math.max(0, Number(options.retries ?? 2))) : 0;
    const deadline = Date.now() + totalBudgetMs;

    peerTelemetry.totalRequests += 1;
    let lastError = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const remaining = deadline - Date.now();
      if (attempt > 0 && remaining < 1000) break;
      const t0 = Date.now();
      try {
        const payload = await peerRequestOnce(target, client, profile, method, body, Math.max(1000, remaining), attempt > 0);
        const elapsed = Math.max(1, Date.now() - t0);
        peerTelemetry.consecutiveFails = 0;
        peerTelemetry.lastOkAt = new Date().toISOString();
        peerTelemetry.lastStatusCode = 200;
        peerTelemetry.lastError = null;
        peerTelemetry.ewmaLatencyMs = peerTelemetry.ewmaLatencyMs > 0
          ? Math.round((peerTelemetry.ewmaLatencyMs * 0.7 + elapsed * 0.3) * 10) / 10
          : elapsed;
        return payload;
      } catch (error) {
        lastError = error;
        const isTransient = !!(error.transient || TRANSIENT_NET_CODES.has(error.code) || TRANSIENT_HTTP_STATUS.has(error.statusCode));
        if (isTransient) peerTelemetry.transientErrors += 1;
        peerTelemetry.lastStatusCode = error.statusCode || null;
        if (attempt < maxRetries && isTransient) {
          const delayMs = attempt === 0 ? 250 : 650;
          if (deadline - Date.now() > delayMs + 800) {
            peerTelemetry.retries += 1;
            await new Promise(r => setTimeout(r, delayMs));
            continue;
          }
        }
        break;
      }
    }
    peerTelemetry.failures += 1;
    peerTelemetry.consecutiveFails += 1;
    peerTelemetry.lastErrAt = new Date().toISOString();
    peerTelemetry.lastError = lastError ? lastError.message : "PC2 request failed.";
    throw lastError;
  }

  async function transfer_file_tunnel(a) {
    let action = "pull";
    let resolvedLocal = "";
    let remoteInput = "";
    try {
      action = String(a.action || "pull").toLowerCase();
      const savedPeer = readPeerProfile();
      const rawRemoteUrl = typeof a.remote_url === "string" ? a.remote_url.trim().replace(/\/+$/, "") : "";
      const useSavedAlias = !rawRemoteUrl || /^(pc2|peer)$/i.test(rawRemoteUrl);
      const remoteUrl = useSavedAlias ? (savedPeer?.url || "") : rawRemoteUrl;
      if (!remoteUrl) return err("Missing 'remote_url' parameter and no saved PC2 connection is configured. Pair PC2 in the PC2 tab or pass remote_url (e.g. 'https://pc2.kushalneedsmcp.online').");
      let remoteOrigin;
      try { remoteOrigin = new URL(remoteUrl); }
      catch { return err("The remote URL is invalid."); }
      const localRemote = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(remoteOrigin.hostname.toLowerCase()) || isPrivateNetworkIp(remoteOrigin.hostname) || remoteOrigin.hostname.toLowerCase().endsWith(".local");
      if (remoteOrigin.username || remoteOrigin.password || remoteOrigin.search || remoteOrigin.hash ||
          (remoteOrigin.protocol !== "https:" && !(remoteOrigin.protocol === "http:" && localRemote))) {
        return err("Use an HTTPS remote URL, or plain HTTP only for a loopback address. Do not put credentials in the URL.");
      }
      const explicitToken = typeof a.remote_token === "string" ? a.remote_token.trim() : "";
      let remoteToken = explicitToken;
      if (!remoteToken && savedPeer?.token && savedPeer?.url) {
        try {
          if (new URL(savedPeer.url).origin === remoteOrigin.origin) {
            remoteToken = savedPeer.token;
          }
        } catch {}
      }
      if (!remoteToken) return err("A remote_token is required when transferring to an unconfigured URL (MCPilot only auto-applies the saved PC2 token to its exact matching PC2 origin and never reuses its own server key).");
      const overwrite = a.overwrite === true;
      const localInput = typeof a.local_path === "string" ? expandHostPath(a.local_path) : "";
      remoteInput = typeof a.remote_path === "string" ? a.remote_path.trim() : "";
      if (!localInput || !remoteInput) return err("Both 'local_path' and 'remote_path' are required.");

      resolvedLocal = path.resolve(localInput);
      const localEndsSep = /[\\/]$/.test(localInput);
      const startTime = Date.now();

      if (action === "pull") {
        const client = remoteOrigin.protocol === "https:" ? https : http;
        const infoUrl = new URL(`${remoteUrl}/api/file-info`);
        infoUrl.searchParams.set("path", remoteInput);
        infoUrl.searchParams.set("sha256", "true");
        const remoteInfo = await new Promise((resolve, reject) => {
          let body = "";
          const req = client.get(infoUrl, { agent: remoteOrigin.protocol === "https:" ? PEER_HTTPS_AGENT : PEER_HTTP_AGENT, headers: { Authorization: "Bearer " + remoteToken } }, res => {
            res.on("data", chunk => {
              body += chunk;
              if (body.length > 65536) req.destroy(new Error("Remote file metadata response was too large."));
            });
            res.on("end", () => {
              if (res.statusCode !== 200) {
                let errMsg = `Remote file check failed (HTTP ${res.statusCode}).`;
                try { const p = JSON.parse(body); if (p && p.error) errMsg = p.error; } catch {}
                return reject(new Error(errMsg));
              }
              try {
                const info = JSON.parse(body);
                if (info && info.isDirectory) {
                  return reject(new Error(`Source path on remote PC is a folder (${info.path || remoteInput}). Pick a specific file inside it.`));
                }
                if (!info.ok || !info.isFile || !Number.isSafeInteger(info.size) || !/^[a-f0-9]{64}$/i.test(info.sha256 || "")) {
                  return reject(new Error("Remote file metadata was incomplete; the local file was not changed."));
                }
                resolve({ size: info.size, sha256: info.sha256.toLowerCase(), remotePath: info.path || remoteInput });
              } catch { reject(new Error("Remote file metadata was invalid.")); }
            });
          });
          req.on("error", reject);
          req.setTimeout(a.timeout_ms || 300000, () => req.destroy(new Error("Remote metadata check timed out.")));
        });

        const remoteActualPath = remoteInfo.remotePath || remoteInput;
        const remoteBaseName = path.basename(remoteActualPath);
        if (localEndsSep || (fs.existsSync(resolvedLocal) && fs.statSync(resolvedLocal).isDirectory())) {
          resolvedLocal = path.join(resolvedLocal, remoteBaseName);
        }
        fs.mkdirSync(path.dirname(resolvedLocal), { recursive: true });
        if (fs.existsSync(resolvedLocal) && !overwrite) {
          const resObj = err(`Destination file already exists: ${resolvedLocal}\nEnable 'Replace destination if it exists' (or set overwrite=true) to replace it.`);
          resObj.meta = { action: "pull", code: "EEXIST", statusCode: 409, exists: true, localPath: resolvedLocal, remotePath: remoteActualPath };
          return resObj;
        }
        const stagedLocal = path.join(path.dirname(resolvedLocal), "." + path.basename(resolvedLocal) + ".mcpilot-pull-" + crypto.randomBytes(10).toString("hex") + ".part");
        const downloadUrl = `${remoteUrl}/api/download?path=${encodeURIComponent(remoteActualPath)}`;

        const result = await new Promise((resolve, reject) => {
          const req = client.get(downloadUrl, { agent: remoteOrigin.protocol === "https:" ? PEER_HTTPS_AGENT : PEER_HTTP_AGENT, headers: { Authorization: "Bearer " + remoteToken } }, res => {
            if (res.statusCode !== 200) {
              let errBody = "";
              res.on("data", c => errBody += c);
              res.on("end", () => reject(new Error(`Remote returned HTTP ${res.statusCode}: ${errBody || res.statusMessage}`)));
              return;
            }
            const totalSizeHeader = res.headers["content-length"];
            const expectedTotal = totalSizeHeader ? parseInt(totalSizeHeader, 10) : null;
            const writeStream = fs.createWriteStream(stagedLocal, { flags: "wx" });
            const hash = crypto.createHash("sha256");
            let bytesReceived = 0;

            res.on("data", chunk => {
              bytesReceived += chunk.length;
              if (bytesReceived > remoteInfo.size) {
                writeStream.destroy(new Error("Remote sent more bytes than its verified file size."));
                res.destroy();
                return;
              }
              hash.update(chunk);
            });

            res.pipe(writeStream);

            writeStream.on("finish", () => {
              const sha256 = hash.digest("hex");
              if (expectedTotal != null && bytesReceived !== expectedTotal) {
                try { fs.unlinkSync(stagedLocal); } catch {}
                reject(new Error("Remote download size did not match its Content-Length; the local destination was preserved."));
                return;
              }
              if (bytesReceived !== remoteInfo.size || !safeEqual(sha256, remoteInfo.sha256)) {
                try { fs.unlinkSync(stagedLocal); } catch {}
                reject(new Error("Remote file changed or failed SHA-256 verification; the local destination was preserved."));
                return;
              }
              resolve({ bytesReceived, expectedTotal, sha256 });
            });
            writeStream.on("error", error => { try { fs.unlinkSync(stagedLocal); } catch {} reject(error); });
            res.on("error", error => { writeStream.destroy(); try { fs.unlinkSync(stagedLocal); } catch {} reject(error); });
            res.on("aborted", () => { writeStream.destroy(new Error("Remote download ended early.")); });
          });
          req.on("error", error => { try { fs.unlinkSync(stagedLocal); } catch {} reject(error); });
          req.setTimeout(a.timeout_ms || 300000, () => { req.destroy(new Error("Transfer timed out.")); });
        });

        try {
          if (fs.existsSync(resolvedLocal) && !overwrite) {
            fs.unlinkSync(stagedLocal);
            return err("Local destination appeared during transfer. It was preserved.");
          }
          replaceFileAtomically(stagedLocal, resolvedLocal);
        } catch (error) {
          try { fs.unlinkSync(stagedLocal); } catch {}
          return err("Download completed but could not commit the local file: " + error.message);
        }

        const elapsedSec = Math.max((Date.now() - startTime) / 1000, 0.001);
        const speedMBs = (result.bytesReceived / (1024 * 1024) / elapsedSec).toFixed(2);
        let desktopNotice = "";
        if (process.platform === "win32" && typeof getKnownFolders === "function") {
          const kf = getKnownFolders();
          const homeDesktop = kf?.home ? path.join(kf.home, "Desktop") : "";
          if (homeDesktop && kf?.desktop && homeDesktop.toLowerCase() !== kf.desktop.toLowerCase() &&
              resolvedLocal.toLowerCase().startsWith(homeDesktop.toLowerCase() + path.sep)) {
            desktopNotice = `\n⚠ Visibility note: Saved into profile Desktop (${homeDesktop}), while Explorer shows OneDrive Desktop (${kf.desktop}). Use '@desktop' or '~/Desktop' next time to land directly on Explorer's Desktop.`;
          }
        }
        const resObj = ok(`✅ [TUNNEL PULL SUCCESSFUL]\nRemote: ${remoteUrl}\nSource (Remote): ${remoteActualPath}\nSaved To (Local): ${resolvedLocal}\nBytes Received: ${result.bytesReceived.toLocaleString()} bytes (${(result.bytesReceived / (1024 * 1024)).toFixed(2)} MB)\nTransfer Duration: ${elapsedSec.toFixed(2)}s\nAverage Speed: ${speedMBs} MB/s\nSHA-256 Checksum: ${result.sha256}${desktopNotice}`);
        resObj.meta = { action: "pull", localPath: resolvedLocal, remotePath: remoteActualPath, bytesTransferred: result.bytesReceived, sha256: result.sha256 };
        return resObj;
      } else if (action === "push") {
        if (!fs.existsSync(resolvedLocal)) return err(`Source file not found on this PC: ${resolvedLocal}`);
        const stat = fs.statSync(resolvedLocal);
        if (stat.isDirectory()) return err(`Source path is a folder, not a file: ${resolvedLocal}. Pick a specific file inside it or zip it first.`);

        const totalSize = stat.size;
        const sourceBaseHeader = encodeURIComponent(path.basename(resolvedLocal));
        const chunkSizeMb = Number(a.chunk_size_mb) || 40;
        if (!Number.isFinite(chunkSizeMb) || chunkSizeMb < 1 || chunkSizeMb > 80) return err("chunk_size_mb must be between 1 and 80.");
        const chunkSize = chunkSizeMb * 1024 * 1024;
        const { protocol } = new URL(remoteUrl);
        const client = protocol === "https:" ? https : http;
        const expectedSha = await hashFile(resolvedLocal);
        const transferId = crypto.randomUUID();

        if (totalSize <= chunkSize) {
          const uploadUrl = `${remoteUrl}/api/upload?mode=write&path=${encodeURIComponent(remoteInput)}`;
          const parsedUploadUrl = new URL(uploadUrl);

          const result = await new Promise((resolve, reject) => {
            const req = client.request({
              hostname: parsedUploadUrl.hostname,
              port: parsedUploadUrl.port || (protocol === "https:" ? 443 : 80),
              path: parsedUploadUrl.pathname + parsedUploadUrl.search,
              method: "POST",
              agent: protocol === "https:" ? PEER_HTTPS_AGENT : PEER_HTTP_AGENT,
              headers: {
                "Content-Type": "application/octet-stream",
                "Content-Length": totalSize,
                "Authorization": "Bearer " + remoteToken,
                ...(/^[\x20-\x7e]+$/.test(remoteInput) ? { "X-Target-Path": remoteInput } : {}),
                "X-Source-Name": sourceBaseHeader,
                "X-Transfer-Id": transferId,
                "X-Transfer-Final": "true",
                "X-SHA256": expectedSha,
                "X-Confirm-Overwrite": overwrite ? "true" : "false"
              }
            }, res => {
              let resBody = "";
              res.on("data", c => resBody += c);
              res.on("end", () => {
                try {
                  const parsed = JSON.parse(resBody);
                  if (res.statusCode >= 200 && res.statusCode < 300 && parsed.ok) resolve(parsed);
                  else {
                    const msg = parsed.error || `Remote returned HTTP ${res.statusCode}: ${resBody}`;
                    const eObj = new Error(msg);
                    eObj.statusCode = res.statusCode;
                    if (res.statusCode === 409 || /already exists|Destination exists|Confirm overwrite/i.test(msg)) eObj.code = "EEXIST";
                    reject(eObj);
                  }
                } catch {
                  const eObj = new Error(`Remote returned HTTP ${res.statusCode}: ${resBody}`);
                  eObj.statusCode = res.statusCode;
                  reject(eObj);
                }
              });
            });
            req.on("error", reject);
            const readStream = fs.createReadStream(resolvedLocal, { highWaterMark: 512 * 1024 });
            readStream.pipe(req);
            readStream.on("error", reject);
          });

          const savedRemote = result.path || remoteInput;
          const elapsedSec = Math.max((Date.now() - startTime) / 1000, 0.001);
          const speedMBs = (totalSize / (1024 * 1024) / elapsedSec).toFixed(2);
          const resObj = ok(`✅ [TUNNEL PUSH SUCCESSFUL]\nRemote: ${remoteUrl}\nSource (Local): ${resolvedLocal}\nSaved To (Remote): ${savedRemote}\nBytes Transferred: ${totalSize.toLocaleString()} bytes (${(totalSize / (1024 * 1024)).toFixed(2)} MB)\nTransfer Duration: ${elapsedSec.toFixed(2)}s\nAverage Speed: ${speedMBs} MB/s\nRemote SHA-256: ${result.sha256}`);
          resObj.meta = { action: "push", localPath: resolvedLocal, remotePath: savedRemote, bytesTransferred: totalSize, sha256: result.sha256 };
          return resObj;
        }

        let offset = 0;
        let chunkIndex = 0;
        const totalChunks = Math.ceil(totalSize / chunkSize);
        let finalChunkRes = null;

        while (offset < totalSize) {
          const end = Math.min(offset + chunkSize, totalSize);
          const currentChunkLength = end - offset;
          const mode = offset === 0 ? "write" : "append";
          const chunkUploadUrl = `${remoteUrl}/api/upload?mode=${mode}&offset=${offset}&path=${encodeURIComponent(remoteInput)}`;
          const parsedChunkUrl = new URL(chunkUploadUrl);

          finalChunkRes = await new Promise((resolve, reject) => {
            const req = client.request({
              hostname: parsedChunkUrl.hostname,
              port: parsedChunkUrl.port || (protocol === "https:" ? 443 : 80),
              path: parsedChunkUrl.pathname + parsedChunkUrl.search,
              method: "POST",
              agent: protocol === "https:" ? PEER_HTTPS_AGENT : PEER_HTTP_AGENT,
              headers: {
                "Content-Type": "application/octet-stream",
                "Content-Length": currentChunkLength,
                "Authorization": "Bearer " + remoteToken,
                ...(/^[\x20-\x7e]+$/.test(remoteInput) ? { "X-Target-Path": remoteInput } : {}),
                "X-Source-Name": sourceBaseHeader,
                "X-Transfer-Id": transferId,
                "X-Transfer-Final": end >= totalSize ? "true" : "false",
                "X-SHA256": end >= totalSize ? expectedSha : "",
                "X-Confirm-Overwrite": overwrite ? "true" : "false"
              }
            }, res => {
              let resBody = "";
              res.on("data", c => resBody += c);
              res.on("end", () => {
                try {
                  const p = JSON.parse(resBody);
                  if (res.statusCode >= 200 && res.statusCode < 300 && p.ok) resolve(p);
                  else {
                    const msg = p.error || `Chunk ${chunkIndex + 1}/${totalChunks} failed: HTTP ${res.statusCode} ${resBody}`;
                    const eObj = new Error(msg);
                    eObj.statusCode = res.statusCode;
                    if (res.statusCode === 409 || /already exists|Destination exists|Confirm overwrite/i.test(msg)) eObj.code = "EEXIST";
                    reject(eObj);
                  }
                } catch {
                  const eObj = new Error(`Chunk ${chunkIndex + 1}/${totalChunks} failed: HTTP ${res.statusCode} ${resBody}`);
                  eObj.statusCode = res.statusCode;
                  reject(eObj);
                }
              });
            });
            req.on("error", reject);
            const chunkStream = fs.createReadStream(resolvedLocal, { start: offset, end: end - 1, highWaterMark: 512 * 1024 });
            chunkStream.pipe(req);
            chunkStream.on("error", reject);
          });

          offset = end;
          chunkIndex++;
        }

        const savedRemote = (finalChunkRes && finalChunkRes.path) || remoteInput;
        const elapsedSec = Math.max((Date.now() - startTime) / 1000, 0.001);
        const speedMBs = (totalSize / (1024 * 1024) / elapsedSec).toFixed(2);
        const resObj = ok(`✅ [TUNNEL CHUNKED PUSH SUCCESSFUL]\nRemote: ${remoteUrl}\nSource (Local): ${resolvedLocal}\nSaved To (Remote): ${savedRemote}\nTotal Chunks Sent: ${totalChunks}\nTotal Transferred: ${totalSize.toLocaleString()} bytes (${(totalSize / (1024 * 1024)).toFixed(2)} MB)\nTransfer Duration: ${elapsedSec.toFixed(2)}s\nAverage Speed: ${speedMBs} MB/s`);
        resObj.meta = { action: "push", localPath: resolvedLocal, remotePath: savedRemote, bytesTransferred: totalSize, sha256: expectedSha };
        return resObj;
      }

      return err(`Unknown action: ${action}. Use 'pull' or 'push'.`);
    } catch (e) {
      const resObj = err("Tunnel transfer failed: " + e.message);
      resObj.meta = {
        action,
        ...(e.statusCode ? { statusCode: e.statusCode } : {}),
        ...(e.code ? { code: e.code } : {}),
        ...(resolvedLocal ? { localPath: resolvedLocal } : {}),
        ...(remoteInput ? { remotePath: remoteInput } : {})
      };
      return resObj;
    }
  }

  return {
    normalizePeerBaseUrl,
    readPeerProfile,
    savePeerProfile,
    deletePeerProfile,
    peerRequest,
    getPeerTelemetry,
    transfer_file_tunnel
  };
}

module.exports = { createPeerService };
