(() => {
  "use strict";

  const parts = window.location.pathname.split("/").filter(Boolean);
  const code = parts[0] === "p" && parts[1] ? parts[1] : "";
  const activeCard = document.getElementById("pc2ActiveCard");
  const errorCard = document.getElementById("pc2ErrorCard");
  const errorText = document.getElementById("pc2ErrorText");
  const hostBadge = document.getElementById("pc2HostBadge");
  const expiryBadge = document.getElementById("pc2ExpiryBadge");
  const cmdEl = document.getElementById("pc2InstallCmd");
  const copyBtn = document.getElementById("pc2CopyCmdBtn");
  const zipBtn = document.getElementById("pc2ZipBtn");
  const summaryEl = document.getElementById("pc2BundleSummary");
  const claimTag = document.getElementById("pc2ClaimTag");

  function showUnavailable(msg) {
    if (activeCard) activeCard.hidden = true;
    if (errorCard) errorCard.hidden = false;
    if (errorText && msg) errorText.textContent = msg;
  }

  async function init() {
    if (!code) {
      showUnavailable("Invalid private onboarding URL.");
      return;
    }
    try {
      const res = await fetch(`/p/${encodeURIComponent(code)}/info.json`, { cache: "no-store" });
      if (!res.ok) {
        let msg = "This private link has expired, was revoked, or was already used.";
        try { msg = (await res.json()).error || msg; } catch {}
        showUnavailable(msg);
        return;
      }
      const data = await res.json();
      hostBadge.textContent = data.tunnelHost ? `Domain: ${data.tunnelHost}` : "Local Mode Bundle";
      if (data.expiresAt) {
        const minsLeft = Math.max(1, Math.round((Date.parse(data.expiresAt) - Date.now()) / 60000));
        expiryBadge.textContent = `Expires in ~${minsLeft} min · Single-use`;
      }
      const included = [];
      if (data.included?.tunnelHost) included.push(data.included.tunnelHost + " (QUIC)");
      if (data.included?.appConfig) included.push("CORS & limits");
      if (data.included?.adminHash) included.push("Admin gate");
      if (data.included?.hardenPower) included.push("AC wake");
      if (included.length) {
        summaryEl.textContent = `Pre-loaded bundle: ${included.join(" · ")}. A fresh per-machine .mcpilot-token is minted on PC2 when SETUP.cmd runs. Extract outside OneDrive.`;
      }
      cmdEl.textContent = data.command || `irm ${window.location.origin}/p/${code}/install.ps1 | iex`;
      zipBtn.href = data.zipUrl || `/p/${encodeURIComponent(code)}/MCPilot-PC2.zip`;
      zipBtn.addEventListener("click", () => {
        window.setTimeout(() => {
          claimTag.textContent = "Download started (consumed)";
        }, 400);
      });
    } catch {
      showUnavailable("Could not verify private provisioning invite.");
    }
  }

  copyBtn.addEventListener("click", async () => {
    const txt = cmdEl.textContent || "";
    if (!txt) return;
    try {
      await navigator.clipboard.writeText(txt);
      copyBtn.textContent = "Copied";
      setTimeout(() => { copyBtn.textContent = "Copy command"; }, 1600);
    } catch {
      copyBtn.textContent = "Select & Ctrl+C";
      setTimeout(() => { copyBtn.textContent = "Copy command"; }, 1600);
    }
  });

  init();
})();
