<div align="center">

# gemini-antigravity-bridge

**An MCP server, Antigravity UI extension, and Cloudflare Pages proxy for connecting remote MCP clients to a local workspace.**

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.19-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Protocol](https://img.shields.io/badge/MCP-StreamableHTTP-2563EB)](https://modelcontextprotocol.io/)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-64748B)](#requirements)
[![License: MIT](https://img.shields.io/badge/License-MIT-F59E0B)](./LICENSE)

**English** | [简体中文](./README.zh-CN.md)

</div>

---

## Overview

`gemini-antigravity-bridge` extends [cunninghamcard-bit/gemini-space](https://github.com/cunninghamcard-bit/gemini-space) (MIT License) into a self-contained local bridge for Google Gemini Web and other StreamableHTTP MCP clients (such as Hermes Agent, Claude, or Cursor).

It provides local filesystem and shell tools over MCP while syncing session history back into Antigravity's native conversation store.

## Features

| Module | Path | Description |
| :--- | :--- | :--- |
| **MCP Server** | `src/`, `bin/` | Express 5 + StreamableHTTP MCP server with OAuth 2.1 and Bearer token auth. Exposes `read_file`, `write_file`, `edit_file`, `run_command`, `manage_task`, and batched JS execution (`execute`). |
| **Native Mirroring** | `src/agy-db-sync.ts`, `src/mirror-router.ts` | Persists remote turns and tool outputs into Antigravity's local SQLite conversation store and `brain/gemini_proxy_history.md` via `mirror_create_chat` and `mirror_append_message`. |
| **Rules & Skills Sync** | `src/agy-bridge.ts`, `src/skills.ts` | Reads `~/.gemini/config/rules/*.md` and `~/.gemini/config/skills/` and injects compact workspace instructions into the MCP server description. |
| **Antigravity Extension** | `extensions/gemini-mirror/` | Sidebar UI extension (`v5.4.1`) for connection status, sanitized log viewing, service restart controls, and local file preview via `/local-mirror/file`. |
| **Fixed-URL Proxy** | `cf-pages-proxy/` | Cloudflare Pages Functions + KV reverse proxy so clients keep a single static `https://<project>.pages.dev/mcp` URL even when the backing tunnel address changes. |

## Requirements

- **OS**: macOS, Linux, or Windows
- **Node.js**: `>= 22.19 < 27`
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

The server listens on `http://127.0.0.1:7676` by default:

- `/mcp` — StreamableHTTP MCP endpoint (OAuth 2.1 or `Authorization: Bearer <ownerToken>`)
- `/healthz` — Health check endpoint
- `/local-mirror/*` — Local mirror status, logs, and `/local-mirror/file?path=<abs>`

> To allow `/local-mirror/file` to serve files outside `$HOME`, set `LOCAL_MIRROR_EXTRA_ROOTS=/path/a,/path/b`.

### 3. Deploy the Fixed-URL Cloudflare Pages Proxy *(Optional)*

1. Create a Cloudflare Pages project with a KV namespace bound as `TUNNEL_KV` and an environment variable named `ADMIN_SECRET`.
2. Deploy `cf-pages-proxy/`:
   ```bash
   cd cf-pages-proxy
   CF_ACCOUNT="<account_id>" CF_EMAIL="<email>" CF_KEY="<api_key>" CF_PROJECT="<project_name>" node deploy.mjs
   ```
3. Use `scripts/start-mcp.example.sh` as a reference to start `cloudflared`, launch `node dist/cli.js serve`, and update the KV origin via `POST https://<project>.pages.dev/__set_origin`.

### 4. Connect Clients

#### Gemini Web
Add a custom MCP connector with URL `https://<your-project>.pages.dev/mcp` and finish OAuth sign-in.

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

## License

Released under the [MIT License](./LICENSE). Based on [cunninghamcard-bit/gemini-space](https://github.com/cunninghamcard-bit/gemini-space).
