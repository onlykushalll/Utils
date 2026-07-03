@echo off
chcp 65001 >nul
title Kairos AI - Portable Local Assistant (Created by Kushal)
color 0B

echo =======================================================
echo.
echo           K A I R O S   A I   E N G I N E
echo           -------------------------------
echo              PORTABLE LOCAL AI ENGINE
echo                  CREATED BY KUSHAL
echo.
echo =======================================================
echo.
echo Running 100% locally from USB Drive!
echo Host resources (RAM/CPU) will be used dynamically.
echo Zero trace, cache, or data is left on the host PC.
echo.

:: Clean up any lingering server or bridge instances first to release ports
echo Cleaning up previous sessions...
taskkill /f /im llama-server.exe >nul 2>&1
taskkill /f /im Sbroenne.WindowsMcp.exe >nul 2>&1
powershell -Command "Get-CimInstance Win32_Process -Filter \"Name='python.exe' or Name='pythonw.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*sse_bridge.py*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }" >nul 2>&1
powershell -Command "Get-WmiObject Win32_Process -Filter \"Name='python.exe' or Name='pythonw.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*sse_bridge.py*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }" >nul 2>&1

:: Get the drive letter of this batch script dynamically
set DRIVE=%~d0
set ENGINE_DIR=%DRIVE%\engine
set LOG_FILE=%DRIVE%\kairos_server.log

:: Verification: check if engine exists
if not exist "%ENGINE_DIR%\llama-server.exe" (
    echo [ERROR] Inference engine not found at %ENGINE_DIR%\llama-server.exe!
    pause
    exit /b
)

echo =======================================================
echo Please select the AI model to launch:
echo 1. Llama 3.2 1B Instruct (Ultra-fast, lowest RAM: ~640MB)
echo 2. Qwen 2.5 Coder 1.5B Instruct (Smartest low-RAM model: ~1.4GB)
echo =======================================================
:: Default to Option 1 (Llama 3.2 1B)
set CHOICE_ERR=1
set MODEL_NAME=Llama-3.2-1B-Instruct-Q4_K_M.gguf
set MODEL_DESC=Llama 3.2 1B (Ultra-Fast Conversation)

choice /c 12 /n /m "Enter choice [1 or 2]: "
if errorlevel 2 goto select_qwen

:select_llama
set CHOICE_ERR=1
set MODEL_NAME=Llama-3.2-1B-Instruct-Q4_K_M.gguf
set MODEL_DESC=Llama 3.2 1B (Ultra-Fast Conversation)
set CHAT_TEMPLATE=
goto choice_done

:select_qwen
set CHOICE_ERR=2
set MODEL_NAME=qwen2.5-coder-1.5b-instruct-q4_k_m.gguf
set MODEL_DESC=Qwen 2.5 Coder 1.5B (Low-RAM Tools/Coding)
set CHAT_TEMPLATE=--chat-template-file "%DRIVE%\models\qwen_template.jinja"

:choice_done

set MODEL_PATH=%DRIVE%\models\%MODEL_NAME%

echo.
echo =======================================================
echo [DIAGNOSTIC] Selection Captured: Choice #%CHOICE_ERR%
echo [DIAGNOSTIC] Loading: %MODEL_DESC%
echo [DIAGNOSTIC] Model File: %MODEL_NAME%
echo [DIAGNOSTIC] Absolute Path: %MODEL_PATH%
echo =======================================================
echo.

if not exist "%MODEL_PATH%" (
    echo [ERROR] Selected model file not found at %MODEL_PATH%!
    echo Please make sure the model is located in %DRIVE%\models\
    pause
    exit /b
)


:: Pre-flight Check: Test if the binary can run on this CPU
echo [1/4] Performing CPU compatibility test...
"%ENGINE_DIR%\llama-server.exe" --help >nul 2>&1
if %errorlevel% neq 0 (
    echo.
    echo =======================================================
    echo [CRITICAL ERROR] CPU or DLL Compatibility Failure!
    echo =======================================================
    echo The engine failed to execute. (Exit Code was %errorlevel%)
    if "%errorlevel%"=="-1073741511" (
        echo [DIAGNOSTIC] This is a Windows 7 Compatibility Error (Missing Entry Point).
        echo The llama-server requires Windows 8/10 APIs (CreateFile2).
        echo To run on Windows 7, please use a compatibility layer like VxKex.
    ) else if "%errorlevel%"=="-1073741515" (
        echo [DIAGNOSTIC] This is a Missing DLL error (e.g. MSVC redistributable missing).
        echo Please check that all DLLs are present in the 'engine' folder.
    ) else (
        echo The host CPU may be very old (lacks AVX/AVX2) or OS is incompatible.
    )
    echo =======================================================
    pause
    exit /b
)
echo CPU compatibility check passed!

