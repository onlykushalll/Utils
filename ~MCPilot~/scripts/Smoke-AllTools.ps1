# Smoke-AllTools.ps1 - read-only smoke test of MCPilot tools via the local REST endpoint.
# Prints status / latency / size only (content of sensitive tools is hidden; the key is never printed). Writes nothing.
param([string]$Dir = (Split-Path -Parent $PSScriptRoot), [string]$Url = 'http://127.0.0.1:7878')
$ErrorActionPreference = 'Continue'
$tok = (Get-Content (Join-Path $Dir '.mcpilot-token') -Raw).Trim()
$H = @{ Authorization = "Bearer $tok" }
$script:bad = 0
function Call($name, $a = @{}, [switch]$hide, [switch]$expectFail) {
  $body = @{ tool = $name; args = $a } | ConvertTo-Json -Depth 8 -Compress
  $sw = [Diagnostics.Stopwatch]::StartNew(); $ok = $false; $txt = ''
  try { $r = Invoke-RestMethod -Uri "$Url/api/call" -Method Post -Headers $H -ContentType 'application/json' -Body $body -TimeoutSec 60; $ok = [bool]$r.ok; $txt = [string]$r.content; if (-not $ok -and $r.error) { $txt = [string]$r.error } } catch { $txt = 'HTTP/ERR: ' + $_.Exception.Message }
  $sw.Stop()
  $s = ($txt -replace '\s+', ' '); if ($hide) { $s = '(hidden)' } elseif ($s.Length -gt 60) { $s = $s.Substring(0, 60) }
  $good = if ($expectFail) { -not $ok } else { $ok }
  if (-not $good) { $script:bad++ }
  '{0,-26} {1,-9} {2,6}ms {3,8}B  {4}' -f $name, $(if ($good) { if ($expectFail) { 'ok(fails)' } else { 'ok' } } else { 'FAIL' }), $sw.ElapsedMilliseconds, $txt.Length, $s
}
$f = Join-Path $Dir 'README.md'
Call ping; Call time_now; Call check_admin_status; Call get_mcpilot_logs @{ lines = 3 } -hide
Call file_exists @{ path = $f }; Call get_file_info @{ path = $f }; Call read_files @{ paths = @($f) }; Call read_file_lines @{ path = $f; start_line = 1; end_line = 3 }
Call list_directory @{ path = $Dir; depth = 1 }; Call tree_view @{ path = (Join-Path $Dir 'docs'); max_depth = 3 }; Call search_files @{ path = (Join-Path $Dir 'tests'); pattern = 'createOAuth' }; Call count_lines @{ path = (Join-Path $Dir 'tests') }
Call find_functions @{ path = (Join-Path $Dir 'watchdog.cjs') }; Call extract_imports @{ path = (Join-Path $Dir 'watchdog.cjs') }; Call get_file_hash @{ path = $f }; Call read_file_binary_chunk @{ path = $f; chunk_size = 64 }
Call execute_command @{ command = '$PSVersionTable.PSVersion.Major' }; Call execute_command @{ command = 'echo %OS% && echo ok' }; Call powershell_run @{ command = 'Get-Date -Format o' }; Call cmd_run @{ command = 'echo %OS% & echo cmd-ok' }
Call list_processes @{ name = 'node' }; Call list_sessions; Call search_tools @{ query = 'screenshot' }; Call app_control @{ action = 'list' } -hide; Call window_management @{ action = 'list' } -hide
Call system_info; Call environment_snapshot; Call tunnel_diagnostics; Call active_window -hide; Call port_owners @{ port = 7878 }
Call network_info -hide; Call disk_usage; Call battery_info; Call display_info; Call startup_items -hide; Call service_list @{ name = 'Spooler' }; Call event_log @{ log_name = 'System'; max_events = 2 } -hide
Call port_scan @{ host = '127.0.0.1'; ports = @(7878) }; Call network_connections -hide; Call wifi_list -hide; Call bluetooth_list -hide; Call desktop_icons -hide; Call installed_apps -hide
Call registry_get @{ path = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'; name = 'ProductName' }; Call env_get @{ name = 'PATH' } -hide; Call scheduled_task_list -hide
Call base64_control @{ action = 'encode'; text = 'hi' }; Call json_format @{ text = '{"a":1}' }; Call uuid_generate; Call regex_test @{ pattern = 'a+'; text = 'caat' }; Call generate_hash @{ text = 'x' }
Call dns_lookup @{ host = 'example.com' }; Call whois_query @{ domain = 'example.com' } -hide; Call http_request @{ url = "$Url/health"; method = 'GET' }
Call web_fetch @{ url = 'https://example.com' }; Call web_search @{ query = 'cloudflared protocol http2' }; Call convert_html_to_markdown @{ html = '<h1>x</h1>' }; Call scrape @{ url = 'https://example.com' }
Call batch_execute @{ calls = @(@{ tool = 'ping' }, @{ tool = 'time_now' }) }
Call write_file @{} -expectFail; Call kill_process @{ pid = -1 } -expectFail; Call transfer_file_tunnel @{} -expectFail; Call toggle_admin_mode @{ enable = $true } -expectFail
"`n$($script:bad) unexpected result(s). Not exercised (side effects): write/delete/move/copy, zip/compress/extract, download_file, clipboard, keyboard, mouse, notification, screenshot, open_url/open_file, registry_set/delete, service_start/stop, env_set, scheduled_task_create, taskbar_control, toggle_admin_mode, ui_*, kill_port, shell_execute."
