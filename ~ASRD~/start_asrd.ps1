$scriptPath = Join-Path $PSScriptRoot "asrd.py"
if (Test-Path $scriptPath) {
    # Run silently in background using pythonw.exe (which has no console window)
    Start-Process -FilePath "pythonw.exe" -ArgumentList "`"$scriptPath`"" -WindowStyle Hidden
}
