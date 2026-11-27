@echo off
setlocal
title Deploy MCPilot v4.0.0 to PC 2
echo ================================================================
echo           Deploying MCPilot v4.0.0 to PC 2 Desktop
echo ================================================================
echo.

where node.exe >nul 2>nul
if errorlevel 1 (
  echo [!] Node.js is not found. Attempting to install Node.js LTS via winget...
  winget install OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements
  where node.exe >nul 2>nul
  if errorlevel 1 (
    echo [ERROR] Node.js is required but could not be installed automatically.
    echo Please install Node.js LTS from https://nodejs.org and re-run this script.
    pause
    exit /b 1
  )
)

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Deploy-PC2.ps1"
if errorlevel 1 (
  echo.
  echo [ERROR] Deployment encountered an error. Check output above.
  pause
  exit /b 1
)

echo.
pause
