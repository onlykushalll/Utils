@echo off
setlocal EnableExtensions
title MCPilot Setup (Authored by Kushal)
echo ================================================================
echo          MCPilot Cross-System Setup  ^|  (c) 2026 Kushal
echo ================================================================
echo.

rem Strip Windows Mark-of-the-Web (Zone.Identifier) from extracted ZIP files before execution
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "Get-ChildItem -LiteralPath '%~dp0' -Recurse -Force -ErrorAction SilentlyContinue | Unblock-File -ErrorAction SilentlyContinue" >nul 2>nul

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0SetupMCPilot.ps1" %*
if errorlevel 1 (
  echo.
  echo [MCPilot] Setup did not complete. Review the message above and try again.
  pause
  exit /b 1
)

echo.
echo [MCPilot] Setup complete.
pause
