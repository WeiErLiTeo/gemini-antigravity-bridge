<div align="center">

# gemini-antigravity-bridge

**An MCP server, Antigravity UI extension, and Cloudflare Pages reverse proxy for connecting remote MCP clients to a local workspace.**

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.19-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Protocol](https://img.shields.io/badge/MCP-StreamableHTTP-2563EB)](https://modelcontextprotocol.io/)
[![Database](https://img.shields.io/badge/SQLite-node%3Asqlite-003B57?logo=sqlite&logoColor=white)](https://nodejs.org/api/sqlite.html)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-64748B)](#requirements)
[![License: MIT](https://img.shields.io/badge/License-MIT-F59E0B)](./LICENSE)

**English** | [简体中文](./README.zh-CN.md)

</div>

---

## Overview

`gemini-antigravity-bridge` extends [cunninghamcard-bit/gemini-space](https://github.com/cunninghamcard-bit/gemini-space) (MIT License) to connect remote StreamableHTTP MCP clients — such as Google Gemini Web, Hermes Agent, Claude Code, or Cursor — to a local workspace.

Beyond standard file and shell tools, it writes remote session history directly into Antigravity's native SQLite conversation database, injects local workspace rules and skills into the MCP server description, and includes a Cloudflare Pages + KV proxy so remote clients can keep a fixed HTTPS endpoint.

## Architecture & Runtime Flow

```mermaid
flowchart LR
    Client["Remote MCP Client\n(Gemini Web / Hermes / Cursor)"]
    CF["Cloudflare Pages Proxy\n(functions/[[path]].js + TUNNEL_KV)"]
    Tunnel["Cloudflare Tunnel\n(HTTP/2)"]
    MCP["Local Express 5 Server\n127.0.0.1:7676 (/mcp)"]
    Bridge["AgyBridge & Code Mode\n(node:vm + Background Tasks)"]
    DB["SQLite & Protobuf Sync\n(node:sqlite -> Antigravity .db)"]
    Ext["Antigravity Extension\n(gemini-mirror via /local-mirror)"]

    Client -- "HTTPS (OAuth 2.1 / Bearer)" --> CF
    CF -- "Dynamic Origin Lookup" --> Tunnel
    Tunnel --> MCP
    MCP --> Bridge
    Bridge --> DB
    MCP -- "Direct Loopback Only (SSE + REST)" --> Ext
    Ext -. "Read/Display" .-> DB
```

### How It Works

1. **Fixed Public Entry (`cf-pages-proxy/`)**: Remote clients connect to a single permanent URL (`https://<project>.pages.dev/mcp`). On each local startup, the launcher script pushes the active Cloudflare Tunnel URL to `/__set_origin` (authenticated via `ADMIN_SECRET`), which updates `TUNNEL_KV`. Incoming requests are forwarded transparently with `x-forwarded-host` and `x-forwarded-proto`.
2. **MCP Transport & Authentication (`/mcp`)**: Served by Express 5 using the official `@modelcontextprotocol/sdk` StreamableHTTP transport. Supports both OAuth 2.1 (for Gemini Web) and static Bearer `ownerToken` authentication (for Hermes Agent and CLI clients).
3. **Long-Running Commands & Code Mode**:
   - `run_command` holds the HTTP call synchronously for up to **45 seconds**. Commands exceeding the hold window are automatically promoted to tracked background tasks manageable via `manage_task` (`list`, `status`, `send_input`, `kill`), with completion notices appended to subsequent responses.
   - `execute` runs async JavaScript inside a `node:vm` context with access to `tools.*`, allowing up to **64 tool calls per script** (6 concurrent executions, 5-minute max duration) in a single MCP round trip, backed by `poll_execution` and `cancel_execution`.
4. **Native Antigravity Database Sync (`src/agy-db-sync.ts`)**:
   - Uses Node.js 22+ built-in `node:sqlite` (`DatabaseSync`) — no native C++ compilation required.
   - Implements a zero-dependency Protobuf wire encoder/decoder to write mirrored turns, thinking summaries, and tool call records directly into Antigravity's native SQLite files (`~/.gemini/antigravity-app/conversations/*.db`), summary database (`conversation_summaries.db`), summary index (`agyhub_summaries_proto.pb`), and Markdown archive (`brain/<id>/gemini_proxy_history.md`).
5. **Rules & Skills Injection (`src/agy-bridge.ts`, `src/skills.ts`)**:
   - Scans `~/.gemini/config/rules/*.md` and `~/.gemini/config/skills/` on initialization and injects a compact summary within Gemini Web's MCP instruction length limit.
6. **Loopback-Only Extension API (`/local-mirror/*`)**:
   - Strictly accepts direct `127.0.0.1` / `::1` connections and rejects any request containing proxy headers (`cf-connecting-ip`, `cf-ray`, `x-forwarded-for`, `x-forwarded-host`).
   - Serves live SSE updates, sanitized server/tunnel logs, service restart hooks, and local file previews (`/local-mirror/file?path=<abs>`, scoped to `$HOME` plus optional `LOCAL_MIRROR_EXTRA_ROOTS`) to `extensions/gemini-mirror` (`v5.4.1`).

## Exposed MCP Tools

| Category | Tool | Purpose |
| :--- | :--- | :--- |
| **Filesystem** | `read_file` | Read text (up to 800 lines / 46 KB per slice) or binary files (images, PDF, audio, video). |
| **Filesystem** | `write_file` | Create, overwrite, or append files with per-path write locking. |
| **Filesystem** | `edit_file` | Targeted exact-match string replacement in existing files. |
| **Shell & Tasks** | `run_command` | Execute shell commands with 45s synchronous hold and automatic background promotion. |
| **Shell & Tasks** | `manage_task` | List, inspect status/logs, send stdin, or terminate background tasks. |
| **Code Mode** | `execute`, `poll_execution`, `cancel_execution` | Run batched async JS workflows in `node:vm` across multiple local tool calls. |
| **Antigravity Sync** | `mirror_create_chat`, `mirror_append_message` | Create a new Antigravity conversation or append turns into an existing conversation UUID. |

## Supported Clients

| Client | Transport | Auth Method | Notes |
| :--- | :--- | :--- | :--- |
| **Google Gemini Web** | StreamableHTTP (`/mcp`) | OAuth 2.1 | Add `https://<project>.pages.dev/mcp` as a custom MCP connector. |
| **Hermes Agent** | StreamableHTTP (`/mcp`) | Bearer Token or OAuth | Configure under `mcp_servers` in `~/.hermes/config.yaml`. |
| **Claude Code / Cursor** | StreamableHTTP (`/mcp`) | Bearer Token / `mcp-remote` | Connects directly to the `/mcp` endpoint. |

## Repository Structure

```text
.
├── src/                         # TypeScript MCP server, Code Mode VM, SQLite/Protobuf sync & loopback router
├── bin/                         # CLI entrypoints (`gemini-space`, `devspace`)
├── extensions/gemini-mirror/    # Antigravity sidebar extension (v5.4.1) for status, logs & local file preview
├── cf-pages-proxy/              # Cloudflare Pages Functions + KV reverse proxy & direct deployment script
└── scripts/start-mcp.example.sh # Reference launcher for server + cloudflared + KV origin sync
```

## Requirements

- **OS**: macOS, Linux, or Windows
- **Node.js**: `>= 22.19 < 27` *(required for built-in `node:sqlite`)*
- **Package Manager**: `pnpm` (or `npm`)
- **Tunnel** *(optional, for remote clients)*: `cloudflared`

## Quick Start

### 1. Install and Build

```bash
pnpm install
pnpm build
```

### 2. Initialize and Run

```bash
node dist/cli.js init
node dist/cli.js serve
```

Default local bind is `http://127.0.0.1:7676`:

- `/mcp` — StreamableHTTP MCP endpoint
- `/healthz` — Health check endpoint
- `/local-mirror/*` — Loopback-only mirror API, logs, and `/local-mirror/file?path=<abs>`

> To allow `/local-mirror/file` to serve files outside `$HOME`, set `LOCAL_MIRROR_EXTRA_ROOTS=/path/a,/path/b`.

### 3. Deploy the Fixed-URL Cloudflare Pages Proxy *(Optional)*

1. Create a Cloudflare Pages project, bind a KV namespace as `TUNNEL_KV`, and set the environment variable `ADMIN_SECRET`.
2. Deploy `cf-pages-proxy/`:
   ```bash
   cd cf-pages-proxy
   CF_ACCOUNT="<account_id>" CF_EMAIL="<email>" CF_KEY="<api_key>" CF_PROJECT="<project_name>" node deploy.mjs
   ```
3. Adapt `scripts/start-mcp.example.sh` to start `cloudflared`, launch `node dist/cli.js serve`, and sync the active tunnel URL to `POST https://<project>.pages.dev/__set_origin`.

### 4. Client Configuration Examples

#### Hermes Agent (`~/.hermes/config.yaml`)
```yaml
mcp_servers:
  antigravity:
    url: "https://<your-project>.pages.dev/mcp"
    headers:
      Authorization: "Bearer ${AGY_MCP_TOKEN}"
    timeout: 180
    connect_timeout: 60
```

#### Antigravity Extension
Copy `extensions/gemini-mirror` into your Antigravity extensions directory and reload the window.

## Security Model

- `/mcp` requires OAuth 2.1 or the local `ownerToken` stored in `~/.devspace/auth.json` (`0600`).
- `/local-mirror/*` rejects any proxied/forwarded request and only accepts direct local loopback traffic.
- `cf-pages-proxy` restricts origin updates (`/__set_origin`) via `Authorization: Bearer <ADMIN_SECRET>`.

## License

Released under the [MIT License](./LICENSE). Based on [cunninghamcard-bit/gemini-space](https://github.com/cunninghamcard-bit/gemini-space).
