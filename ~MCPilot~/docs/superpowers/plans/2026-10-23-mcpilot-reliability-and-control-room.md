# MCPilot Reliability and Control Room Plan

> **For agentic workers:** Use the native execution workflow; implementation stays in the existing MCPilot project and uses Node's built-in modules.

**Goal:** Make MCPilot's tools and tunnel workflows dependable under fast AI use, add a concise PC2 control/transfer area, and deliver a clean portable package without changing the current machine key.

**Architecture:** Keep the existing Node MCP service, stdio/HTTP transports, watchdog, and static dashboard. Add a server-side peer adapter with a protected local profile; the browser never receives the peer secret. Keep all working tools and MCP names unless the audit proves a tool is a duplicate, false placeholder, or unusable, then replace it with a real capability and retain compatibility where practical.

**Tech Stack:** Node.js built-ins, Windows PowerShell/Task Scheduler, static HTML/CSS/JavaScript, PowerShell ZIP packaging.

**Spec:** Approved in chat on 2026-10-23: four main areas (Home, Tools, PC2, Activity); subtle motion with reduced-motion support; peer calls proxied through MCPilot; archive rebuilt last.

## Global Constraints

- Keep the existing MCPilot key exactly as configured; never print it or copy it into the PC2 package.
- Keep MCPilot's zero external npm dependency requirement and existing MCP/stdio compatibility.
- Preserve all verified tools; prune only proven duplicate or non-functional entries and document any compatibility aliases.
- Do not add global request throttling; retain only abuse controls for failed authentication and bound genuinely expensive operations.
- Windows logon startup starts the watchdog/server without opening a browser.
- Do not include machine config, tokens, logs, Cloudflare credentials, or this plan in the shareable ZIP.
- Rebuild the ZIP only after code, documentation, and verification are final.

## Review Focus

- Wrong, offline, or slow PC2: report accurately and leave local tools usable.
- Remote mutating tool call: preserve existing impact confirmation and never retry it automatically.
- Large or interrupted transfer: stream with bounded memory, verify integrity, and preserve the previous destination on failure.
- High-frequency AI calls: no global throttle; reuse connections and keep response/log overhead bounded.
- Startup and wake: supervise MCPilot/tunnel without launching the UI; retain self-healing after sleep/resume.

## Plan

### Task 1: Inventory and audit all MCP tools

**Files:** `mcpilot.cjs`, `mcpilot-oauth.cjs`, `watchdog.cjs`, `README.md`, `SETUP.md`.

- [ ] Enumerate every tool definition and implementation; classify behavior, risk, blocking I/O, timeouts, external dependencies, and duplicate/stub status.
- [ ] Preserve registered behavior unless code or safe invocation proves it broken; replace inaccurate placeholders with real zero-dependency implementations or remove them with a compatibility path.
- [ ] Fix demonstrated injection, unbounded-memory, event-loop-blocking, timeout-cleanup, and inaccurate-error defects in bounded groups.
- [ ] Add focused `node:test` regression coverage for pure helpers and the high-risk API/peer/transfer contracts.

### Task 2: Add low-overhead PC2 calls and file exchange

**Files:** `mcpilot.cjs`, `dashboard/app.js`, `dashboard/index.html`, `dashboard/app.css`, `.gitignore`.

- [ ] Add authenticated server-side peer profile/status/tool-list/tool-call operations; persist peer URL and secret in a local-only file with restricted Windows ACL and redact it from logs/responses.
- [ ] Keep the remote secret out of dashboard storage, URLs, tool results, and the portable package.
- [ ] Reuse outbound HTTP(S) keep-alive connections; bound peer response sizes and timeouts; do not retry remote or mutating calls automatically.
- [ ] Provide one PC2 screen for connection setup/status, remote tool selection/call, and send/receive transfer direction.

### Task 3: Simplify and enliven the dashboard

**Files:** `dashboard/index.html`, `dashboard/app.js`, `dashboard/app.css`.

- [ ] Reduce primary navigation to Home, Tools, PC2, and Activity; place infrequent settings/security actions behind one compact menu.
- [ ] Keep the tool runner schema-driven and add a clear local/PC2 target selector without duplicating the registered tool catalog UI.
- [ ] Add restrained status, page, and transfer motion; obey `prefers-reduced-motion` and avoid background polling when the relevant view is closed.

### Task 4: Keep launch behavior headless and package cleanly

**Files:** root and shareable launch scripts, `Build-ShareablePackage.ps1`, `MCPilot-Shareable/`, `README.md`, `SETUP.md`.

- [ ] Verify the logon task launches only the watchdog/server; manual dashboard opening stays explicit.
- [ ] Make the build script sync canonical source/assets into staging, remove stale duplicate dashboard copies, and exclude secrets, local state, logs, and planning docs.
- [ ] Rebuild `MCPilot-Shareable.zip` after all changes and audit archive paths, hashes, size, and excluded-file list.

### Task 5: Verify and prepare the PC for sleep

- [ ] Run syntax checks, MCP tool/schema self-checks, the focused regression suite, safe local read-only tool calls, and dashboard/API smoke checks.
- [ ] Verify the local key file hash is unchanged, no credentials entered the archive/logs, watchdog and tunnel recovery configuration remain valid, and startup does not open a browser.
- [ ] Save all files and only then request Windows suspend as the final operation.
