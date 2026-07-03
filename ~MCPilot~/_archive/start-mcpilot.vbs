' MCPilot Launcher — starts the MCPilot MCP server
' Double-click to start. Server runs on port 7878.
Set WshShell = CreateObject("WScript.Shell")
PORT = 7878
WshShell.Popup "Starting MCPilot on port " & PORT, 3, "MCPilot", 64
WshShell.Run "cmd /c node ""C:\Users\Default.L-HCG-9FVVGS3\OneDrive\Documents\Utils~\MCPilot\mcpilot.cjs"" --http --port " & PORT, 0, False
WScript.Sleep 3000
Set http = CreateObject("WinHttp.WinHttpRequest.5.1")
On Error Resume Next
http.Open "GET", "http://localhost:" & PORT & "/health", False
http.Send
If Err.Number = 0 And http.Status = 200 Then
    WshShell.Popup "MCPilot running!" & vbCrLf & "Port: " & PORT & vbCrLf & "Endpoints:" & vbCrLf & "  http://localhost:" & PORT & "/health" & vbCrLf & "  http://localhost:" & PORT & "/api/tools" & vbCrLf & "  POST http://localhost:" & PORT & "/api/call", 10, "MCPilot OK", 64
Else
    WshShell.Popup "MCPilot may not have started." & vbCrLf & "Make sure Node.js is installed.", 10, "MCPilot Error", 16
End If
