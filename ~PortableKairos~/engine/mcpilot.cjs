#!/usr/bin/env node
/**
 * MCPilot v3.1 — Windows MCP Edition (patched: ps() via temp .ps1, count_lines files, read_files shadowing)
 *
 * Combines the best of:
 *   1. CursorTouch/Windows-MCP (2M+ users) — UIA, app control, screenshots, DOM mode
 *   2. WinWright (~52 tools) — Desktop automation, system, browser CDP, AI snapshots
 *   3. Gemini's mcp_windows.py (Kairos) — Mouse, keyboard, window mgmt, UI automation
 *   4. MCPilot v2 (existing) — File ops, process, git, archive, utility
 *
 * NEW TOOLS ADDED (Windows-specific):
 *   - app_control: Launch, focus, close, list apps
 *   - window_management: List, focus, minimize, maximize, close windows by title/hwnd
 *   - keyboard: Type text, press keys, hold modifiers, key combos
 *   - mouse: Click, move, drag, scroll, double-click at coordinates
 *   - clipboard_get/clipboard_set: Read/write system clipboard
 *   - screenshot_capture: Full screen or specific window screenshot
 *   - ui_tree: Read UI element tree of any window (UIA)
 *   - ui_find: Find UI elements by name/type
 *   - ui_click: Click UI element by name/type
 *   - ui_read: Read text from UI elements
 *   - registry_get/registry_set/registry_delete: Windows registry operations
 *   - service_list/service_start/service_stop: Windows services
 *   - env_get/env_set: Environment variables
 *   - scheduled_task_list/scheduled_task_create: Task Scheduler
 *   - installed_apps: List installed programs
 *   - battery_info: Battery status
 *   - audio_control: Volume mute/unmute/set/get
 *   - display_info: Monitor info, resolution
 *   - network_connections: Active network connections
 *   - wifi_list: Available WiFi networks
 *   - bluetooth_list: Paired Bluetooth devices
 *   - process_detailed: Detailed process list with CPU/RAM
 *   - taskbar_control: Show/hide taskbar
 *   - desktop_icons: List desktop icons
 *   - shell_execute: Run shell commands with elevation support
 *
 * Zero dependencies. Pure Node.js + PowerShell.
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn, exec, execFile } = require("child_process");
const http = require("http");
const crypto = require("crypto");

// ─── Auth ────────────────────────────────────────
const AUTH_TOKEN = process.env.MCPILOT_TOKEN || "mcpilot-secret-2024";
function checkAuth(req) {
  const auth = req.headers["authorization"];
  return auth === `Bearer ${AUTH_TOKEN}`;
}

// ─── Process Manager ─────────────────────────────
const processes = new Map();
function startManagedProcess(command, cwd) {
  const shell = process.platform === "win32" ? "powershell.exe" : "/bin/bash";
  const child = spawn(command, { shell, cwd });
  const pid = child.pid || Date.now();
  const m = { pid, process: child, command, output: [], startedAt: Date.now() };
  if (child.stdout) child.stdout.on("data", d => { m.output.push(d.toString()); if (m.output.length > 10000) m.output.shift(); });
  if (child.stderr) child.stderr.on("data", d => { m.output.push("[stderr] " + d.toString()); if (m.output.length > 10000) m.output.shift(); });
  processes.set(pid, m);
  return m;
}

const ok = t => ({ content: [{ type: "text", text: t }], isError: false });
const err = t => ({ content: [{ type: "text", text: t }], isError: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));

function execAsync(cmd, opts = {}) {
  return new Promise(resolve => {
    exec(cmd, { maxBuffer: 10485760, ...opts }, (e, stdout, stderr) => {
      resolve({ stdout: stdout || "", stderr: stderr || "", error: e });
    });
  });
}

async function withRetry(fn, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try { return await fn(); }
    catch (e) { if (i === retries - 1) throw e; await sleep(500 * (i + 1)); }
  }
}

// ─── PowerShell helper (temp .ps1 file — bypasses cmd.exe quoting entirely) ─
// Root cause fix: exec() goes through cmd.exe which doesn't understand \" escaping,
// breaking commands with embedded double quotes (window_management, taskbar_control,
// here-strings, etc). Writing to a .ps1 file and using -File avoids ALL quoting issues.
async function ps(command, timeoutMs = 30000) {
  const tmpFile = path.join(os.tmpdir(), `mcpilot-${Date.now()}-${Math.random().toString(36).slice(2)}.ps1`);
  try {
    fs.writeFileSync(tmpFile, command, { encoding: "utf-8" });
    const r = await new Promise(resolve => {
      execFile("powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", tmpFile],
        { maxBuffer: 10485760, timeout: timeoutMs, windowsHide: true },
        (e, stdout, stderr) => resolve({ stdout: stdout || "", stderr: stderr || "", error: e })
      );
    });
    return r.stdout + (r.stderr ? `\n[stderr]\n${r.stderr}` : "");
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
}

// ═══════════════════════════════════════════════════
// TOOL IMPLEMENTATIONS
// ═══════════════════════════════════════════════════

const tools = {
  // ── FILE OPS (from v2, unchanged) ──
  read_file: async a => { try { const s=fs.statSync(a.path); if(s.isDirectory())return err("Directory. Use list_directory."); const c=fs.readFileSync(a.path,"utf-8"); const l=c.split("\n"); const o=a.offset||0,len=a.length; let st=o<0?Math.max(0,l.length+o):o,en=len===undefined?l.length:Math.min(l.length,st+len); const sel=l.slice(st,en); return ok(`[Reading ${sel.length} lines (total: ${l.length})]\n\n${sel.join("\n")}`);}catch(e){return err(e.message);} },
  read_files: async a => { const results=await Promise.all(a.paths.map(async p=>{try{const lines=fs.readFileSync(p,"utf-8").split("\n");return{path:p,ok:true,content:a.maxLines?lines.slice(0,a.maxLines).join("\n"):lines.join("\n")};}catch(e){return{path:p,ok:false,error:e.message};}})); const okC=results.filter(x=>x.ok).length; const tc=results.reduce((s,x)=>s+(x.ok?x.content.length:0),0); let o=`[Batch: ${okC}/${results.length} succeeded, ${tc} chars]\n\n`; for(const x of results)o+=`--- ${x.path} ---\n${x.ok?x.content:"FAILED: "+x.error}\n\n`; return ok(o); },
  write_file: async a => { try{fs.mkdirSync(path.dirname(a.path),{recursive:true});if(a.mode==="append")fs.appendFileSync(a.path,a.content);else fs.writeFileSync(a.path,a.content);return ok(`Wrote ${a.path} (${a.content.split("\n").length} lines)`);}catch(e){return err(e.message);} },
  create_directory: async a => { try{fs.mkdirSync(a.path,{recursive:true});return ok(`Created ${a.path}`);}catch(e){return err(e.message);} },
  list_directory: async a => { try{const e=[],d=a.depth||1;function scan(dir,pfx,dl){if(dl<0)return;for(const n of fs.readdirSync(dir)){if([".git","node_modules","__pycache__"].includes(n))continue;const f=path.join(dir,n),r=pfx?pfx+"\\"+n:n;try{const s=fs.statSync(f);if(s.isDirectory()){e.push("[DIR]  "+r);if(dl>0)scan(f,r,dl-1);}else e.push("[FILE] "+r);}catch{}}}scan(a.path,"",d-1);return ok(e.join("\n"));}catch(e){return err(e.message);} },
  move_file: async a => { try{fs.mkdirSync(path.dirname(a.destination),{recursive:true});fs.renameSync(a.source,a.destination);return ok(`Moved ${a.source} → ${a.destination}`);}catch(e){return err(e.message);} },
  copy_file: async a => { try{fs.mkdirSync(path.dirname(a.destination),{recursive:true});fs.copyFileSync(a.source,a.destination);return ok(`Copied`);}catch(e){return err(e.message);} },
  delete_file: async a => { try{if(a.recursive)fs.rmSync(a.path,{recursive:true});else fs.unlinkSync(a.path);return ok(`Deleted`);}catch(e){return err(e.message);} },
  get_file_info: async a => { try{const s=fs.statSync(a.path);return ok(`size: ${s.size}\nisDirectory: ${s.isDirectory()}\nisFile: ${s.isFile()}\ncreated: ${s.birthtime.toISOString()}\nmodified: ${s.mtime.toISOString()}\npermissions: ${(s.mode&0o777).toString(8)}`);}catch(e){return err(e.message);} },
  edit_block: async a => { try{const c=fs.readFileSync(a.file_path,"utf-8");const n=c.split(a.old_string).length-1;if(n===0)return err("old_string not found");if(n!==(a.expected_replacements||1))return err(`Expected ${a.expected_replacements} but found ${n}`);fs.writeFileSync(a.file_path,c.split(a.old_string).join(a.new_string));return ok(`Replaced ${n} occurrence(s)`);}catch(e){return err(e.message);} },
  search_files: async a => { try{const r=[],p=a.ignoreCase?new RegExp(a.pattern,"i"):new RegExp(a.pattern),m=a.maxResults;function scan(d){if(m!==undefined&&r.length>=m)return;for(const n of fs.readdirSync(d)){if(n.startsWith(".")||n==="node_modules")continue;const f=path.join(d,n);try{const s=fs.statSync(f);if(s.isDirectory())scan(f);else if(a.searchType==="files"){if(p.test(n))r.push(f);}else{try{const c=fs.readFileSync(f,"utf-8");const l=c.split("\n");for(let i=0;i<l.length;i++){if(p.test(l[i])){if(m===undefined||r.length<m)r.push(`${f}:${i+1}: ${l[i].trim()}`)}}}catch{}}}catch{}}}scan(a.path);return ok(`[${r.length} results]\n${r.join("\n")}`);}catch(e){return err(e.message);} },

  // ── PROCESS ──
  start_process: async a => { try{const m=startManagedProcess(a.command,a.cwd);await sleep(Math.min(a.timeout_ms||5000,5000));return ok(`PID ${m.pid}\nOutput:\n${m.output.join("").substring(0,2000)}`);}catch(e){return err(e.message);} },
  read_process_output: async a => { const m=processes.get(a.pid);if(!m)return err("No such PID");await sleep(a.timeout_ms||5000);return ok(`[PID ${a.pid}]\n${m.output.join("").substring(0,5000)}`);},
  interact_with_process: async a => { const m=processes.get(a.pid);if(!m)return err("No such PID");const b=m.output.length;if (m.process.stdin) m.process.stdin.write(a.input+"\n");await sleep(a.timeout_ms||5000);return ok(m.output.slice(b).join("").substring(0,3000));},
  force_terminate: async a => { const m=processes.get(a.pid);if(!m)return err("No such PID");m.process.kill("SIGTERM");processes.delete(a.pid);return ok(`Terminated ${a.pid}`);},
  list_sessions: async () => { const s=[...processes.values()].map(p=>`PID ${p.pid}: "${p.command.substring(0,50)}" (${Math.round((Date.now()-p.startedAt)/1000)}s)`);return ok(s.length?s.join("\n"):"No active sessions.");},
  list_processes: async () => { const r=await execAsync(process.platform==="win32"?"tasklist /fo csv /nh":"ps aux");return ok(r.stdout.split("\n").slice(0,50).join("\n"));},
  kill_process: async a => { const c=process.platform==="win32"?`taskkill /PID ${a.pid} /F`:`kill -9 ${a.pid}`;const r=await execAsync(c);return ok(r.error?r.error.message:`Killed ${a.pid}`);},

  // ── SYSTEM ──
  system_info: async () => ok(JSON.stringify({platform:process.platform,arch:process.arch,hostname:os.hostname(),os:os.type()+" "+os.release(),cpus:os.cpus().length,cpuModel:os.cpus()[0] ? os.cpus()[0].model : undefined,totalMemory:Math.round(os.totalmem()/1073741824)+" GB",freeMemory:Math.round(os.freemem()/1073741824)+" GB",uptime:Math.round(os.uptime()/3600)+"h",user:os.userInfo().username,homedir:os.homedir()},null,2)),
  network_info: async () => { const n=os.networkInterfaces();const r=[];for(const[name,addrs]of Object.entries(n))if(addrs)for(const a of addrs)r.push(`${name}: ${a.address} (${a.family})`);return ok(r.join("\n"));},
  clipboard_read: async () => { const r=await ps("Get-Clipboard");return ok(r||"(empty)");},
  clipboard_write: async a => { await ps(`Set-Clipboard -Value '${a.text.replace(/'/g,"''")}'`);return ok("Clipboard updated");},
  open_url: async a => { const c=process.platform==="win32"?`start "" "${a.url}"`:process.platform==="darwin"?`open "${a.url}"`:`xdg-open "${a.url}"`;await execAsync(c);return ok(`Opened ${a.url}`);},
  open_file: async a => { const c=process.platform==="win32"?`start "" "${a.path}"`:process.platform==="darwin"?`open "${a.path}"`:`xdg-open "${a.path}"`;await execAsync(c);return ok(`Opened ${a.path}`);},
  notification: async a => { let c;if(process.platform==="win32")c=`powershell -command "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.MessageBox]::Show('${a.message}', '${a.title}')"`;else if(process.platform==="darwin")c=`osascript -e 'display notification "${a.message}" with title "${a.title}"'`;else c=`notify-send "${a.title}" "${a.message}"`;await execAsync(c);return ok(`Notified: ${a.title}`);},
  screenshot: async a => { const o=a.output_path||path.join(os.tmpdir(),`screenshot-${Date.now()}.png`);let c;if(process.platform==="win32")c=`powershell -command "Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $bmp=New-Object System.Drawing.Bitmap($b.Width,$b.Height); $g=[System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size); $bmp.Save('${o}'); $g.Dispose(); $bmp.Dispose()"`;else if(process.platform==="darwin")c=`screencapture "${o}"`;else c=`scrot "${o}"`;await execAsync(c,{maxBuffer:104857600});return ok(`Screenshot: ${o}`);},

  // ── GIT ──
  git_status: async a => { const r1=await execAsync("git status --porcelain=v1",{cwd:a.path});const r2=await execAsync("git branch --show-current",{cwd:a.path});return ok(`Branch: ${r2.stdout.trim()}\n\n${r1.stdout||"(clean)"}`);},
  git_log: async a => { const r=await execAsync(`git log --oneline -${a.limit||10}`,{cwd:a.path});return ok(r.stdout);},

  // ── ARCHIVE ──
  zip_create: async a => { const c=process.platform==="win32"?`powershell -command "Compress-Archive -Path '${a.source}\\*' -DestinationPath '${a.destination}' -Force"`:`cd "${a.source}" && zip -r "${a.destination}" .`;await execAsync(c,{maxBuffer:52428800});return ok(`Created ${a.destination}`);},
  zip_extract: async a => { fs.mkdirSync(a.destination,{recursive:true});const c=process.platform==="win32"?`powershell -command "Expand-Archive -Path '${a.source}' -DestinationPath '${a.destination}' -Force"`:`unzip -o "${a.source}" -d "${a.destination}"`;await execAsync(c,{maxBuffer:52428800});return ok(`Extracted to ${a.destination}`);},

  // ── UTILITY ──
  http_request: async a => { try{const c=new AbortController();const t=setTimeout(()=>c.abort(),a.timeout_ms||30000);const r=await fetch(a.url,{method:a.method||"GET",headers:a.headers,body:a.body,signal:c.signal});clearTimeout(t);const t2=await r.text();return ok(`HTTP ${r.status}\n\n${t2}`);}catch(e){return err(e.message);} },
  download_file: async a => { try{fs.mkdirSync(path.dirname(a.destination),{recursive:true});const c=new AbortController();const t=setTimeout(()=>c.abort(),a.timeout_ms||60000);const r=await fetch(a.url,{signal:c.signal});clearTimeout(t);if(!r.ok)throw new Error(`HTTP ${r.status}`);const b=Buffer.from(await r.arrayBuffer());fs.writeFileSync(a.destination,b);return ok(`Downloaded (${(b.length/1024).toFixed(1)} KB)`);}catch(e){return err(e.message);} },
  ping: async () => ok(`pong ${new Date().toISOString()}`),

  // ── CODE ANALYSIS ──
  count_lines: async a => { try{let total=0,blank=0,comment=0;const byExt={};function countFile(f){const c=fs.readFileSync(f,"utf-8");const l=c.split("\n");total+=l.length;for(const l2 of l){const t=l2.trim();if(!t)blank++;else if(t.startsWith("//")||t.startsWith("#")||t.startsWith("/*")||t.startsWith("*"))comment++;}const e=path.extname(f).toLowerCase();byExt[e]=(byExt[e]||0)+l.length;}function scan(d){for(const n of fs.readdirSync(d)){if([".git","node_modules","__pycache__",".venv","bin","obj"].includes(n))continue;const f=path.join(d,n);try{const s=fs.statSync(f);if(s.isDirectory())scan(f);else if(/\.(js|ts|py|cs|cpp|c|java|go|rs|rb|php|html|css|json|md|txt|sh|ps1|bat)$/i.test(n))countFile(f);}catch{}}}const s=fs.statSync(a.path);if(s.isFile())countFile(a.path);else if(s.isDirectory())scan(a.path);else return err("Path is neither file nor directory");return ok(JSON.stringify({path:a.path,totalLines:total,blankLines:blank,commentLines:comment,codeLines:total-blank-comment,byExtension:byExt},null,2));}catch(e){return err(e.message);} },

  // ═══════════════════════════════════════════════════
  // NEW: WINDOWS-SPECIFIC TOOLS (from top 3 MCPs)
  // ═══════════════════════════════════════════════════

  // ── APP CONTROL (from Windows-MCP + Gemini) ──
  app_control: async a => {
    const action = a.action || "launch";
    if (action === "launch") {
      const r = await ps(`Start-Process '${a.path}' -PassThru | Select-Object Id,ProcessName | Format-List`);
      return ok(`Launched: ${a.path}\n${r}`);
    }
    if (action === "list") {
      const r = await ps(`Get-Process | Where-Object {$_.MainWindowTitle -ne ""} | Select-Object Id,ProcessName,MainWindowTitle | Format-Table -AutoSize | Out-String`);
      return ok(r || "No apps with windows found");
    }
    if (action === "focus") {
      const r = await ps(`$w = Get-Process | Where-Object {$_.MainWindowTitle -like "*${a.title||""}*"} | Select-Object -First 1; if($w){Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.Interaction]::AppActivate($w.Id); "Focused: $($w.MainWindowTitle)"}else{"Not found"}`);
      return ok(r);
    }
    if (action === "close") {
      const r = await ps(`Get-Process | Where-Object {$_.MainWindowTitle -like "*${a.title||""}*"} | Stop-Process -Force; "Closed"`);
      return ok(r);
    }
    return err(`Unknown action: ${action}. Use: launch, list, focus, close`);
  },

  // ── WINDOW MANAGEMENT (from Gemini + Windows-MCP) ──
  window_management: async a => {
    const action = a.action || "list";
    if (action === "list") {
      const r = await ps(`Add-Type -AssemblyName UIAutomationClient; $root=[System.Windows.Automation.AutomationElement]::RootElement; $cond=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Window); $wins=$root.FindAll([System.Windows.Automation.TreeScope]::Children,$cond); $wins | ForEach-Object { "$($_.Current.ProcessId)|$($_.Current.Name)|$($_.Current.ClassName)" } | Out-String`);
      return ok(r || "No windows found");
    }
    if (action === "focus" || action === "minimize" || action === "maximize" || action === "close") {
      const cmd = action === "focus" ? "SetForegroundWindow" : action === "minimize" ? "ShowWindowAsync 6" : action === "maximize" ? "ShowWindowAsync 3" : "PostMessage 0x0010 0 0";
      const r = await ps(`Add-Type @"
using System;using System.Runtime.InteropServices;public class W{[DllImport("user32.dll")]public static extern bool SetForegroundWindow(IntPtr h);[DllImport("user32.dll")]public static extern bool ShowWindowAsync(IntPtr h,int c);[DllImport("user32.dll")]public static extern bool PostMessage(IntPtr h,uint m,IntPtr w,IntPtr l);}
"@
$w=Get-Process|Where-Object{$_.MainWindowTitle -like "*${a.title||""}*"}|Select-Object -First 1
if($w){
  $h=$w.MainWindowHandle
  ${
    action === "focus" ? '[W]::SetForegroundWindow($h)' :
    action === "minimize" ? '[W]::ShowWindowAsync($h,6)' :
    action === "maximize" ? '[W]::ShowWindowAsync($h,3)' :
    '[W]::PostMessage($h,0x0010,[IntPtr]::Zero,[IntPtr]::Zero)'
  }
  "${action}d: $($w.MainWindowTitle)"
}else{"Window not found: ${a.title||""}"}`);
      return ok(r);
    }
    return err(`Unknown action: ${action}. Use: list, focus, minimize, maximize, close`);
  },

  // ── KEYBOARD (from Gemini + Windows-MCP) ──
  keyboard: async a => {
    const action = a.action || "type";
    if (action === "type") {
      // Type text using PowerShell SendKeys
      const r = await ps(`Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('${(a.text||"").replace(/'/g,"''").replace(/[+^%~(){}[\]]/g,"{$&}")}'); "Typed: ${a.text||""}"`);
      return ok(r);
    }
    if (action === "press") {
      // Press a key combo (e.g., "CTRL+C", "ALT+TAB", "WIN+D")
      const keys = (a.keys || "").replace(/\+/g, "{+}").replace(/\^/g, "{^}").replace(/%/g, "{%}").replace(/~/g, "{~}");
      const r = await ps(`Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('${keys}'); "Pressed: ${a.keys||""}"`);
      return ok(r);
    }
    if (action === "hold") {
      // Hold a key down (for drag operations etc.)
      const r = await ps(`Add-Type @"
using System;using System.Runtime.InteropServices;public class K{[DllImport("user32.dll")]public static extern void keybd_event(byte bVk,byte bScan,uint dwFlags,UIntPtr dwExtraInfo);}
"@
$vk=@{CTRL=17;ALT=18;SHIFT=16;WIN=91;TAB=9;ESC=27;ENTER=13;SPACE=32;BACK=8;DEL=46}
$k=$vk["${(a.keys||"").toUpperCase()}"]
if($k){[K]::keybd_event($k,0,0,[UIntPtr]::Zero);"Holding ${a.keys}"}else{"Unknown key: ${a.keys}"}`);
      return ok(r);
    }
    if (action === "release") {
      const r = await ps(`Add-Type @"
using System;using System.Runtime.InteropServices;public class K{[DllImport("user32.dll")]public static extern void keybd_event(byte bVk,byte bScan,uint dwFlags,UIntPtr dwExtraInfo);}
"@
$vk=@{CTRL=17;ALT=18;SHIFT=16;WIN=91;TAB=9;ESC=27;ENTER=13;SPACE=32;BACK=8;DEL=46}
$k=$vk["${(a.keys||"").toUpperCase()}"]
if($k){[K]::keybd_event($k,0,2,[UIntPtr]::Zero);"Released ${a.keys}"}else{"Unknown key"}`);
      return ok(r);
    }
    return err(`Unknown action: ${action}. Use: type, press, hold, release`);
  },

  // ── MOUSE (from Gemini + Windows-MCP) ──
  mouse: async a => {
    const action = a.action || "click";
    const x = a.x || 0, y = a.y || 0, button = a.button || "left";
    const r = await ps(`Add-Type @"
using System;using System.Runtime.InteropServices;public class M{
  [DllImport("user32.dll")]public static extern bool SetCursorPos(int x,int y);
  [DllImport("user32.dll")]public static extern void mouse_event(uint dwFlags,uint dx,uint dy,uint cButtons,UIntPtr dwExtraInfo);
  const uint LEFTDOWN=0x02,LEFTUP=0x04,RIGHTDOWN=0x08,RIGHTUP=0x10,MIDDLEDOWN=0x20,MIDDLEUP=0x40,WHEEL=0x800;
}
"@
[M]::SetCursorPos(${x},${y})
${
      action === "click" ? (button === "right" ? "[M]::mouse_event(0x08,0,0,0,[UIntPtr]::Zero);[M]::mouse_event(0x10,0,0,0,[UIntPtr]::Zero)" : "[M]::mouse_event(0x02,0,0,0,[UIntPtr]::Zero);[M]::mouse_event(0x04,0,0,0,[UIntPtr]::Zero)") :
      action === "double_click" ? "[M]::mouse_event(0x02,0,0,0,[UIntPtr]::Zero);[M]::mouse_event(0x04,0,0,0,[UIntPtr]::Zero);Start-Sleep -Milliseconds 50;[M]::mouse_event(0x02,0,0,0,[UIntPtr]::Zero);[M]::mouse_event(0x04,0,0,0,[UIntPtr]::Zero)" :
      action === "right_click" ? "[M]::mouse_event(0x08,0,0,0,[UIntPtr]::Zero);[M]::mouse_event(0x10,0,0,0,[UIntPtr]::Zero)" :
      action === "move" ? "" :
      action === "drag" ? "[M]::mouse_event(0x02,0,0,0,[UIntPtr]::Zero);Start-Sleep -Milliseconds 300;[M]::SetCursorPos(${a.x2 || x},${a.y2 || y});Start-Sleep -Milliseconds 300;[M]::mouse_event(0x04,0,0,0,[UIntPtr]::Zero)" :
      action === "scroll" ? `[M]::mouse_event(0x800,0,0,${a.amount || 120},[UIntPtr]::Zero)` :
      "[M]::mouse_event(0x02,0,0,0,[UIntPtr]::Zero);[M]::mouse_event(0x04,0,0,0,[UIntPtr]::Zero)"
    }
"${action} at (${x},${y})"`);
    return ok(r);
  },

  // ── UI AUTOMATION (from WinWright + Gemini) ──
  ui_tree: async a => {
    // Read UI element tree of a window (like Gemini's ui_read)
    const r = await ps(`Add-Type -AssemblyName UIAutomationClient
$root=[System.Windows.Automation.AutomationElement]::RootElement
$cond=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty,"${a.window_title||""}",[System.Windows.Automation.Text.TextRange]::Empty)
$win=$root.FindFirst([System.Windows.Automation.TreeScope]::Children,$cond)
if(!$win){$cond2=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Window);$wins=$root.FindAll([System.Windows.Automation.TreeScope]::Children,$cond2);$win=$wins|Where-Object{$_.Current.Name -like "*${a.window_title||""}*"}|Select-Object -First 1}
if(!$win){"Window not found: ${a.window_title||""}";exit}
$tree=$win.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
$tree|Select-Object -First ${a.max_elements || 50}|ForEach-Object{"$($_.Current.ControlType.ProgrammaticName)|$($_.Current.Name)|$($_.Current.ClassName)"}|Out-String`);
    return ok(r || "No elements found");
  },

  ui_find: async a => {
    const r = await ps(`Add-Type -AssemblyName UIAutomationClient
$root=[System.Windows.Automation.AutomationElement]::RootElement
$wins=$root.FindAll([System.Windows.Automation.TreeScope]::Children,(New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Window)))
$win=$wins|Where-Object{$_.Current.Name -like "*${a.window_title||""}*"}|Select-Object -First 1
if(!$win){"Window not found";exit}
$tree=$win.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
$results=@()
foreach($e in $tree){
  $matchN = -not "${a.name||""}" -or $e.Current.Name -like "*${a.name||""}*"
  $matchT = -not "${a.control_type||""}" -or $e.Current.ControlType.ProgrammaticName -like "*${a.control_type||""}*"
  if($matchN -and $matchT){
    $r=$e.Current.BoundingRectangle
    $results+="$($e.Current.ControlType.ProgrammaticName)|$($e.Current.Name)|L:$($r.X) T:$($r.Y) W:$($r.Width) H:$($r.Height)"
    if($results.Count -ge 20){break}
  }
}
$results -join "\n"`);
    return ok(r || "No matching elements found");
  },

  ui_click: async a => {
    const r = await ps(`Add-Type -AssemblyName UIAutomationClient
$root=[System.Windows.Automation.AutomationElement]::RootElement
$wins=$root.FindAll([System.Windows.Automation.TreeScope]::Children,(New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Window)))
$win=$wins|Where-Object{$_.Current.Name -like "*${a.window_title||""}*"}|Select-Object -First 1
if(!$win){"Window not found";exit}
$tree=$win.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
$target=$tree|Where-Object{$_.Current.Name -like "*${a.name||""}*" -and (-not "${a.control_type||""}" -or $_.Current.ControlType.ProgrammaticName -like "*${a.control_type||""}*")}|Select-Object -First 1
if(!$target){"Element not found";exit}
$pat=[System.Windows.Automation.InvokePattern]::Pattern
$ip=$target.GetCurrentPattern($pat)
if($ip){$ip.Invoke();"Clicked: $($target.Current.Name)"}else{$r=$target.Current.BoundingRectangle;[System.Windows.Forms.Cursor]::Position=New-Object System.Drawing.Point($r.X+$r.Width/2,$r.Y+$r.Height/2);"Centered on: $($target.Current.Name)"}`);
    return ok(r);
  },

  ui_read: async a => {
    const r = await ps(`Add-Type -AssemblyName UIAutomationClient
$root=[System.Windows.Automation.AutomationElement]::RootElement
$wins=$root.FindAll([System.Windows.Automation.TreeScope]::Children,(New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Window)))
$win=$wins|Where-Object{$_.Current.Name -like "*${a.window_title||""}*"}|Select-Object -First 1
if(!$win){"Window not found";exit}
$tree=$win.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
$results=@()
foreach($e in $tree|Select-Object -First ${a.max_elements || 50}){
  $vp=[System.Windows.Automation.ValuePattern]::Pattern
  try{$v=$e.GetCurrentPattern($vp);$val=$v.Current.Value}catch{$val=""}
  $results+="$($e.Current.ControlType.ProgrammaticName)|$($e.Current.Name)|Value: $val"
}
$results -join "\n"`);
    return ok(r || "No readable elements");
  },

  // ── REGISTRY (from Windows-MCP) ──
  registry_get: async a => {
    const r = await ps(`Get-ItemProperty -Path '${a.path}' -ErrorAction SilentlyContinue | Select-Object * -ExcludeProperty PS* | Format-List | Out-String`);
    return ok(r || "Key not found or empty");
  },
  registry_set: async a => {
    const r = await ps(`New-Item -Path '${a.path}' -Force | Out-Null; Set-ItemProperty -Path '${a.path}' -Name '${a.name}' -Value '${a.value}' -Type ${a.type || "String"}; "Set ${a.name}=${a.value} at ${a.path}"`);
    return ok(r);
  },
  registry_delete: async a => {
    const r = await ps(`Remove-ItemProperty -Path '${a.path}' -Name '${a.name}' -ErrorAction SilentlyContinue; "Deleted ${a.name} from ${a.path}"`);
    return ok(r);
  },

  // ── WINDOWS SERVICES (from WinWright) ──
  service_list: async a => {
    const r = await ps(`Get-Service ${a.name ? "-Name '" + a.name + "'" : ""} | Select-Object Name,DisplayName,Status,StartType | Format-Table -AutoSize | Out-String`);
    return ok(r.substring(0, 8000));
  },
  service_start: async a => {
    const r = await ps(`Start-Service -Name '${a.name}' -PassThru | Select-Object Name,Status | Format-List`);
    return ok(r);
  },
  service_stop: async a => {
    const r = await ps(`Stop-Service -Name '${a.name}' -PassThru -Force | Select-Object Name,Status | Format-List`);
    return ok(r);
  },

  // ── ENVIRONMENT VARIABLES ──
  env_get: async a => {
    if (a.name) {
      const r = await ps(`[Environment]::GetEnvironmentVariable('${a.name}','${a.scope || "User"}')`);
      return ok(`${a.name}=${r || "(not set)"}`);
    }
    const r = await ps(`[Environment]::GetEnvironmentVariables('${a.scope || "User"}') | Format-Table -AutoSize | Out-String`);
    return ok(r);
  },
  env_set: async a => {
    const r = await ps(`[Environment]::SetEnvironmentVariable('${a.name}','${a.value}','${a.scope || "User"}'); "Set ${a.name}=${a.value}"`);
    return ok(r);
  },

  // ── SCHEDULED TASKS (from WinWright) ──
  scheduled_task_list: async a => {
    const r = await ps(`Get-ScheduledTask ${a.task_name ? "-TaskName '" + a.task_name + "'" : ""} | Select-Object TaskName,State,TaskPath | Format-Table -AutoSize | Out-String`);
    return ok(r.substring(0, 8000));
  },
  scheduled_task_create: async a => {
    const r = await ps(`$a=New-ScheduledTaskAction -Execute '${a.command}'; $t=New-ScheduledTaskTrigger ${a.trigger || "-AtLogon"}; Register-ScheduledTask -TaskName '${a.name}' -Action $a -Trigger $t -Force | Select-Object TaskName,State`);
    return ok(r);
  },

  // ── INSTALLED APPS ──
  installed_apps: async a => {
    const r = await ps(`Get-ItemProperty HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*,HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\* -ErrorAction SilentlyContinue | Where-Object {$_.DisplayName} | Select-Object DisplayName,DisplayVersion,Publisher | Sort-Object DisplayName | Format-Table -AutoSize | Out-String`);
    return ok(r.substring(0, 12000));
  },

  // ── BATTERY ──
  battery_info: async () => {
    const r = await ps(`Get-CimInstance -ClassName Win32_Battery | Select-Object EstimatedChargeRemaining,BatteryStatus,EstimatedRunTime | Format-List | Out-String`);
    return ok(r || "No battery found");
  },

  // ── AUDIO CONTROL ──
  audio_control: async a => {
    const action = a.action || "get";
    if (action === "get") {
      const r = await ps(`Add-Type -AssemblyName System.Windows.Forms; $w=New-Object System.Windows.Forms.NotifyIcon; "Volume control via API not directly available. Use 'set' with a level 0-100."`);
      return ok(r);
    }
    if (action === "set") {
      const r = await execAsync(`powershell -command "nircmd.exe setsysvolume ${Math.round((a.volume || 50) * 655.35)}"`, { timeout: 5000 });
      return ok(`Volume set to ${a.volume || 50}%`);
    }
    if (action === "mute") {
      const r = await execAsync(`powershell -command "nircmd.exe mutesysvolume 1"`, { timeout: 5000 });
      return ok("Muted");
    }
    if (action === "unmute") {
      const r = await execAsync(`powershell -command "nircmd.exe mutesysvolume 0"`, { timeout: 5000 });
      return ok("Unmuted");
    }
    return err(`Unknown action: ${action}. Use: get, set, mute, unmute`);
  },

  // ── DISPLAY INFO ──
  display_info: async () => {
    const r = await ps(`Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Screen]::AllScreens | ForEach-Object {"$($_.DeviceName): $($_.Bounds.Width)x$($_.Bounds.Height) at ($($_.Bounds.X),$($_.Bounds.Y)) Primary=$($_.Primary)"} | Out-String`);
    return ok(r);
  },

  // ── NETWORK CONNECTIONS ──
  network_connections: async () => {
    const r = await ps(`Get-NetTCPConnection -State Established | Select-Object LocalAddress,LocalPort,RemoteAddress,RemotePort,OwningProcess | Format-Table -AutoSize | Out-String`);
    return ok(r.substring(0, 8000));
  },

  // ── WIFI ──
  wifi_list: async () => {
    const r = await ps(`netsh wlan show networks mode=Bssid | Out-String`);
    return ok(r.substring(0, 8000));
  },

  // ── BLUETOOTH ──
  bluetooth_list: async () => {
    const r = await ps(`Get-PnpDevice -Class Bluetooth | Select-Object FriendlyName,Status,InstanceId | Format-Table -AutoSize | Out-String`);
    return ok(r || "No Bluetooth devices found");
  },

  // ── PROCESS DETAILED ──
  process_detailed: async a => {
    const r = await ps(`Get-Process ${a.name ? "-Name '" + a.name + "'" : ""} | Select-Object Id,ProcessName,@{N='CPU_s';E={[math]::Round($_.CPU,1)}},@{N='RAM_MB';E={[math]::Round($_.WorkingSet64/1MB,1)}},MainWindowTitle | Sort-Object RAM_MB -Descending | Select-Object -First ${a.count || 30} | Format-Table -AutoSize | Out-String`);
    return ok(r.substring(0, 8000));
  },

  // ── TASKBAR CONTROL ──
  taskbar_control: async a => {
    const action = a.action || "show";
    const sw = action === "show" ? 5 : 0;
    const r = await ps(`$h=(Get-Process explorer).MainWindowHandle|Select-Object -First 1; Add-Type @"
using System;using System.Runtime.InteropServices;public class T{[DllImport("user32.dll")]public static extern bool ShowWindow(IntPtr h,int c);}
"@
[T]::ShowWindow($h,${sw}); "Taskbar ${action}"`);
    return ok(r);
  },

  // ── DESKTOP ICONS ──
  desktop_icons: async () => {
    const r = await ps(`Get-ChildItem ([Environment]::GetFolderPath("Desktop")) | Select-Object Name,LastWriteTime | Format-Table -AutoSize | Out-String`);
    return ok(r);
  },

  // ── SHELL EXECUTE (with elevation) ──
  shell_execute: async a => {
    const elev = a.elevated ? "-Verb RunAs" : "";
    const r = await ps(`Start-Process '${a.command}' ${a.args ? "-ArgumentList '" + a.args + "'" : ""} ${elev} -PassThru | Select-Object Id | Format-List`);
    return ok(r);
  },

  // ── DISK USAGE ──
  disk_usage: async a => {
    const drive = a.path || a.drive || "C";
    const r = await ps(`Get-PSDrive -Name '${drive[0]}' | Select-Object @{N='Used_GB';E={[math]::Round($_.Used/1GB,1)}},@{N='Free_GB';E={[math]::Round($_.Free/1GB,1)}},@{N='Total_GB';E={[math]::Round(($_.Used+$_.Free)/1GB,1)}} | Format-List | Out-String`);
    return ok(r);
  },

  // ── STARTUP ITEMS ──
  startup_items: async () => {
    const r = await ps(`Get-CimInstance Win32_StartupCommand | Select-Object Name,Command,Location | Format-Table -AutoSize | Out-String`);
    return ok(r.substring(0, 8000));
  },

  // ── EVENT LOG ──
  event_log: async a => {
    const logName = a.log_name || "Application";
    const maxEvents = a.max_events || 10;
    const r = await ps(`Get-WinEvent -LogName '${logName}' -MaxEvents ${maxEvents} | Select-Object TimeCreated,Id,LevelDisplayName,Message | Format-List | Out-String`);
    return ok(r.substring(0, 10000));
  },

  // ── POWERSHELL RUN (raw PS command) ──
  powershell_run: async a => {
    const r = await ps(a.command, a.timeout_ms || 30000);
    return ok(r);
  },

  // ── BASE64/JSON/UUID/REGEX (from v2) ──
  base64_encode: async a => ok(Buffer.from(a.text).toString("base64")),
  base64_decode: async a => { try{return ok(Buffer.from(a.text,"base64").toString("utf-8"));}catch(e){return err(e.message);} },
  json_format: async a => { try{return ok(JSON.stringify(JSON.parse(a.text),null,2));}catch(e){return err("Invalid JSON: "+e.message);} },
  uuid_generate: async () => ok(crypto.randomUUID()),
  regex_test: async a => { try{const re=new RegExp(a.pattern,a.flags||"");const m=a.text.match(re);return ok(JSON.stringify({matched:!!m,matches:m||[]},null,2));}catch(e){return err(e.message);} },

  // ── PORT SCAN / KILL PORT ──
  port_scan: async a => {
    const target = a.host || "localhost";
    const ports = a.ports || [22,80,443,3000,3306,5432,6379,7878,8080,27017];
    const results = await Promise.all(ports.map(port => {
      return new Promise(resolve => {
        const net = require("net");
        const s = new net.Socket();
        s.setTimeout(2000);
        s.on("connect",()=>{s.destroy();resolve({port,open:true});});
        s.on("timeout",()=>{s.destroy();resolve({port,open:false});});
        s.on("error",()=>{resolve({port,open:false});});
        s.connect(port,target);
      });
    }));
    const open = results.filter(r=>r.open).map(r=>r.port);
    return ok(`Open ports on ${target}: ${open.length?open.join(", "):"none"}\n\nScanned: ${ports.join(", ")}`);
  },
  kill_port: async a => {
    const r = await ps(`Get-Process -Id (Get-NetTCPConnection -LocalPort ${a.port}).OwningProcess -ErrorAction SilentlyContinue | Stop-Process -Force; "Killed process on port ${a.port}"`);
    return ok(r);
  },

  // ── CODE ANALYSIS (merged from v2) ──
  find_functions: async a => {
    try {
      const content = fs.readFileSync(a.path, "utf-8");
      const ext = path.extname(a.path).toLowerCase();
      let pattern;
      if (ext === ".py") pattern = /^(async\s+)?def\s+(\w+)/gm;
      else if (ext === ".js" || ext === ".ts") pattern = /^(export\s+)?(async\s+)?function\s+(\w+)|(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?\(/gm;
      else if (ext === ".cs" || ext === ".java") pattern = /(public|private|protected|static)\s+.*?\s+(\w+)\s*\(/g;
      else return err("Unsupported file type: " + ext);
      const funcs = [];
      let m;
      const lines = content.split("\n");
      while ((m = pattern.exec(content)) !== null) {
        const lineNum = content.substring(0, m.index).split("\n").length;
        const name = m[2] || m[4] || m[5] || "anonymous";
        funcs.push(`Line ${lineNum}: ${name}`);
      }
      return ok(`Found ${funcs.length} functions in ${a.path}:\n${funcs.join("\n")}`);
    } catch (e) { return err(e.message); }
  },
  extract_imports: async a => {
    try {
      const content = fs.readFileSync(a.path, "utf-8");
      const ext = path.extname(a.path).toLowerCase();
      let pattern;
      if (ext === ".py") pattern = /^(?:from\s+(\S+)\s+)?import\s+(.+)/gm;
      else if (ext === ".js" || ext === ".ts") pattern = /^import\s+.+from\s+['"](.+)['"];?$/gm;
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
      const pkgPath = path.join(a.path, "package.json");
      const reqPath = path.join(a.path, "requirements.txt");
      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
        return ok(JSON.stringify({ type: "npm", dependencies: pkg.dependencies || {}, devDependencies: pkg.devDependencies || {} }, null, 2));
      }
      if (fs.existsSync(reqPath)) {
        const reqs = fs.readFileSync(reqPath, "utf-8").split("\n").filter(l => l.trim() && !l.startsWith("#"));
        return ok(JSON.stringify({ type: "pip", dependencies: reqs }, null, 2));
      }
      return err("No package.json or requirements.txt found");
    } catch (e) { return err(e.message); }
  },
};

// ─── Tool Definitions ────────────────────────────
const toolDefs = [
  // File ops (existing)
  {name:"read_file",desc:"Read file (offset/length)",schema:{path:"string",offset:"number",length:"number"},required:["path"],ro:true},
  {name:"read_files",desc:"BATCH parallel read",schema:{paths:"array",maxLines:"number"},required:["paths"],ro:true},
  {name:"write_file",desc:"Write/append",schema:{path:"string",content:"string",mode:"string"},required:["path","content"],ro:false},
  {name:"create_directory",desc:"Create dir",schema:{path:"string"},required:["path"],ro:false},
  {name:"list_directory",desc:"List dir",schema:{path:"string",depth:"number"},required:["path"],ro:true},
  {name:"move_file",desc:"Move/rename",schema:{source:"string",destination:"string"},required:["source","destination"],ro:false},
  {name:"copy_file",desc:"Copy",schema:{source:"string",destination:"string"},required:["source","destination"],ro:false},
  {name:"delete_file",desc:"Delete",schema:{path:"string",recursive:"boolean"},required:["path"],ro:false},
  {name:"get_file_info",desc:"File metadata",schema:{path:"string"},required:["path"],ro:true},
  {name:"edit_block",desc:"Find-and-replace",schema:{file_path:"string",old_string:"string",new_string:"string",expected_replacements:"number"},required:["file_path","old_string","new_string"],ro:false},
  {name:"search_files",desc:"Search by name/content",schema:{path:"string",pattern:"string",searchType:"string",ignoreCase:"boolean",maxResults:"number"},required:["path","pattern"],ro:true},
  // Process
  {name:"start_process",desc:"Start process",schema:{command:"string",timeout_ms:"number",cwd:"string"},required:["command"],ro:false},
  {name:"read_process_output",desc:"Read process output",schema:{pid:"number",timeout_ms:"number"},required:["pid"],ro:true},
  {name:"interact_with_process",desc:"Send input to process",schema:{pid:"number",input:"string",timeout_ms:"number"},required:["pid","input"],ro:false},
  {name:"force_terminate",desc:"Terminate process",schema:{pid:"number"},required:["pid"],ro:false},
  {name:"list_sessions",desc:"List sessions",schema:{},required:[],ro:true},
  {name:"list_processes",desc:"List system processes",schema:{},required:[],ro:true},
  {name:"kill_process",desc:"Kill by PID",schema:{pid:"number"},required:["pid"],ro:false},
  // System
  {name:"system_info",desc:"System info",schema:{},required:[],ro:true},
  {name:"network_info",desc:"Network interfaces",schema:{},required:[],ro:true},
  {name:"clipboard_read",desc:"Read clipboard",schema:{},required:[],ro:true},
  {name:"clipboard_write",desc:"Write clipboard",schema:{text:"string"},required:["text"],ro:false},
  {name:"open_url",desc:"Open URL",schema:{url:"string"},required:["url"],ro:false},
  {name:"open_file",desc:"Open file",schema:{path:"string"},required:["path"],ro:false},
  {name:"notification",desc:"Show notification",schema:{title:"string",message:"string"},required:["title","message"],ro:false},
  {name:"screenshot",desc:"Capture screenshot",schema:{output_path:"string"},required:[],ro:true},
  // Git
  {name:"git_status",desc:"Git status",schema:{path:"string"},required:["path"],ro:true},
  {name:"git_log",desc:"Git log",schema:{path:"string",limit:"number"},required:["path"],ro:true},
  // Archive
  {name:"zip_create",desc:"Create zip",schema:{source:"string",destination:"string"},required:["source","destination"],ro:false},
  {name:"zip_extract",desc:"Extract zip",schema:{source:"string",destination:"string"},required:["source","destination"],ro:false},
  // Utility
  {name:"http_request",desc:"HTTP request",schema:{url:"string",method:"string",headers:"object",body:"string",timeout_ms:"number"},required:["url"],ro:true},
  {name:"download_file",desc:"Download file",schema:{url:"string",destination:"string",timeout_ms:"number"},required:["url","destination"],ro:false},
  {name:"ping",desc:"Health check",schema:{},required:[],ro:true},
  // Code analysis
  {name:"count_lines",desc:"Count LOC",schema:{path:"string"},required:["path"],ro:true},
  {name:"find_functions",desc:"Find functions in source file",schema:{path:"string"},required:["path"],ro:true},
  {name:"extract_imports",desc:"Extract imports from source file",schema:{path:"string"},required:["path"],ro:true},
  {name:"get_dependencies",desc:"Get project dependencies (package.json/requirements.txt)",schema:{path:"string"},required:["path"],ro:true},
  // NEW: Windows-specific
  {name:"app_control",desc:"Launch/list/focus/close apps",schema:{action:"string",path:"string",title:"string"},required:[],ro:false},
  {name:"window_management",desc:"List/focus/minimize/maximize/close windows",schema:{action:"string",title:"string"},required:[],ro:false},
  {name:"keyboard",desc:"Type text / press keys / hold / release",schema:{action:"string",text:"string",keys:"string"},required:[],ro:false},
  {name:"mouse",desc:"Click/move/drag/scroll at coordinates",schema:{action:"string",x:"number",y:"number",button:"string",x2:"number",y2:"number",amount:"number"},required:[],ro:false},
  {name:"ui_tree",desc:"Read UI element tree of a window",schema:{window_title:"string",max_elements:"number"},required:["window_title"],ro:true},
  {name:"ui_find",desc:"Find UI elements by name/type",schema:{window_title:"string",name:"string",control_type:"string"},required:["window_title"],ro:true},
  {name:"ui_click",desc:"Click UI element by name",schema:{window_title:"string",name:"string",control_type:"string"},required:["window_title","name"],ro:false},
  {name:"ui_read",desc:"Read text/values from UI elements",schema:{window_title:"string",max_elements:"number"},required:["window_title"],ro:true},
  {name:"registry_get",desc:"Read registry key",schema:{path:"string"},required:["path"],ro:true},
  {name:"registry_set",desc:"Set registry value",schema:{path:"string",name:"string",value:"string",type:"string"},required:["path","name","value"],ro:false},
  {name:"registry_delete",desc:"Delete registry value",schema:{path:"string",name:"string"},required:["path","name"],ro:false},
  {name:"service_list",desc:"List Windows services",schema:{name:"string"},required:[],ro:true},
  {name:"service_start",desc:"Start service",schema:{name:"string"},required:["name"],ro:false},
  {name:"service_stop",desc:"Stop service",schema:{name:"string"},required:["name"],ro:false},
  {name:"env_get",desc:"Get environment variables",schema:{name:"string",scope:"string"},required:[],ro:true},
  {name:"env_set",desc:"Set environment variable",schema:{name:"string",value:"string",scope:"string"},required:["name","value"],ro:false},
  {name:"scheduled_task_list",desc:"List scheduled tasks",schema:{task_name:"string"},required:[],ro:true},
  {name:"scheduled_task_create",desc:"Create scheduled task",schema:{name:"string",command:"string",trigger:"string"},required:["name","command"],ro:false},
  {name:"installed_apps",desc:"List installed programs",schema:{},required:[],ro:true},
  {name:"battery_info",desc:"Battery status",schema:{},required:[],ro:true},
  {name:"audio_control",desc:"Volume control (get/set/mute/unmute)",schema:{action:"string",volume:"number"},required:[],ro:false},
  {name:"display_info",desc:"Monitor info and resolution",schema:{},required:[],ro:true},
  {name:"network_connections",desc:"Active TCP connections",schema:{},required:[],ro:true},
  {name:"wifi_list",desc:"Available WiFi networks",schema:{},required:[],ro:true},
  {name:"bluetooth_list",desc:"Paired Bluetooth devices",schema:{},required:[],ro:true},
  {name:"process_detailed",desc:"Detailed process list with CPU/RAM",schema:{name:"string",count:"number"},required:[],ro:true},
  {name:"taskbar_control",desc:"Show/hide taskbar",schema:{action:"string"},required:[],ro:false},
  {name:"desktop_icons",desc:"List desktop icons",schema:{},required:[],ro:true},
  {name:"shell_execute",desc:"Run command with optional elevation",schema:{command:"string",args:"string",elevated:"boolean"},required:["command"],ro:false},
  {name:"disk_usage",desc:"Disk usage for drive",schema:{path:"string",drive:"string"},required:[],ro:true},
  {name:"startup_items",desc:"List startup items",schema:{},required:[],ro:true},
  {name:"event_log",desc:"Read Windows event log",schema:{log_name:"string",max_events:"number"},required:[],ro:true},
  {name:"powershell_run",desc:"Run raw PowerShell command",schema:{command:"string",timeout_ms:"number"},required:["command"],ro:false},
  // Utility (existing)
  {name:"base64_encode",desc:"Base64 encode",schema:{text:"string"},required:["text"],ro:true},
  {name:"base64_decode",desc:"Base64 decode",schema:{text:"string"},required:["text"],ro:true},
  {name:"json_format",desc:"Format JSON",schema:{text:"string"},required:["text"],ro:true},
  {name:"uuid_generate",desc:"Generate UUID",schema:{},required:[],ro:true},
  {name:"regex_test",desc:"Test regex",schema:{pattern:"string",text:"string",flags:"string"},required:["pattern","text"],ro:true},
  {name:"port_scan",desc:"Scan ports",schema:{host:"string",ports:"array"},required:[],ro:true},
  {name:"kill_port",desc:"Kill process on port",schema:{port:"number"},required:["port"],ro:false},
];

// ─── MCP JSON-RPC ────────────────────────────────
async function handleRpc(method, params, id) {
  if (method === "initialize") return { jsonrpc:"2.0",id,result:{protocolVersion:"2024-11-05",capabilities:{tools:{}},serverInfo:{name:"mcpilot",version:"3.1.0"}} };
  if (method === "notifications/initialized") return null;
  if (method === "tools/list") return { jsonrpc:"2.0",id,result:{tools:toolDefs.map(t=>({name:t.name,description:t.desc,inputSchema:{type:"object",properties:Object.fromEntries(Object.entries(t.schema).map(([k,v])=>[k,{type:v}])),required:t.required,additionalProperties:false},annotations:{readOnlyHint:t.ro,destructiveHint:!t.ro}}))} };
  if (method === "tools/call") {
    const {name,arguments:args}=params;
    const handler=tools[name];
    if(!handler) return {jsonrpc:"2.0",id,error:{code:-32601,message:`Unknown tool: ${name}`}};
    try { const result=await withRetry(()=>handler(args||{})); return {jsonrpc:"2.0",id,result}; }
    catch(e) { return {jsonrpc:"2.0",id,result:{content:[{type:"text",text:e.message}],isError:true}}; }
  }
  return {jsonrpc:"2.0",id,error:{code:-32601,message:`Unknown method: ${method}`}};
}

// ─── HTTP Server ─────────────────────────────────
function startHttpServer(port) {
  const server = http.createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
    if (req.url === "/health") { res.writeHead(200,{"Content-Type":"application/json"}); res.end(JSON.stringify({status:"ok",service:"mcpilot",version:"3.1.0",tools:toolDefs.length})); return; }
    if (!checkAuth(req)) { res.writeHead(401,{"Content-Type":"application/json"}); res.end(JSON.stringify({ok:false,error:"Unauthorized"})); return; }
    if (req.url === "/api/tools" && req.method === "GET") { res.writeHead(200,{"Content-Type":"application/json"}); res.end(JSON.stringify({tools:toolDefs.map(t=>({name:t.name,description:t.desc,readOnly:t.ro}))})); return; }
    if (req.url === "/api/call" && req.method === "POST") {
      let body=""; req.on("data",c=>body+=c); req.on("end",async()=>{
        try { const {tool,args}=JSON.parse(body); const h=tools[tool]; if(!h){res.writeHead(404);res.end(JSON.stringify({ok:false,error:"Unknown tool"}));return;} const result=await withRetry(()=>h(args||{})); const text=(result.content[0] ? result.content[0].text : "")||""; res.writeHead(200,{"Content-Type":"application/json"}); res.end(JSON.stringify({ok:!result.isError,content:text,isError:result.isError,error:result.isError?text:undefined})); }
        catch(e) { res.writeHead(500); res.end(JSON.stringify({ok:false,error:e.message})); }
      }); return;
    }
    if (req.url === "/mcp" && req.method === "POST") {
      let body=""; req.on("data",c=>body+=c); req.on("end",async()=>{
        try { const rpc=JSON.parse(body); const response=await handleRpc(rpc.method,rpc.params||{},rpc.id); if(response){res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify(response));}else{res.writeHead(202);res.end();} }
        catch(e) { res.writeHead(400); res.end(JSON.stringify({jsonrpc:"2.0",error:{code:-32700,message:"Parse error"}})); }
      }); return;
    }
    res.writeHead(404,{"Content-Type":"application/json"}); res.end(JSON.stringify({error:"Not found",endpoints:["/health","/api/tools","/api/call","/mcp"]}));
  });
  server.listen(port, () => {
    console.error(`MCPilot v3.1 running on http://localhost:${port}`);
    console.error(`  ${toolDefs.length} tools available`);
    console.error(`  Auth: Bearer token required`);
    console.error(`  New: app_control, window_management, keyboard, mouse, ui_tree, ui_find, ui_click, ui_read`);
    console.error(`  New: registry, services, scheduled_tasks, env, battery, audio, display, wifi, bluetooth`);
    console.error(`  New: process_detailed, taskbar_control, desktop_icons, shell_execute, event_log, powershell_run`);
  });
}

const args = process.argv.slice(2);
if (args.includes("--http")) {
  const portIdx = args.indexOf("--port");
  const port = portIdx >= 0 ? parseInt(args[portIdx + 1]) : 7878;
  startHttpServer(port);
} else {
  const readline = require("readline");
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on("line", async line => {
    try { const rpc = JSON.parse(line); const response = await handleRpc(rpc.method, rpc.params || {}, rpc.id); if (response) process.stdout.write(JSON.stringify(response) + "\n"); } catch {}
  });
  console.error("MCPilot v3.1 stdio server running");
}