:: Finding an open port dynamically to avoid conflicts
echo [2/4] Finding a free network port...
set PORT=8080
:find_port
netstat -ano | findstr "LISTENING" | findstr "127.0.0.1:%PORT% " >nul 2>&1
if %errorlevel% equ 0 (
    echo Port %PORT% is in use. Trying next...
    set /a PORT=%PORT% + 1
    if %PORT% gtr 8090 (
        echo [ERROR] No free ports found between 8080 and 8090!
        pause
        exit /b
    )
    goto find_port
)
echo Selected Port: %PORT%

:: Dynamic RAM and Context optimization
echo [3/4] Optimizing RAM and Context size...
set RAM_GB=8
for /f "tokens=2 delims==" %%I in ('wmic computersystem get totalphysicalmemory /value 2^>nul') do (
    set /a RAM_GB=%%I / 1024 / 1024 / 1024
)
set CONTEXT_SIZE=16384
if %RAM_GB% LEQ 4 (
    echo [OPTIMIZATION] Low RAM detected (%RAM_GB% GB). Setting context size to 8192.
    set CONTEXT_SIZE=8192
)
if %RAM_GB% LEQ 2 (
    echo [OPTIMIZATION] Extremely low RAM detected. Setting context size to 4096.
    set CONTEXT_SIZE=4096
)

:: Dynamic CPU thread optimization based on hardware
set THREADS=2
if not "%NUMBER_OF_PROCESSORS%"=="" (
    set /a THREADS=%NUMBER_OF_PROCESSORS% - 1
)
if %THREADS% LSS 1 set THREADS=1
if %THREADS% GTR 4 set THREADS=4
echo Using %THREADS% CPU threads with %CONTEXT_SIZE% context.

:: Delete old log file if exists
if exist "%LOG_FILE%" del /f /q "%LOG_FILE%"

:: Start the llama-server and MCP bridge
echo [4/4] Starting local AI server with MCP...
:: Run portable Python bridge silently (no window)
start "" /B "%ENGINE_DIR%\python_embed\pythonw.exe" "%ENGINE_DIR%\sse_bridge.py"
start "Kairos Server" /D "%ENGINE_DIR%" /Min llama-server.exe -m "%MODEL_PATH%" -c %CONTEXT_SIZE% -t %THREADS% -ngl 0 --host 127.0.0.1 --port %PORT% -fa on -fit off --jinja %CHAT_TEMPLATE% --ui-mcp-proxy --log-file "%LOG_FILE%"

:: Wait and poll until server port is listening
echo.
echo Waiting for server to initialize and load model into RAM...
echo (Large models can take up to 90 seconds to load from a USB drive)
echo Loading: [ 
set TIMEOUT=90
set ELAPSED=0
:poll_server
:: Sleep 1 second using ping (input redirection safe)
ping -n 2 127.0.0.1 >nul
set /a ELAPSED=%ELAPSED% + 1
<nul set /p "=. "
netstat -ano | findstr "LISTENING" | findstr "127.0.0.1:%PORT%" >nul 2>&1
if %errorlevel% equ 0 (
    echo ] Done!
    goto launch_browser
)
if %ELAPSED% gtr %TIMEOUT% (
    echo ] Timeout!
    goto launch_failed
)
goto poll_server

:launch_browser
echo Launching UI: Connecting browser to Qwen...
start http://127.0.0.1:%PORT%
echo.
echo Qwen Local Server is active! Keep this command window open while chatting.
echo.
echo =======================================================
echo PRESS ANY KEY TO DISCONNECT QWEN AND EXIT CLEANLY
echo =======================================================
echo.

pause
goto cleanup


:launch_failed
echo.
echo =======================================================
echo [ERROR] Server failed to start or load model within %TIMEOUT% seconds.
echo =======================================================
:: Check if process is still running
tasklist /FI "IMAGENAME eq llama-server.exe" 2>nul | findstr /I "llama-server.exe" >nul
if %errorlevel% neq 0 (
    echo The AI server crashed on startup.
    echo Diagnostics Log:
    echo -------------------------------------------------------
    if exist "%LOG_FILE%" (
        type "%LOG_FILE%"
    ) else (
        echo No log file was created.
    )
    echo -------------------------------------------------------
) else (
    echo The server is running but unresponsive. Opening browser anyway...
    start http://127.0.0.1:%PORT%
    pause
    goto cleanup
)
pause
exit /b

:cleanup
echo Unloading Kairos from system RAM...
taskkill /f /im llama-server.exe >nul 2>&1
taskkill /f /im Sbroenne.WindowsMcp.exe >nul 2>&1
powershell -Command "Get-CimInstance Win32_Process -Filter \"Name='python.exe' or Name='pythonw.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*sse_bridge.py*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }" >nul 2>&1
powershell -Command "Get-WmiObject Win32_Process -Filter \"Name='python.exe' or Name='pythonw.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*sse_bridge.py*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }" >nul 2>&1
if exist "%LOG_FILE%" del /f /q "%LOG_FILE%"
echo Done! Safe to unplug the USB drive.
:: Sleep 2 seconds using ping (input redirection safe)
ping -n 3 127.0.0.1 >nul
exit /b



