"use strict";

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

const TOOL_ALIASES = Object.assign(Object.create(null), {
  terminal_powershell_run: "powershell_run",
  terminal_powershell: "powershell_run",
  run_powershell: "powershell_run",
  terminal_cmd: "cmd_run",
  run_cmd: "cmd_run",
  cmd: "cmd_run",
  terminal_execute_command: "execute_command",
  run_shell: "execute_command",
  run_command: "execute_command",
  bash: "execute_command",
  terminal_run_code: "run_code",
  run_codeblock: "run_code",
  run_file: "run_code",
  terminal_run_file: "run_code",
  execute_file: "run_code",
  exec_file: "run_code",
  shell_execute: "launch_process",
  terminal_shell_execute: "launch_process",
  desktop_launch_process: "launch_process",
  run_detached: "launch_process",
  capture_web_screenshot: "web_screenshot",
  web_capture_web_screenshot: "web_screenshot",
  desktop_screenshot: "screenshot",
  utils_screenshot: "screenshot",
  terminal_app_control: "app_control",
  terminal_window_management: "window_management",
  terminal_keyboard: "keyboard",
  terminal_mouse: "mouse",
  terminal_ui_tree: "ui_tree",
  terminal_ui_find: "ui_find",
  terminal_ui_click: "ui_click",
  terminal_ui_read: "ui_read",
  utils_clipboard_control: "clipboard_control",
  utils_notification: "notification",
  utils_open_url: "open_url",
  utils_open_file: "open_file",
  system_taskbar_control: "taskbar_control",
  system_desktop_icons: "desktop_icons",
  exists: "file_exists",
  batch_call: "batch_execute",
  terminal_batch_execute: "batch_execute",
  utils_batch_execute: "batch_execute",
  discover_tools: "search_tools",
  utils_search_tools: "search_tools",
  tunnel_status: "tunnel_diagnostics",
  admin_tunnel_diagnostics: "tunnel_diagnostics",
  get_active_window: "active_window",
  desktop_active_window: "active_window",
  listening_ports: "port_owners",
  netstat_ports: "port_owners",
  system_port_owners: "port_owners",
  ai_context: "environment_snapshot",
  toolchain_info: "environment_snapshot",
  utils_environment_snapshot: "environment_snapshot",
  scrape_crawl4ai: "scrape",
  scrape_firecrawl: "scrape",
  scrape_playwright: "scrape",
  scrape_stealth_browser: "scrape",
  scrape_scrapy_bulk: "scrape",
  scrape_hybrid_orchestrator: "scrape"
});

const PRIVILEGED_TOOLS = new Set([
  "execute_command", "powershell_run", "cmd_run", "run_code", "start_process", "interact_with_process",
  "kill_process", "kill_port", "force_terminate", "launch_process", "shell_execute",
  "registry_set", "registry_delete", "service_start", "service_stop", "env_set",
  "scheduled_task_create", "app_control", "http_request", "web_screenshot", "capture_web_screenshot"
]);

const CATEGORY_RULES = [
  { tag: "[🔐 ADMIN]", category: "Admin", prefix: "admin_" },
  { tag: "[🌐 WEB SCRAPING]", category: "Web", prefix: "web_" },
  { tag: "[📁 FILE SYSTEM]", category: "Files", prefix: "file_" },
  { tag: "[⚡ TERMINAL]", category: "Terminal", prefix: "terminal_" },
  { tag: "[🖥️ DESKTOP]", category: "Desktop", prefix: "desktop_" },
  { tag: "[🖥️ SYSTEM]", category: "System", prefix: "system_" },
  { tag: "[📦 UTILS]", category: "Utilities", prefix: "utils_" }
];

