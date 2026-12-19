"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const net = require("net");
const dns = require("dns");
const { execFile } = require("child_process");
const { Readable, Transform } = require("stream");
const { pipeline } = require("stream/promises");

function htmlToMarkdown(html) {
  if (!html) return "";
  let text = html;
  text = text.replace(/<script[\s\S]*?<\/script>/gi, "");
  text = text.replace(/<style[\s\S]*?<\/style>/gi, "");
  text = text.replace(/<noscript[\s\S]*?<\/noscript>/gi, "");
  text = text.replace(/<svg[\s\S]*?<\/svg>/gi, "");
  text = text.replace(/<!--[\s\S]*?-->/g, "");

  text = text.replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, "\n# $1\n");
  text = text.replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, "\n## $1\n");
  text = text.replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, "\n### $1\n");
  text = text.replace(/<h4[^>]*>([\s\S]*?)<\/h4>/gi, "\n#### $1\n");

  text = text.replace(/<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, "[$2]($1)");
  text = text.replace(/<img[^>]*src=["']([^"']+)["'][^>]*alt=["']([^"']*)["'][^>]*>/gi, "![$2]($1)");
  text = text.replace(/<img[^>]*src=["']([^"']+)["'][^>]*>/gi, "![]($1)");

  text = text.replace(/<(strong|b)[^>]*>([\s\S]*?)<\/(strong|b)>/gi, "**$2**");
  text = text.replace(/<(em|i)[^>]*>([\s\S]*?)<\/(em|i)>/gi, "*$2*");
  text = text.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, "`$1`");
  text = text.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, "\n```\n$1\n```\n");

  text = text.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, "\n- $1");
  text = text.replace(/<p[^>]*>([\s\S]*?)<\/p>/gi, "\n$1\n");
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<hr\s*\/?>/gi, "\n---\n");

  text = text.replace(/<[^>]+>/g, "");
  text = text.replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");

  return text.replace(/\n\s+\n/g, "\n\n").replace(/\n{3,}/g, "\n\n").trim();
}

function safeParseJson(str, fallback = {}) {
  try {
    if (!str) return fallback;
    const text = String(str).trim();
    try { return JSON.parse(text); } catch {}
    const start = Math.min(...[text.indexOf("{"), text.indexOf("[")].filter(index => index >= 0));
    if (!Number.isFinite(start)) return fallback;
    const opener = text[start];
    const closer = opener === "{" ? "}" : "]";
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === opener) depth++;
      else if (ch === closer && --depth === 0) return JSON.parse(text.slice(start, i + 1));
    }
    return fallback;
  } catch {
    return fallback;
  }
}

