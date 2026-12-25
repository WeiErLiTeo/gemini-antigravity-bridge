<div align="center">

# gemini-antigravity-bridge

**An MCP server, Antigravity UI extension, and Cloudflare Pages reverse proxy for connecting Google Gemini Web to a local Antigravity workspace.**

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.19-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Protocol](https://img.shields.io/badge/MCP-StreamableHTTP-2563EB)](https://modelcontextprotocol.io/)
[![Database](https://img.shields.io/badge/SQLite-node%3Asqlite-003B57?logo=sqlite&logoColor=white)](https://nodejs.org/api/sqlite.html)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-64748B)](#requirements)
[![License: MIT](https://img.shields.io/badge/License-MIT-F59E0B)](./LICENSE)

**English** | [简体中文](./README.zh-CN.md)

</div>

---

## Overview

`gemini-antigravity-bridge` extends [cunninghamcard-bit/gemini-space](https://github.com/cunninghamcard-bit/gemini-space) (MIT License) to connect **Google Gemini Web** (over MCP StreamableHTTP + OAuth 2.1) to your local workspace and Antigravity installation.

Beyond standard file and shell tools, it writes remote turns directly into Antigravity's native SQLite conversation database with session-scoped isolation, dynamically exposes local user rules, enabled plugin skills, and settings via `agy_get_context`, and ships a Cloudflare Pages + KV reverse proxy so Gemini Web can keep a fixed HTTPS endpoint.

## Architecture & Runtime Flow

```mermaid
flowchart LR
    Client["Google Gemini Web\n(MCP StreamableHTTP)"]
    CF["Cloudflare Pages Proxy\n(functions/[[path]].js + TUNNEL_KV)"]
    Tunnel["Cloudflare Tunnel\n(Named / Quick · HTTP/2)"]
    MCP["Local Express 5 Server\n127.0.0.1:7676 (/mcp)"]
    Bridge["AgyBridge, Context & Code Mode\n(node:vm + Background Tasks)"]
    DB["SQLite & Protobuf Sync\n(node:sqlite -> Antigravity .db)"]
    Ext["Antigravity Extension\n(gemini-mirror v5.5.0)"]

    Client -- "HTTPS (OAuth 2.1 / Bearer)" --> CF
    CF -- "Dynamic Origin Lookup" --> Tunnel
    Tunnel --> MCP
    MCP --> Bridge
    Bridge --> DB
    MCP -- "Same-Origin Loopback Only (SSE + REST)" --> Ext
    Ext -. "Read/Display" .-> DB
```

### How It Works

1. **Fixed Public Entry (`cf-pages-proxy/`)**: Clients connect to a single permanent URL (`https://<project>.pages.dev/mcp`). On startup, the launcher script pushes the active Cloudflare Tunnel URL (either a multi-connection **Named Tunnel** or a **Quick Tunnel**) to `/__set_origin` (authenticated via `ADMIN_SECRET`), updating `TUNNEL_KV`. Upstream failures return structured JSON `502` responses.
2. **MCP Transport & Authentication (`/mcp`)**: Served by Express 5 using the official `@modelcontextprotocol/sdk` StreamableHTTP transport with OAuth 2.1 (PKCE + Resource Indicators + login rate limiting) and optional static Bearer `ownerToken` support.
3. **Long-Running Commands & Code Mode**:
   - `run_command` holds HTTP calls synchronously for up to **45 seconds**. Longer commands are promoted to tracked background tasks manageable via `manage_task` (`list`, `status`, `send_input`, `kill`), with completion notices appended to subsequent tool responses.
   - `execute` runs async JavaScript in a `node:vm` context with access to `tools.*` (including `tools.agy_get_context`), supporting up to **64 tool calls per script** (6 concurrent executions, 5-minute timeout), backed by `poll_execution` and `cancel_execution`.
4. **Native Antigravity Database Sync (`src/agy-db-sync.ts`, `src/mirror-store.ts`)**:
   - Uses Node.js 22+ built-in `node:sqlite` (`DatabaseSync`) — zero native C++ build dependencies.
   - Implements a zero-dependency Protobuf wire encoder/decoder to persist mirrored turns, thinking summaries, and tool call traces directly into Antigravity's native SQLite files (`~/.gemini/antigravity-app/conversations/*.db`), summary database (`conversation_summaries.db`), summary index (`agyhub_summaries_proto.pb`), and Markdown archive (`brain/<id>/gemini_proxy_history.md`).
   - **Session-Scoped Tool Staging**: Tools are isolated by `mcpSessionId` and staged until a turn completes with an assistant reply, preventing cross-session contamination or dangling trailing tool steps.
5. **Live Rules, Plugin Skills & Settings (`src/agy-context-tool.ts`, `src/skills.ts`)**:
   - Dynamically refreshes server instructions (15s TTL cache) within Gemini Web's instruction length budget.
   - Scans both user skills (`~/.gemini/config/skills/`) and **enabled plugin skills** (`~/.gemini/config/plugins/*/skills/`), respecting plugin enable flags in `config.json`.
   - Exposes `agy_get_context` so the remote model can inspect live `AGENTS.md`, `rules/*.md`, plugin rules, `SKILL.md` files, installed plugins, and redacted user preferences without restarting the server.
6. **Hardened Loopback-Only Extension API (`/local-mirror/*`)**:
   - Accepts only direct `127.0.0.1` / `::1` connections, rejects all proxy headers (`cf-connecting-ip`, `cf-ray`, `x-forwarded-for`, `x-forwarded-host`), enforces strict loopback `Origin`/`Referer` allowlisting, and blocks access to sensitive credential files via path & `realpath` denylisting.
   - Powers `extensions/gemini-mirror` (`v5.5.0`) with live SSE reload notifications, tunnel health/jitter diagnostics, redacted logs, and host pause/resume power saving.

## Exposed MCP Tools

| Category | Tool | Purpose |
| :--- | :--- | :--- |
| **Filesystem** | `read_file` | Read text (up to 800 lines / 46 KB per slice) or binary files (images, PDF, audio, video). |
| **Filesystem** | `write_file` | Create, overwrite, or append files with per-path write locking. |
| **Filesystem** | `edit_file` | Targeted exact-match string replacement in existing files. |
| **Shell & Tasks** | `run_command` | Execute shell commands with 45s synchronous hold and automatic background promotion. |
| **Shell & Tasks** | `manage_task` | List, inspect status/logs, send stdin, or terminate background tasks. |
| **Code Mode** | `execute`, `poll_execution`, `cancel_execution` | Run batched async JS workflows in `node:vm` across multiple local tool calls. |
| **Live Context** | `agy_get_context` | Read live user rules, enabled user/plugin skills (`SKILL.md`), plugins, and redacted preferences. |
| **Antigravity Sync** | `mirror_create_chat`, `mirror_append_message` | Create a new Antigravity conversation or append turns into an existing conversation UUID. |

## Tested Integration

| Component | Protocol | Auth Method | Notes |
| :--- | :--- | :--- | :--- |
| **Google Gemini Web** | StreamableHTTP (`/mcp`) | OAuth 2.1 | Add `https://<project>.pages.dev/mcp` (or your Named Tunnel domain) as a custom MCP connector. |
| **Antigravity Extension (`gemini-mirror`)** | Local REST + SSE (`/local-mirror/*`) | Direct Loopback + Same-Origin | Copy `extensions/gemini-mirror` into your Antigravity extensions directory and reload. |

> Other MCP clients that implement the standard StreamableHTTP specification with OAuth 2.1 or Bearer token authentication are protocol-compatible, though only Google Gemini Web and the bundled Antigravity extension are actively verified.

## Repository Structure

```text
.
├── src/                         # TypeScript MCP server, Code Mode, live context tool, SQLite/Protobuf sync & loopback router
├── bin/                         # CLI entrypoints (`gemini-space`, `devspace`)
├── extensions/gemini-mirror/    # Antigravity UI extension (v5.5.0) for tunnel status, jitter diagnostics, redacted logs & hot reload
├── cf-pages-proxy/              # Cloudflare Pages Functions + KV reverse proxy & direct deployment script
└── scripts/start-mcp.example.sh # Reference launcher supporting Named & Quick HTTP/2 tunnels + KV origin sync
```

## Requirements

- **OS**: macOS, Linux, or Windows
- **Node.js**: `>= 22.19 < 27` *(required for built-in `node:sqlite`)*
- **Package Manager**: `pnpm` (or `npm`)
- **Tunnel** *(optional, for remote access)*: `cloudflared`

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
- `/healthz` — Minimal health check (`{"ok":true}`)
- `/web` — Loopback-only activity dashboard
- `/local-mirror/*` — Loopback-only extension API, redacted logs, and `/local-mirror/file?path=<abs>`

> To allow `/local-mirror/file` to serve non-sensitive files outside `$HOME`, set `LOCAL_MIRROR_EXTRA_ROOTS=/path/a,/path/b`.

### 3. Expose via Cloudflare Tunnel & Pages Proxy *(Optional)*

1. Create a Cloudflare Pages project, bind a KV namespace as `TUNNEL_KV`, and set the environment variable `ADMIN_SECRET`.
2. Deploy `cf-pages-proxy/`:
   ```bash
   cd cf-pages-proxy
   CF_ACCOUNT="<account_id>" CF_EMAIL="<email>" CF_KEY="<api_key>" CF_PROJECT="<project_name>" node deploy.mjs
   ```
3. Run `scripts/start-mcp.example.sh` (supports both **Named Tunnel** via `CF_TUNNEL_TOKEN` + `CF_TUNNEL_DOMAIN` for multi-connection stability, and **Quick Tunnel** fallback over HTTP/2 IPv4).
4. In **Google Gemini Web**, add `https://<project>.pages.dev/mcp` as a custom MCP server and authorize with your local `ownerToken`.

### 4. Antigravity Extension

Copy `extensions/gemini-mirror` into your Antigravity extensions directory and refresh/reload extensions.

## Security Model

- `/mcp` requires OAuth 2.1 (with PKCE and 15-minute failed-attempt rate limiting) or the local `ownerToken` stored in `~/.devspace/auth.json` (`0600`).
- `/local-mirror/*` and `/web` reject all proxied/forwarded external requests; `/local-mirror/*` additionally enforces loopback `Origin`/`Referer` checks and blocks reads of credential files (`.devspace/`, `.ssh/`, `.cf_tunnel*`, `.admin_secret`, `*.sqlite`, `*.pem`, `*.key`).
- `/local-mirror/logs` automatically redacts JWTs, Bearer tokens, Cloudflare keys, and `OWNER` tokens.
- `cf-pages-proxy` restricts origin updates (`/__set_origin`) via `Authorization: Bearer <ADMIN_SECRET>`.

## License

Released under the [MIT License](./LICENSE). Based on [cunninghamcard-bit/gemini-space](https://github.com/cunninghamcard-bit/gemini-space).