const toolDefs = [
  {
    name: "toggle_admin_mode",
    desc: "[🔐 ADMIN] Toggle Windows Administrator Elevation Mode (ON/OFF). When enabling (enable: true), ALWAYS ask the user for the admin password first and pass it in `password`.",
    schema: {
      enable: { type: "boolean" },
      password: { type: "string", format: "password", description: "Admin elevation password (ask user first; required when enabling and configured)" }
    },
    required: [],
    ro: false
  },
  {
    name: "tunnel_diagnostics",
    mcpName: "admin_tunnel_diagnostics",
    desc: "[🔐 ADMIN] Inspect live Cloudflare tunnel protocol, active connections, canary latency, watchdog state, recent incidents, and host elevation/native status.",
    schema: {},
    required: [],
    ro: true
  },
  {
    name: "check_admin_status",
    desc: "[🔐 ADMIN] Check current server Administrator status and elevation toggle state",
    schema: {},
    required: [],
    ro: true
  },
  {
    name: "get_mcpilot_logs",
    desc: "[🔐 ADMIN] View recent system logs of MCPilot (mcpilot.log) with request history & errors",
    schema: { lines: { type: "number", description: "Number of recent lines to retrieve (default: 100)" } },
    required: [],
    ro: true
  },

  // 🌐 2. WEB SCRAPING & DEEP RESEARCH SUITE
  {
    name: "scrape",
    desc: "[🌐 WEB SCRAPING] One honest web tool with public page fetch, same-origin crawl, up to five URL fetches, or search mode. Private network targets and unsafe redirects are blocked.",
    schema: {
      url: { type: "string", description: "Public page URL, or search phrase when action is search" },
      action: {
        type: "string",
        enum: ["fetch", "search", "crawl", "bulk"],
        description: "Mode (default: fetch): read a page, search, crawl the same site, or fetch up to five pages."
      },
      query: { type: "string", description: "Search phrase for search mode" },
      urls: { type: "array", items: { type: "string" }, description: "1 to 5 URLs for bulk mode" },
      max_pages: { type: "number", description: "Maximum same-origin pages for crawl mode (1–8, default 5)" },
      max_results: { type: "number", description: "Search result count for search mode (1–10, default 5)" },
      max_chars: { type: "number", description: "Maximum text per page (500–12000 characters)" },
      timeout_ms: { type: "number", description: "Request timeout in milliseconds" }
    },
    required: [],
    ro: true
  },
  {
    name: "deep_research_web",
    desc: "[🌐 WEB SCRAPING] Search multiple query variants, fetch up to eight source pages, and produce a cited excerpt report with HTTP status and source links. It does not independently verify claims.",
    schema: { query: { type: "string" }, max_results: { type: "number", description: "Max search result pages to analyze (default: 5)" } },
    required: ["query"],
    ro: true
  },
  {
    name: "convert_html_to_markdown",
    desc: "[🌐 WEB SCRAPING] Convert raw HTML code to clean, token-efficient Markdown",
    schema: { html: { type: "string" } },
    required: ["html"],
    ro: true
  },
  {
    name: "web_screenshot",
    mcpName: "web_screenshot",
    desc: "[🌐 WEB SCRAPING] Save a headless Chrome screenshot of a public web page. Requires admin scope because the browser can follow redirects and writes an image to the PC.",
    schema: { url: { type: "string" }, save_path: { type: "string" } },
    required: ["url"],
    ro: false
  },
  {
    name: "web_search",
    desc: "[🌐 WEB SCRAPING] Search with a keyless Bing RSS provider and DuckDuckGo Instant Answer fallback. Returns ranked titles, URLs, and snippets when providers have usable results.",
    schema: { query: { type: "string", description: "Search terms or a question (up to 500 characters)" }, max_results: { type: "number", description: "Number of results, from 1 to 10 (default 5)" }, timeout_ms: { type: "number", description: "Request timeout in milliseconds (default 15000)" } },
    required: ["query"],
    ro: true
  },
  {
    name: "web_fetch",
    desc: "[🌐 WEB SCRAPING] Fetch a public web page and return bounded plain text or cleaned Markdown for AI context. Private and reserved network targets are blocked.",
    schema: { url: { type: "string", description: "Public HTTP or HTTPS URL to read" }, max_chars: { type: "number", description: "Maximum returned characters (default 12000, max 50000)" }, timeout_ms: { type: "number", description: "Request timeout in milliseconds" } },
    required: ["url"],
    ro: true
  },
  // 📁 3. FILE SYSTEM & STORAGE MANAGEMENT
  { name: "read_files", desc: "[📁 FILE SYSTEM] Read text files (single path or paths array). Default cap max_bytes=60000 (pass max_bytes or unlimited:true for more); truncated files end with an offset hint.", schema: { path: { type: "string" }, paths: { type: "array", items: { type: "string" } }, max_bytes: { type: "number" }, offset: { type: "number" }, unlimited: { type: "boolean" } }, required: [], ro: true },
  { name: "read_file_lines", desc: "[📁 FILE SYSTEM] Read specific line ranges of a file (supports positive start_line/end_line, negative start_line e.g. -50 for last 50 lines, or head/tail).", schema: { path: { type: "string" }, start_line: { type: "number" }, end_line: { type: "number" }, head: { type: "number" }, tail: { type: "number" } }, required: ["path"], ro: true },
  { name: "write_file", desc: "[📁 FILE SYSTEM] Write/append content to a file", schema: { path: { type: "string" }, content: { type: "string" }, mode: { type: "string" } }, required: ["path", "content"], ro: false },
  { name: "replace_file_content", desc: "[📁 FILE SYSTEM] Surgical find-and-replace single contiguous block in a file", schema: { path: { type: "string" }, target: { type: "string" }, replacement: { type: "string" } }, required: ["path", "target", "replacement"], ro: false },
  { name: "edit_block", desc: "[📁 FILE SYSTEM] Replace text in a file. Matching ignores CRLF vs LF, so a multi-line old_string works on Windows files. old_string must match exactly once unless expected_replacements says how many.", schema: { file_path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" }, expected_replacements: { type: "number" } }, required: ["file_path", "old_string", "new_string"], ro: false },
  { name: "tree_view", desc: "[📁 FILE SYSTEM] Visual directory tree generator with depth control", schema: { path: { type: "string" }, max_depth: { type: "number" } }, required: [], ro: true },
  { name: "create_directory", desc: "[📁 FILE SYSTEM] Create directory recursively", schema: { path: { type: "string" } }, required: ["path"], ro: false },
  { name: "list_directory", desc: "[📁 FILE SYSTEM] List directory contents", schema: { path: { type: "string" }, depth: { type: "number" } }, required: ["path"], ro: true },
  { name: "move_file", desc: "[📁 FILE SYSTEM] Move or rename file", schema: { source: { type: "string" }, destination: { type: "string" } }, required: ["source", "destination"], ro: false },
  { name: "copy_file", desc: "[📁 FILE SYSTEM] Copy file", schema: { source: { type: "string" }, destination: { type: "string" } }, required: ["source", "destination"], ro: false },
  { name: "delete_file", desc: "[📁 FILE SYSTEM] Delete file or directory", schema: { path: { type: "string" }, recursive: { type: "boolean" } }, required: ["path"], ro: false },
  { name: "get_file_info", desc: "[📁 FILE SYSTEM] Get file/directory metadata", schema: { path: { type: "string" } }, required: ["path"], ro: true },
  { name: "search_files", desc: "[📁 FILE SYSTEM] Search by file name or content regex", schema: { path: { type: "string" }, pattern: { type: "string" }, searchType: { type: "string" }, ignoreCase: { type: "boolean" }, maxResults: { type: "number" } }, required: ["path", "pattern"], ro: true },
  { name: "count_lines", desc: "[📁 FILE SYSTEM] Count lines of code by extension", schema: { path: { type: "string" } }, required: ["path"], ro: true },
  { name: "find_functions", desc: "[📁 FILE SYSTEM] Find function definitions in source code", schema: { path: { type: "string" } }, required: ["path"], ro: true },
  { name: "extract_imports", desc: "[📁 FILE SYSTEM] Extract import statements from file", schema: { path: { type: "string" } }, required: ["path"], ro: true },
  { name: "get_dependencies", desc: "[📁 FILE SYSTEM] Get package dependencies", schema: { path: { type: "string" } }, required: ["path"], ro: true },
  { name: "get_file_hash", desc: "[📁 FILE SYSTEM] Calculate SHA-256 or MD5 checksum of any file via streaming with zero memory overhead", schema: { path: { type: "string" }, algorithm: { type: "string", description: "Hash algorithm: 'sha256' (default) or 'md5'" } }, required: ["path"], ro: true },
  { name: "read_file_binary_chunk", desc: "[📁 FILE SYSTEM] Read binary file safely in small Base64 chunks (1MB-4MB) with SHA-256 hash and EOF detection", schema: { path: { type: "string" }, offset: { type: "number", description: "Byte offset to start reading (default: 0)" }, chunk_size: { type: "number", description: "Bytes to read (default: 1048576, max: 4194304)" } }, required: ["path"], ro: true },
  { name: "write_file_binary_chunk", desc: "[📁 FILE SYSTEM] Write/append binary Base64 chunk to file at exact byte offset with SHA-256 validation", schema: { path: { type: "string" }, base64_data: { type: "string" }, offset: { type: "number" }, mode: { type: "string", description: "'write', 'append', or 'patch'" } }, required: ["path", "base64_data"], ro: false },
  { name: "transfer_file_tunnel", desc: "[📁 FILE SYSTEM] Direct machine-to-machine streaming file transfer between networked PCs (PC1 & PC2) over Cloudflare tunnels with automatic 40MB chunking and SHA-256 integrity check", schema: { action: { type: "string", enum: ["pull", "push"], description: "'pull' to download from remote to local; 'push' to upload from local to remote" }, remote_url: { type: "string", description: "Base URL of remote MCPilot server (optional when PC2 is paired; defaults to saved PC2 profile or 'pc2')" }, remote_path: { type: "string", description: "File or folder path on the remote machine (supports @desktop, @downloads, ~/Desktop)" }, local_path: { type: "string", description: "File or folder path on this local machine (supports @desktop, @downloads, ~/Desktop)" }, remote_token: { type: "string", description: "Bearer key for the remote server (optional when targeting paired PC2; auto-read securely from peer config)" }, overwrite: { type: "boolean", description: "Allow replacing an existing destination; false by default" }, chunk_size_mb: { type: "number", description: "Chunk size in MB for uploads >50MB (default: 40)" } }, required: ["action", "remote_path", "local_path"], ro: false },
  { name: "fast_compress", desc: "[📁 FILE SYSTEM] High-speed native directory or file compression using Windows native tar.exe (.zip or .tar.gz) — 10x faster than PowerShell Compress-Archive", schema: { source: { type: "string", description: "File or directory to compress" }, destination: { type: "string", description: "Path to output archive file (.zip or .tar.gz)" }, timeout_ms: { type: "number" } }, required: ["source", "destination"], ro: false },
  { name: "fast_extract", desc: "[📁 FILE SYSTEM] High-speed native archive extraction using Windows native tar.exe (.zip or .tar.gz)", schema: { source: { type: "string", description: "Path to archive to extract" }, destination: { type: "string", description: "Destination directory" }, timeout_ms: { type: "number" } }, required: ["source", "destination"], ro: false },
  {
    name: "file_exists",
    desc: "[📁 FILE SYSTEM] Fast file or directory existence check with metadata (exists, isDirectory, isFile, sizeBytes)",
    schema: { path: { type: "string", description: "Absolute or relative path to check" } },
    required: ["path"],
    ro: true
  },

  // ⚡ 4. COMMAND, TERMINAL & PROCESS MANAGEMENT
  { name: "execute_command", mcpName: "terminal_execute_command", desc: "[⚡ TERMINAL] Smart shell command runner: defaults to Windows PowerShell 5.1 and auto-switches to cmd.exe for cmd syntax (&&, %VAR%) or shell:'cmd'. UTF-8 output + exit code. Long commands move to a background session after soft_timeout_ms (55s).", schema: { command: { type: "string", description: "Command or multi-line script" }, cwd: { type: "string", description: "Working directory" }, shell: { type: "string", enum: ["auto", "powershell", "cmd"], description: "Default auto" }, soft_timeout_ms: { type: "number", description: "Wait this long before returning a PID (default 55000)" }, timeout_ms: { type: "number", description: "Hard kill limit in ms (default 600000)" }, elevated: { type: "boolean" } }, required: ["command"], ro: false },
  { name: "powershell_run", mcpName: "terminal_powershell", desc: "[⚡ TERMINAL] Explicitly run a Windows PowerShell 5.1 script (canonical replacement for powershell_run / terminal_powershell_run; multi-line safe, UTF-8 in and out). After soft_timeout_ms returns a PID to poll via read_process_output.", schema: { command: { type: "string" }, cwd: { type: "string" }, soft_timeout_ms: { type: "number" }, timeout_ms: { type: "number" }, elevated: { type: "boolean" } }, required: ["command"], ro: false },
  { name: "cmd_run", mcpName: "terminal_cmd", desc: "[⚡ TERMINAL] Explicitly run commands or batch snippets in Windows Command Prompt (cmd.exe /d /c; aliases cmd_run / run_cmd) with UTF-8 output and exit code.", schema: { command: { type: "string" }, cwd: { type: "string" }, soft_timeout_ms: { type: "number" }, timeout_ms: { type: "number" } }, required: ["command"], ro: false },
  {
    name: "run_code",
    mcpName: "terminal_run_code",
    desc: "[⚡ TERMINAL] Run a multi-line codeblock OR an existing script file (.ps1, .py, .js, .mjs, .cjs, .bat, .cmd, .sh) directly on this machine with structured JSON output containing exact OS exitCode, unmangled stdout, stderr, runtime, executable, durationMs, and real system/interpreter errors. Aliases: run_file, terminal_run_file, execute_file.",
    schema: {
      code: { type: "string", description: "Multi-line codeblock to execute (provide code OR file_path)" },
      file_path: { type: "string", description: "Full path to an existing script file on this host (provide file_path OR code)" },
      runtime: { type: "string", enum: ["auto", "powershell", "python", "node", "cmd", "bash"], default: "auto", description: "Runtime interpreter (auto detects from extension or code syntax)" },
      args: { type: "string", description: "Optional CLI arguments passed to the script or codeblock" },
      cwd: { type: "string", description: "Working directory (defaults to the script folder for files, or server cwd)" },
      timeout_ms: { type: "number", default: 60000, description: "Hard execution timeout in ms (1000–600000, default 60000)" },
      elevated: { type: "boolean", default: false, description: "Run with Administrator privileges via Admin Mode / Watchdog Broker" }
    },
    required: [],
    ro: false
  },
  { name: "start_process", desc: "[⚡ TERMINAL] Start a command in the background; returns its PID and the first output (waits until it exits, goes quiet for 0.4s, or timeout_ms up to 30s). Poll with read_process_output, send input with interact_with_process, stop with force_terminate. Finished sessions stay readable for 15 minutes.", schema: { command: { type: "string" }, cwd: { type: "string" }, shell: { type: "string", enum: ["auto", "powershell", "cmd"] }, timeout_ms: { type: "number" }, max_runtime_ms: { type: "number" }, elevated: { type: "boolean" } }, required: ["command"], ro: false },
  { name: "read_process_output", desc: "[⚡ TERMINAL] Return the NEW output of a session since the last read plus its status (running, or finished with exit code). Waits up to timeout_ms (default 5000, max 30000) only when nothing is pending. full:true re-reads the buffered history.", schema: { pid: { type: "number" }, timeout_ms: { type: "number" }, full: { type: "boolean" } }, required: ["pid"], ro: true },
  { name: "interact_with_process", desc: "[⚡ TERMINAL] Send stdin input to process", schema: { pid: { type: "number" }, input: { type: "string" }, timeout_ms: { type: "number" } }, required: ["pid", "input"], ro: false },
  { name: "force_terminate", desc: "[⚡ TERMINAL] Kill a process tree started by start_process / execute_command / powershell_run / cmd_run (use the PID from their reply)", schema: { pid: { type: "number" } }, required: ["pid"], ro: false },
  { name: "list_sessions", desc: "[⚡ TERMINAL] List managed process sessions", schema: {}, required: [], ro: true },
  { name: "list_processes", desc: "[⚡ TERMINAL] List active system processes", schema: { detailed: { type: "boolean" }, name: { type: "string" } }, required: [], ro: true },
  { name: "kill_process", desc: "[⚡ TERMINAL] Kill process by PID", schema: { pid: { type: "number" } }, required: ["pid"], ro: false },
  { name: "kill_port", desc: "[⚡ TERMINAL] Kill process occupying port", schema: { port: { type: "number" } }, required: ["port"], ro: false },

  // 🖥️ 4B. DESKTOP & GUI AUTOMATION
  { name: "launch_process", mcpName: "desktop_launch_process", desc: "[🖥️ DESKTOP] Launch an application, installer, or executable detached via Windows Start-Process (returns PID only, no stdout/stderr; supports window_style and elevation).", schema: { command: { type: "string" }, args: { type: "string" }, window_style: { type: "string", enum: ["Hidden", "Normal", "Minimized", "Maximized"] }, elevated: { type: "boolean" } }, required: ["command"], ro: false },
  { name: "app_control", desc: "[🖥️ DESKTOP] Launch/list/focus/close desktop apps", schema: { action: { type: "string" }, path: { type: "string" }, title: { type: "string" } }, required: [], ro: false },
  { name: "window_management", desc: "[🖥️ DESKTOP] List/focus/minimize/maximize/close windows", schema: { action: { type: "string" }, title: { type: "string" } }, required: [], ro: false },
  { name: "keyboard", desc: "[🖥️ DESKTOP] Type text or send hotkeys", schema: { action: { type: "string" }, text: { type: "string" }, keys: { type: "string" } }, required: [], ro: false },
  { name: "mouse", desc: "[🖥️ DESKTOP] Control mouse cursor and click", schema: { action: { type: "string" }, x: { type: "number" }, y: { type: "number" }, button: { type: "string" } }, required: [], ro: false },
  { name: "ui_tree", desc: "[🖥️ DESKTOP] Read UI element tree of window", schema: { window_title: { type: "string" } }, required: ["window_title"], ro: true },
  { name: "ui_find", desc: "[🖥️ DESKTOP] Find UI elements by name or type", schema: { window_title: { type: "string" }, name: { type: "string" }, control_type: { type: "string" } }, required: ["window_title"], ro: true },
  { name: "ui_click", desc: "[🖥️ DESKTOP] Click UI element by name", schema: { window_title: { type: "string" }, name: { type: "string" }, control_type: { type: "string" } }, required: ["window_title", "name"], ro: false },
  { name: "ui_read", desc: "[🖥️ DESKTOP] Read text values from window UI elements", schema: { window_title: { type: "string" } }, required: ["window_title"], ro: true },
  { name: "active_window", mcpName: "desktop_active_window", desc: "[🖥️ DESKTOP] Get the currently focused foreground window (PID, process name, title, className, screen rect) via sub-millisecond native Rust Win32 API.", schema: {}, required: [], ro: true },

  // 🖥️ 5. SYSTEM DIAGNOSTICS & OS HARDWARE
  { name: "system_info", desc: "[🖥️ SYSTEM] Get system specs & memory info", schema: {}, required: [], ro: true },
  { name: "network_info", desc: "[🖥️ SYSTEM] Get network interfaces & IP addresses", schema: {}, required: [], ro: true },
  { name: "disk_usage", desc: "[🖥️ SYSTEM] Check disk space usage", schema: { path: { type: "string" }, drive: { type: "string" } }, required: [], ro: true },
  { name: "startup_items", desc: "[🖥️ SYSTEM] List Windows startup programs", schema: {}, required: [], ro: true },
  { name: "event_log", desc: "[🖥️ SYSTEM] Read Windows event logs", schema: { log_name: { type: "string" }, max_events: { type: "number" } }, required: [], ro: true },
  { name: "port_scan", desc: "[🖥️ SYSTEM] Scan target network ports", schema: { host: { type: "string" }, ports: { type: "array", items: { type: "number" } } }, required: [], ro: true },
  { name: "display_info", desc: "[🖥️ SYSTEM] Monitor & screen resolution info", schema: {}, required: [], ro: true },
  { name: "network_connections", desc: "[🖥️ SYSTEM] Active TCP connections", schema: {}, required: [], ro: true },
  { name: "wifi_list", desc: "[🖥️ SYSTEM] Available WiFi networks", schema: {}, required: [], ro: true },
  { name: "bluetooth_list", desc: "[🖥️ SYSTEM] Paired Bluetooth devices", schema: {}, required: [], ro: true },
  { name: "taskbar_control", desc: "[🖥️ DESKTOP] Show or hide Windows taskbar", schema: { action: { type: "string" } }, required: [], ro: false },
  { name: "desktop_icons", desc: "[🖥️ DESKTOP] List icons on Desktop", schema: {}, required: [], ro: true },
  { name: "battery_info", desc: "[🖥️ SYSTEM] Read battery status", schema: {}, required: [], ro: true },
  { name: "registry_get", desc: "[🖥️ SYSTEM] Read Windows registry key", schema: { path: { type: "string" } }, required: ["path"], ro: true },
  { name: "registry_set", desc: "[🖥️ SYSTEM] Set Windows registry value", schema: { path: { type: "string" }, name: { type: "string" }, value: { type: "string" }, type: { type: "string" } }, required: ["path", "name", "value"], ro: false },
  { name: "registry_delete", desc: "[🖥️ SYSTEM] Delete Windows registry value", schema: { path: { type: "string" }, name: { type: "string" } }, required: ["path", "name"], ro: false },
  { name: "service_list", desc: "[🖥️ SYSTEM] List Windows services", schema: { name: { type: "string" } }, required: [], ro: true },
  { name: "service_start", desc: "[🖥️ SYSTEM] Start Windows service", schema: { name: { type: "string" } }, required: ["name"], ro: false },
  { name: "service_stop", desc: "[🖥️ SYSTEM] Stop Windows service", schema: { name: { type: "string" } }, required: ["name"], ro: false },
  { name: "env_get", desc: "[🖥️ SYSTEM] Get environment variables", schema: { name: { type: "string" }, scope: { type: "string" } }, required: [], ro: true },
  { name: "env_set", desc: "[🖥️ SYSTEM] Set environment variable", schema: { name: { type: "string" }, value: { type: "string" }, scope: { type: "string" } }, required: ["name", "value"], ro: false },
  { name: "scheduled_task_list", desc: "[🖥️ SYSTEM] List scheduled tasks", schema: { task_name: { type: "string" } }, required: [], ro: true },
  { name: "scheduled_task_create", desc: "[🖥️ SYSTEM] Create scheduled task", schema: { name: { type: "string" }, command: { type: "string" }, trigger: { type: "string" } }, required: ["name", "command"], ro: false },
  { name: "installed_apps", desc: "[🖥️ SYSTEM] List installed programs", schema: {}, required: [], ro: true },

  // 📦 6. UTILITIES, NETWORKING & OS CONTROLS
  { name: "http_request", desc: "[📦 UTILS] Make an HTTP request to a local or remote API. Requires admin scope because it can read or change arbitrary services.", schema: { url: { type: "string" }, method: { type: "string" }, headers: { type: "object" }, body: { type: "string" }, timeout_ms: { type: "number" } }, required: ["url"], ro: false },
  { name: "download_file", desc: "[📦 UTILS] Download file from URL", schema: { url: { type: "string" }, destination: { type: "string" }, timeout_ms: { type: "number" } }, required: ["url", "destination"], ro: false },
  { name: "open_url", desc: "[🖥️ DESKTOP] Open URL in default browser", schema: { url: { type: "string" } }, required: ["url"], ro: false },
  { name: "open_file", desc: "[🖥️ DESKTOP] Open file with associated application", schema: { path: { type: "string" } }, required: ["path"], ro: false },
  { name: "clipboard_control", desc: "[🖥️ DESKTOP] Read or write system clipboard", schema: { action: { type: "string" }, text: { type: "string" } }, required: [], ro: false },
  { name: "notification", desc: "[🖥️ DESKTOP] Display desktop notification popup", schema: { title: { type: "string" }, message: { type: "string" } }, required: ["title", "message"], ro: false },
  { name: "screenshot", desc: "[🖥️ DESKTOP] Capture primary Windows screen screenshot to a PNG file", schema: { output_path: { type: "string" } }, required: [], ro: false },
  { name: "git_control", desc: "[📦 UTILS] Run git status, log, diff --stat, or branch list", schema: { action: { type: "string", enum: ["status", "log", "diff", "branch"] }, path: { type: "string" }, limit: { type: "number" } }, required: ["path"], ro: true },
  { name: "zip_create", desc: "[📦 UTILS] Compress folder into zip archive", schema: { source: { type: "string" }, destination: { type: "string" } }, required: ["source", "destination"], ro: false },
  { name: "zip_extract", desc: "[📦 UTILS] Extract zip archive", schema: { source: { type: "string" }, destination: { type: "string" } }, required: ["source", "destination"], ro: false },
  { name: "base64_control", desc: "[📦 UTILS] Base64 encode or decode text", schema: { action: { type: "string" }, text: { type: "string" } }, required: ["text"], ro: true },
  { name: "json_format", desc: "[📦 UTILS] Pretty format JSON text", schema: { text: { type: "string" } }, required: ["text"], ro: true },
  { name: "uuid_generate", desc: "[📦 UTILS] Generate random UUID v4", schema: {}, required: [], ro: true },
  { name: "regex_test", desc: "[📦 UTILS] Test regex against text", schema: { pattern: { type: "string" }, text: { type: "string" }, flags: { type: "string" } }, required: ["pattern", "text"], ro: true },
  { name: "ping", desc: "[📦 UTILS] Health ping test", schema: {}, required: [], ro: true },
  {
    name: "time_now",
    desc: "[📦 UTILS] Get current system timestamp in ISO, UTC, local, and epoch formats with timezone offset",
    schema: {},
    required: [],
    ro: true
  },
  {
    name: "generate_hash",
    desc: "[📦 UTILS] Generate cryptographic hash (sha256, sha512, md5) of any text string",
    schema: {
      text: { type: "string", description: "Input string to hash" },
      algorithm: { type: "string", description: "Hash algorithm: 'sha256' (default), 'sha512', or 'md5'" }
    },
    required: ["text"],
    ro: true
  },
  {
    name: "dns_lookup",
    desc: "[📦 UTILS] Resolve domain name records (A, AAAA, CNAME, MX, TXT) via DNS",
    schema: {
      host: { type: "string", description: "Hostname or domain to resolve" },
      rrtype: { type: "string", description: "Record type: 'A' (default), 'AAAA', 'MX', 'TXT', 'CNAME', 'NS'" }
    },
    required: ["host"],
    ro: true
  },
  {
    name: "whois_query",
    desc: "[📦 UTILS] Query domain registration and RDAP/WHOIS metadata",
    schema: {
      domain: { type: "string", description: "Domain name to query (e.g. 'google.com')" }
    },
    required: ["domain"],
    ro: true
  },
  {
    name: "ip_geolocation",
    desc: "[📦 UTILS] Retrieve IP geolocation and ASN metadata for an IP address or hostname",
    schema: {
      ip: { type: "string", description: "Target IP or hostname (leave blank for local egress IP)" }
    },
    required: [],
    ro: true
  },
  {
    name: "batch_execute",
    mcpName: "utils_batch_execute",
    desc: "[📦 UTILS] Run up to 200 tool calls sequentially (default) or concurrently (parallel:true) during one request.",
    schema: {
      calls: {
        type: "array",
        items: {
          type: "object",
          properties: {
            tool: { type: "string", description: "Name of the MCPilot tool to call" },
            args: { type: "object", description: "Arguments for the tool" }
          },
          required: ["tool"]
        },
        description: "Array of tool calls to execute"
      },
      stop_on_error: {
        type: "boolean",
        description: "If true (default sequential), halts execution immediately if any step fails"
      },
      parallel: {
        type: "boolean",
        description: "If true, runs tool calls concurrently (default concurrency 8, max 24)"
      },
      concurrency: {
        type: "number",
        description: "Max concurrent tool calls when parallel=true (1-24)"
      }
    },
    required: ["calls"],
    ro: false
  },
  {
    name: "search_tools",
    mcpName: "utils_search_tools",
    desc: "[📦 UTILS] Discover available MCPilot tools by keyword, category, or read-only flag.",
    schema: {
      query: { type: "string", description: "Keyword substring to match in name or description" },
      category: { type: "string", description: "Filter by category: Admin, Web, Files, Terminal, Desktop, System, Utilities" },
      read_only: { type: "boolean", description: "Filter read-only tools only" },
      limit: { type: "number", description: "Maximum tools returned (default 30, max 200)" }
    },
    required: [],
    ro: true
  },
  {
    name: "port_owners",
    mcpName: "system_port_owners",
    desc: "[🖥️ SYSTEM] List listening TCP ports mapped to owning PIDs and process names",
    schema: {
      port: { type: "number", description: "Optional local TCP port number to filter" }
    },
    required: [],
    ro: true
  },
  {
    name: "environment_snapshot",
    mcpName: "system_environment_snapshot",
    desc: "[🖥️ SYSTEM] Inspect installed toolchains (node, rustc, cargo, rg, git, python, gh, cloudflared), host CPU/RAM, and native/admin status",
    schema: {},
    required: [],
    ro: true
  }
];

const resources = [
  { uri: "system://info", name: "System Diagnostics", mimeType: "application/json", description: "Current OS, CPU, Memory, Admin Status, and System specs" },
  { uri: "system://logs", name: "MCPilot Active Logs", mimeType: "text/plain", description: "Latest stdout and stderr logs of MCPilot" }
];

const prompts = [
  {
    name: "system_diagnostics",
    description: "Run a full system check including disk, processes, admin status, and network info",
    arguments: []
  },
  {
    name: "code_review",
    description: "Analyze code lines and dependencies of a project directory",
    arguments: [{ name: "path", description: "Root path of project", required: true }]
  }
];

function findCategoryRule(tool) {
  const description = String(tool && tool.desc || "");
  for (const rule of CATEGORY_RULES) {
    if (description.includes(rule.tag)) return rule;
  }
  return { category: "Other", prefix: "" };
}

function describeToolCategory(tool) {
  return findCategoryRule(tool).category;
}

function deriveMcpName(tool) {
  if (tool.mcpName) return tool.mcpName;
  const { prefix } = findCategoryRule(tool);
  return tool.name.startsWith(prefix) ? tool.name : `${prefix}${tool.name}`;
}

function resolveToolName(name) {
  const clean = String(name || "").toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/^_+|_+$/g, "");
  if (hasOwn(TOOL_ALIASES, clean)) return TOOL_ALIASES[clean];
  const exact = toolDefs.find(t => t.name === clean || t.mcpName === clean);
  if (exact) return exact.name;
  const unnamespaced = clean.replace(/^(admin|web|file|terminal|desktop|system|utils)_/, "");
  return hasOwn(TOOL_ALIASES, unnamespaced) ? TOOL_ALIASES[unnamespaced] : unnamespaced;
}

function findToolDefinition(name) {
  const raw = String(name || "").toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/^_+|_+$/g, "");
  const resolved = resolveToolName(raw);
  return toolDefs.find(tool => tool.name === resolved || tool.name === raw || (tool.mcpName && tool.mcpName === raw)) || null;
}

