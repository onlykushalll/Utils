@echo off
setlocal
title MCPilot setup
echo ================================================================
echo                 MCPilot local setup
echo ================================================================
echo.

where node.exe >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Installing the current Node.js LTS release...
  winget install OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements
  where node.exe >nul 2>nul
  if errorlevel 1 (
    echo Node.js is still unavailable. Install Node.js LTS, then run SETUP.bat again.
    pause
    exit /b 1
  )
)

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0SetupMCPilot.ps1"
if errorlevel 1 (
  echo Setup could not complete. Read the error above and try again.
  pause
  exit /b 1
)

echo.
echo MCPilot setup is complete. Open http://127.0.0.1:7878/app to use the control room.
echo This package does not include any machine's authentication key or tunnel credentials.
pause
