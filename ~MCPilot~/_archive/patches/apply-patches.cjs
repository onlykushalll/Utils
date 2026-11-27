#!/usr/bin/env node
"use strict";
// Usage: node apply-patches.cjs <patches.txt> <projectDir> [--apply]
// Exact-match, EOL-tolerant (CRLF/LF/mixed), idempotent. Dry-run by default; --apply backs up (.bak-4.1), syntax-checks, then writes.
const fs = require("fs"), path = require("path"), vm = require("vm"), Module = require("module");
const argv = process.argv.slice(2);
const [patchFile, dir] = argv.filter(a => !a.startsWith("--"));
const apply = argv.includes("--apply");
if (!patchFile || !dir) { console.error("usage: node apply-patches.cjs <patches.txt> <projectDir> [--apply]"); process.exit(2); }
const edits = [];
let file = null, cur = null, mode = null, buf = [];
for (const line of fs.readFileSync(patchFile, "utf8").replace(/\r\n/g, "\n").split("\n")) {
  const m = /^@@ (FILE|ID|OLD|NEW|END)\b ?(.*)$/.exec(line);
  if (!m) { if (mode) buf.push(line); continue; }
  const [, k, rest] = m;
  if (k === "FILE") file = rest.trim();
  else if (k === "ID") cur = { file, id: rest.trim(), old: "", nw: "" };
  else if (k === "OLD") { mode = "old"; buf = []; }
  else if (k === "NEW") { cur.old = buf.join("\n"); mode = "new"; buf = []; }
  else if (k === "END") { cur.nw = buf.join("\n"); edits.push(cur); mode = null; buf = []; }
}
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const re = s => new RegExp(esc(s).replace(/\n/g, "\\r?\\n"), "g");
const dominant = t => ((t.match(/\r\n/g) || []).length > (t.match(/\n/g) || []).length / 2) ? "\r\n" : "\n";
const state = {};
let bad = 0;
for (const e of edits) {
  const p = path.join(dir, e.file);
  if (state[p] === undefined) state[p] = fs.readFileSync(p, "utf8");
  const src = state[p];
  const nNew = e.nw && e.nw !== e.old ? (src.match(re(e.nw)) || []).length : 0;
  const n = nNew === 1 ? 0 : (src.match(re(e.old)) || []).length;
  if (nNew === 1) {
    console.log("[already] " + e.file + "  " + e.id);
  } else if (n === 1) {
    state[p] = src.replace(re(e.old), (m, off) => {
      const after = src.substr(off + m.length, 2);
      const eol = m.includes("\r\n") ? "\r\n" : after.startsWith("\r\n") ? "\r\n" : after.startsWith("\n") ? "\n" : dominant(src);
      return e.nw.replace(/\n/g, eol);
    });
    console.log("[ok]      " + e.file + "  " + e.id);
  } else { bad++; console.log("[FAIL]    " + e.file + "  " + e.id + "  -> anchor matches " + n + " times (need exactly 1)"); }
}
for (const p of Object.keys(state)) {
  if (!/\.cjs$/.test(p)) continue;
  try { new vm.Script(Module.wrap(state[p].replace(/^#!.*/, "")), { filename: p }); } catch (err) { bad++; console.log("[FAIL]    syntax error after patching " + path.basename(p) + ": " + err.message); }
}
if (bad) { console.log("\n" + bad + " problem(s). Nothing was written."); process.exit(1); }
if (!apply) { console.log("\nDry run OK (" + edits.length + " edits, syntax verified). Re-run with --apply to write."); process.exit(0); }
for (const p of Object.keys(state)) {
  if (fs.readFileSync(p, "utf8") === state[p]) continue;
  if (!fs.existsSync(p + ".bak-4.1")) fs.copyFileSync(p, p + ".bak-4.1");
  fs.writeFileSync(p, state[p], "utf8");
  console.log("written   " + p);
}
console.log("\nApplied. Backups: *.bak-4.1");
