"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { execFile, spawnSync } = require("child_process");

function createFileTools({ rt, ps, ok, err, execFileAsync, escapePsString }) {
  let _rgExeCache = undefined;
  function findRipgrepExe() {
    if (_rgExeCache !== undefined) return _rgExeCache;
    const candidates = [
      path.join(os.homedir(), ".kimi-code", "bin", "rg.exe"),
      path.join(os.homedir(), ".cargo", "bin", "rg.exe"),
      "C:\\Program Files\\Ripgrep\\rg.exe"
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) { _rgExeCache = c; return c; }
    }
    if (process.platform === "win32") {
      try {
        const r = spawnSync("where.exe", ["rg"], { windowsHide: true, encoding: "utf8", timeout: 1500 });
        const first = String(r.stdout || "").split(/\r?\n/).find(l => l.trim() && fs.existsSync(l.trim()));
        if (first) { _rgExeCache = first.trim(); return _rgExeCache; }
      } catch {}
    }
    _rgExeCache = null;
    return null;
  }

  function resolveToolPath(p) {
    const s = String(p || "").trim();
    if (!s) return "";
    return rt.resolveHostPath ? rt.resolveHostPath(s) : path.resolve(rt.expandHostPath ? rt.expandHostPath(s) : s);
  }

  const fileTools = {
    read_files: async a => {
      try {
        let raw = a.paths || a.path || a.files || a.file || [];
        if (typeof raw === "string") {
          const trimmed = raw.trim();
          if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
            try { raw = JSON.parse(trimmed); } catch { raw = [trimmed]; }
          } else if (trimmed.includes("\n")) {
            raw = trimmed.split("\n").map(s => s.trim()).filter(Boolean);
          } else {
            raw = [trimmed];
          }
        }
        const paths = (Array.isArray(raw) ? raw : [raw]).map(p => typeof p === "string" ? p.trim().replace(/^["']|["']$/g, "") : String(p)).filter(Boolean);
        if (paths.length === 0) return err("No path or paths provided. Pass { paths: [...] } or { path: '...' }.");
        const maxRead = a.unlimited ? 2097152 : Math.min(Number(a.max_bytes) || 60000, 2097152);
        const results = await Promise.all(paths.map(async rawPath => {
          const p = resolveToolPath(rawPath) || rawPath;
          try {
            const r = rt.readFileCapped(p, { maxBytes: maxRead, offset: Number(a.offset) || 0 });
            if (!r.ok) return { path: p, ok: false, error: r.error };
            return { path: p, ok: true, content: r.text + (r.truncated ? "\n[TRUNCATED at byte " + r.nextOffset + " of " + r.size + ". Call read_files again with offset=" + r.nextOffset + ", or use read_file_lines.]" : "") };
          } catch (e) {
            return { path: p, ok: false, error: e.message };
          }
        }));
        let o = `[Batch: ${results.filter(x => x.ok).length}/${results.length} succeeded]\n\n`;
        for (const x of results) {
          o += `--- ${x.path} ---\n${x.ok ? x.content : "FAILED: " + x.error}\n\n`;
        }
        return ok(o);
      } catch (e) { return err(e.message); }
    },

    read_file_lines: async a => {
      try {
        const rawPath = a.path || a.file_path || a.file;
        if (!rawPath) return err("Missing 'path' parameter.");
        const filePath = resolveToolPath(rawPath);
        const secWhy = rt.secretReadPolicy("read", filePath);
        if (secWhy) return err(secWhy);
        if (!fs.existsSync(filePath)) return err(`File not found: ${filePath}`);
        if (fs.statSync(filePath).isDirectory()) return err(`Path is a directory: ${filePath}`);
        const content = fs.readFileSync(filePath, "utf-8");
        const lines = content.split("\n");
        let start, end;
        if (Number.isInteger(Number(a.tail)) && Number(a.tail) > 0) {
          start = Math.max(1, lines.length - Number(a.tail) + 1);
          end = lines.length;
        } else if (Number.isInteger(Number(a.head)) && Number(a.head) > 0) {
          start = 1;
          end = Math.min(lines.length, Number(a.head));
        } else if (Number(a.start_line) < 0) {
          const count = Math.abs(Math.trunc(Number(a.start_line)));
          start = Math.max(1, lines.length - count + 1);
          end = a.end_line && Number(a.end_line) > 0 ? Math.min(lines.length, Number(a.end_line)) : lines.length;
        } else {
          start = Math.max(1, Number(a.start_line) || 1);
          end = Math.min(lines.length, Number(a.end_line) || lines.length);
        }
        const output = [];
        for (let i = start - 1; i < end; i++) output.push(`${i + 1}: ${lines[i]}`);
        return ok(`--- ${filePath} (lines ${start}-${end} of ${lines.length}) ---\n` + output.join("\n"));
      } catch (e) { return err(e.message); }
    },

    write_file: async a => {
      try {
        const rawPath = a.path || a.file_path || a.file;
        if (!rawPath) return err("Missing 'path' parameter.");
        if (typeof a.content !== "string") return err("Missing 'content' parameter (string).");
        const targetPath = resolveToolPath(rawPath);
        const blocked = rt.pathPolicy("overwrite", targetPath);
        if (blocked) return err(blocked);
        return await rt.withLock("file:" + rt.normPath(targetPath), async () => {
          fs.mkdirSync(path.dirname(targetPath), { recursive: true });
          let undoId = null;
          if (a.mode === "append") fs.appendFileSync(targetPath, a.content);
          else { undoId = rt.snapshot(targetPath, "write_file"); fs.writeFileSync(targetPath, a.content); }
          return ok(`Wrote ${targetPath} (${a.content.split("\n").length} lines)` + (undoId ? ` [undo snapshot ${undoId}]` : ""));
        });
      } catch (e) { return err(e.message); }
    },

    replace_file_content: async a => {
      try {
        const rawPath = a.path || a.file_path;
        if (!rawPath || typeof a.target !== "string" || typeof a.replacement !== "string") return err("path, target, and replacement are required.");
        const filePath = resolveToolPath(rawPath);
        if (!fs.existsSync(filePath)) return err(`File not found: ${filePath}`);
        const why = rt.pathPolicy("edit", filePath);
        if (why) return err(why);
        return await rt.withLock("file:" + rt.normPath(filePath), async () => {
          const r = rt.editFile(filePath, a.target, a.replacement, "first");
          if (!r.ok) return err(r.error.replace(/old_string/g, "target"));
          return ok(`Successfully replaced target in ${filePath}\n${r.diff || ""}`);
        });
      } catch (e) { return err(e.message); }
    },

    create_directory: async a => {
      try {
        if (!a.path) return err("path is required.");
        const dirPath = resolveToolPath(a.path);
        const blocked = rt.pathPolicy("mkdir", dirPath);
        if (blocked && !fs.existsSync(dirPath)) return err(blocked);
        fs.mkdirSync(dirPath, { recursive: true });
        return ok(`Created ${dirPath}`);
      } catch (e) { return err(e.message); }
    },

    list_directory: async a => {
      try {
        if (!a.path) return err("path is required.");
        const targetDir = resolveToolPath(a.path);
        const secWhy = rt.secretReadPolicy("list", targetDir);
        if (secWhy) return err(secWhy);
        const entries = [], d = a.depth || 1;
        const cap = a.unlimited ? Number.MAX_SAFE_INTEGER : Math.max(1, Number(a.max_entries) || Number(rt.getPolicy().maxDirEntries) || 2000);
        function scan(dir, pfx, dl) {
          if (dl < 0) return;
          for (const n of fs.readdirSync(dir)) {
            if (entries.length >= cap) { if (!entries.truncated) { entries.truncated = true; entries.push(`[listing truncated at ${cap} entries; list a subfolder, lower depth, or pass unlimited:true]`); } return; }
            if ([".git", "node_modules", "__pycache__"].includes(n)) continue;
            const f = path.join(dir, n), r = pfx ? pfx + "\\" + n : n;
            try {
              const s = fs.statSync(f);
              if (s.isDirectory()) { entries.push("[DIR]  " + r); if (dl > 0) scan(f, r, dl - 1); }
              else entries.push("[FILE] " + r);
            } catch {}
          }
        }
        scan(targetDir, "", d - 1);
        return ok(entries.join("\n"));
      } catch (e) { return err(e.message); }
    },

    tree_view: async a => {
      try {
        const targetDir = a.path ? resolveToolPath(a.path) : process.cwd();
        const secWhy = rt.secretReadPolicy("list", targetDir);
        if (secWhy) return err(secWhy);
        const maxDepth = a.max_depth || 3;
        const cap = a.unlimited ? Number.MAX_SAFE_INTEGER : Math.max(10, Number(a.max_entries) || 3000);
        const output = [`Directory tree for ${targetDir}:`];
        function buildTree(dir, prefix, depth) {
          if (depth > maxDepth) return;
          let items;
          try { items = fs.readdirSync(dir).filter(i => ![".git", "node_modules", "__pycache__", "dist"].includes(i)); }
          catch (e) { output.push(prefix + "[unreadable: " + (e.code || e.message) + "]"); return; }
          if (output.length > cap) return;
          items.forEach((item, idx) => {
            if (output.length > cap) return;
            const isLast = idx === items.length - 1;
            const fullPath = path.join(dir, item);
            let stat;
            try { stat = fs.statSync(fullPath); } catch { output.push(prefix + "|-- " + item + " [unreadable]"); return; }
            const pointer = isLast ? "└── " : "├── ";
            output.push(`${prefix}${pointer}${item}${stat.isDirectory() ? "/" : ""}`);
            if (stat.isDirectory()) buildTree(fullPath, prefix + (isLast ? "    " : "│   "), depth + 1);
          });
        }
        buildTree(targetDir, "", 1);
        if (output.length > cap) output.push(`[tree truncated at ${cap} lines; narrow the path, lower max_depth, or pass unlimited:true]`);
        return ok(output.join("\n"));
      } catch (e) { return err(e.message); }
    },

    move_file: async a => {
      try {
        if (!a.source || !a.destination) return err("source and destination are required.");
        const source = resolveToolPath(a.source), destination = resolveToolPath(a.destination);
        const secWhy = rt.secretReadPolicy("move", source);
        if (secWhy) return err(secWhy);
        const why = rt.pathPolicy("move", source) || rt.pathPolicy("overwrite", destination);
        if (why) return err(why);
        return await rt.withPathLocks([source, destination], async () => {
          fs.mkdirSync(path.dirname(destination), { recursive: true });
          if (fs.existsSync(destination)) rt.snapshot(destination, "move_file overwrite");
          fs.renameSync(source, destination);
          return ok(`Moved ${source} → ${destination}`);
        });
      } catch (e) { return err(e.message); }
    },

    copy_file: async a => {
      try {
        if (!a.source || !a.destination) return err("source and destination are required.");
        const source = resolveToolPath(a.source), destination = resolveToolPath(a.destination);
        const secWhy = rt.secretReadPolicy("copy", source);
        if (secWhy) return err(secWhy);
        const why = rt.pathPolicy("overwrite", destination);
        if (why) return err(why);
        return await rt.withPathLocks([source, destination], async () => {
          fs.mkdirSync(path.dirname(destination), { recursive: true });
          const undoId = fs.existsSync(destination) ? rt.snapshot(destination, "copy_file overwrite") : null;
          fs.copyFileSync(source, destination);
          return ok(`Copied` + (undoId ? ` [undo snapshot ${undoId}]` : ""));
        });
      } catch (e) { return err(e.message); }
    },

    delete_file: async a => {
      try {
        if (!a.path) return err("path is required.");
        const target = resolveToolPath(a.path);
        const why = rt.pathPolicy("delete", target);
        if (why) return err(why);
        return await rt.withLock("file:" + rt.normPath(target), async () => {
          let undoId = null;
          try { if (fs.statSync(target).isFile()) undoId = rt.snapshot(target, "delete_file"); } catch {}
          if (a.recursive) fs.rmSync(target, { recursive: true });
          else fs.unlinkSync(target);
          return ok(`Deleted` + (undoId ? ` [undo snapshot ${undoId}]` : ""));
        });
      } catch (e) { return err(e.message); }
    },

    get_file_info: async a => {
      try {
        if (!a.path) return err("path is required.");
        const target = resolveToolPath(a.path);
        const secWhy = rt.secretReadPolicy("stat", target);
        if (secWhy) return err(secWhy);
        const s = fs.statSync(target);
        return ok(`path: ${target}\nsize: ${s.size}\nisDirectory: ${s.isDirectory()}\nisFile: ${s.isFile()}\ncreated: ${s.birthtime.toISOString()}\nmodified: ${s.mtime.toISOString()}\npermissions: ${(s.mode & 0o777).toString(8)}`);
      } catch (e) { return err(e.message); }
    },

    edit_block: async a => {
      try {
        const rawPath = a.file_path || a.path;
        const oldStr = a.old_string !== undefined ? a.old_string : a.oldText;
        const newStr = a.new_string !== undefined ? a.new_string : a.newText;
        if (!rawPath || typeof oldStr !== "string" || typeof newStr !== "string") return err("file_path, old_string and new_string are required.");
        const f = resolveToolPath(rawPath);
        const why = rt.pathPolicy("edit", f);
        if (why) return err(why);
        return await rt.withLock("file:" + rt.normPath(f), async () => {
          const r = rt.editFile(f, oldStr, newStr, a.expected_replacements);
          return r.ok ? ok(`Replaced ${r.count} occurrence(s) in ${f}\n${r.diff || ""}`) : err(r.error);
        });
      } catch (e) { return err(e.message); }
    },

    search_files: async a => {
      try {
        const root = resolveToolPath(a.path || "");
        const pattern = String(a.pattern || "");
        if (!a.path || !pattern) return err("path and pattern are required.");
        const secWhy = rt.secretReadPolicy("search", root);
        if (secWhy) return err(secWhy);
        if (pattern.length > 256 || /\([^()]*[+*{|][^()]*\)[+*{]/.test(pattern)) return err("Pattern is too large or contains nested quantifiers that can stall the server.");
        const maxResults = a.unlimited ? 5000 : Math.min(2000, Math.max(1, Number(a.maxResults) || 100));
        const rgExe = a.searchType !== "files" ? findRipgrepExe() : null;
        if (rgExe) {
          try {
            new RegExp(pattern, a.ignoreCase ? "i" : "");
            const rgArgs = ["--no-heading", "--line-number", "--color=never", "--max-filesize=1M", "-g", "!node_modules/**", "-g", "!.git/**", "-g", "!dist/**", "-g", "!build/**", "-g", "!__pycache__/**"];
            if (a.ignoreCase) rgArgs.push("-i");
            rgArgs.push("-e", pattern, root);
            const rgRes = await new Promise(resolve => {
              const cp = execFile(rgExe, rgArgs, { windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: 15000 }, (error, stdout) => {
                resolve({ code: error ? (typeof error.code === "number" ? error.code : 99) : 0, stdout: stdout || "" });
              });
              cp.on("error", () => resolve({ code: 99, stdout: "" }));
            });
            if (rgRes.code === 0 || rgRes.code === 1) {
              const lines = rgRes.stdout.split(/\r?\n/).filter(Boolean);
              const sliced = lines.slice(0, maxResults);
              const singleFile = fs.existsSync(root) && fs.statSync(root).isFile();
              const formatted = sliced.map(l => singleFile && /^\d+:/.test(l) ? `${root}:${l}` : l).map(l => l.length > 560 ? l.slice(0, 560) : l);
              return ok(`[${formatted.length} results${lines.length > maxResults ? "; limit reached" : ""}]\n${formatted.join("\n")}`);
            }
          } catch {}
        }
        const matcher = new RegExp(pattern, a.ignoreCase ? "i" : "");
        const queue = [root], results = [];
        let scannedFiles = 0, scannedBytes = 0;
        const maxFiles = a.unlimited ? 50000 : 5000, maxBytes = a.unlimited ? 128 * 1024 * 1024 : 32 * 1024 * 1024, maxFileBytes = 1024 * 1024;
        const skipDirs = new Set(["node_modules", ".git", ".next", "dist", "build", "__pycache__", ".venv", "bin", "obj"]);
        while (queue.length && results.length < maxResults && scannedFiles < maxFiles && scannedBytes < maxBytes) {
          const directory = queue.pop();
          let entries;
          try { entries = await fs.promises.readdir(directory, { withFileTypes: true }); } catch { continue; }
          for (const entry of entries) {
            if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
            const filePath = path.join(directory, entry.name);
            if (entry.isDirectory()) { if (!skipDirs.has(entry.name)) queue.push(filePath); continue; }
            if (!entry.isFile()) continue;
            scannedFiles++;
            if (a.searchType === "files") {
              if (matcher.test(entry.name)) results.push(filePath);
            } else {
              let stat;
              try { stat = await fs.promises.stat(filePath); } catch { continue; }
              if (stat.size > maxFileBytes || scannedBytes + stat.size > maxBytes) continue;
              let content;
              try { content = await fs.promises.readFile(filePath, "utf8"); } catch { continue; }
              scannedBytes += stat.size;
              const lines = content.split(/\r?\n/);
              for (let i = 0; i < lines.length && results.length < maxResults; i++) {
                matcher.lastIndex = 0;
                if (matcher.test(lines[i])) results.push(`${filePath}:${i + 1}: ${lines[i].trim().slice(0, 500)}`);
              }
            }
            if (scannedFiles % 100 === 0) await new Promise(resolve => setImmediate(resolve));
            if (results.length >= maxResults || scannedFiles >= maxFiles || scannedBytes >= maxBytes) break;
          }
        }
        const truncated = queue.length > 0 || scannedFiles >= maxFiles || scannedBytes >= maxBytes;
        return ok(`[${results.length} results${truncated ? "; scan limit reached" : ""}]\n${results.join("\n")}`);
      } catch (e) { return err(e.message); }
    },

    get_file_hash: async a => {
      try {
        const targetPath = a.path || a.file_path || a.file;
        if (!targetPath) return err("Missing 'path' parameter.");
        const resolvedPath = resolveToolPath(targetPath);
        const secWhy = rt.secretReadPolicy("hash", resolvedPath);
        if (secWhy) return err(secWhy);
        if (!fs.existsSync(resolvedPath)) return err(`File not found: ${resolvedPath}`);
        const stat = fs.statSync(resolvedPath);
        if (stat.isDirectory()) return err(`Target is a directory: ${resolvedPath}`);
        const algo = (a.algorithm || "sha256").toLowerCase();
        const hash = crypto.createHash(algo);
        const stream = fs.createReadStream(resolvedPath, { highWaterMark: 1024 * 1024 });
        const digest = await new Promise((resolve, reject) => {
          stream.on("data", chunk => hash.update(chunk));
          stream.on("end", () => resolve(hash.digest("hex")));
          stream.on("error", reject);
        });
        return ok(JSON.stringify({ path: resolvedPath, sizeBytes: stat.size, sizeFormatted: (stat.size / (1024 * 1024)).toFixed(2) + " MB", algorithm: algo, hash: digest }, null, 2));
      } catch (e) { return err("Hash calculation failed: " + e.message); }
    },

    read_file_binary_chunk: async a => {
      try {
        const targetPath = a.path || a.file_path || a.file;
        if (!targetPath) return err("Missing 'path' parameter.");
        const resolvedPath = resolveToolPath(targetPath);
        const secWhy = rt.secretReadPolicy("read binary", resolvedPath);
        if (secWhy) return err(secWhy);
        if (!fs.existsSync(resolvedPath)) return err(`File not found: ${resolvedPath}`);
        const stat = fs.statSync(resolvedPath);
        if (stat.isDirectory()) return err(`Path is a directory, not a file: ${resolvedPath}`);
        const totalSize = stat.size;
        const offset = Math.max(0, parseInt(a.offset || 0, 10));
        const chunkSize = Math.min(Math.max(1, parseInt(a.chunk_size || 1048576, 10)), 4194304);
        if (offset >= totalSize) {
          return ok(JSON.stringify({ path: resolvedPath, offset, bytesRead: 0, totalSize, isEof: true, base64: "", sha256: crypto.createHash("sha256").digest("hex") }, null, 2));
        }
        const bytesToRead = Math.min(chunkSize, totalSize - offset);
        const fd = fs.openSync(resolvedPath, "r");
        const buffer = Buffer.alloc(bytesToRead);
        fs.readSync(fd, buffer, 0, bytesToRead, offset);
        fs.closeSync(fd);
        const chunkSha = crypto.createHash("sha256").update(buffer).digest("hex");
        const isEof = (offset + bytesToRead) >= totalSize;
        return ok(JSON.stringify({ path: resolvedPath, offset, bytesRead: bytesToRead, totalSize, progressPercent: ((offset + bytesToRead) / totalSize * 100).toFixed(1) + "%", isEof, sha256: chunkSha, base64: buffer.toString("base64") }, null, 2));
      } catch (e) { return err("Binary chunk read failed: " + e.message); }
    },

    write_file_binary_chunk: async a => {
      try {
        const targetPath = a.path || a.file_path || a.file;
        if (!targetPath) return err("Missing 'path' parameter.");
        const base64Data = a.base64_data || a.base64 || a.data;
        if (typeof base64Data !== "string") return err("Missing 'base64_data' parameter.");
        const resolvedPath = resolveToolPath(targetPath);
        const blocked = rt.pathPolicy("overwrite", resolvedPath);
        if (blocked) return err(blocked);
        return await rt.withLock("file:" + rt.normPath(resolvedPath), async () => {
          fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
          const buffer = Buffer.from(base64Data, "base64");
          const mode = a.mode || "append";
          const offset = a.offset !== undefined ? parseInt(a.offset, 10) : null;
          let fd;
          if (mode === "write" && (offset === null || offset === 0)) {
            fd = fs.openSync(resolvedPath, "w");
            fs.writeSync(fd, buffer, 0, buffer.length, 0);
          } else if (offset !== null && offset >= 0) {
            fd = fs.openSync(resolvedPath, fs.existsSync(resolvedPath) ? "r+" : "w+");
            fs.writeSync(fd, buffer, 0, buffer.length, offset);
          } else {
            fd = fs.openSync(resolvedPath, "a");
            fs.writeSync(fd, buffer, 0, buffer.length, null);
          }
          fs.closeSync(fd);
          const stat = fs.statSync(resolvedPath);
          const chunkSha = crypto.createHash("sha256").update(buffer).digest("hex");
          return ok(JSON.stringify({ ok: true, path: resolvedPath, bytesWritten: buffer.length, currentFileSize: stat.size, sha256: chunkSha }, null, 2));
        });
      } catch (e) { return err("Binary chunk write failed: " + e.message); }
    },

    fast_compress: async a => {
      try {
        const src = a.source || a.path;
        const dest = a.destination || a.dest;
        if (!src || !dest) return err("Both 'source' and 'destination' parameters are required.");
        const resolvedSrc = resolveToolPath(src);
        const resolvedDest = resolveToolPath(dest);
        const secWhy = rt.secretReadPolicy("archive", resolvedSrc);
        if (secWhy) return err(secWhy);
        const blocked = rt.pathPolicy("overwrite", resolvedDest);
        if (blocked) return err(blocked);
        if (!fs.existsSync(resolvedSrc)) return err(`Source path not found: ${resolvedSrc}`);
        return await rt.withPathLocks([resolvedSrc, resolvedDest], async () => {
          fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });
          const stat = fs.statSync(resolvedSrc);
          const isDir = stat.isDirectory();
          const parentDir = isDir ? resolvedSrc : path.dirname(resolvedSrc);
          const startTime = Date.now();
          const tarExe = "C:\\Windows\\System32\\tar.exe";
          let methodUsed = "native-tar";
          const timeoutMs = Math.min(Math.max(Number(a.timeout_ms) || 120000, 1000), 600000);
          if (process.platform === "win32" && fs.existsSync(tarExe)) {
            const ext = path.extname(resolvedDest).toLowerCase();
            const flags = (ext === ".gz" || resolvedDest.endsWith(".tar.gz")) ? "-czf" : "-acf";
            const items = isDir ? (fs.readdirSync(resolvedSrc).length ? fs.readdirSync(resolvedSrc) : ["."]) : [path.basename(resolvedSrc)];
            await execFileAsync(tarExe, [flags, resolvedDest, "-C", parentDir, ...items], { timeout: timeoutMs });
          } else {
            methodUsed = "powershell-zip";
            const srcExpr = isDir ? `(Join-Path '${escapePsString(resolvedSrc)}' '*')` : `'${escapePsString(resolvedSrc)}'`;
            await ps(`Compress-Archive -Path ${srcExpr} -DestinationPath '${escapePsString(resolvedDest)}' -Force`, timeoutMs);
          }
          if (!fs.existsSync(resolvedDest)) return err("Compression command executed but output archive was not created.");
          const outStat = fs.statSync(resolvedDest);
          const elapsedSec = Math.max((Date.now() - startTime) / 1000, 0.001);
          return ok(`✅ [FAST COMPRESS SUCCESSFUL]\nSource: ${resolvedSrc}\nArchive: ${resolvedDest}\nEngine: ${methodUsed}\nArchive Size: ${(outStat.size / (1024 * 1024)).toFixed(2)} MB (${outStat.size.toLocaleString()} bytes)\nDuration: ${elapsedSec.toFixed(2)}s`);
        });
      } catch (e) { return err("Fast compress failed: " + e.message); }
    },

    fast_extract: async a => {
      try {
        const src = a.source || a.path;
        const dest = a.destination || a.dest;
        if (!src || !dest) return err("Both 'source' and 'destination' parameters are required.");
        const resolvedSrc = resolveToolPath(src);
        const resolvedDest = resolveToolPath(dest);
        const blocked = rt.pathPolicy("extract", resolvedDest);
        if (blocked) return err(blocked);
        if (!fs.existsSync(resolvedSrc)) return err(`Source archive not found: ${resolvedSrc}`);
        return await rt.withPathLocks([resolvedSrc, resolvedDest], async () => {
          fs.mkdirSync(resolvedDest, { recursive: true });
          const startTime = Date.now();
          const tarExe = "C:\\Windows\\System32\\tar.exe";
          let methodUsed = "native-tar";
          const timeoutMs = Math.min(Math.max(Number(a.timeout_ms) || 120000, 1000), 600000);
          if (process.platform === "win32" && fs.existsSync(tarExe)) {
            await execFileAsync(tarExe, ["-xf", resolvedSrc, "-C", resolvedDest], { timeout: timeoutMs });
          } else {
            methodUsed = "powershell-zip";
            await ps(`Expand-Archive -LiteralPath '${escapePsString(resolvedSrc)}' -DestinationPath '${escapePsString(resolvedDest)}' -Force`, timeoutMs);
          }
          const elapsedSec = Math.max((Date.now() - startTime) / 1000, 0.001);
          return ok(`✅ [FAST EXTRACT SUCCESSFUL]\nArchive: ${resolvedSrc}\nDestination: ${resolvedDest}\nEngine: ${methodUsed}\nDuration: ${elapsedSec.toFixed(2)}s`);
        });
      } catch (e) { return err("Fast extract failed: " + e.message); }
    },

    zip_create: async a => {
      try {
        if (!a.source || !a.destination) return err("source and destination are required.");
        const source = resolveToolPath(a.source), destination = resolveToolPath(a.destination);
        const secWhy = rt.secretReadPolicy("archive", source);
        if (secWhy) return err(secWhy);
        const blocked = rt.pathPolicy("overwrite", destination);
        if (blocked) return err(blocked);
        if (!fs.existsSync(source)) return err("source does not exist.");
        return await rt.withPathLocks([source, destination], async () => {
          fs.mkdirSync(path.dirname(destination), { recursive: true });
          const isDir = fs.statSync(source).isDirectory();
          if (process.platform === "win32") {
            const pathExpr = isDir ? `(Join-Path '${escapePsString(source)}' '*')` : `'${escapePsString(source)}'`;
            await ps(`Compress-Archive -Path ${pathExpr} -DestinationPath '${escapePsString(destination)}' -Force`, 120000);
          } else {
            await execFileAsync("zip", isDir ? ["-r", destination, "."] : [destination, path.basename(source)], { cwd: isDir ? source : path.dirname(source), timeout: 120000 });
          }
          return ok(`Created ${destination}`);
        });
      } catch (e) { return err(e.message); }
    },

    zip_extract: async a => {
      try {
        if (!a.source || !a.destination) return err("source and destination are required.");
        const source = resolveToolPath(a.source), destination = resolveToolPath(a.destination);
        const blocked = rt.pathPolicy("extract", destination);
        if (blocked) return err(blocked);
        return await rt.withPathLocks([source, destination], async () => {
          await fs.promises.mkdir(destination, { recursive: true });
          if (process.platform === "win32") await ps(`Expand-Archive -LiteralPath '${escapePsString(source)}' -DestinationPath '${escapePsString(destination)}' -Force`, 120000);
          else await execFileAsync("unzip", ["-o", source, "-d", destination], { timeout: 120000 });
          return ok(`Extracted to ${destination}`);
        });
      } catch (e) { return err(e.message); }
    },

    git_control: async a => {
      try {
        if (!a.path) return err("path is required.");
        const cwd = resolveToolPath(a.path);
        const action = String(a.action || "status").toLowerCase();
        return await rt.withLock("git:" + rt.normPath(cwd), async () => {
          if (action === "status") {
            const r1 = await execFileAsync("git", ["status", "--porcelain=v1"], { cwd });
            const r2 = await execFileAsync("git", ["branch", "--show-current"], { cwd });
            return ok(`Branch: ${r2.stdout.trim()}\n\n${r1.stdout || "(clean)"}`);
          }
          if (action === "log") {
            const limit = Math.min(200, Math.max(1, parseInt(a.limit, 10) || 10));
            const r = await execFileAsync("git", ["log", "--oneline", `-${limit}`], { cwd });
            return ok(r.stdout || "(no commits)");
          }
          if (action === "diff") {
            const r = await execFileAsync("git", ["diff", "--stat"], { cwd });
            return ok(r.stdout || "(no unstaged diff)");
          }
          if (action === "branch") {
            const r = await execFileAsync("git", ["branch", "-a"], { cwd });
            return ok(r.stdout || "(no branches)");
          }
          return err(`Unknown action: ${action}. Use: status, log, diff, branch`);
        });
      } catch (e) { return err(e.message); }
    },

    count_lines: async a => {
      try {
        let total = 0, blank = 0, comment = 0;
        const byExt = {};
        function countFile(f) {
          const c = fs.readFileSync(f, "utf-8");
          const l = c.split("\n");
          total += l.length;
          for (const l2 of l) {
            const t = l2.trim();
            if (!t) blank++;
            else if (t.startsWith("//") || t.startsWith("#") || t.startsWith("/*") || t.startsWith("*")) comment++;
          }
          const e = path.extname(f).toLowerCase();
          byExt[e] = (byExt[e] || 0) + l.length;
        }
        function scan(d) {
          for (const n of fs.readdirSync(d)) {
            if ([".git", "node_modules", "__pycache__", ".venv", "bin", "obj"].includes(n)) continue;
            const f = path.join(d, n);
            try {
              const s = fs.statSync(f);
              if (s.isDirectory()) scan(f);
              else if (/\.(js|ts|py|cs|cpp|c|java|go|rs|rb|php|html|css|json|md|txt|sh|ps1|bat|cjs|mjs|jsx|tsx|yml|yaml|vbs)$/i.test(n)) countFile(f);
            } catch {}
          }
        }
        const targetPath = resolveToolPath(a.path);
        const secWhy = rt.secretReadPolicy("read", targetPath);
        if (secWhy) return err(secWhy);
        const s = fs.statSync(targetPath);
        if (s.isFile()) countFile(targetPath);
        else if (s.isDirectory()) scan(targetPath);
        else return err("Path is neither file nor directory");
        return ok(JSON.stringify({ path: targetPath, totalLines: total, blankLines: blank, commentLines: comment, codeLines: total - blank - comment, byExtension: byExt }, null, 2));
      } catch (e) { return err(e.message); }
    },

    find_functions: async a => {
      try {
        const targetPath = resolveToolPath(a.path);
        const secWhy = rt.secretReadPolicy("read", targetPath);
        if (secWhy) return err(secWhy);
        const content = fs.readFileSync(targetPath, "utf-8");
        const ext = path.extname(targetPath).toLowerCase();
        let pattern;
        if (ext === ".py") pattern = /^(async\s+)?def\s+(\w+)/gm;
        else if ([".js", ".cjs", ".mjs", ".jsx", ".ts", ".tsx"].includes(ext)) pattern = /^(export\s+)?(async\s+)?function\s+(\w+)|(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?\(/gm;
        else if (ext === ".ps1") pattern = /^(\s*)(?:function)\s+([\w-]+)/gim;
        else if (ext === ".cs" || ext === ".java") pattern = /(public|private|protected|static)\s+.*?\s+(\w+)\s*\(/g;
        else return err("Unsupported file type: " + ext);
        const funcs = [];
        let m;
        while ((m = pattern.exec(content)) !== null) {
          const lineNum = content.substring(0, m.index).split("\n").length;
          const name = m[3] || m[4] || m[2] || "anonymous";
          funcs.push(`Line ${lineNum}: ${name}`);
        }
        return ok(`Found ${funcs.length} functions in ${targetPath}:\n${funcs.join("\n")}`);
      } catch (e) { return err(e.message); }
    },

    extract_imports: async a => {
      try {
        const targetPath = resolveToolPath(a.path);
        const secWhy = rt.secretReadPolicy("read", targetPath);
        if (secWhy) return err(secWhy);
        const content = fs.readFileSync(targetPath, "utf-8");
        const ext = path.extname(targetPath).toLowerCase();
        let pattern;
        if (ext === ".py") pattern = /^(?:from\s+(\S+)\s+)?import\s+(.+)/gm;
        else if ([".js", ".cjs", ".mjs", ".jsx", ".ts", ".tsx"].includes(ext)) pattern = /^(?:import\s+.+from\s+['"](.+)['"];?|.*\brequire\(\s*['"][^'"]+['"]\s*\).*)$/gm;
        else if (ext === ".cs") pattern = /^using\s+([^;]+);$/gm;
        else if (ext === ".java" || ext === ".go") pattern = /^import\s+([^;]+);?$/gm;
        else return err("Unsupported file type: " + ext);
        const imports = [];
        let m;
        while ((m = pattern.exec(content)) !== null) imports.push(m[0]);
        return ok(`Found ${imports.length} imports:\n${imports.join("\n")}`);
      } catch (e) { return err(e.message); }
    },

    get_dependencies: async a => {
      try {
        const target = resolveToolPath(a.path);
        const secWhy = rt.secretReadPolicy("read", target);
        if (secWhy) return err(secWhy);
        const isFile = fs.existsSync(target) && fs.statSync(target).isFile();
        const pkgPath = isFile && path.basename(target).toLowerCase() === "package.json" ? target : path.join(target, "package.json");
        const reqPath = isFile && path.basename(target).toLowerCase() === "requirements.txt" ? target : path.join(target, "requirements.txt");
        if (fs.existsSync(pkgPath)) {
          const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8").replace(/^\uFEFF/, ""));
          return ok(JSON.stringify({ type: "npm", dependencies: pkg.dependencies || {}, devDependencies: pkg.devDependencies || {} }, null, 2));
        }
        if (fs.existsSync(reqPath)) {
          const reqs = fs.readFileSync(reqPath, "utf-8").replace(/^\uFEFF/, "").split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith("#"));
          return ok(JSON.stringify({ type: "pip", dependencies: reqs }, null, 2));
        }
        return err("No package.json or requirements.txt found");
      } catch (e) { return err(e.message); }
    },

    file_exists: async a => {
      try {
        const targetPath = a.path || a.file_path;
        if (!targetPath) return err("Missing required 'path' parameter.");
        const resolved = resolveToolPath(targetPath);
        if (!fs.existsSync(resolved)) return ok(JSON.stringify({ exists: false, path: resolved }));
        const stat = fs.statSync(resolved);
        return ok(JSON.stringify({ exists: true, path: resolved, isDirectory: stat.isDirectory(), isFile: stat.isFile(), sizeBytes: stat.size, modified: stat.mtime.toISOString() }, null, 2));
      } catch (e) { return err("file_exists failed: " + e.message); }
    },

    exists: async a => fileTools.file_exists(a)
  };

  return { fileTools, findRipgrepExe };
}

module.exports = { createFileTools };
