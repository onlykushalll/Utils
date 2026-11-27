@echo off
setlocal
title MCPilot
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0StartMCPilot.ps1"
if errorlevel 1 pause
