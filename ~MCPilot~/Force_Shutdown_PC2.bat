@echo off
title Force Shutdown PC 2
if "%MCPILOT_PC2_KEY%"=="" (
    echo [ERROR] Environment variable MCPILOT_PC2_KEY is not set.
    echo Please set MCPILOT_PC2_KEY before running this script.
    pause
    exit /b 1
)
echo [*] Sending instant force shutdown to PC 2...
curl.exe -s --max-time 4 -X POST "https://pc2.kushalneedsmcp.online/api/call" -H "Authorization: Bearer %MCPILOT_PC2_KEY%" -H "Content-Type: application/json" -d "{\"tool\":\"execute_command\",\"args\":{\"command\":\"shutdown /s /f /t 0\"}}"
echo.
timeout /t 1 >nul
