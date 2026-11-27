# MCPilot connector notes

## Choose the connection mode

### Local stdio

Use this for a desktop MCP client running on the MCPilot computer. Launch Node.js with `mcpilot.cjs` from the project folder. MCPilot reads `.mcpilot-token` locally; do not put the key in client arguments, environment dumps, or logs.

For Claude Desktop on this computer, merge the `mcpServers` object from `mcpilot_claude_config.json` into its MCP configuration and restart the client. This file is specific to this installation and is intentionally excluded from both portable ZIPs.

### Remote HTTP / OAuth

Configure the MCP endpoint as:

```text
https://<your-mcpilot-host>/mcp
```

Use OAuth discovery at:

```text
https://<your-mcpilot-host>/.well-known/oauth-protected-resource
https://<your-mcpilot-host>/.well-known/oauth-authorization-server
```

MCPilot supports dynamic client registration and Authorization Code + PKCE with S256. The user enters the existing MCPilot key on MCPilot's consent screen. MCPilot then issues scoped access tokens to the registered client. Request only the scopes needed:

- `read` — list tools and inspect status, logs, and files
- `write` — run ordinary write tools and transfer files
- `admin` — manage process, command, and administrator operations

If an integration requires a direct static-key header, set its authorization header to `Bearer <MCPILOT_KEY>` using the integration's protected credential store. Never use a `?token=` URL, a plaintext config file, or a shared public example.

## Browser control room

Open `/app` on the MCPilot host and sign in. The dashboard exchanges the entered key for a server-managed HttpOnly, SameSite cookie and does not persist the key in browser storage. Dashboard actions call the authenticated API on the same origin.

## Common AI tools

- `web_search` uses a keyless Bing RSS search and falls back to DuckDuckGo Instant Answer data. Availability depends on those public providers; MCPilot returns an error when neither yields usable results.
- `web_fetch` reads public HTTP/HTTPS pages with bounded output. Private, local, reserved, and redirect-to-private destinations are blocked.
- `http_request` supports API methods and headers for local or remote services. It requires the `admin` scope because it can access or change arbitrary services.
- `web_screenshot` requires `admin` scope because its browser can follow redirects and writes an image to the PC. (`capture_web_screenshot` works as a backward-compatible alias.)

## Common API paths

| Path | Access | Purpose |
| --- | --- | --- |
| `GET /health` | Public, minimal | Liveness only |
| `GET /api/status` | `read` | Version, uptime, and supervisor status |
| `GET /api/tools` | `read` | Tool schemas, categories, and risk metadata |
| `POST /api/call` | Tool-specific scope | Execute a tool |
| `GET /api/logs` | `read` | Filterable activity source |
| `GET /api/settings` | `admin` | Inspect editable local settings |
| `POST /api/settings` | `admin` | Update CORS, upload, and log settings |
| `POST /api/upload` | `write` | Chunked, checksum-verified upload |
| `GET /api/download` | `read` | Stream a local file |
| `GET|PUT|DELETE /api/peer` | `admin` | Configure server-side PC2 profile; the key is never returned |
| `POST /api/peer/call` | Tool-specific scope | Proxy a selected tool call to PC2 |
| `POST /api/peer/transfer` | `write` | Stream a file between MCPilot machines |

## Safety behavior

- HTTP tool dispatch is authenticated; high-impact terminal and process tools require admin scope.
- Mutating tool calls are not retried automatically.
- Uploads are staged and verified before commit. Existing destinations need explicit overwrite confirmation.
- Remote transfer URLs must use HTTPS, except for loopback development. Credentials in URLs are rejected.
- CORS uses same-origin defaults and an exact-origin allowlist; wildcard credentialed access is disabled.
- The public health endpoint does not disclose tool inventory, privilege state, or machine details.
