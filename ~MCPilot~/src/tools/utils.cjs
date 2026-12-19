"use strict";

const net = require("net");
const dns = require("dns");
const crypto = require("crypto");

function createUtilTools({ rt, catalog, getTools, ok, err }) {
  const utilTools = {
    search_tools: async a => {
      try {
        const q = String(a.query || "").trim().toLowerCase();
        const cat = String(a.category || "").trim().toLowerCase();
        const roFilter = a.read_only !== undefined ? Boolean(a.read_only) : null;
        const limit = Math.min(200, Math.max(1, Number(a.limit) || 30));
        const matches = catalog.toolDefs.filter(t => {
          if (cat && catalog.describeToolCategory(t).toLowerCase() !== cat) return false;
          if (roFilter !== null && Boolean(t.ro) !== roFilter) return false;
          if (!q) return true;
          const mcpName = catalog.deriveMcpName(t);
          return t.name.toLowerCase().includes(q) || mcpName.toLowerCase().includes(q) || String(t.desc || "").toLowerCase().includes(q);
        }).slice(0, limit).map(t => ({
          name: catalog.deriveMcpName(t),
          restName: t.name,
          category: catalog.describeToolCategory(t),
          readOnly: !!t.ro,
          required: t.required || [],
          description: t.desc
        }));
        return ok(JSON.stringify({ totalMatched: matches.length, tools: matches }, null, 2));
      } catch (e) { return err(e.message); }
    },

    base64_control: async a => {
      if (typeof a.text !== "string") return err("Missing required 'text' string parameter.");
      const action = String(a.action || "encode").trim().toLowerCase();
      if (action === "encode") return ok(Buffer.from(a.text, "utf8").toString("base64"));
      if (action === "decode") {
        try { return ok(Buffer.from(a.text, "base64").toString("utf-8")); } catch (e) { return err(e.message); }
      }
      return err(`Unknown action: ${action}. Use: encode, decode`);
    },

    json_format: async a => {
      try {
        if (typeof a.text !== "string" || !a.text.trim()) return err("Missing required 'text' JSON string parameter.");
        return ok(JSON.stringify(JSON.parse(a.text.replace(/^\uFEFF/, "")), null, 2));
      } catch (e) { return err("Invalid JSON: " + e.message); }
    },

    uuid_generate: async () => ok(crypto.randomUUID()),

    regex_test: async a => {
      try {
        const pattern = String(a.pattern || ""), text = String(a.text || ""), flags = String(a.flags || "");
        if (pattern.length > 256 || text.length > 50000) return err("Pattern is limited to 256 characters and input to 50,000 characters.");
        if (/(?:\([^()]*[+*{|][^()]*\)|\[[^\]]+\]|\\?.)[+*{]\s*[+*{]/.test(pattern)) return err("This pattern uses nested or repeated quantifiers that can stall the server. Simplify it and try again.");
        const re = new RegExp(pattern, flags);
        const matches = [...text.matchAll(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g"))].slice(0, 100).map(match => ({ match: match[0].slice(0, 1000), index: match.index }));
        return ok(JSON.stringify({ matched: matches.length > 0, matches }, null, 2));
      } catch (e) { return err(e.message); }
    },

    port_scan: async a => {
      const target = String(a.host || "localhost").trim();
      const ports = Array.isArray(a.ports) ? [...new Set(a.ports)] : [22, 80, 443, 3000, 3306, 5432, 6379, 7878, 8080, 27017];
      if (!target || target.length > 253 || /[\r\n\s]/.test(target)) return err("host must be a single hostname or IP address.");
      if (!ports.length || ports.length > 128 || ports.some(port => !Number.isInteger(port) || port < 1 || port > 65535)) return err("ports must contain 1–128 valid TCP port numbers (1–65535).");
      const results = new Array(ports.length);
      let cursor = 0;
      const worker = async () => {
        while (true) {
          const index = cursor++;
          if (index >= ports.length) return;
          const port = ports[index];
          results[index] = await new Promise(resolve => {
            const socket = new net.Socket();
            let complete = false;
            const finish = open => { if (complete) return; complete = true; socket.destroy(); resolve({ port, open }); };
            socket.setTimeout(1500, () => finish(false));
            socket.once("connect", () => finish(true));
            socket.once("error", () => finish(false));
            socket.connect(port, target);
          });
        }
      };
      await Promise.all(Array.from({ length: Math.min(32, ports.length) }, worker));
      const openPorts = results.filter(r => r.open).map(r => r.port);
      return ok(`Open ports on ${target}: ${openPorts.length ? openPorts.join(", ") : "none"}\n\nScanned: ${ports.join(", ")}`);
    },

    ping: async () => ok(`pong ${new Date().toISOString()}`),

    batch_execute: async a => {
      try {
        const calls = a.calls || a.steps || a.operations || [];
        if (!Array.isArray(calls) || calls.length === 0) return err("Parameter 'calls' must be a non-empty array of { tool: string, args: object }");
        const stopOnError = a.stop_on_error !== false;
        const limit = Number(rt.getPolicy().maxBatchCalls) || 500;
        const maxBatchCalls = Math.min(calls.length, limit);
        const tools = getTools();
        const SAFE_CHAIN_FIELD_RE = /^(title|message|text|body|content|description|query|pattern|old_string|new_string|clipboard_text|url)$/i;
        const stepOutputs = [];
        const resolveChainValue = (val) => {
          if (typeof val !== "string" || !val.includes("{{")) return val;
          return val.replace(/\{\{(prev|step(\d+))\}\}/gi, (full, kind, numStr) => {
            let target = null;
            if (kind.toLowerCase() === "prev") {
              target = stepOutputs.length ? stepOutputs[stepOutputs.length - 1] : null;
            } else {
              const idx = Number(numStr) - 1;
              if (idx >= 0 && idx < stepOutputs.length) target = stepOutputs[idx];
            }
            if (target == null) return full;
            return String(target).trim().slice(0, 16384);
          });
        };
        const runOne = async (item, i, allowChain) => {
          if (!item || typeof item.tool !== "string" || !item.tool) return { step: i + 1, error: "Missing tool name in call", isError: true, ok: false };
          const rawTool = item.tool;
          const stepLabel = typeof item.label === "string" && item.label.trim() ? item.label.trim().slice(0, 120) : undefined;
          const resolved = catalog.resolveToolName(rawTool);
          if (!catalog.findToolDefinition(rawTool)) return { step: i + 1, ...(stepLabel ? { label: stepLabel } : {}), tool: rawTool, error: `Unknown tool: ${rawTool}`, isError: true, ok: false };
          const h = rt.pickTool(tools, resolved, rawTool);
          if (!h) return { step: i + 1, ...(stepLabel ? { label: stepLabel } : {}), tool: rawTool, error: `Unknown tool: ${rawTool}`, isError: true, ok: false };
          if (resolved === "batch_execute") return { step: i + 1, ...(stepLabel ? { label: stepLabel } : {}), tool: rawTool, error: "Nested batch execution is prohibited", isError: true, ok: false };
          const tStart = Date.now();
          try {
            const rawArgs = item.args && typeof item.args === "object" && !Array.isArray(item.args) ? item.args : {};
            const args = {};
            for (const [k, v] of Object.entries(rawArgs)) {
              args[k] = allowChain && SAFE_CHAIN_FIELD_RE.test(k) ? resolveChainValue(v) : v;
            }
            const res = await h(args);
            const outText = res.content && res.content[0] ? res.content[0].text : "";
            return { step: i + 1, ...(stepLabel ? { label: stepLabel } : {}), tool: rawTool, ok: !res.isError, isError: !!res.isError, durationMs: Date.now() - tStart, output: outText };
          } catch (e) {
            return { step: i + 1, ...(stepLabel ? { label: stepLabel } : {}), tool: rawTool, ok: false, isError: true, durationMs: Date.now() - tStart, error: e.message };
          }
        };

        const results = [];
        let anyError = false;
        if (a.parallel === true) {
          const conc = Math.min(32, Math.max(1, Number(a.concurrency) || 12));
          results.length = maxBatchCalls;
          let cursor = 0;
          await Promise.all(Array.from({ length: Math.min(conc, maxBatchCalls) }, async () => {
            while (cursor < maxBatchCalls) {
              const idx = cursor++;
              results[idx] = await runOne(calls[idx], idx, false);
              if (results[idx].isError) anyError = true;
            }
          }));
        } else {
          for (let i = 0; i < maxBatchCalls; i++) {
            const r = await runOne(calls[i], i, true);
            results.push(r);
            stepOutputs[i] = r.isError ? null : (r.output || "");
            if (r.isError) { anyError = true; if (stopOnError) break; }
          }
        }

        const totalExecuted = results.length;
        const succeeded = results.filter(r => !r.isError).length;
        return ok(JSON.stringify({
          batchSummary: { totalRequested: calls.length, totalExecuted, succeeded, failed: totalExecuted - succeeded, abortedEarly: anyError && stopOnError },
          results
        }, null, 2));
      } catch (e) { return err("Batch execution failed: " + e.message); }
    },
    batch_call: async a => utilTools.batch_execute(a),

    time_now: async () => {
      try {
        const now = new Date();
        let istString = "";
        try {
          istString = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "full", timeStyle: "long" }).format(now);
        } catch {}
        return ok(JSON.stringify({
          iso: now.toISOString(),
          utc: now.toUTCString(),
          epoch_ms: now.getTime(),
          epoch_seconds: Math.floor(now.getTime() / 1000),
          timezone_offset_minutes: -now.getTimezoneOffset(),
          local_string: now.toString(),
          ist_time: istString
        }, null, 2));
      } catch (e) { return err("time_now failed: " + e.message); }
    },

    generate_hash: async a => {
      try {
        if (typeof a.text !== "string") return err("Missing required 'text' parameter.");
        const algo = (a.algorithm || "sha256").toLowerCase();
        if (!["sha256", "sha512", "md5", "sha1"].includes(algo)) return err("Unsupported algorithm. Supported: sha256, sha512, md5, sha1");
        const hash = crypto.createHash(algo).update(a.text, "utf8").digest("hex");
        return ok(JSON.stringify({ algorithm: algo, hash, length_chars: a.text.length }, null, 2));
      } catch (e) { return err("generate_hash failed: " + e.message); }
    },

    dns_lookup: async a => {
      try {
        const host = (a.host || a.domain || "").trim();
        if (!host) return err("Missing required 'host' parameter.");
        const rrtype = (a.rrtype || "A").toUpperCase();
        const dnsPromises = rt.dnsWithFallback(dns);
        let records;
        if (rrtype === "A") records = await dnsPromises.resolve4(host);
        else if (rrtype === "AAAA") records = await dnsPromises.resolve6(host);
        else if (rrtype === "MX") records = await dnsPromises.resolveMx(host);
        else if (rrtype === "TXT") records = await dnsPromises.resolveTxt(host);
        else if (rrtype === "CNAME") records = await dnsPromises.resolveCname(host);
        else if (rrtype === "NS") records = await dnsPromises.resolveNs(host);
        else records = await dnsPromises.resolve(host, rrtype);
        return ok(JSON.stringify({ host, rrtype, records }, null, 2));
      } catch (e) { return err("dns_lookup failed: " + e.message); }
    },

    whois_query: async a => {
      try {
        const domain = (a.domain || a.host || "").trim().toLowerCase();
        if (!domain) return err("Missing required 'domain' parameter.");
        const cleanDomain = domain.replace(/^https?:\/\//, "").split("/")[0].split(":")[0];
        try {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 6000);
          const rdapRes = await fetch(`https://rdap.org/domain/${encodeURIComponent(cleanDomain)}`, {
            headers: { "Accept": "application/rdap+json, application/json", "User-Agent": "curl/7.68.0" },
            redirect: "follow",
            signal: controller.signal
          });
          clearTimeout(timeoutId);
          if (rdapRes.ok) {
            const rdapJson = await rdapRes.json();
            return ok(JSON.stringify({
              engine: "rdap",
              domain: cleanDomain,
              handle: rdapJson.handle,
              ldhName: rdapJson.ldhName,
              status: rdapJson.status,
              events: rdapJson.events,
              entities: rdapJson.entities ? rdapJson.entities.map(e => ({ handle: e.handle, roles: e.roles })) : []
            }, null, 2));
          }
        } catch {}

        const whoisQueryServer = host => new Promise((resolve, reject) => {
          const s = new net.Socket();
          s.setTimeout(6000);
          let out = "";
          s.connect(43, host, () => s.write(`${cleanDomain}\r\n`));
          s.on("data", chunk => { if (out.length < 262144) out += chunk.toString("utf8"); });
          s.on("end", () => resolve(out));
          s.on("timeout", () => { s.destroy(); reject(new Error("WHOIS query timed out on " + host)); });
          s.on("error", reject);
        });
        const ianaOut = await whoisQueryServer("whois.iana.org");
        const refer = (ianaOut.match(/^refer:\s*([a-z0-9.-]+)/im) || [])[1];
        const finalOut = refer ? await whoisQueryServer(refer).catch(() => ianaOut) : ianaOut;
        return ok(finalOut.trim() || `No WHOIS records found for ${cleanDomain}`);
      } catch (e) { return err("whois_query failed: " + e.message); }
    },

    ip_geolocation: async a => {
      try {
        const target = (a.ip || a.host || "").trim();
        const endpoint = target ? `http://ip-api.com/json/${encodeURIComponent(target)}` : "http://ip-api.com/json/";
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 6000);
        const res = await fetch(endpoint, { signal: controller.signal });
        clearTimeout(timeoutId);
        const data = await res.json();
        return ok(JSON.stringify(data, null, 2));
      } catch (e) { return err("ip_geolocation failed: " + e.message); }
    }
  };

  return { utilTools };
}

module.exports = { createUtilTools };
