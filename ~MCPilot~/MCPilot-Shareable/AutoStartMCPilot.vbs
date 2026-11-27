' ============================================================================
' AutoStartMCPilot.vbs — Compatibility entry point for the MCPilot watchdog
' ============================================================================
' The scheduled task is the single automatic start path. This legacy entry point
' delegates to the same watchdog wrapper if launched manually.
' ============================================================================

Option Explicit
Dim fso, shell, scriptDir, runner
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName) & "\"
runner = scriptDir & "StartWatchdog.vbs"

If Not fso.FileExists(runner) Then WScript.Quit 2
shell.CurrentDirectory = scriptDir
shell.Run """" & runner & """", 0, False

Set fso = Nothing
Set shell = Nothing
