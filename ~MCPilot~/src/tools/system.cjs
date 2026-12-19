"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn, execFile } = require("child_process");

function createSystemTools({ baseDir, logDir, logFile, rt, sec, health, getActiveHttpPort, ok, err, sleep, escapePsString, execAsync, execFileAsync }) {
  const processes = new Map();
  const MAX_MANAGED_OUTPUT_BYTES = 256 * 1024;
  function resolveToolPath(p) {
    const s = String(p || "").trim();
    if (!s) return "";
    return rt.resolveHostPath ? rt.resolveHostPath(s) : path.resolve(rt.expandHostPath ? rt.expandHostPath(s) : s);
  }

  function appendManagedOutput(managed, value) {
    const chunk = String(value || "");
    if (!chunk) return;
    const buffer = Buffer.from(managed.output + chunk, "utf8");
    if (buffer.length > MAX_MANAGED_OUTPUT_BYTES) {
      const excess = buffer.length - MAX_MANAGED_OUTPUT_BYTES;
      managed.output = buffer.subarray(excess).toString("utf8");
      managed.outputBytes = Buffer.byteLength(managed.output, "utf8");
      managed.outputTruncated = true;
    } else {
      managed.output += chunk;
      managed.outputBytes = buffer.length;
    }
  }

  function formatManagedOutput(managed, content = managed.output) {
    return (managed.outputTruncated ? "[Earlier output omitted; showing the latest 256 KiB.]\n" : "") + content;
  }

  function startManagedProcess(command, cwd, forceElevated = false) {
    const shell = process.platform === "win32" ? "powershell.exe" : "/bin/bash";
    const isElevated = forceElevated || sec.isAdminEnabled();
    let finalCmd = command;
    if (isElevated && process.platform === "win32" && !sec.isProcAdminCached()) {
      finalCmd = `Start-Process powershell -Verb RunAs -WindowStyle Hidden -ArgumentList '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -Command "${command.replace(/"/g, '`"')}"'`;
    }
    const resolvedCwd = cwd ? resolveToolPath(cwd) : undefined;
    const child = spawn(finalCmd, { shell, cwd: resolvedCwd, windowsHide: true });
    const pid = child.pid || Date.now();
    const m = { pid, process: child, command, output: "", outputBytes: 0, outputTruncated: false, startedAt: Date.now(), elevated: isElevated };
    child.stdout?.on("data", d => { appendManagedOutput(m, d.toString()); });
    child.stderr?.on("data", d => { appendManagedOutput(m, "[stderr] " + d.toString()); });
    child.on("exit", () => { processes.delete(pid); });
    processes.set(pid, m);
    return m;
  }

  function requireAdminUnlocked(opLabel) {
    if (sec.isAdminEnabled()) return null;
    return err(
      `ADMIN_MODE_REQUIRED: '${opLabel}' requires Admin Mode to be unlocked for this session. ` +
      `You MUST ask the user for the admin unlock password and call toggle_admin_mode({ enable: true, password: "<user-provided-password>" }) first.`
    );
  }

  function parsePositiveMs(val, fallback, maxMs = 600000) {
    const n = Number(val);
    return Number.isFinite(n) && n > 0 ? Math.min(n, maxMs) : fallback;
  }

  async function ps(command, timeoutMs = 120000, forceElevated = false, preventElevated = false) {
    const effectiveTimeout = parsePositiveMs(timeoutMs, 120000, 600000);
    const isElevated = preventElevated ? false : (forceElevated || sec.isAdminEnabled());
    const isProcAdmin = preventElevated ? false : await sec.checkIsAdminProcess();

    if (isElevated && !isProcAdmin && (await sec.canUseElevatedBroker())) {
      const bRes = await sec.runElevatedBrokerPs(command, effectiveTimeout);
      if (!bRes.ok) {
        const msg = [bRes.stderr && bRes.stderr.trim(), bRes.error].filter(Boolean).join("\n") || "Elevated broker execution failed.";
        throw Object.assign(new Error(msg), { code: bRes.code || 1 });
      }
      return (bRes.stdout || "") + (bRes.stderr ? `\n[stderr]\n${bRes.stderr}` : "");
    }

    const needsFileIsolation = (isElevated && !isProcAdmin) || /^\s*(?:#requires|using\s)/im.test(command) || /(?:^|[;\r\n|&]\s*)exit(?:\s|$)/i.test(command);
    if (process.platform === "win32" && !needsFileIsolation) {
      const r = await rt.runPsPooled(command, effectiveTimeout);
      if (r.error) {
        const details = [r.stderr && r.stderr.trim(), r.stdout && r.stdout.trim(), r.error.message].filter(Boolean).join("\n");
        throw Object.assign(new Error(details || "PowerShell command failed."), { code: r.error.code });
      }
      return r.stdout + (r.stderr ? `\n[stderr]\n${r.stderr}` : "");
    }

    const tmpFile = path.join(os.tmpdir(), `mcpilot-${Date.now()}-${Math.random().toString(36).slice(2)}.ps1`);
    const outFile = tmpFile + ".out";
    try {
      fs.writeFileSync(tmpFile, rt.PS_BOM + command, { encoding: "utf-8" });
      const r = await new Promise(resolve => {
        const options = { maxBuffer: 104857600, windowsHide: true, timeout: effectiveTimeout + 5000 };
        if (isElevated && !isProcAdmin) {
          const escTmp = tmpFile.replace(/'/g, "''");
          const escOut = outFile.replace(/'/g, "''");
          const runAsCmd = `Start-Process powershell -Verb RunAs -WindowStyle Hidden -Wait -ArgumentList '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -Command "& { & ''${escTmp}'' *>&1 | Out-File -FilePath ''${escOut}'' -Encoding utf8 }"'`;
          execFile(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-Command", runAsCmd],
            options,
            (e, stdout, stderr) => {
              let out = "";
              if (fs.existsSync(outFile)) {
                try { out = fs.readFileSync(outFile, "utf-8"); } catch {}
              }
              if (e && (e.killed || e.code === "ETIMEDOUT")) {
                resolve({ stdout: `[Execution timed out after ${effectiveTimeout / 1000}s]`, stderr: "", error: e });
                return;
              }
              if (e) {
                const reason = [stderr && stderr.trim(), e.message].filter(Boolean).join(" — ");
                resolve({
                  stdout: "",
                  stderr: "",
                  error: new Error(`Administrator elevation (UAC) failed or was denied: ${reason}. Run Configure-Elevation.ps1 once as Administrator so MCPilot_Watchdog starts elevated without UAC prompts.`)
                });
                return;
              }
              resolve({ stdout: out || stdout || "", stderr: stderr || "", error: null });
            }
          );
        } else {
          rt.runPsFile(tmpFile, options, effectiveTimeout).then(resolve);
        }
      });
      if (r.error) {
        const details = [r.stderr && r.stderr.trim(), r.stdout && r.stdout.trim(), r.error.message].filter(Boolean).join("\n");
        throw Object.assign(new Error(details || "PowerShell command failed."), { code: r.error.code, signal: r.error.signal });
      }
      return r.stdout + (r.stderr ? `\n[stderr]\n${r.stderr}` : "");
    } finally {
      try { fs.unlinkSync(tmpFile); } catch {}
      try { fs.unlinkSync(outFile); } catch {}
    }
  }

  const systemTools = {
    toggle_admin_mode: async a => {
      const ctx = rt.getContext();
      const adminKey = sec.getAdminSessionKey();
      const targetEnable = a && a.enable !== undefined ? !!a.enable : !sec.getAdminSessionStatus(adminKey).enabled;
      const callerIp = ctx.clientIp || "127.0.0.1";
      if (targetEnable) {
        const supplied = typeof a?.password === "string" ? a.password : (typeof a?.admin_password === "string" ? a.admin_password : "");
        const unlock = await sec.unlockAdminSession(adminKey, { password: supplied, callerIp });
        if (!unlock.ok) return err(unlock.error);
        const isProcAdmin = await sec.checkIsAdminProcess();
        const brokerElev = unlock.brokerElevated || (await sec.canUseElevatedBroker());
        const ttlLabel = unlock.idleTimeoutMs >= 60000
          ? `${Math.round(unlock.idleTimeoutMs / 60000)}m idle auto-lock`
          : `${Math.round(unlock.idleTimeoutMs / 1000)}s idle auto-lock`;
        const elevStatusText = brokerElev
          ? "Elevated Watchdog Broker Active (de-elevated server — headless zero-UAC admin execution active)"
          : (isProcAdmin
              ? "Administrator Process (zero UAC prompts — seamless headless elevation active)"
              : "Standard User Process (WARNING: elevated calls require interactive UAC approval unless MCPilot_Watchdog is configured with Highest Privileges via scripts\\Configure-Elevation.ps1)");
        return ok(
          `🚨 [ADMIN MODE ENABLED] 🚨\n` +
          `Session Isolation: active (${sec.getAdminSessionKind(adminKey)}; ${ttlLabel}; ${sec.adminEnabledSessions.size} total elevated session(s))\n` +
          `Server Process Elevation Status: ${elevStatusText}`
        );
      }
      sec.lockAdminSession(adminKey);
      const isProcAdmin = await sec.checkIsAdminProcess();
      return ok(`🔒 [ADMIN MODE DISABLED] 🔒\nAdministrator toggle disabled for this session (${sec.adminEnabledSessions.size} other elevated session(s)).\nServer Process Elevation Status: ${isProcAdmin ? "Administrator Process" : "Standard User Process"}`);
    },

    check_admin_status: async () => {
      const elevInfo = await sec.checkElevationInfo();
      const brokerElev = await sec.canUseElevatedBroker();
      const adminState = sec.getAdminSessionStatus();
      return ok(JSON.stringify({
        adminModeEnabled: adminState.enabled,
        adminSessionExpiresInSec: adminState.expiresInSec,
        adminIdleTimeoutMs: adminState.idleTimeoutMs,
        sessionIsolated: true,
        sessionIsolationType: sec.getAdminSessionKind(),
        adminSessionsActive: sec.adminEnabledSessions.size,
        adminPasswordRequired: sec.hasAdminPasswordConfigured(),
        nativeAccelerated: rt.hasNativeHelper(),
        isProcessAdmin: elevInfo.elevated,
        brokerElevated: brokerElev,
        deelevated: process.env.MCPILOT_DEELEVATED === "1",
        integrityLevel: elevInfo.integrityLevel,
        elevationMode: brokerElev ? (adminState.enabled ? "broker-elevated-no-uac" : "deelevated-broker-locked") : (elevInfo.elevated ? "native-elevated-no-uac" : (adminState.enabled ? "uac-runas-interactive" : "standard-user")),
        platform: process.platform,
        processId: process.pid,
        username: os.userInfo().username
      }, null, 2));
    },

    get_mcpilot_logs: async a => {
      try {
        const lineCount = Math.min(5000, Math.max(1, Number(a.lines) || 100));
        if (!fs.existsSync(logFile)) return ok("No mcpilot.log file found yet.");
        const content = sec.redactSecrets(fs.readFileSync(logFile, "utf-8"));
        const lines = content.trim().split("\n");
        const recent = lines.slice(-lineCount).join("\n");
        return ok(`=== MCPilot Log (${lines.length} total lines, showing last ${Math.min(lineCount, lines.length)}) ===\n${recent}`);
      } catch (e) {
        return err("Failed to read log file: " + e.message);
      }
    },

    tunnel_diagnostics: async () => {
      try {
        const wd = await health.getWatchdogStatus();
        let recentIncidents = [];
        try {
          const incFile = path.join(logDir, "incidents.jsonl");
          if (fs.existsSync(incFile)) {
            recentIncidents = fs.readFileSync(incFile, "utf8").trim().split(/\r?\n/).filter(Boolean).slice(-10).map(l => {
              try { return JSON.parse(l); } catch { return { raw: l }; }
            });
          }
        } catch {}
        return ok(JSON.stringify({
          build: rt.BUILD,
          serverPid: process.pid,
          activeHttpPort: getActiveHttpPort(),
          processElevated: await sec.checkIsAdminProcess(),
          brokerElevated: await sec.canUseElevatedBroker(),
          deelevated: process.env.MCPILOT_DEELEVATED === "1",
          adminModeEnabled: sec.getAdminSessionStatus().enabled,
          adminSessionExpiresInSec: sec.getAdminSessionStatus().expiresInSec,
          adminSessionsActive: sec.adminEnabledSessions.size,
          adminPasswordRequired: sec.hasAdminPasswordConfigured(),
          nativeAccelerated: rt.hasNativeHelper(),
          runtime: rt.stats(),
          publicHosts: Array.from(sec.getPublicAllowedHosts()),
          watchdog: wd,
          recentIncidents
        }, null, 2));
      } catch (e) { return err("tunnel_diagnostics failed: " + e.message); }
    },

    execute_command: async a => {
      try {
        if (typeof a.command !== "string" || !a.command.trim()) return err("Missing 'command' parameter.");
        const why = rt.commandPolicy(a.command);
        if (why) return err(why);
        if (a.elevated) {
          const gate = requireAdminUnlocked("execute_command (elevated)");
          if (gate) return gate;
        }
        const wantElevated = (a.elevated || sec.isAdminEnabled()) && process.platform === "win32";
        const hardMs = parsePositiveMs(a.timeout_ms, 0, 600000);
        const softMs = parsePositiveMs(a.soft_timeout_ms, 0, 600000);
        const cwd = a.cwd ? resolveToolPath(a.cwd) : undefined;
        if (wantElevated && !(await sec.checkIsAdminProcess())) {
          return ok(await ps((cwd ? "Set-Location -LiteralPath '" + escapePsString(cwd) + "'\n" : "") + a.command, hardMs || 120000, true));
        }
        const r = await rt.runCommand(a.command, { cwd, shell: a.shell, hardMs: hardMs || undefined, softMs: softMs || undefined });
        return r.isError ? err(r.text) : ok(r.text);
      } catch (e) { return err(e.message); }
    },

    powershell_run: async a => {
      try {
        if (typeof a.command !== "string" || !a.command.trim()) return err("Missing 'command' parameter.");
        const why = rt.commandPolicy(a.command);
        if (why) return err(why);
        if (a.elevated) {
          const gate = requireAdminUnlocked("powershell_run (elevated)");
          if (gate) return gate;
        }
        const wantElevated = (a.elevated || sec.isAdminEnabled()) && process.platform === "win32";
        const hardMs = parsePositiveMs(a.timeout_ms, 0, 600000);
        const softMs = parsePositiveMs(a.soft_timeout_ms, 0, 600000);
        const cwd = a.cwd ? resolveToolPath(a.cwd) : undefined;
        if (wantElevated && !(await sec.checkIsAdminProcess())) {
          return ok(await ps((cwd ? "Set-Location -LiteralPath '" + escapePsString(cwd) + "'\n" : "") + a.command, hardMs || 120000, true));
        }
        const r = await rt.runCommand(a.command, { cwd, shell: "powershell", hardMs: hardMs || undefined, softMs: softMs || undefined });
        return r.isError ? err(r.text) : ok(r.text);
      } catch (e) { return err(e.message); }
    },

    cmd_run: async a => {
      try {
        if (typeof a.command !== "string" || !a.command.trim()) return err("Missing 'command' parameter.");
        const why = rt.commandPolicy(a.command);
        if (why) return err(why);
        const hardMs = parsePositiveMs(a.timeout_ms, 0, 600000);
        const softMs = parsePositiveMs(a.soft_timeout_ms, 0, 600000);
        const cwd = a.cwd ? resolveToolPath(a.cwd) : undefined;
        const r = await rt.runCommand(a.command, { cwd, shell: "cmd", hardMs: hardMs || undefined, softMs: softMs || undefined });
        return r.isError ? err(r.text) : ok(r.text);
      } catch (e) { return err(e.message); }
    },

    run_code: async a => {
      try {
        const hasCode = typeof a.code === "string" && a.code.trim().length > 0;
        const rawFile = typeof a.file_path === "string" ? a.file_path.trim() : (typeof a.path === "string" ? a.path.trim() : "");
        const hasFile = rawFile.length > 0;
        if (!hasCode && !hasFile) return err("Provide non-empty 'code' (codeblock) or 'file_path' (existing script file).");
        if (hasCode && hasFile) return err("Pass either 'code' OR 'file_path', not both at the same time.");

        if (hasCode) {
          const why = rt.commandPolicy(a.code);
          if (why) return err(why);
        }
        if (hasFile) {
          const expandedRaw = rt.expandHostPath ? rt.expandHostPath(rawFile) : rawFile;
          const secErr = rt.secretReadPolicy("execute", rawFile) || rt.secretReadPolicy("execute", expandedRaw);
          if (secErr) return err(secErr);
          const argsText = Array.isArray(a.args) ? a.args.join(" ") : String(a.args || "");
          const fileWhy = rt.commandPolicy(rawFile + " " + expandedRaw + " " + argsText);
          if (fileWhy) return err(fileWhy);
        }

        if (a.elevated) {
          const gate = requireAdminUnlocked("run_code (elevated)");
          if (gate) return gate;
        }

        const timeoutMs = parsePositiveMs(a.timeout_ms, 60000, 600000);
        const isProcAdmin = await sec.checkIsAdminProcess();
        const wantElevated = Boolean(a.elevated || sec.isAdminEnabled());
        let res;

        if (wantElevated && !isProcAdmin && process.platform === "win32") {
          if (await sec.canUseElevatedBroker()) {
            res = await sec.runElevatedBrokerCode({
              code: hasCode ? a.code : undefined,
              filePath: hasFile ? rawFile : undefined,
              runtime: a.runtime || "auto",
              args: a.args,
              cwd: a.cwd
            }, timeoutMs);
            if (!res || res.code === "ADMIN_LEASE_EXPIRED") {
              return err((res && res.error) || "ADMIN_MODE_REQUIRED: Admin session expired.");
            }
          } else {
            return err(
              "ADMIN_ELEVATION_UNAVAILABLE: Elevated run_code requires Watchdog running with Highest privileges (RunLevel Highest) so scripts can run headless without interactive UAC prompts. Run Setup-MCPilot-Parity.ps1 or Configure-Elevation.ps1 as Administrator once."
            );
          }
        } else {
          res = await rt.runCodeStructured({
            code: hasCode ? a.code : undefined,
            filePath: hasFile ? rawFile : undefined,
            runtime: a.runtime || "auto",
            args: a.args,
            cwd: a.cwd,
            timeoutMs,
            elevated: isProcAdmin
          });
        }

        const payload = {
          ...res,
          elevated: Boolean(isProcAdmin || wantElevated),
          stdout: sec.redactSecrets(res.stdout || ""),
          stderr: sec.redactSecrets(res.stderr || ""),
          error: res.error ? sec.redactSecrets(String(res.error)) : null
        };
        const formatted = JSON.stringify(payload, null, 2);
        return payload.ok ? ok(formatted) : err(formatted);
      } catch (e) {
        return err(e.message || "run_code execution failed.");
      }
    },

    start_process: async a => {
      try {
        if (typeof a.command !== "string" || !a.command.trim()) return err("Missing 'command' parameter.");
        const why = rt.commandPolicy(a.command);
        if (why) return err(why);
        if (a.elevated) {
          const gate = requireAdminUnlocked("start_process (elevated)");
          if (gate) return gate;
        }
        const cwd = a.cwd ? resolveToolPath(a.cwd) : undefined;
        const needElevated = (a.elevated || sec.isAdminEnabled()) && process.platform === "win32" && !(await sec.checkIsAdminProcess());
        if (!needElevated) {
          const s = rt.startSession(a.command, { cwd, shell: a.shell, hardMs: a.max_runtime_ms || 3600000, interactive: true });
          await rt.waitSession(s, Math.min(Math.max(Number(a.timeout_ms) || 5000, 0), 30000), { quietMs: 400 });
          return ok(rt.statusLine(s) + "\n" + rt.takeUnread(s));
        }
        if (await sec.canUseElevatedBroker()) {
          const r = await ps(`$p = Start-Process powershell.exe -ArgumentList '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-Command','${escapePsString(a.command)}' ${cwd ? `-WorkingDirectory '${escapePsString(cwd)}'` : ""} -WindowStyle Hidden -PassThru; "PID $($p.Id) (Elevated via Broker: true)"`, 15000, true);
          return ok(r.trim());
        }
        const m = startManagedProcess(a.command, cwd, a.elevated);
        await sleep(Math.min(a.timeout_ms || 5000, 5000));
        return ok(`PID ${m.pid} (Elevated: ${m.elevated})\nOutput:\n${formatManagedOutput(m)}`);
      } catch (e) { return err(e.message); }
    },

    read_process_output: async a => {
      const s = rt.getSession(a.pid);
      if (s) return ok(await rt.readText(s, a));
      const m = processes.get(a.pid);
      if (!m) return err(rt.noSuchPid(a.pid));
      await sleep(Math.min(Math.max(Number(a.timeout_ms) || 5000, 0), 30000));
      return ok(`[PID ${a.pid}]\n${formatManagedOutput(m)}`);
    },

    interact_with_process: async a => {
      const s = rt.getSession(a.pid);
      if (s) return ok(await rt.interact(s, a));
      const m = processes.get(a.pid);
      if (!m) return err(rt.noSuchPid(a.pid));
      const before = m.output;
      m.process.stdin?.write(a.input + "\n");
      await sleep(Math.min(Math.max(Number(a.timeout_ms) || 5000, 0), 30000));
      const delta = m.output.startsWith(before) ? m.output.slice(before.length) : m.output;
      return ok(formatManagedOutput(m, delta));
    },

    force_terminate: async a => {
      const s = rt.getSession(a.pid);
      if (s) {
        rt.killSession(a.pid);
        await rt.waitSession(s, 3000);
        return ok("Terminated process tree " + a.pid + ": " + rt.statusLine(s));
      }
      const m = processes.get(a.pid);
      if (!m) return err(rt.noSuchPid(a.pid));
      rt.killProcessTree(m.process.pid);
      processes.delete(a.pid);
      return ok(`Terminated ${a.pid}`);
    },

    list_sessions: async () => {
      const s = [
        ...rt.listSessions(),
        ...[...processes.values()].map(p => `PID ${p.pid}: "${p.command.substring(0, 50)}" (legacy, ${Math.round((Date.now() - p.startedAt) / 1000)}s, Elevated: ${p.elevated})`)
      ];
      return ok(s.length ? s.join("\n") : "No sessions.");
    },

    list_processes: async a => {
      if (a.detailed) {
        const processName = a.name ? `-Name '${escapePsString(a.name)}'` : "";
        const r = await ps(`Get-Process ${processName} | Select-Object Id,ProcessName,@{N='CPU_s';E={[math]::Round($_.CPU,1)}},@{N='RAM_MB';E={[math]::Round($_.WorkingSet64/1MB,1)}},MainWindowTitle | Sort-Object RAM_MB -Descending | Out-String`);
        return ok(r);
      }
      if (rt.hasNativeHelper()) {
        try { return ok(await rt.runNative("process_list", { name: a.name ? String(a.name) : "" })); } catch {}
      }
      const r = await execAsync(process.platform === "win32" ? "tasklist /fo csv /nh" : "ps aux");
      return ok(r.stdout);
    },

    kill_process: async a => {
      const pid = Number(a.pid);
      if (!Number.isSafeInteger(pid) || pid < 1) return err("pid must be a positive integer.");
      if (rt.protectedPid(pid)) return err("Refused: that is MCPilot's own process (server or watchdog).");
      const gate = requireAdminUnlocked("kill_process");
      if (gate) return gate;
      const r = process.platform === "win32"
        ? await ps(`$p = Get-Process -Id ${pid} -ErrorAction Stop; if (@('csrss','wininit','winlogon','lsass','smss','services','System','cloudflared','mcpilot-native') -contains $p.ProcessName) { throw ('Refused: protected process ' + $p.ProcessName) }; Stop-Process -Id ${pid} -Force`, 0, sec.isAdminEnabled())
        : (await execFileAsync("kill", ["-9", String(pid)])).stdout;
      return ok(r);
    },

    kill_port: async a => {
      const port = Number(a.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return err("port must be an integer from 1 to 65535.");
      if ([7878, 27878, 20241].includes(port)) return err("Refused: that port belongs to MCPilot or its tunnel.");
      const gate = requireAdminUnlocked("kill_port");
      if (gate) return gate;
      const r = await ps(`$owners=Get-NetTCPConnection -LocalPort ${port} -ErrorAction SilentlyContinue|Select-Object -ExpandProperty OwningProcess -Unique; if($owners){$owners|ForEach-Object{Stop-Process -Id $_ -Force -ErrorAction Stop};'Stopped process(es) on port ${port}'}else{'No process is listening on port ${port}.'}`, 0, sec.isAdminEnabled());
      return ok(r);
    },

    system_info: async () => {
      const activeAdmin = sec.isAdminEnabled();
      if (rt.hasNativeHelper()) {
        try {
          const nat = await rt.runNative("system_info");
          return ok(JSON.stringify({
            platform: process.platform,
            arch: nat.arch || process.arch,
            hostname: nat.hostname || os.hostname(),
            os: os.type() + " " + os.release(),
            cpus: nat.cpus || os.cpus().length,
            cpuModel: os.cpus()[0]?.model,
            totalMemory: (nat.totalMemoryGB ?? Math.round(os.totalmem() / 1073741824)) + " GB",
            freeMemory: (nat.freeMemoryGB ?? Math.round(os.freemem() / 1073741824)) + " GB",
            uptime: (nat.uptimeHours ?? Math.round(os.uptime() / 3600)) + "h",
            user: nat.user || os.userInfo().username,
            homedir: os.homedir(),
            adminModeEnabled: activeAdmin,
            processElevated: !!nat.elevated,
            engine: "rust-native"
          }, null, 2));
        } catch {}
      }
      return ok(JSON.stringify({ platform: process.platform, arch: process.arch, hostname: os.hostname(), os: os.type() + " " + os.release(), cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model, totalMemory: Math.round(os.totalmem() / 1073741824) + " GB", freeMemory: Math.round(os.freemem() / 1073741824) + " GB", uptime: Math.round(os.uptime() / 3600) + "h", user: os.userInfo().username, homedir: os.homedir(), adminModeEnabled: activeAdmin, processElevated: !!sec.isProcAdminCached() }, null, 2));
    },

    network_info: async () => {
      const n = os.networkInterfaces();
      const r = [];
      for (const [name, addrs] of Object.entries(n)) if (addrs) for (const a of addrs) r.push(`${name}: ${a.address} (${a.family})`);
      return ok(r.join("\n"));
    },

    clipboard_control: async a => {
      try {
        const action = a.action || "read";
        if (action === "read") {
          if (rt.hasNativeHelper()) {
            try { const r = await rt.runNative("clipboard_read"); return ok(r || "(empty)"); } catch {}
          }
          const r = await ps("Get-Clipboard -Raw");
          return ok(r || "(empty)");
        }
        if (action === "write") {
          if (typeof a.text !== "string") return err("text parameter is required for write action.");
          return await rt.withLock("desktop", async () => {
            if (rt.hasNativeHelper()) {
              try { return ok(await rt.runNative("clipboard_write", { text: a.text })); } catch {}
            }
            await ps(`Set-Clipboard -Value '${escapePsString(a.text)}'`);
            return ok("Clipboard updated");
          });
        }
        return err(`Unknown action: ${action}. Use: read, write`);
      } catch (e) { return err(e.message); }
    },

    open_url: async a => {
      try {
        const target = new URL(String(a.url || "").trim());
        if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) {
          return err("Only HTTP or HTTPS URLs without embedded credentials can be opened.");
        }
        if (process.platform === "win32") {
          await ps(`Start-Process -FilePath '${escapePsString(target.href)}'`, 10000);
        } else {
          const program = process.platform === "darwin" ? "open" : "xdg-open";
          await execFileAsync(program, [target.href], { timeout: 10000 });
        }
        return ok(`Opened ${target.href}`);
      } catch (e) { return err(e.message); }
    },

    open_file: async a => {
      try {
        if (!a.path) return err("path is required.");
        const target = resolveToolPath(a.path);
        if (!fs.existsSync(target)) return err(`Path not found: ${target}`);
        if (process.platform === "win32") {
          await ps(`Start-Process -FilePath '${escapePsString(target)}'`, 10000);
        } else {
          const program = process.platform === "darwin" ? "open" : "xdg-open";
          await execFileAsync(program, [target], { timeout: 10000 });
        }
        return ok(`Opened ${target}`);
      } catch (e) { return err(e.message); }
    },

    notification: async a => {
      try {
        const title = String(a.title || "MCPilot").slice(0, 200);
        const message = String(a.message || "").slice(0, 1000);
        if (!message.trim()) return err("message is required.");
        if (process.platform === "win32") {
          const tmpNotif = path.join(os.tmpdir(), `mcpilot-notif-${Date.now()}-${Math.random().toString(36).slice(2)}.ps1`);
          const psScript = [
            "try {",
            "  Add-Type -AssemblyName System.Windows.Forms,System.Drawing -ErrorAction Stop",
            "  $ni = New-Object System.Windows.Forms.NotifyIcon",
            "  $ni.Icon = [System.Drawing.SystemIcons]::Information",
            `  $ni.BalloonTipTitle = '${escapePsString(title)}'`,
            `  $ni.BalloonTipText = '${escapePsString(message)}'`,
            "  $ni.Visible = $true",
            "  $ni.ShowBalloonTip(4500)",
            "  Start-Sleep -Milliseconds 5000",
            "  $ni.Dispose()",
            "} catch {} finally {",
            "  if ($MyInvocation.MyCommand.Path) { Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue }",
            "}"
          ].join("\r\n");
          fs.writeFileSync(tmpNotif, rt.PS_BOM + psScript, { encoding: "utf8" });
          const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", tmpNotif], { detached: true, stdio: "ignore", windowsHide: true });
          child.unref();
        } else if (process.platform === "darwin") {
          const appleQuote = value => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
          await execFileAsync("osascript", ["-e", `display notification "${appleQuote(message)}" with title "${appleQuote(title)}"`], { timeout: 10000 });
        } else await execFileAsync("notify-send", [title, message], { timeout: 10000 });
        return ok("Notification displayed.");
      } catch (e) { return err(e.message); }
    },

    screenshot: async a => {
      try {
        const rawOut = String(a.output_path || "").trim();
        let output = rawOut ? resolveToolPath(rawOut) : path.join(os.tmpdir(), `screenshot-${Date.now()}.png`);
        if (rawOut && (/[\\/]$/.test(rawOut) || (fs.existsSync(output) && fs.statSync(output).isDirectory()))) {
          output = path.join(output, `screenshot-${Date.now()}.png`);
        }
        const blocked = rt.pathPolicy("overwrite", output);
        if (blocked) return err(blocked);
        fs.mkdirSync(path.dirname(output), { recursive: true });
        if (process.platform === "win32") {
          if (rt.hasNativeHelper()) {
            try { return ok(await rt.runNative("screenshot", { path: output }, 20000)); } catch {}
          }
          await ps(`Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $bmp=New-Object System.Drawing.Bitmap($b.Width,$b.Height); $g=[System.Drawing.Graphics]::FromImage($bmp); try{$g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size);$bmp.Save('${escapePsString(output)}')}finally{$g.Dispose();$bmp.Dispose()}`, 30000);
        } else if (process.platform === "darwin") await execFileAsync("screencapture", [output], { timeout: 30000 });
        else await execFileAsync("scrot", [output], { timeout: 30000 });
        return ok(`Screenshot saved to ${output}`);
      } catch (e) { return err(e.message); }
    },

    app_control: async a => {
      try {
        const action = a.action || "launch";
        if (action === "list") {
          if (rt.hasNativeHelper()) {
            try { const r = await rt.runNative("app_list"); return ok(r || "No apps with windows found"); } catch {}
          }
          const r = await ps(`Get-Process | Where-Object {$_.MainWindowTitle -ne ""} | Select-Object Id,ProcessName,MainWindowTitle | Format-Table -AutoSize | Out-String`);
          return ok(r || "No apps with windows found");
        }
        return await rt.withLock("desktop", async () => {
          if (action === "launch") {
            if (!a.path) return err("path is required.");
            if (a.elevated) {
              const gate = requireAdminUnlocked("app_control (elevated)");
              if (gate) return gate;
            }
            const target = resolveToolPath(a.path);
            const wantElev = a.elevated || sec.isAdminEnabled();
            const isProcAdm = await sec.checkIsAdminProcess();
            const useBroker = wantElev && !isProcAdm && (await sec.canUseElevatedBroker());
            const elev = (wantElev && !isProcAdm && !useBroker) ? "-Verb RunAs" : "";
            const r = await ps(`Start-Process -FilePath '${escapePsString(target)}' ${elev} -PassThru | Select-Object Id,ProcessName | Format-List`, 0, useBroker);
            return ok(`Launched: ${target}\n${r}`);
          }
          if (["focus", "close"].includes(action)) {
            if (!a.title) return err("title is required.");
            if (rt.hasNativeHelper()) {
              try { return ok(await rt.runNative("app_action", { action, title: String(a.title) })); } catch {}
            }
            const title = escapePsString(a.title);
            const close = action === "close";
            const r = await ps(`if (-not ('MCPilotWin32' -as [type])) { Add-Type 'using System;using System.Runtime.InteropServices;public class MCPilotWin32{[DllImport("user32.dll")]public static extern bool SetForegroundWindow(IntPtr h);[DllImport("user32.dll")]public static extern bool ShowWindowAsync(IntPtr h,int c);[DllImport("user32.dll")]public static extern bool PostMessage(IntPtr h,uint m,IntPtr w,IntPtr l);}' }; $title='*${title}*'; $w=Get-Process|Where-Object{$_.MainWindowHandle -ne [IntPtr]::Zero -and $_.MainWindowTitle -like $title}|Select-Object -First 1; if($w){${close ? "Stop-Process -Id $w.Id -Force; 'Closed'" : "[MCPilotWin32]::ShowWindowAsync($w.MainWindowHandle,9)|Out-Null; [MCPilotWin32]::SetForegroundWindow($w.MainWindowHandle)|Out-Null; 'Focused: ' + $w.MainWindowTitle"}}else{'Window not found'}`);
            return ok(r);
          }
          return err(`Unknown action: ${action}. Use: launch, list, focus, close`);
        });
      } catch (e) { return err(e.message); }
    },

    window_management: async a => {
      try {
        const action = a.action || "list";
        if (action === "list") {
          if (rt.hasNativeHelper()) {
            try { const r = await rt.runNative("window_list"); return ok(r || "No windows found"); } catch {}
          }
          const r = await ps(`Add-Type -AssemblyName UIAutomationClient; $root=[System.Windows.Automation.AutomationElement]::RootElement; $cond=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Window); $wins=$root.FindAll([System.Windows.Automation.TreeScope]::Children,$cond); $wins | ForEach-Object { try { "$($_.Current.ProcessId)|$($_.Current.Name)|$($_.Current.ClassName)" } catch {} } | Out-String`);
          return ok(r || "No windows found");
        }
        if (["focus", "minimize", "maximize", "close"].includes(action)) {
          if (!a.title) return err("title is required.");
          return await rt.withLock("desktop", async () => {
            if (rt.hasNativeHelper()) {
              try { return ok(await rt.runNative("window_action", { action, title: String(a.title) })); } catch {}
            }
            const title = escapePsString(a.title);
            const past = action === "focus" ? "focused" : action === "close" ? "closed" : (action + "d");
            const r = await ps(`if (-not ('MCPilotWin32' -as [type])) { Add-Type @"\nusing System;using System.Runtime.InteropServices;public class MCPilotWin32{[DllImport("user32.dll")]public static extern bool SetForegroundWindow(IntPtr h);[DllImport("user32.dll")]public static extern bool ShowWindowAsync(IntPtr h,int c);[DllImport("user32.dll")]public static extern bool PostMessage(IntPtr h,uint m,IntPtr w,IntPtr l);}\n"@ }; $title='*${title}*'; $w=Get-Process|Where-Object{$_.MainWindowHandle -ne [IntPtr]::Zero -and $_.MainWindowTitle -like $title}|Select-Object -First 1; if($w){ $h=$w.MainWindowHandle; ${action === "focus" ? '[MCPilotWin32]::ShowWindowAsync($h,9)|Out-Null; [MCPilotWin32]::SetForegroundWindow($h)' : action === "minimize" ? '[MCPilotWin32]::ShowWindowAsync($h,6)' : action === "maximize" ? '[MCPilotWin32]::ShowWindowAsync($h,3)' : '[MCPilotWin32]::PostMessage($h,0x0010,[IntPtr]::Zero,[IntPtr]::Zero)'} | Out-Null; '${past}: ' + $w.MainWindowTitle }else{'Window not found'}`);
            return ok(r);
          });
        }
        return err(`Unknown action: ${action}. Use: list, focus, minimize, maximize, close`);
      } catch (e) { return err(e.message); }
    },

    keyboard: async a => {
      try {
        const action = String(a.action || "type").toLowerCase();
        if (action === "type") {
          if (typeof a.text !== "string" || !a.text.length) return err("text parameter is required for type action.");
          return await rt.withLock("desktop", async () => {
            if (rt.hasNativeHelper()) {
              try { return ok(await rt.runNative("keyboard", { action: "type", text: a.text.slice(0, 10000) })); } catch {}
            }
            const text = a.text.slice(0, 10000).replace(/[+^%~(){}[\]]/g, "{$&}");
            await ps(`Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('${escapePsString(text)}')`, 15000);
            return ok("Keyboard text sent.");
          });
        }
        if (action === "press") {
          const keys = String(a.keys || "");
          if (!keys || keys.length > 100 || /[\r\n]/.test(keys)) return err("keys must be a short single-line SendKeys sequence.");
          return await rt.withLock("desktop", async () => {
            if (rt.hasNativeHelper()) {
              try { return ok(await rt.runNative("keyboard", { action: "press", keys })); } catch {}
            }
            await ps(`Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('${escapePsString(keys)}')`, 15000);
            return ok("Keyboard shortcut sent.");
          });
        }
        return err(`Unknown action: ${action}. Use: type, press`);
      } catch (e) { return err(e.message); }
    },

    mouse: async a => {
      try {
        const action = String(a.action || "click").toLowerCase();
        const button = String(a.button || "left").toLowerCase();
        if (a.x === undefined || a.y === undefined || a.x === "" || a.y === "") return err("x and y integer screen coordinates are required.");
        const x = Number(a.x), y = Number(a.y);
        if (!Number.isInteger(x) || !Number.isInteger(y) || Math.abs(x) > 32768 || Math.abs(y) > 32768) return err("x and y must be integer screen coordinates within ±32768.");
        if (!["click", "move"].includes(action) || !["left", "right"].includes(button)) return err("Use action click or move, and button left or right.");
        return await rt.withLock("desktop", async () => {
          if (rt.hasNativeHelper()) {
            try { return ok(await rt.runNative("mouse", { action, x, y, button })); } catch {}
          }
          const r = await ps(`if (-not ('MCPilotMouse' -as [type])) { Add-Type @"\nusing System;using System.Runtime.InteropServices;public class MCPilotMouse{\n  [DllImport("user32.dll")]public static extern bool SetCursorPos(int x,int y);\n  [DllImport("user32.dll")]public static extern void mouse_event(uint dwFlags,uint dx,uint dy,uint cButtons,UIntPtr dwExtraInfo);\n}\n"@ }; [MCPilotMouse]::SetCursorPos(${x},${y}) | Out-Null; ${action === "move" ? "" : (button === "right" ? "[MCPilotMouse]::mouse_event(0x08,0,0,0,[UIntPtr]::Zero);[MCPilotMouse]::mouse_event(0x10,0,0,0,[UIntPtr]::Zero);" : "[MCPilotMouse]::mouse_event(0x02,0,0,0,[UIntPtr]::Zero);[MCPilotMouse]::mouse_event(0x04,0,0,0,[UIntPtr]::Zero);")} '${action} at (${x},${y})'`);
          return ok(r);
        });
      } catch (e) { return err(e.message); }
    },

    ui_tree: async a => {
      try {
        const title = escapePsString(a.window_title || "");
        if (!title) return err("window_title is required.");
        const r = await ps(`$title='*${title}*'; Add-Type -AssemblyName UIAutomationClient; $root=[System.Windows.Automation.AutomationElement]::RootElement; $wins=$root.FindAll([System.Windows.Automation.TreeScope]::Children,(New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Window))); $win=$wins|Where-Object{try{$_.Current.Name -like $title}catch{$false}}|Select-Object -First 1; if(!$win){throw 'Window not found'}; $tree=$win.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)|Select-Object -First 500; $tree|ForEach-Object{try{"$($_.Current.ControlType.ProgrammaticName)|$($_.Current.Name)|$($_.Current.ClassName)"}catch{}}|Out-String`);
        return ok(r || "No elements found");
      } catch (e) { return err(e.message); }
    },

    ui_find: async a => {
      try {
        const title = escapePsString(a.window_title || ""), name = escapePsString(a.name || ""), controlType = escapePsString(a.control_type || "");
        if (!title) return err("window_title is required.");
        const r = await ps(`$title='*${title}*'; $name='*${name}*'; $controlType='*${controlType}*'; Add-Type -AssemblyName UIAutomationClient; $root=[System.Windows.Automation.AutomationElement]::RootElement; $wins=$root.FindAll([System.Windows.Automation.TreeScope]::Children,(New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Window))); $win=$wins|Where-Object{try{$_.Current.Name -like $title}catch{$false}}|Select-Object -First 1; if(!$win){throw 'Window not found'}; $tree=$win.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition); $results=@(); foreach($e in $tree){try{if((!$name -or $e.Current.Name -like $name) -and (!$controlType -or $e.Current.ControlType.ProgrammaticName -like $controlType)){$r=$e.Current.BoundingRectangle;$results+="$($e.Current.ControlType.ProgrammaticName)|$($e.Current.Name)|L:$($r.X) T:$($r.Y) W:$($r.Width) H:$($r.Height)";if($results.Count -ge 200){break}}}catch{}}; $results -join [Environment]::NewLine`);
        return ok(r || "No matching elements");
      } catch (e) { return err(e.message); }
    },

    ui_click: async a => {
      try {
        const title = escapePsString(a.window_title || ""), name = escapePsString(a.name || ""), controlType = escapePsString(a.control_type || "");
        if (!title || !name) return err("window_title and name are required.");
        return await rt.withLock("desktop", async () => {
          const r = await ps(`$title='*${title}*'; $name='*${name}*'; $controlType='*${controlType}*'; Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes; if (-not ('MCPilotClickWin32' -as [type])) { Add-Type @"\nusing System;using System.Runtime.InteropServices;public class MCPilotClickWin32{\n  [DllImport("user32.dll")]public static extern bool SetForegroundWindow(IntPtr h);\n  [DllImport("user32.dll")]public static extern bool ShowWindowAsync(IntPtr h,int c);\n  [DllImport("user32.dll")]public static extern bool SetCursorPos(int x,int y);\n  [DllImport("user32.dll")]public static extern void mouse_event(uint f,uint dx,uint dy,uint c,UIntPtr e);\n}\n"@ }; $root=[System.Windows.Automation.AutomationElement]::RootElement; $wins=$root.FindAll([System.Windows.Automation.TreeScope]::Children,(New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Window))); $win=$wins|Where-Object{try{$_.Current.Name -like $title}catch{$false}}|Select-Object -First 1; if(!$win){throw 'Window not found'}; $tree=$win.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition); $matches=@(); foreach($el in $tree){try{if($el.Current.Name -like $name -and (!$controlType -or $el.Current.ControlType.ProgrammaticName -like $controlType)){$matches+=$el}}catch{}}; if(!$matches.Count){throw 'Element not found'}; $pref = $matches | Where-Object { $_.Current.ControlType.ProgrammaticName -match 'Button|MenuItem|TabItem|CheckBox|RadioButton|Hyperlink|ListItem' } | Select-Object -First 1; $target = if($pref){$pref}else{$matches[0]}; $done=''; try{$ip=$target.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern);$ip.Invoke();$done='Clicked (InvokePattern)'}catch{}; if(!$done){try{$tp=$target.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern);$tp.Toggle();$done='Clicked (TogglePattern)'}catch{}}; if(!$done){try{$sp=$target.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern);$sp.Select();$done='Clicked (SelectionItemPattern)'}catch{}}; if(!$done){$rect=$target.Current.BoundingRectangle; if($rect -and $rect.Width -gt 0 -and $rect.Height -gt 0 -and -not [double]::IsInfinity($rect.X) -and -not [double]::IsInfinity($rect.Y)){ $hwnd=[IntPtr]$win.Current.NativeWindowHandle; if($hwnd -ne [IntPtr]::Zero){[MCPilotClickWin32]::ShowWindowAsync($hwnd,9)|Out-Null;[MCPilotClickWin32]::SetForegroundWindow($hwnd)|Out-Null;Start-Sleep -Milliseconds 120}; $cx=[int][math]::Round($rect.X + $rect.Width/2); $cy=[int][math]::Round($rect.Y + $rect.Height/2); [MCPilotClickWin32]::SetCursorPos($cx,$cy)|Out-Null; [MCPilotClickWin32]::mouse_event(0x02,0,0,0,[UIntPtr]::Zero); [MCPilotClickWin32]::mouse_event(0x04,0,0,0,[UIntPtr]::Zero); $done="Clicked at ($cx,$cy)" }else{throw 'Element does not support Invoke/Toggle/Selection patterns and has no visible bounding rectangle'}}; $done`);
          return ok(r.trim());
        });
      } catch (e) { return err(e.message); }
    },

    ui_read: async a => {
      try {
        const title = escapePsString(a.window_title || "");
        if (!title) return err("window_title is required.");
        const r = await ps(`$title='*${title}*'; Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes; $root=[System.Windows.Automation.AutomationElement]::RootElement; $wins=$root.FindAll([System.Windows.Automation.TreeScope]::Children,(New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Window))); $win=$wins|Where-Object{try{$_.Current.Name -like $title}catch{$false}}|Select-Object -First 1; if(!$win){throw 'Window not found'}; $tree=$win.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition); $results=@(); foreach($e in $tree){$ct='';$nm='';try{$ct=$e.Current.ControlType.ProgrammaticName;$nm=$e.Current.Name}catch{};$val='';try{$v=$e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern);$val=$v.Current.Value}catch{};if(!$val){try{$tp=$e.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern);if($tp -and $tp.DocumentRange){$val=$tp.DocumentRange.GetText(500)}}catch{}};if($val){$results+="$ct|$nm|Value: $val"}elseif($nm -and $ct -notmatch 'Window|TitleBar|MenuBar|ScrollBar|Thumb'){$results+="$ct|$nm"};if($results.Count -ge 300){break}}; $results -join [Environment]::NewLine`);
        return ok(r || "No readable elements");
      } catch (e) { return err(e.message); }
    },

    registry_get: async a => { try { if (!a.path) return err("path is required."); const r = await ps(`Get-ItemProperty -LiteralPath '${escapePsString(a.path)}' -ErrorAction SilentlyContinue | Select-Object * -ExcludeProperty PS* | Format-List | Out-String`); return ok(r || "Key not found or empty"); } catch (e) { return err(e.message); } },
    registry_set: async a => { try { const normTypes = { string: "String", expandstring: "ExpandString", binary: "Binary", dword: "DWord", multistring: "MultiString", qword: "QWord" }; const type = normTypes[String(a.type || "String").trim().toLowerCase()]; if (!a.path || !a.name || a.value === undefined || !type) return err("path, name, value, and a supported registry type are required."); const gate = requireAdminUnlocked("registry_set"); if (gate) return gate; const p = escapePsString(a.path), n = escapePsString(a.name), v = escapePsString(a.value); const r = await ps(`New-Item -Path '${p}' -Force | Out-Null; New-ItemProperty -LiteralPath '${p}' -Name '${n}' -Value '${v}' -PropertyType ${type} -Force | Out-Null; 'Registry value saved.'`, 0, true); return ok(r); } catch (e) { return err(e.message); } },
    registry_delete: async a => { try { if (!a.path || !a.name) return err("path and name are required."); const gate = requireAdminUnlocked("registry_delete"); if (gate) return gate; const r = await ps(`Remove-ItemProperty -LiteralPath '${escapePsString(a.path)}' -Name '${escapePsString(a.name)}' -ErrorAction Stop; 'Registry value deleted.'`, 0, true); return ok(r); } catch (e) { return err(e.message); } },
    service_list: async a => { try { const name = a.name ? `-Name '${escapePsString(a.name)}'` : ""; const r = await ps(`Get-Service ${name} -ErrorAction SilentlyContinue | Select-Object Name,DisplayName,Status,StartType | Format-Table -AutoSize | Out-String`); return ok(r.trim() || "No matching services found."); } catch (e) { return err(e.message); } },
    service_start: async a => { try { if (!a.name) return err("name is required."); const gate = requireAdminUnlocked("service_start"); if (gate) return gate; const r = await ps(`Start-Service -Name '${escapePsString(a.name)}' -PassThru | Select-Object Name,Status | Format-List`, 0, true); return ok(r); } catch (e) { return err(e.message); } },
    service_stop: async a => { try { if (!a.name) return err("name is required."); const gate = requireAdminUnlocked("service_stop"); if (gate) return gate; const r = await ps(`Stop-Service -Name '${escapePsString(a.name)}' -PassThru -Force | Select-Object Name,Status | Format-List`, 0, true); return ok(r); } catch (e) { return err(e.message); } },
    env_get: async a => { try { const scope = String(a.scope || "User"); if (!["Process", "User", "Machine"].includes(scope)) return err("scope must be Process, User, or Machine."); if (a.name) { const r = scope === "Process" ? (process.env[a.name] ?? "") : await ps(`[Environment]::GetEnvironmentVariable('${escapePsString(a.name)}','${scope}')`); return ok(`${a.name}=${r || "(not set)"}`); } const r = await ps(`[Environment]::GetEnvironmentVariables('${scope}') | Format-Table -AutoSize | Out-String`); return ok(r); } catch (e) { return err(e.message); } },
    env_set: async a => { try { const scope = String(a.scope || "User"); if (!a.name || a.value === undefined || a.value === null || !["Process", "User", "Machine"].includes(scope)) return err("name, value, and scope (Process, User, or Machine) are required."); const gate = requireAdminUnlocked("env_set"); if (gate) return gate; if (scope === "Process") { process.env[String(a.name)] = String(a.value); return ok("Environment variable saved."); } const r = await ps(`[Environment]::SetEnvironmentVariable('${escapePsString(a.name)}','${escapePsString(a.value)}','${scope}'); 'Environment variable saved.'`, 0, true); return ok(r); } catch (e) { return err(e.message); } },
    scheduled_task_list: async a => { try { const name = a.task_name ? `-TaskName '${escapePsString(a.task_name)}'` : ""; const r = await ps(`Get-ScheduledTask ${name} -ErrorAction SilentlyContinue | Select-Object TaskName,State,TaskPath | Format-Table -AutoSize | Out-String`); return ok(r.trim() || "No matching scheduled tasks found."); } catch (e) { return err(e.message); } },
    scheduled_task_create: async a => { try { const trigger = String(a.trigger || "logon").toLowerCase(); const triggerExpression = trigger === "startup" ? "New-ScheduledTaskTrigger -AtStartup" : trigger === "daily" ? "New-ScheduledTaskTrigger -Daily -At 9am" : trigger === "logon" ? "New-ScheduledTaskTrigger -AtLogOn" : ""; if (!a.name || !a.command || !triggerExpression) return err("name and command are required; trigger must be logon, startup, or daily."); const gate = requireAdminUnlocked("scheduled_task_create"); if (gate) return gate; const r = await ps(`$a=New-ScheduledTaskAction -Execute '${escapePsString(a.command)}'; $t=${triggerExpression}; Register-ScheduledTask -TaskName '${escapePsString(a.name)}' -Action $a -Trigger $t -Force | Select-Object TaskName,State`, 0, true); return ok(r); } catch (e) { return err(e.message); } },
    installed_apps: async () => { try { const r = await ps(`Get-ItemProperty HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*,HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\* -ErrorAction SilentlyContinue | Where-Object {$_.DisplayName} | Select-Object DisplayName,DisplayVersion,Publisher | Sort-Object DisplayName | Format-Table -AutoSize | Out-String`); return ok(r); } catch (e) { return err(e.message); } },
    battery_info: async () => { try { const r = await ps(`Get-CimInstance -ClassName Win32_Battery -ErrorAction SilentlyContinue | Select-Object EstimatedChargeRemaining,BatteryStatus,EstimatedRunTime | Format-List | Out-String`); return ok(r.trim() || "No battery found"); } catch (e) { return err(e.message); } },
    display_info: async () => { try { if (rt.hasNativeHelper()) { try { return ok(await rt.runNative("display_info")); } catch {} } const r = await ps(`Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Screen]::AllScreens | ForEach-Object {"$($_.DeviceName): $($_.Bounds.Width)x$($_.Bounds.Height) at ($($_.Bounds.X),$($_.Bounds.Y)) Primary=$($_.Primary)"} | Out-String`); return ok(r); } catch (e) { return err(e.message); } },
    network_connections: async () => { try { const r = await ps(`Get-NetTCPConnection -State Established -ErrorAction SilentlyContinue | Select-Object LocalAddress,LocalPort,RemoteAddress,RemotePort,OwningProcess | Format-Table -AutoSize | Out-String`); return ok(r.trim() || "No established TCP connections."); } catch (e) { return err(e.message); } },
    wifi_list: async () => { try { const r = await execAsync("netsh wlan show networks mode=Bssid").then(res => res.stdout, errRes => errRes.stdout || errRes.stderr || "No Wi-Fi adapter or networks available."); return ok(String(r).trim() || "No Wi-Fi networks found."); } catch (e) { return err(e.message); } },
    bluetooth_list: async () => { try { const r = await ps(`Get-PnpDevice -Class Bluetooth -ErrorAction SilentlyContinue | Select-Object FriendlyName,Status,InstanceId | Format-Table -AutoSize | Out-String`); return ok(r.trim() || "No Bluetooth devices found"); } catch (e) { return err(e.message); } },
    taskbar_control: async a => { try { const action = a.action || "show"; if (!["show", "hide"].includes(action)) return err("action must be show or hide."); return await rt.withLock("desktop", async () => { if (rt.hasNativeHelper()) { try { return ok(await rt.runNative("taskbar", { action })); } catch {} } const sw = action === "show" ? 5 : 0; const r = await ps(`if (-not ('MCPilotTaskbar' -as [type])) { Add-Type @"\nusing System;using System.Runtime.InteropServices;public class MCPilotTaskbar{[DllImport("user32.dll",CharSet=CharSet.Auto)]public static extern IntPtr FindWindow(string cls,string wnd);[DllImport("user32.dll")]public static extern bool ShowWindow(IntPtr h,int c);}\n"@ }; $h=[MCPilotTaskbar]::FindWindow("Shell_TrayWnd",$null); if($h -ne [IntPtr]::Zero){[MCPilotTaskbar]::ShowWindow($h,${sw})|Out-Null; "Taskbar ${action}"}else{"Taskbar window handle not found"}`); return ok(r); }); } catch (e) { return err(e.message); } },
    desktop_icons: async () => { try { const r = await ps(`Get-ChildItem ([Environment]::GetFolderPath("Desktop")) -ErrorAction SilentlyContinue | Select-Object Name,LastWriteTime | Format-Table -AutoSize | Out-String`); return ok(r.trim() || "Desktop is empty."); } catch (e) { return err(e.message); } },
    launch_process: async a => {
      try {
        if (!a.command) return err("command is required.");
        if (a.elevated) {
          const gate = requireAdminUnlocked("launch_process (elevated)");
          if (gate) return gate;
        }
        const wantElev = a.elevated || sec.isAdminEnabled();
        const isProcAdm = await sec.checkIsAdminProcess();
        const useBroker = wantElev && !isProcAdm && (await sec.canUseElevatedBroker());
        const elev = (wantElev && !isProcAdm && !useBroker) ? "-Verb RunAs" : "";
        const style = ["Hidden", "Normal", "Minimized", "Maximized"].includes(a.window_style) ? a.window_style : "Hidden";
        const r = await ps(`Start-Process '${escapePsString(a.command)}' ${a.args ? "-ArgumentList '" + escapePsString(a.args) + "'" : ""} -WindowStyle ${style} ${elev} -PassThru | Select-Object Id | Format-List`, 0, useBroker);
        return ok(r);
      } catch (e) { return err(e.message); }
    },
    shell_execute: async a => systemTools.launch_process(a),
    disk_usage: async a => { try { const target = a.path ? resolveToolPath(a.path) : ""; const drive = String(target || a.drive || "C")[0]; if (!/^[A-Za-z]$/.test(drive)) return err("path or drive must begin with a valid drive letter."); const r = await ps(`Get-PSDrive -Name '${drive}' | Select-Object @{N='Used_GB';E={[math]::Round($_.Used/1GB,1)}},@{N='Free_GB';E={[math]::Round($_.Free/1GB,1)}},@{N='Total_GB';E={[math]::Round(($_.Used+$_.Free)/1GB,1)}} | Format-List | Out-String`); return ok(r); } catch (e) { return err(e.message); } },
    startup_items: async () => { try { const r = await ps(`Get-CimInstance Win32_StartupCommand | Select-Object Name,Command,Location | Format-Table -AutoSize | Out-String`); return ok(r); } catch (e) { return err(e.message); } },
    event_log: async a => { try { const logName = String(a.log_name || "Application"), maxEvents = Number(a.max_events) || 10; if (!/^[A-Za-z0-9 _-]{1,100}$/.test(logName) || !Number.isInteger(maxEvents) || maxEvents < 1 || maxEvents > 500) return err("log_name must be a simple Windows event log name and max_events must be 1–500."); const r = await ps(`Get-WinEvent -LogName '${escapePsString(logName)}' -MaxEvents ${maxEvents} | Select-Object TimeCreated,Id,LevelDisplayName,Message | Format-List | Out-String`); return ok(r); } catch (e) { return err(e.message); } },

    active_window: async () => {
      try {
        if (rt.hasNativeHelper()) {
          try { return ok(JSON.stringify(await rt.runNative("active_window"), null, 2)); } catch {}
        }
        const r = await ps(`if (-not ('MCPilotFG' -as [type])) { Add-Type 'using System;using System.Runtime.InteropServices;using System.Text;public class MCPilotFG{[DllImport("user32.dll")]public static extern IntPtr GetForegroundWindow();[DllImport("user32.dll",CharSet=CharSet.Unicode)]public static extern int GetWindowText(IntPtr h,StringBuilder s,int n);[DllImport("user32.dll")]public static extern uint GetWindowThreadProcessId(IntPtr h,out uint p);}' }; $h=[MCPilotFG]::GetForegroundWindow(); if($h -eq [IntPtr]::Zero){'{"active":false}'}else{$sb=New-Object System.Text.StringBuilder 512;[void][MCPilotFG]::GetWindowText($h,$sb,512);[uint32]$p=0;[void][MCPilotFG]::GetWindowThreadProcessId($h,[ref]$p);$pn=(Get-Process -Id $p -ErrorAction SilentlyContinue).ProcessName;[PSCustomObject]@{active=$true;pid=$p;process=$pn;title=$sb.ToString();engine='powershell'}|ConvertTo-Json -Compress}`, 10000);
        return ok(r.trim() || '{"active":false}');
      } catch (e) { return err("active_window failed: " + e.message); }
    },

    port_owners: async a => {
      try {
        const pFilter = Number.isInteger(Number(a?.port)) && Number(a.port) > 0 ? Number(a.port) : null;
        if (rt.hasNativeHelper()) {
          try {
            const nativeOut = await rt.runNative("port_owners", pFilter ? { port: pFilter } : {}, 5000);
            if (typeof nativeOut === "string" && nativeOut.trim()) return ok(nativeOut.trim());
          } catch {}
        }
        const wherePort = pFilter ? `| Where-Object { $_.LocalPort -eq ${pFilter} }` : "";
        const r = await ps(`$procs=@{}; Get-Process -ErrorAction SilentlyContinue | ForEach-Object { $procs[[int]$_.Id] = $_.ProcessName }; Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue ${wherePort} | Sort-Object LocalPort | Select-Object @{N='Port';E={$_.LocalPort}},@{N='Address';E={$_.LocalAddress}},@{N='PID';E={$_.OwningProcess}},@{N='Process';E={$procs[[int]$_.OwningProcess]}} | Format-Table -AutoSize | Out-String`, 15000);
        return ok(r.trim() || "No listening TCP ports found.");
      } catch (e) { return err("port_owners failed: " + e.message); }
    },

    environment_snapshot: async () => {
      try {
        const bins = ["node", "rustc", "cargo", "rg", "git", "python", "gh", "cloudflared"];
        const checkCmd = process.platform === "win32" ? "where.exe" : "which";
        const found = {};
        await Promise.all(bins.map(b => new Promise(resolve => {
          execFile(checkCmd, [b], { windowsHide: true, timeout: 1500 }, (e, out) => {
            const line = String(out || "").split(/\r?\n/).map(s => s.trim()).find(Boolean);
            found[b] = (!e && line) ? line : null;
            resolve();
          });
        })));
        return ok(JSON.stringify({
          build: rt.BUILD,
          cwd: process.cwd(),
          serverDir: baseDir,
          platform: process.platform,
          arch: process.arch,
          cpus: os.cpus().length,
          freeRamMB: Math.round(os.freemem() / 1048576),
          totalRamMB: Math.round(os.totalmem() / 1048576),
          processElevated: await sec.checkIsAdminProcess(),
          adminModeEnabled: sec.isAdminEnabled(),
          adminSessionsActive: sec.adminEnabledSessions.size,
          adminPasswordRequired: sec.hasAdminPasswordConfigured(),
          nativeAccelerated: rt.hasNativeHelper(),
          runtime: rt.stats(),
          toolchains: found
        }, null, 2));
      } catch (e) { return err("environment_snapshot failed: " + e.message); }
    }
  };

  return { systemTools, ps };
}

module.exports = { createSystemTools };
