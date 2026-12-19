(() => {
  "use strict";

  const form = document.getElementById("oauthForm");
  const tokenInput = document.getElementById("oauthToken");
  const revealButton = document.getElementById("revealOauthToken");
  const consentBox = document.getElementById("oauthConsent");
  const submitButton = document.getElementById("oauthSubmit");
  const submitLabel = document.getElementById("oauthSubmitLabel");
  const errorBox = document.getElementById("oauthError");
  const redirectBox = document.getElementById("oauthRedirectBox");
  const redirectText = document.getElementById("oauthRedirectText");
  const redirectLink = document.getElementById("oauthRedirectLink");

  if (revealButton && tokenInput) {
    revealButton.addEventListener("click", () => {
      const shown = tokenInput.classList.toggle("revealed");
      revealButton.textContent = shown ? "Hide" : "Show";
      revealButton.setAttribute("aria-label", shown ? "Hide key" : "Show key");
      tokenInput.focus();
    });
  }

  function showError(message, focusToken) {
    if (!errorBox) return;
    errorBox.textContent = message || "Authorization could not be completed.";
    errorBox.hidden = false;
    if (focusToken && tokenInput) {
      tokenInput.focus();
      tokenInput.select();
    }
  }

  function clearError() {
    if (errorBox) {
      errorBox.textContent = "";
      errorBox.hidden = true;
    }
  }

  function setBusy(busy, label) {
    if (submitButton) submitButton.disabled = busy;
    if (submitLabel) submitLabel.textContent = label || (busy ? "Authorizing…" : "Authorize connection");
  }

  if (!form || typeof window.fetch !== "function") return;

  form.addEventListener("submit", async event => {
    event.preventDefault();
    clearError();

    const key = tokenInput ? tokenInput.value.trim() : "";
    if (!key) {
      showError("Enter your MCPilot key first.", true);
      return;
    }
    if (consentBox && !consentBox.checked) {
      showError("Confirm the approval checkbox before authorizing.", false);
      consentBox.focus();
      return;
    }

    setBusy(true, "Authorizing…");
    try {
      const params = new URLSearchParams();
      params.set("request_id", (form.querySelector('input[name="request_id"]') || {}).value || "");
      params.set("oauth_access_key", key);
      if (consentBox && consentBox.checked) params.set("consent", "yes");

      const response = await fetch(form.getAttribute("action") || "/authorize/decision", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Accept": "application/json",
          "X-MCPilot-OAuth": "json"
        },
        body: params
      });

      const contentType = String(response.headers.get("content-type") || "");
      const data = contentType.includes("application/json") ? await response.json() : null;

      if (!response.ok || !data || !data.ok || typeof data.redirect_to !== "string") {
        const msg = (data && (data.error_description || data.error)) ||
          (response.status === 410
            ? "This authorization request expired or was already used. Return to your client and start Connect again."
            : "Authorization failed (" + response.status + "). Check your MCPilot key and retry.");
        showError(msg, response.status === 401);
        setBusy(false, "Authorize connection");
        return;
      }

      const targetUrl = new URL(data.redirect_to, window.location.href);
      if (!["https:", "http:"].includes(targetUrl.protocol)) {
        showError("Received an unsupported callback URL protocol.", false);
        setBusy(false, "Authorize connection");
        return;
      }

      if (redirectBox && redirectLink && redirectText) {
        const clientLabel = form.dataset.clientName || "your AI app";
        redirectText.textContent = "Authorized — returning to " + clientLabel + "…";
        redirectLink.href = targetUrl.toString();
        redirectBox.hidden = false;
      }
      setBusy(true, "Redirecting…");
      window.location.replace(targetUrl.toString());
    } catch {
      showError("Network error while contacting MCPilot. Make sure MCPilot is running and try again.", false);
      setBusy(false, "Authorize connection");
    }
  });
})();
