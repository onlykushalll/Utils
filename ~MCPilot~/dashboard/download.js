(() => {
  "use strict";

  const origin = window.location.origin;
  const detectedBadge = document.getElementById("detectedBadge");
  const versionBadge = document.getElementById("versionBadge");
  const toolsBadge = document.getElementById("toolsBadge");
  const zipSize = document.getElementById("zipSize");
  const shaValue = document.getElementById("shaValue");
  const installCmd = document.getElementById("installCmd");
  const cliLead = document.getElementById("cliLead");
  const osHint = document.getElementById("osHint");
  const zipSteps = document.getElementById("zipSteps");
  const tunnelModeSelect = document.getElementById("tunnelModeSelect");
  const copyCmdBtn = document.getElementById("copyCmdBtn");
  const copyShaBtn = document.getElementById("copyShaBtn");
  const tabs = Array.from(document.querySelectorAll("#osTabs .tab-btn"));

  let selectedOs = "windows";
  let currentSha = "";

  async function detectSystem() {
    const ua = navigator.userAgent || "";
    const plat = (navigator.platform || "").toLowerCase();
    let os = "windows";
    let osLabel = "Windows";
    let arch = /arm64|aarch64/i.test(ua) ? "ARM64" : "x64";

    if (/macintosh|mac os x/i.test(ua) || plat.includes("mac")) {
      os = "macos";
      osLabel = "macOS";
    } else if (/linux/i.test(ua) && !/android/i.test(ua)) {
      os = "linux";
      osLabel = "Linux";
    }

    if (navigator.userAgentData && typeof navigator.userAgentData.getHighEntropyValues === "function") {
      try {
        const hi = await navigator.userAgentData.getHighEntropyValues(["architecture", "platform"]);
        if (hi.platform) osLabel = hi.platform;
        if (hi.architecture) arch = hi.architecture.toUpperCase() === "ARM" ? "ARM64" : hi.architecture;
      } catch {}
    }

    detectedBadge.textContent = `Detected: ${osLabel} · ${arch}`;
    selectOs(os);
  }

  function buildCommand() {
    const mode = tunnelModeSelect.value;
    if (selectedOs === "windows") {
      if (mode === "Prompt") return `irm ${origin}/install.ps1 | iex`;
      if (mode === "Token") return `$env:MCPILOT_TUNNEL_MODE='Token'; irm ${origin}/install.ps1 | iex`;
      return `$env:MCPILOT_TUNNEL_MODE='${mode}'; $env:MCPILOT_NONINTERACTIVE='1'; irm ${origin}/install.ps1 | iex`;
    }
    const shMode = mode === "Prompt" ? "quick" : mode.toLowerCase();
    if (shMode === "quick") return `curl -fsSL ${origin}/install.sh | bash`;
    return `MCPILOT_TUNNEL_MODE=${shMode} curl -fsSL ${origin}/install.sh | bash`;
  }

  function renderInstructions() {
    installCmd.textContent = buildCommand();
    if (selectedOs === "windows") {
      cliLead.innerHTML = `Paste this into <strong>Windows PowerShell</strong>. It downloads <code>MCPilot-Portable.zip</code>, verifies its SHA-256 hash, bypasses Windows 10 <code>Restricted</code> policy cleanly, installs verified <strong>Node.js LTS</strong> &amp; <strong>cloudflared</strong> (no admin required), secures your machine key, and brings your tunnel online.`;
      osHint.textContent = "Adapts automatically across Windows 10 & Windows 11 (x64 · ARM64, standard or admin accounts) and avoids Smart App Control unsigned-binary blocks.";
      zipSteps.innerHTML = `Extract to any permanent local folder (outside OneDrive) and double-click <code>SETUP.cmd</code> (automatically clears browser Mark-of-the-Web before setup).`;
    } else if (selectedOs === "macos") {
      cliLead.innerHTML = `Paste this into <strong>Terminal (zsh / bash)</strong>. It detects Apple Silicon vs Intel, installs Node.js &amp; <code>cloudflared</code> via Homebrew or signed official binaries, configures LaunchAgent supervision, and prints your tunnel URL.`;
      osHint.textContent = "Works cleanly on macOS Apple Silicon (arm64) and Intel without unsigned .pkg / Gatekeeper traps.";
      zipSteps.innerHTML = `Extract the ZIP, then run <code>chmod +x setup.sh &amp;&amp; ./setup.sh</code> in Terminal.`;
    } else {
      cliLead.innerHTML = `Paste this into your Linux shell. It detects <code>apt</code>/<code>dnf</code>/<code>pacman</code>/<code>apk</code> and CPU architecture (<code>amd64</code> / <code>arm64</code>), installs Node.js &amp; <code>cloudflared</code>, sets up <code>systemd --user</code>, and brings up your tunnel.`;
      osHint.textContent = "Tested layout for Ubuntu, Debian, Fedora, Arch, Alpine, and headless SSH hosts.";
      zipSteps.innerHTML = `Extract the ZIP, then run <code>chmod +x setup.sh &amp;&amp; ./setup.sh</code> in your terminal.`;
    }
  }

  function selectOs(os) {
    selectedOs = os;
    tabs.forEach(btn => btn.classList.toggle("is-active", btn.dataset.os === os));
    renderInstructions();
  }

  tabs.forEach(btn => btn.addEventListener("click", () => selectOs(btn.dataset.os)));
  tunnelModeSelect.addEventListener("change", renderInstructions);

  async function copyText(text, btn, label) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = "Copied";
      setTimeout(() => { btn.textContent = label; }, 1600);
    } catch {
      btn.textContent = "Select & Ctrl+C";
      setTimeout(() => { btn.textContent = label; }, 1800);
    }
  }

  copyCmdBtn.addEventListener("click", () => copyText(installCmd.textContent, copyCmdBtn, "Copy command"));
  copyShaBtn.addEventListener("click", () => copyText(currentSha, copyShaBtn, "Copy"));

  async function loadMetadata() {
    try {
      const r = await fetch("/download/info.json", { cache: "no-store" });
      if (!r.ok) return;
      const info = await r.json();
      if (info.version && info.build) versionBadge.textContent = `v${info.version} · Build ${info.build}`;
      if (Number.isFinite(info.tools)) toolsBadge.textContent = `${info.tools} MCP Tools`;
      const f = Array.isArray(info.files) && info.files[0];
      if (f) {
        if (Number.isFinite(f.bytes)) zipSize.textContent = `${(f.bytes / 1024).toFixed(1)} KB`;
        if (f.sha256) {
          currentSha = f.sha256;
          shaValue.textContent = f.sha256;
        }
      } else {
        zipSize.textContent = "Not built";
        shaValue.textContent = "Run Build-ShareablePackage.ps1 to generate bundle";
      }
    } catch {}
  }

  detectSystem();
  loadMetadata();
})();
