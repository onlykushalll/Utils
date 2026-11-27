' MCPilot v2 Autopilot Launcher
' Double-click to start MCPilot v2.
' Permanent URL: https://vigorous-tricking-thirty.ngrok-free.dev

Set WshShell = CreateObject("WScript.Shell")
PORT = 7878
MCPILOT_PATH = "C:\Users\Default.L-HCG-9FVVGS3\OneDrive\Documents\Utils~\MCPilot\mcpilot-v2.cjs"
TOKEN = "[REDACTED_MCPILOT_KEY]"

WshShell.Popup "Starting MCPilot v2 on port " & PORT & vbCrLf & vbCrLf & _
    "Permanent URL: https://vigorous-tricking-thirty.ngrok-free.dev" & vbCrLf & _
    "54 tools available" & vbCrLf & vbCrLf & _
    "NOTE: Start ngrok separately in PowerShell:" & vbCrLf & _
    "  & ""%USERPROFILE%\ngrok\ngrok.exe"" http --domain=vigorous-tricking-thirty.ngrok-free.dev 7878", _
    5, "MCPilot v2", 64

' Check if already running
Set http = CreateObject("WinHttp.WinHttpRequest.5.1")
On Error Resume Next
http.Open "GET", "http://localhost:" & PORT & "/health", False
http.Send
If Err.Number = 0 And http.Status = 200 Then
    WshShell.Popup "MCPilot v2 already running!" & vbCrLf & "Port: " & PORT, 3, "Already Running", 64
    WScript.Quit
End If
On Error GoTo 0

' Start MCPilot v2 (hidden)
cmd = "cmd /c set MCPILOT_TOKEN=" & TOKEN & " && node """ & MCPILOT_PATH & """ --http --port " & PORT
WshShell.Run cmd, 0, False

WScript.Sleep 4000

' Verify
Set http = CreateObject("WinHttp.WinHttpRequest.5.1")
On Error Resume Next
http.Open "GET", "http://localhost:" & PORT & "/health", False
http.Send
If Err.Number = 0 And http.Status = 200 Then
    WshShell.Popup "MCPilot v2 started!" & vbCrLf & vbCrLf & _
        "Port: " & PORT & vbCrLf & _
        "Health: " & http.ResponseText & vbCrLf & vbCrLf & _
        "Next: Start ngrok in PowerShell:" & vbCrLf & _
        "  & ""%USERPROFILE%\ngrok\ngrok.exe"" http --domain=vigorous-tricking-thirty.ngrok-free.dev 7878", _
        10, "MCPilot v2 Ready", 64
Else
    WshShell.Popup "MCPilot may not have started." & vbCrLf & "Make sure Node.js is installed.", 10, "Error", 16
End If
On Error GoTo 0
