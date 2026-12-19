' Runs the watchdog completely hidden and headless with 0 console popups.
' Automatically uses direct node.exe execution, falling back to hidden PowerShell.
Option Explicit

Dim fso, shell, baseDir, nodeExe, watchdogPath, powershell, launcher, command, exitCode
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

baseDir = fso.GetParentFolderName(WScript.ScriptFullName)
watchdogPath = fso.BuildPath(baseDir, "watchdog.cjs")
launcher = fso.BuildPath(baseDir, "StartMCPilot.ps1")
powershell = fso.BuildPath(fso.GetSpecialFolder(0), "System32\WindowsPowerShell\v1.0\powershell.exe")

' Priority 1: Direct node.exe execution (100% headless, zero console host allocation)
nodeExe = ""
Dim candNodes, cNode
candNodes = Array( _
    shell.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe"), _
    "C:\Program Files\nodejs\node.exe", _
    shell.ExpandEnvironmentStrings("%LOCALAPPDATA%\nodejs\node.exe"), _
    shell.ExpandEnvironmentStrings("%LOCALAPPDATA%\Programs\nodejs\node.exe"), _
    shell.ExpandEnvironmentStrings("%ProgramFiles(x86)%\nodejs\node.exe") _
)
For Each cNode In candNodes
    If cNode <> "" And fso.FileExists(cNode) Then
        nodeExe = cNode
        Exit For
    End If
Next

If nodeExe <> "" And fso.FileExists(watchdogPath) Then
    shell.CurrentDirectory = baseDir
    exitCode = shell.Run("""" & nodeExe & """ """ & watchdogPath & """", 0, True)
    WScript.Quit exitCode
End If

' Priority 2: Fallback to hidden PowerShell launcher if node is in a custom path
If Not fso.FileExists(launcher) Or Not fso.FileExists(powershell) Then WScript.Quit 2
shell.CurrentDirectory = baseDir
command = """" & powershell & """ -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & launcher & """ -Foreground"
exitCode = shell.Run(command, 0, True)
WScript.Quit exitCode