function decodeHtmlText(value) {
  return String(value || "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Math.min(0x10ffff, Number(code) || 0))).replace(/\s+/g, " ").trim();
}

async function readResponseTextBounded(response, maxBytes = 2 * 1024 * 1024) {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) throw new Error(`Response exceeds the ${maxBytes} byte limit.`);
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Response exceeds the ${maxBytes} byte limit.`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, total).toString("utf8");
}

function isPublicWebAddress(address) {
  const value = String(address || "").toLowerCase().split("%")[0].replace(/^::ffff:/, "");
  if (net.isIPv4(value)) {
    const [a, b] = value.split(".").map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      a === 100 && b >= 64 && b <= 127 || a === 169 && b === 254 ||
      a === 172 && b >= 16 && b <= 31 || a === 192 && (b === 0 || b === 168) ||
      a === 192 && value.startsWith("192.0.2.") || a === 192 && value.startsWith("192.88.99.") ||
      a === 198 && (b === 18 || b === 19 || value.startsWith("198.51.100.")) ||
      a === 203 && value.startsWith("203.0.113."));
  }
  if (!net.isIPv6(value)) return false;
  const groups = value.split(":");
  const first = parseInt(groups[0] || "0", 16);
  const second = parseInt(groups[1] || "0", 16);
  return first >= 0x2000 && first <= 0x3fff && first !== 0x2002 &&
    !(first === 0x2001 && (second === 0x0db8 || second <= 0x01ff));
}

async function assertPublicWebTarget(target) {
  if (!(target instanceof URL) || !["http:", "https:"].includes(target.protocol) || target.username || target.password) {
    throw new Error("Only public HTTP or HTTPS URLs without embedded credentials are supported.");
  }
  const hostname = target.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (net.isIP(hostname)) {
    if (!isPublicWebAddress(hostname)) throw new Error("Private, local, or reserved network addresses are blocked by web tools.");
    return { address: hostname, family: net.isIP(hostname) };
  }
  const records = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  if (!records.length || records.some(record => !isPublicWebAddress(record.address))) {
    throw new Error("The target resolves to a private, local, or reserved network address.");
  }
  return records[0];
}

function getChromeExe() {
  if (process.platform === "win32") {
    const localApp = process.env.LOCALAPPDATA || "";
    const candidates = [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      localApp ? path.join(localApp, "Google", "Chrome", "Application", "chrome.exe") : "",
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      localApp ? path.join(localApp, "Microsoft", "Edge", "Application", "msedge.exe") : ""
    ].filter(Boolean);
    return candidates.find(p => fs.existsSync(p)) || null;
  }
  const unixCandidates = ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"];
  return unixCandidates.find(p => fs.existsSync(p)) || null;
}

function createWebTools({ rt, sec, logDir, ok, err, replaceFileAtomically }) {
  const PUBLIC_WEB_AGENTS = new Map();
  let activeHttpPort = Number(process.env.MCPILOT_PORT) || 7878;

  function resolveToolPath(p) {
    const s = String(p || "").trim();
    if (!s) return "";
    return rt.resolveHostPath ? rt.resolveHostPath(s) : path.resolve(rt.expandHostPath ? rt.expandHostPath(s) : s);
  }

  function setActiveHttpPort(port) {
    activeHttpPort = port;
  }

  function getPublicWebAgent(target) {
    const key = target.origin;
    let agent = PUBLIC_WEB_AGENTS.get(key);
    if (agent) {
      PUBLIC_WEB_AGENTS.delete(key);
      PUBLIC_WEB_AGENTS.set(key, agent);
      return agent;
    }
    const Agent = target.protocol === "https:" ? https.Agent : http.Agent;
    agent = new Agent({ keepAlive: true, maxSockets: 4, maxFreeSockets: 2, timeout: 30000 });
    PUBLIC_WEB_AGENTS.set(key, agent);
    if (PUBLIC_WEB_AGENTS.size > 16) {
      const oldestKey = PUBLIC_WEB_AGENTS.keys().next().value;
      const oldestAgent = PUBLIC_WEB_AGENTS.get(oldestKey);
      PUBLIC_WEB_AGENTS.delete(oldestKey);
      oldestAgent?.destroy();
    }
    return agent;
  }

  function requestPinnedWebResponse(target, options, address) {
    return new Promise((resolve, reject) => {
      const secure = target.protocol === "https:";
      const client = secure ? https : http;
      const headers = new Headers(options.headers || {});
      headers.set("host", target.host);
      const requestHeaders = Object.fromEntries(headers.entries());
      const lookup = (_hostname, lookupOptions, callback) => {
        if (typeof lookupOptions === "function") callback = lookupOptions;
        if (lookupOptions && lookupOptions.all) callback(null, [address]);
        else callback(null, address.address, address.family);
      };
      const request = client.request({
        protocol: target.protocol,
        hostname: address.address,
        family: address.family,
        port: target.port || (secure ? 443 : 80),
        path: target.pathname + target.search,
        method: options.method || "GET",
        headers: requestHeaders,
        agent: getPublicWebAgent(target),
        lookup,
        ...(secure && !net.isIP(target.hostname.replace(/^\[|\]$/g, "")) ? { servername: target.hostname } : {}),
        ...(options.signal ? { signal: options.signal } : {})
      }, incoming => {
        try {
          const responseHeaders = new Headers();
          for (const [name, value] of Object.entries(incoming.headers)) {
            if (value == null) continue;
            for (const entry of Array.isArray(value) ? value : [value]) responseHeaders.append(name, String(entry));
          }
          const status = incoming.statusCode || 502;
          const body = [204, 205, 304].includes(status) ? null : Readable.toWeb(incoming);
          const response = new Response(body, { status, statusText: incoming.statusMessage || "", headers: responseHeaders });
          Object.defineProperty(response, "url", { value: target.href });
          resolve(response);
        } catch (error) {
          incoming.destroy();
          reject(error);
        }
      });
      request.on("error", reject);
      if (options.body != null) request.write(options.body);
      request.end();
    });
  }

  async function fetchPublicResponse(targetUrl, options = {}, maxRedirects = 5) {
    let target;
    try { target = new URL(targetUrl); } catch { throw new Error("Enter a valid URL."); }
    for (let redirects = 0; redirects <= maxRedirects; redirects++) {
      const address = await assertPublicWebTarget(target);
      const response = await requestPinnedWebResponse(target, options, address);
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) throw new Error(`The server returned HTTP ${response.status} without a redirect target.`);
      if (redirects === maxRedirects) throw new Error("The page redirected too many times.");
      target = new URL(location, target);
    }
    throw new Error("The page redirected too many times.");
  }

  async function fetchWebText(targetUrl, timeoutMs = 15000, maxBytes = 2 * 1024 * 1024) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(Math.max(Number(timeoutMs) || 15000, 1000), 120000));
    try {
      const response = await fetchPublicResponse(targetUrl, {
        signal: controller.signal,
        headers: { "User-Agent": "MCPilot/4.0 (+web-fetch)" }
      });
      const body = await readResponseTextBounded(response, maxBytes);
      return { response, body };
    } finally { clearTimeout(timer); }
  }

  const webTools = {
    convert_html_to_markdown: async a => {
      try {
        return ok(htmlToMarkdown(a.html || ""));
      } catch (e) {
        return err("Conversion error: " + e.message);
      }
    },

    web_screenshot: async a => {
      let userDataDir = "";
      let psScript = "";
      try {
        const targetUrl = a.url;
        if (!targetUrl) return err("url parameter is required.");
        const rawSave = String(a.save_path || "").trim();
        let savePath = rawSave ? resolveToolPath(rawSave) : path.join(logDir, `screenshot-${Date.now()}.png`);
        if (rawSave && (/[\\/]$/.test(rawSave) || (fs.existsSync(savePath) && fs.statSync(savePath).isDirectory()))) {
          savePath = path.join(savePath, `screenshot-${Date.now()}.png`);
        }
        const blocked = rt.pathPolicy("overwrite", savePath);
        if (blocked) return err(blocked);
        const chromeExe = getChromeExe();
        if (!chromeExe) return err("Google Chrome or Microsoft Edge executable not found on host machine.");
        const parsed = new URL(targetUrl);
        if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
          return err("Screenshot URL must use HTTP or HTTPS and must not embed credentials.");
        }
        await assertPublicWebTarget(parsed);
        fs.mkdirSync(path.dirname(savePath), { recursive: true });
        userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpilot-webshot-ud-"));
        const browserArgs = [
          "--headless=new",
          `--user-data-dir=${userDataDir}`,
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-gpu",
          "--hide-scrollbars",
          "--window-size=1280,1024",
          `--screenshot=${savePath}`,
          parsed.href
        ];
        if (process.platform === "win32") {
          const escPs = s => String(s).replace(/'/g, "''");
          psScript = path.join(os.tmpdir(), `mcpilot-ws-${Date.now()}-${Math.random().toString(36).slice(2)}.ps1`);
          const argLiterals = browserArgs.map(arg => `'${escPs(arg)}'`).join(",");
          const scriptBody = [
            `$exe = '${escPs(chromeExe)}'`,
            `$argList = @(${argLiterals})`,
            `$p = Start-Process -FilePath $exe -ArgumentList $argList -WindowStyle Hidden -PassThru -Wait`,
            "if ($p.ExitCode -ne 0 -and -not (Test-Path -LiteralPath '" + escPs(savePath) + "' -PathType Leaf)) { throw ('Headless browser exited with code ' + $p.ExitCode) }"
          ].join("\r\n");
          fs.writeFileSync(psScript, rt.PS_BOM + scriptBody, { encoding: "utf8" });
          const psRes = await rt.runPsFile(psScript, { windowsHide: true }, 25000);
          if (psRes.error && !fs.existsSync(savePath)) {
            throw new Error((psRes.stderr || psRes.error.message || "Headless browser launch failed.").trim());
          }
        } else {
          await new Promise((resolve, reject) => {
            const cp = execFile(chromeExe, browserArgs, { windowsHide: true, timeout: 0 }, e => {
              clearTimeout(timer);
              if (e && !fs.existsSync(savePath)) reject(e);
              else resolve();
            });
            const timer = setTimeout(() => { rt.killProcessTree(cp.pid); reject(new Error("Headless browser timed out.")); }, 20000);
          });
        }
        if (fs.existsSync(savePath)) {
          const stat = fs.statSync(savePath);
          const browserName = /msedge\.exe$/i.test(chromeExe) ? "Microsoft Edge" : "Google Chrome";
          return ok(`✅ Web Screenshot captured successfully via ${browserName} (${stat.size.toLocaleString()} bytes)!\nSaved to: ${savePath}`);
        }
        return err("Screenshot command executed but output file was not created.");
      } catch (e) {
        return err("Screenshot failed: " + e.message);
      } finally {
        if (psScript) try { fs.unlinkSync(psScript); } catch {}
        if (userDataDir) try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
      }
    },
    capture_web_screenshot: async a => webTools.web_screenshot(a),

    web_fetch: async a => {
      try {
        const targetUrl = String(a.url || "").trim();
        if (!targetUrl) return err("url parameter is required.");
        const maxChars = Math.min(50000, Math.max(500, Number(a.max_chars) || 12000));
        const { response, body } = await fetchWebText(targetUrl, a.timeout_ms, 2 * 1024 * 1024);
        const contentType = response.headers.get("content-type") || "";
        const source = /html|xhtml/i.test(contentType) ? htmlToMarkdown(body) : body;
        return ok(JSON.stringify({
          url: response.url || targetUrl,
          status: response.status,
          contentType,
          title: (body.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] ? decodeHtmlText((body.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]) : "",
          truncated: source.length > maxChars,
          content: source.slice(0, maxChars)
        }, null, 2));
      } catch (e) { return err("web_fetch failed: " + e.message); }
    },

    web_search: async a => {
      try {
        const query = String(a.query || "").trim();
        if (!query || query.length > 500) return err("query is required and must be no longer than 500 characters.");
        const maxResults = Math.min(10, Math.max(1, Number(a.max_results) || 5));
        const timeoutMs = Math.min(Math.max(Number(a.timeout_ms) || 15000, 1000), 30000);
        const results = [];
        const errors = [];

        try {
          const endpoint = "https://www.bing.com/search?format=rss&q=" + encodeURIComponent(query);
          const { response, body } = await fetchWebText(endpoint, timeoutMs, 1024 * 1024);
          if (!response.ok) throw new Error(`Bing returned HTTP ${response.status}.`);
          const itemPattern = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
          let itemMatch;
          while ((itemMatch = itemPattern.exec(body)) && results.length < maxResults) {
            const field = name => {
              const match = itemMatch[1].match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, "i"));
              return match ? match[1].replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, "$1").trim() : "";
            };
            const title = decodeHtmlText(field("title"));
            const link = decodeHtmlText(field("link"));
            const snippet = decodeHtmlText(field("description"));
            try {
              const target = new URL(link);
              if (!["http:", "https:"].includes(target.protocol) || !title || /(^|\.)bing\.com$/i.test(target.hostname)) continue;
              results.push({ title, url: target.href, snippet });
            } catch {}
          }
          if (results.length) return ok(JSON.stringify({ query, provider: "Bing RSS", results }, null, 2));
        } catch (error) { errors.push(error.message); }

        try {
          const endpoint = "https://api.duckduckgo.com/?q=" + encodeURIComponent(query) + "&format=json&no_html=1&skip_disambig=1";
          const { response, body } = await fetchWebText(endpoint, timeoutMs, 1024 * 1024);
          const answer = safeParseJson(body, null);
          if (!answer || typeof answer !== "object") throw new Error(`DuckDuckGo returned invalid data (HTTP ${response.status}).`);
          const addResult = (title, urlValue, snippet) => {
            if (!title || !urlValue || results.length >= maxResults) return;
            try {
              const target = new URL(urlValue);
              if (!["http:", "https:"].includes(target.protocol)) return;
              results.push({ title: decodeHtmlText(title), url: target.href, snippet: decodeHtmlText(snippet || "") });
            } catch {}
          };
          addResult(answer.Heading || answer.AbstractSource, answer.AbstractURL, answer.AbstractText);
          for (const item of Array.isArray(answer.Results) ? answer.Results : []) addResult(item.Text, item.FirstURL, item.Text);
          const addRelated = items => {
            for (const item of Array.isArray(items) ? items : []) {
              if (results.length >= maxResults) return;
              if (item && Array.isArray(item.Topics)) addRelated(item.Topics);
              else if (item) addResult(item.Text, item.FirstURL, item.Text);
            }
          };
          addRelated(answer.RelatedTopics);
          if (results.length) return ok(JSON.stringify({ query, provider: "DuckDuckGo Instant Answer", results }, null, 2));
        } catch (error) { errors.push(error.message); }

        const details = errors.length ? ` Search providers reported: ${errors.join("; ")}` : "";
        return err(`No search results were available for this query. Try a broader phrase or retry later.${details}`);
      } catch (e) { return err("web_search failed: " + e.message); }
    },

    deep_research_web: async a => {
      try {
        const query = a.query;
        if (!query) return err("query parameter is required.");
        const maxResults = Math.min(8, Math.max(1, Number(a.max_results) || 5));

        const subQueries = [
          query,
          `${query} core architecture design patterns`,
          `${query} official documentation github repository`,
          `${query} benchmarks production integration features`
        ];

        const allUrls = [];
        await Promise.all(subQueries.map(async sq => {
          try {
            const result = await webTools.web_search({ query: sq, max_results: Math.min(5, maxResults) });
            if (!result.isError) {
              const parsed = safeParseJson(result.content[0]?.text, {});
              allUrls.push(...(parsed.results || []).map(item => item.url).filter(Boolean));
            }
          } catch {}
        }));

        const uniqueUrls = [...new Set(allUrls)].slice(0, maxResults);

        if (!uniqueUrls.length) {
          return ok(`=== PRODUCTION DEEP RESEARCH REPORT ===\nQuery: "${query}"\nNo direct links retrieved from search engines.`);
        }

        const fetchedResults = new Array(uniqueUrls.length);
        let nextIndex = 0;
        const workers = Array.from({ length: Math.min(4, uniqueUrls.length) }, async () => {
          while (true) {
            const idx = nextIndex++;
            if (idx >= uniqueUrls.length) return;
            const u = uniqueUrls[idx];
            try {
              const { response, body } = await fetchWebText(u, 12000, 1024 * 1024);
              const md = /html|xhtml/i.test(response.headers.get("content-type") || "") ? htmlToMarkdown(body) : body;
              const titleMatch = body.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
              const title = titleMatch ? decodeHtmlText(titleMatch[1]) : "Untitled Document";
              fetchedResults[idx] = { id: idx + 1, url: response.url || u, status: response.status, title: title.trim(), chars: md.length, markdown: md.slice(0, 5000) };
            } catch (error) {
              fetchedResults[idx] = { id: idx + 1, url: u, status: "unavailable", title: "Fetch failed", chars: 0, markdown: error.message };
            }
          }
        });
        await Promise.all(workers);

        const totalChars = fetchedResults.reduce((acc, curr) => acc + curr.chars, 0);

        let report = `# Web Research: "${query}"\n`;
        report += `*Generated: ${new Date().toISOString()} | Search queries: ${subQueries.length} | Sources retrieved: ${fetchedResults.length} | Source text: ${totalChars.toLocaleString()} characters*\n\n`;
        report += `This report collects excerpts from search results. It does not independently verify claims or assign source reliability scores.\n\n`;
        report += `## Sources\n\n`;
        report += `| Ref | Title | HTTP status | Retrieved characters | URL |\n`;
        report += `| :---: | :--- | :---: | ---: | :--- |\n`;
        fetchedResults.forEach(r => {
          report += `| [${r.id}] | **${r.title.slice(0, 70)}** | \`${r.status}\` | ${r.chars.toLocaleString()} | [Open](${r.url}) |\n`;
        });
        report += `\n---\n\n`;
        report += `## Retrieved excerpts\n\n`;
        fetchedResults.forEach(r => {
          report += `### Source [${r.id}]: ${r.title}\n`;
          report += `*URL*: [${r.url}](${r.url})\n`;
          report += `*HTTP status*: \`${r.status}\` | *Retrieved text*: ${r.chars.toLocaleString()} characters\n\n`;
          report += `${r.markdown.slice(0, 3500)}\n\n---\n\n`;
        });
        report += `## References\n`;
        fetchedResults.forEach(r => {
          report += `${r.id}. [${r.title}](${r.url}) (HTTP \`${r.status}\`)\n`;
        });

        return ok(report);
      } catch (e) {
        return err("Production Deep Research failed: " + e.message);
      }
    },

    scrape: async a => {
      try {
        const action = String(a.action || "fetch").toLowerCase();
        const maxChars = Math.min(12000, Math.max(500, Number(a.max_chars) || 6000));
        const timeoutMs = Math.min(30000, Math.max(1000, Number(a.timeout_ms) || 12000));
        if (["auto", "hybrid", "fetch"].includes(action)) return await webTools.web_fetch({ url: a.url, max_chars: maxChars, timeout_ms: timeoutMs });
        if (action === "search") {
          const query = String(a.query || a.url || "").trim();
          if (!query) return err("query is required for search mode.");
          return await webTools.web_search({ query, max_results: a.max_results || 5, timeout_ms: timeoutMs });
        }
        if (action === "bulk") {
          if (!Array.isArray(a.urls) || !a.urls.length || a.urls.length > 5) return err("Provide 1 to 5 public URLs for bulk mode.");
          const results = await Promise.all(a.urls.map(async target => {
            const response = await webTools.web_fetch({ url: target, max_chars: maxChars, timeout_ms: timeoutMs });
            return { url: target, ok: !response.isError, result: safeParseJson(response.content?.[0]?.text, null), error: response.isError ? response.content?.[0]?.text : undefined };
          }));
          return ok(JSON.stringify({ action, results }, null, 2));
        }
        if (action === "crawl") {
          if (!a.url) return err("url is required for crawl mode.");
          const startUrl = new URL(a.url);
          await assertPublicWebTarget(startUrl);
          const maxPages = Math.min(8, Math.max(1, Number(a.max_pages) || 5));
          const queue = [startUrl.href];
          const visited = new Set();
          const pages = [];
          while (queue.length && pages.length < maxPages) {
            const current = queue.shift();
            if (visited.has(current)) continue;
            visited.add(current);
            try {
              const { response, body } = await fetchWebText(current, timeoutMs, 512 * 1024);
              const finalUrl = new URL(response.url || current);
              if (finalUrl.origin !== startUrl.origin) continue;
              const contentType = response.headers.get("content-type") || "";
              const content = /html|xhtml/i.test(contentType) ? htmlToMarkdown(body) : body;
              const titleMatch = body.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
              pages.push({ url: finalUrl.href, status: response.status, title: titleMatch ? decodeHtmlText(titleMatch[1]) : "", content: content.slice(0, maxChars) });
              if (/html|xhtml/i.test(contentType)) {
                const linkPattern = /\bhref\s*=\s*["']([^"']+)["']/gi;
                let match;
                while ((match = linkPattern.exec(body)) && queue.length + pages.length < maxPages * 4) {
                  try {
                    const linked = new URL(decodeHtmlText(match[1]), finalUrl);
                    if (linked.origin === startUrl.origin && !visited.has(linked.href) && !queue.includes(linked.href)) queue.push(linked.href);
                  } catch {}
                }
              }
            } catch (error) { pages.push({ url: current, error: error.message }); }
          }
          return ok(JSON.stringify({ action, startUrl: startUrl.href, pages }, null, 2));
        }
        return err("Use action fetch, search, crawl, or bulk.");
      } catch (e) {
        return err("Web retrieval failed: " + e.message);
      }
    },

    http_request: async a => {
      let timer;
      try {
        const target = new URL(a.url);
        if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) {
          return err("Only HTTP or HTTPS URLs without embedded credentials are supported.");
        }
        const rawHost = target.hostname.toLowerCase().replace(/^\[|\]$/g, "");
        const hostClean = sec.normalizeIp ? sec.normalizeIp(rawHost) : rawHost;
        const selfPort = activeHttpPort;
        const wdPort = Number(process.env.MCPILOT_WATCHDOG_PORT) || 27878;
        const targetPort = Number(target.port || (target.protocol === "https:" ? 443 : 80));
        if (hostClean === "169.254.169.254" || hostClean === "fd00:ec2::254" || hostClean === "metadata.google.internal") {
          return err("Refused: cloud metadata endpoints are blocked by SSRF policy.");
        }
        const isLocalAlias = sec.isLoopback(hostClean) || hostClean === "0.0.0.0" || hostClean === "::";
        if (isLocalAlias && (targetPort === wdPort || targetPort === 20241 || (targetPort === selfPort && /^\/(?:api\/session|api\/admin|authorize)/.test(target.pathname)))) {
          return err("Refused: internal supervisor and auth routes cannot be targeted via http_request.");
        }
        const method = String(a.method || "GET").toUpperCase();
        if (!/^[A-Z]{3,10}$/.test(method)) return err("Invalid HTTP method.");
        const headers = a.headers && typeof a.headers === "object" && !Array.isArray(a.headers) ? a.headers : {};
        if (Object.keys(headers).length > 50) return err("At most 50 HTTP headers are allowed.");
        if (a.body != null && String(a.body).length > 1024 * 1024) return err("Request body exceeds the 1 MB limit.");
        const controller = new AbortController();
        timer = setTimeout(() => controller.abort(), Math.min(Math.max(Number(a.timeout_ms) || 30000, 1000), 120000));
        const response = await fetch(target, { method, headers, body: ["GET", "HEAD"].includes(method) ? undefined : a.body, signal: controller.signal, redirect: "follow" });
        const body = await readResponseTextBounded(response, 2 * 1024 * 1024);
        return ok(`HTTP ${response.status} ${response.statusText}\n${response.url}\n\n${body}`);
      } catch (e) { return err("HTTP request failed: " + e.message); }
      finally { if (timer) clearTimeout(timer); }
    },

    download_file: async a => {
      let timer;
      let tempPath = "";
      try {
        if (!a.url || !a.destination) return err("Both url and destination are required.");
        const target = new URL(a.url);
        if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) {
          return err("Only HTTP or HTTPS URLs without embedded credentials are supported.");
        }
        const rawDest = String(a.destination || "").trim();
        let destination = resolveToolPath(rawDest);
        if (/[\\/]$/.test(rawDest) || (fs.existsSync(destination) && fs.statSync(destination).isDirectory())) {
          const base = decodeURIComponent(path.posix.basename(target.pathname || "") || "").replace(/[\\/:*?"<>|\0]/g, "_").trim();
          destination = path.join(destination, (base && base !== "." && base !== "..") ? base : `download-${Date.now()}.bin`);
        }
        const blocked = rt.pathPolicy("overwrite", destination);
        if (blocked) return err(blocked);
        await fs.promises.mkdir(path.dirname(destination), { recursive: true });
        tempPath = path.join(path.dirname(destination), "." + path.basename(destination) + ".mcpilot-download-" + crypto.randomBytes(8).toString("hex") + ".part");
        const controller = new AbortController();
        timer = setTimeout(() => controller.abort(), Math.min(Math.max(Number(a.timeout_ms) || 60000, 1000), 300000));
        const response = await fetchPublicResponse(target, { signal: controller.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const maxBytes = Math.max(1, Number(process.env.MCPILOT_MAX_DOWNLOAD_BYTES) || 20 * 1024 * 1024 * 1024);
        const declared = Number(response.headers.get("content-length"));
        if (Number.isFinite(declared) && declared > maxBytes) throw new Error("Download exceeds MCPILOT_MAX_DOWNLOAD_BYTES.");
        const hash = crypto.createHash("sha256");
        let bytes = 0;
        const meter = new Transform({
          transform(chunk, _encoding, callback) {
            bytes += chunk.length;
            if (bytes > maxBytes) { callback(new Error("Download exceeded MCPILOT_MAX_DOWNLOAD_BYTES.")); return; }
            hash.update(chunk);
            callback(null, chunk);
          }
        });
        const source = response.body ? Readable.fromWeb(response.body) : Readable.from([]);
        await pipeline(source, meter, fs.createWriteStream(tempPath, { flags: "wx" }));
        replaceFileAtomically(tempPath, destination);
        tempPath = "";
        return ok(JSON.stringify({ downloaded: true, destination, bytes, sha256: hash.digest("hex") }, null, 2));
      } catch (e) { return err("Download failed: " + e.message); }
      finally {
        if (timer) clearTimeout(timer);
        if (tempPath) try { await fs.promises.unlink(tempPath); } catch {}
      }
    },

    scrape_crawl4ai: async a => webTools.scrape({ ...a, action: "fetch" }),
    scrape_firecrawl: async a => webTools.scrape({ ...a, action: "crawl" }),
    scrape_playwright: async a => webTools.scrape({ ...a, action: "fetch" }),
    scrape_stealth_browser: async a => webTools.scrape({ ...a, action: "search" }),
    scrape_scrapy_bulk: async a => webTools.scrape({ ...a, action: "bulk" }),
    scrape_hybrid_orchestrator: async a => webTools.scrape({ ...a, action: "auto" })
  };

  return { webTools, setActiveHttpPort, getActiveHttpPort: () => activeHttpPort };
}

module.exports = { createWebTools };