function requiredScopeForTool(name) {
  const tool = findToolDefinition(name);
  if (!tool) return "admin";
  if (tool.name === "batch_execute") return "read";
  if (tool.desc.includes("[🔐 ADMIN]") || PRIVILEGED_TOOLS.has(tool.name) || tool.name === "toggle_admin_mode") return "admin";
  return tool.ro ? "read" : "write";
}

function requiredScopeForBatch(args, maxBatchCalls = 200) {
  const calls = args && (args.calls || args.steps || args.operations);
  if (!Array.isArray(calls)) return "read";
  const rank = { read: 0, write: 1, admin: 2 };
  let strongest = "read";
  for (const call of calls.slice(0, maxBatchCalls)) {
    const scope = requiredScopeForTool(call && call.tool);
    if (rank[scope] > rank[strongest]) strongest = scope;
  }
  return strongest;
}

function describeToolRisk(tool) {
  if (tool.ro) return { riskLevel: "read-only", effects: [] };
  const category = describeToolCategory(tool);
  if (PRIVILEGED_TOOLS.has(tool.name) || category === "Admin" || category === "Terminal" || /delete|remove|format|shutdown|restart|registry|execute|powershell|cmd|launch|command/i.test(tool.name)) {
    return { riskLevel: "high-impact", effects: ["Can execute privileged or destructive system changes."] };
  }
  return { riskLevel: "standard", effects: ["Can change files, settings, network state, or external services."] };
}

function formatToolForMcp(tool) {
  const name = deriveMcpName(tool);
  return {
    name,
    description: tool.desc,
    inputSchema: { type: "object", properties: tool.schema, required: tool.required || [] },
    annotations: {
      title: name,
      readOnlyHint: !!tool.ro,
      destructiveHint: !tool.ro
    }
  };
}

function formatToolForApi(tool) {
  const risk = describeToolRisk(tool);
  return {
    name: tool.name,
    mcpName: deriveMcpName(tool),
    description: tool.desc,
    category: describeToolCategory(tool),
    readOnly: !!tool.ro,
    riskLevel: risk.riskLevel,
    effects: risk.effects,
    inputSchema: { type: "object", properties: tool.schema || {}, required: tool.required || [] }
  };
}

module.exports = {
  hasOwn,
  TOOL_ALIASES,
  PRIVILEGED_TOOLS,
  toolDefs,
  resources,
  prompts,
  resolveToolName,
  findToolDefinition,
  requiredScopeForTool,
  requiredScopeForBatch,
  describeToolCategory,
  describeToolRisk,
  deriveMcpName,
  formatToolForMcp,
  formatToolForApi
};
