"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const { execFile } = require("child_process");

function createPeerService({ peerProfileFile, isPrivateNetworkIp, safeEqual, hashFile, replaceFileAtomically, ok, err }) {
  const PEER_HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 24, maxFreeSockets: 8, timeout: 60000 });
  const PEER_HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 24, maxFreeSockets: 8, timeout: 60000 });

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

  function peerRequest(profile, route, options = {}) {
    const target = new URL(route.replace(/^\//, ""), profile.url.replace(/\/$/, "") + "/");
    const client = target.protocol === "https:" ? https : http;
    const body = options.body === undefined ? null : Buffer.from(JSON.stringify(options.body));
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => { if (!settled) { settled = true; fn(value); } };
      const request = client.request(target, {
        method: options.method || "GET",
        agent: target.protocol === "https:" ? PEER_HTTPS_AGENT : PEER_HTTP_AGENT,
        headers: {
          Authorization: "Bearer " + profile.token,
          Accept: "application/json",
          ...(body ? { "Content-Type": "application/json", "Content-Length": body.length } : {})
        }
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
          const text = Buffer.concat(chunks).toString("utf8");
          let payload;
          try { payload = text ? JSON.parse(text) : {}; }
          catch { return finish(reject, new Error(`PC2 returned invalid JSON (HTTP ${response.statusCode || 0}).`)); }
          if (response.statusCode < 200 || response.statusCode >= 300) {
            const message = typeof payload.error === "string" ? payload.error.slice(0, 1000) : `PC2 returned HTTP ${response.statusCode}.`;
            return finish(reject, new Error(message));
          }
          finish(resolve, payload);
        });
        response.on("error", error => finish(reject, error));
      });
      request.setTimeout(Math.min(Math.max(Number(options.timeoutMs) || 15000, 1000), 300000), () => request.destroy(new Error("PC2 request timed out.")));
      request.on("error", error => finish(reject, error));
      if (body) request.write(body);
      request.end();
    });
  }

  async function transfer_file_tunnel(a) {
    try {
      const action = a.action || "pull";
      const remoteUrl = (a.remote_url || "").replace(/\/+$/, "");
      if (!remoteUrl) return err("Missing 'remote_url' parameter (e.g. 'https://pc2.kushalneedsmcp.online').");
      let remoteOrigin;
      try { remoteOrigin = new URL(remoteUrl); }
      catch { return err("The remote URL is invalid."); }
      const localRemote = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(remoteOrigin.hostname.toLowerCase()) || isPrivateNetworkIp(remoteOrigin.hostname) || remoteOrigin.hostname.toLowerCase().endsWith(".local");
      if (remoteOrigin.username || remoteOrigin.password || remoteOrigin.search || remoteOrigin.hash ||
          (remoteOrigin.protocol !== "https:" && !(remoteOrigin.protocol === "http:" && localRemote))) {
        return err("Use an HTTPS remote URL, or plain HTTP only for a loopback address. Do not put credentials in the URL.");
      }
      const remoteToken = typeof a.remote_token === "string" ? a.remote_token : "";
      if (!remoteToken) return err("A remote_token is required. Configure the peer key on the source machine; MCPilot will never reuse its own key for another PC.");
      const overwrite = a.overwrite === true;
      const localPath = a.local_path;
      const remotePath = a.remote_path;
      if (!localPath || !remotePath) return err("Both 'local_path' and 'remote_path' are required.");

      const resolvedLocal = path.resolve(localPath);
      const startTime = Date.now();

      if (action === "pull") {
        fs.mkdirSync(path.dirname(resolvedLocal), { recursive: true });
        if (fs.existsSync(resolvedLocal) && !overwrite) return err("Local destination already exists. Set overwrite=true to replace it.");
        const stagedLocal = path.join(path.dirname(resolvedLocal), "." + path.basename(resolvedLocal) + ".mcpilot-pull-" + crypto.randomBytes(10).toString("hex") + ".part");
        const client = remoteOrigin.protocol === "https:" ? https : http;
        const infoUrl = new URL(`${remoteUrl}/api/file-info`);
        infoUrl.searchParams.set("path", remotePath);
        infoUrl.searchParams.set("sha256", "true");
        const remoteInfo = await new Promise((resolve, reject) => {
          let body = "";
          const req = client.get(infoUrl, { agent: remoteOrigin.protocol === "https:" ? PEER_HTTPS_AGENT : PEER_HTTP_AGENT, headers: { Authorization: "Bearer " + remoteToken } }, res => {
            res.on("data", chunk => {
              body += chunk;
              if (body.length > 65536) req.destroy(new Error("Remote file metadata response was too large."));
            });
            res.on("end", () => {
              if (res.statusCode !== 200) return reject(new Error(`Remote metadata check failed with HTTP ${res.statusCode}.`));
              try {
                const info = JSON.parse(body);
                if (!info.ok || !info.isFile || !Number.isSafeInteger(info.size) || !/^[a-f0-9]{64}$/i.test(info.sha256 || "")) {
                  return reject(new Error("Remote file metadata was incomplete; the local file was not changed."));
                }
                resolve({ size: info.size, sha256: info.sha256.toLowerCase() });
              } catch { reject(new Error("Remote file metadata was invalid.")); }
            });
          });
          req.on("error", reject);
          req.setTimeout(a.timeout_ms || 300000, () => req.destroy(new Error("Remote metadata check timed out.")));
        });
        const downloadUrl = `${remoteUrl}/api/download?path=${encodeURIComponent(remotePath)}`;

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
        return ok(`✅ [TUNNEL PULL SUCCESSFUL]\nRemote: ${remoteUrl}\nRemote Path: ${remotePath}\nLocal Path: ${resolvedLocal}\nBytes Received: ${result.bytesReceived.toLocaleString()} bytes (${(result.bytesReceived / (1024 * 1024)).toFixed(2)} MB)\nTransfer Duration: ${elapsedSec.toFixed(2)}s\nAverage Speed: ${speedMBs} MB/s\nSHA-256 Checksum: ${result.sha256}`);
      } else if (action === "push") {
        if (!fs.existsSync(resolvedLocal)) return err(`Local file not found: ${resolvedLocal}`);
        const stat = fs.statSync(resolvedLocal);
        if (stat.isDirectory()) return err(`Local path is a directory. Please compress it with fast_compress first: ${resolvedLocal}`);

        const totalSize = stat.size;
        const chunkSizeMb = Number(a.chunk_size_mb) || 40;
        if (!Number.isFinite(chunkSizeMb) || chunkSizeMb < 1 || chunkSizeMb > 80) return err("chunk_size_mb must be between 1 and 80.");
        const chunkSize = chunkSizeMb * 1024 * 1024;
        const { protocol } = new URL(remoteUrl);
        const client = protocol === "https:" ? https : http;
        const expectedSha = await hashFile(resolvedLocal);
        const transferId = crypto.randomUUID();

        if (totalSize <= chunkSize) {
          const uploadUrl = `${remoteUrl}/api/upload?mode=write`;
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
                "X-Target-Path": remotePath,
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
                  else reject(new Error(`Remote returned HTTP ${res.statusCode}: ${resBody}`));
                } catch { reject(new Error(`Remote returned HTTP ${res.statusCode}: ${resBody}`)); }
              });
            });
            req.on("error", reject);
            const readStream = fs.createReadStream(resolvedLocal, { highWaterMark: 512 * 1024 });
            readStream.pipe(req);
            readStream.on("error", reject);
          });

          const elapsedSec = Math.max((Date.now() - startTime) / 1000, 0.001);
          const speedMBs = (totalSize / (1024 * 1024) / elapsedSec).toFixed(2);
          return ok(`✅ [TUNNEL PUSH SUCCESSFUL]\nLocal: ${resolvedLocal}\nRemote: ${remoteUrl}\nRemote Path: ${remotePath}\nBytes Transferred: ${totalSize.toLocaleString()} bytes (${(totalSize / (1024 * 1024)).toFixed(2)} MB)\nTransfer Duration: ${elapsedSec.toFixed(2)}s\nAverage Speed: ${speedMBs} MB/s\nRemote SHA-256: ${result.sha256}`);
        }

        let offset = 0;
        let chunkIndex = 0;
        const totalChunks = Math.ceil(totalSize / chunkSize);

        while (offset < totalSize) {
          const end = Math.min(offset + chunkSize, totalSize);
          const currentChunkLength = end - offset;
          const mode = offset === 0 ? "write" : "append";
          const chunkUploadUrl = `${remoteUrl}/api/upload?mode=${mode}&offset=${offset}`;
          const parsedChunkUrl = new URL(chunkUploadUrl);

          await new Promise((resolve, reject) => {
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
                "X-Target-Path": remotePath,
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
                  else reject(new Error(`Chunk ${chunkIndex + 1}/${totalChunks} failed: HTTP ${res.statusCode} ${resBody}`));
                } catch { reject(new Error(`Chunk ${chunkIndex + 1}/${totalChunks} failed: HTTP ${res.statusCode} ${resBody}`)); }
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

        const elapsedSec = Math.max((Date.now() - startTime) / 1000, 0.001);
        const speedMBs = (totalSize / (1024 * 1024) / elapsedSec).toFixed(2);
        return ok(`✅ [TUNNEL CHUNKED PUSH SUCCESSFUL]\nLocal: ${resolvedLocal}\nRemote: ${remoteUrl}\nRemote Path: ${remotePath}\nTotal Chunks Sent: ${totalChunks}\nTotal Transferred: ${totalSize.toLocaleString()} bytes (${(totalSize / (1024 * 1024)).toFixed(2)} MB)\nTransfer Duration: ${elapsedSec.toFixed(2)}s\nAverage Speed: ${speedMBs} MB/s`);
      }

      return err(`Unknown action: ${action}. Use 'pull' or 'push'.`);
    } catch (e) {
      return err("Tunnel transfer failed: " + e.message);
    }
  }

  return {
    normalizePeerBaseUrl,
    readPeerProfile,
    savePeerProfile,
    deletePeerProfile,
    peerRequest,
    transfer_file_tunnel
  };
}

module.exports = { createPeerService };
