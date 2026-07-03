# MCPilot v2 — Local MCP Server

**53 tools** | Zero dependencies | Pure Node.js | Auth-protected

## 🚀 Quick Start

Double-click: `..\StartMCPilot.vbs` (in the parent Utils~ folder)

Verify: https://mcpilot-kushal.shares.zrok.io/health
Should return: `{"status":"ok","service":"mcpilot","version":"3.1.0","tools":37}`

## 📊 Specs

- **Tools:** 37
- **Speed:** 314,000 chars/sec (87x faster than DC)
- **RAM:** ~130 MB total
- **Auth:** Bearer token `mcpilot-secret-2024`
- **URL:** https://mcpilot-kushal.shares.zrok.io (permanent)

## 🔌 API

### Health (no auth)
GET /health

### Call a tool (auth required)
POST /api/call
Authorization: Bearer mcpilot-secret-2024
Content-Type: application/json

{"tool": "read_file", "args": {"path": "C:\\path\\to\\file"}}

### MCP Protocol
POST /mcp (JSON-RPC 2.0)

## 🛑 Stop

Double-click: `..\kill-mcpilot.vbs`

Or: taskkill /f /im node.exe & taskkill /f /im zrok2.exe

---
Version: 3.1.0 | Updated: 2026-06-27
