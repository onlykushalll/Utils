@echo off
setlocal
title Stop MCPilot
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0StopMCPilot.ps1"
if errorlevel 1 pause
