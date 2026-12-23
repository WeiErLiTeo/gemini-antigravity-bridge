<div align="center">

# gemini-antigravity-bridge

**用于将远程 MCP 客户端连接至本地工作区的 MCP 服务端、Antigravity 扩展与 Cloudflare Pages 固定入口代理。**

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.19-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Protocol](https://img.shields.io/badge/MCP-StreamableHTTP-2563EB)](https://modelcontextprotocol.io/)
[![Database](https://img.shields.io/badge/SQLite-node%3Asqlite-003B57?logo=sqlite&logoColor=white)](https://nodejs.org/api/sqlite.html)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-64748B)](#运行要求)
[![License: MIT](https://img.shields.io/badge/License-MIT-F59E0B)](./LICENSE)

[English](./README.md) | **简体中文**

</div>

---

## 简介

`gemini-antigravity-bridge` 基于 [cunninghamcard-bit/gemini-space](https://github.com/cunninghamcard-bit/gemini-space)（MIT 协议）扩展，面向 Google Gemini Web 以及 Hermes Agent、Claude Code、Cursor 等支持 StreamableHTTP 的远程 MCP 客户端。

除提供本地文件读写与命令行工具外，本项目还支持将远程会话直接写入 Antigravity 原生 SQLite 对话数据库、自动注入本地工作区规则与技能，并附带 Cloudflare Pages + KV 反向代理以保持固定的公网访问入口。

## 架构与运行机制

```mermaid
flowchart LR
    Client["远程 MCP 客户端\n(Gemini Web / Hermes / Cursor)"]
    CF["Cloudflare Pages 代理\n(functions/[[path]].js + TUNNEL_KV)"]
    Tunnel["Cloudflare Tunnel\n(HTTP/2)"]
    MCP["本地 Express 5 服务\n127.0.0.1:7676 (/mcp)"]
    Bridge["AgyBridge & Code Mode\n(node:vm + 后台任务管理)"]
    DB["SQLite & Protobuf 同步\n(node:sqlite -> Antigravity .db)"]
    Ext["Antigravity 扩展\n(gemini-mirror 经 /local-mirror)"]

    Client -- "HTTPS (OAuth 2.1 / Bearer)" --> CF
    CF -- "动态查询 KV 源站" --> Tunnel
    Tunnel --> MCP
    MCP --> Bridge
    Bridge --> DB
    MCP -- "仅限本机回环 (SSE + REST)" --> Ext
    Ext -. "读取与展示" .-> DB
```

### 核心机制说明

1. **固定入口代理（`cf-pages-proxy/`）**：客户端只需配置一次固定地址 `https://<project>.pages.dev/mcp`。本地每次启动隧道后，脚本携带 `ADMIN_SECRET` 调用 `/__set_origin` 更新 `TUNNEL_KV` 中的后端地址，代理层自动透传请求并补全 `x-forwarded-host` / `x-forwarded-proto`。
2. **MCP 传输与鉴权（`/mcp`）**：基于 Express 5 与官方 `@modelcontextprotocol/sdk` 实现 StreamableHTTP 传输，同时支持 OAuth 2.1（适配 Gemini Web）与 Bearer `ownerToken` 鉴权（适配 Hermes Agent 等客户端）。
3. **长任务托管与 Code Mode**：
   - `run_command` 服务端默认同步等待最长 **45 秒**；超时未结束的命令自动转为后台任务，可通过 `manage_task`（`list` / `status` / `send_input` / `kill`）管理，完成通知会自动附带在后续工具返回中。
   - `execute` 在本地 `node:vm` 沙箱中执行异步 JavaScript，可在单次 MCP 往返内批量编排多个 `tools.*` 调用（单脚本最多 64 次调用、最多 6 个并发任务、最长运行 5 分钟），配合 `poll_execution` 与 `cancel_execution` 控制进度。
4. **Antigravity 原生数据库同步（`src/agy-db-sync.ts`）**：
   - 直接使用 Node.js 22+ 内置的 `node:sqlite`（`DatabaseSync`），无需编译 `better-sqlite3` 等原生 C++ 依赖。
   - 内置零依赖 Protobuf 编解码器，将远程对话内容、思考摘要与工具记录直接写入 Antigravity 原生 SQLite 对话文件（`~/.gemini/antigravity-app/conversations/*.db`）、摘要库（`conversation_summaries.db`）、索引文件（`agyhub_summaries_proto.pb`）以及 Markdown 归档（`brain/<id>/gemini_proxy_history.md`）。
5. **规则与技能同步（`src/agy-bridge.ts`、`src/skills.ts`）**：
   - 启动时自动扫描 `~/.gemini/config/rules/*.md` 与 `~/.gemini/config/skills/`，在 MCP 指令长度预算内注入精简摘要。
6. **仅限本机回环的扩展接口（`/local-mirror/*`）**：
   - 严格校验请求来源为直接 `127.0.0.1` / `::1`，显式拒绝携带 `cf-connecting-ip`、`cf-ray`、`x-forwarded-for`、`x-forwarded-host` 等代理头的请求。
   - 为 `extensions/gemini-mirror`（v5.4.1）提供 SSE 实时状态推送、脱敏日志查看、服务重启控制与本地文件预览（`/local-mirror/file?path=<绝对路径>`，默认仅允许 `$HOME` 目录，可通过 `LOCAL_MIRROR_EXTRA_ROOTS` 扩展）。

## 暴露的 MCP 工具

| 分类 | 工具名 | 说明 |
| :--- | :--- | :--- |
| **文件系统** | `read_file` | 读取文本文件（单次最多 800 行 / 46 KB）或图片、PDF、音视频等二进制文件。 |
| **文件系统** | `write_file` | 创建、覆盖或追加写入文件，内置按路径串行写锁。 |
| **文件系统** | `edit_file` | 对现有文件执行精确字符串替换。 |
| **命令与任务** | `run_command` | 执行本地 Shell 命令，支持 45 秒同步等待与后台任务自动接管。 |
| **命令与任务** | `manage_task` | 查看后台任务列表与日志、发送标准输入或终止任务。 |
| **Code Mode** | `execute`、`poll_execution`、`cancel_execution` | 在 `node:vm` 中批量执行异步 JS 脚本，减少远程往返次数。 |
| **对话镜像** | `mirror_create_chat`、`mirror_append_message` | 新建 Antigravity 原生会话，或按 UUID 追加写入已有会话。 |

## 支持的客户端

| 客户端 | 传输协议 | 鉴权方式 | 接入说明 |
| :--- | :--- | :--- | :--- |
| **Google Gemini Web** | StreamableHTTP（`/mcp`） | OAuth 2.1 | 在自定义 MCP 连接器中填写 `https://<project>.pages.dev/mcp` 并授权。 |
| **Hermes Agent** | StreamableHTTP（`/mcp`） | Bearer Token 或 OAuth | 在 `~/.hermes/config.yaml` 的 `mcp_servers` 下配置远程 URL 与请求头。 |
| **Claude Code / Cursor** | StreamableHTTP（`/mcp`） | Bearer Token / `mcp-remote` | 直接指向 `/mcp` 地址即可接入。 |

## 目录结构

```text
.
├── src/                         # TypeScript MCP 服务端、Code Mode、SQLite/Protobuf 同步与回环路由
├── bin/                         # CLI 入口（`gemini-space` / `devspace`）
├── extensions/gemini-mirror/    # Antigravity 侧边栏状态、日志与本地文件预览扩展（v5.4.1）
├── cf-pages-proxy/              # Cloudflare Pages Functions + KV 固定入口代理与部署脚本
└── scripts/start-mcp.example.sh # 本地服务 + cloudflared + KV 源站同步启动示例脚本
```

## 运行要求

- **操作系统**：macOS / Linux / Windows
- **Node.js**：`>= 22.19 < 27` *（需支持内置 `node:sqlite`）*
- **包管理器**：`pnpm`（或 `npm`）
- **隧道工具** *（远程访问时可选）*：`cloudflared`

## 快速开始

### 1. 安装依赖并构建

```bash
pnpm install
pnpm build
```

### 2. 初始化并启动服务

```bash
node dist/cli.js init
node dist/cli.js serve
```

默认监听 `http://127.0.0.1:7676`：

- `/mcp` — StreamableHTTP MCP 入口
- `/healthz` — 健康检查接口
- `/local-mirror/*` — 仅限本机回环的镜像接口、脱敏日志与 `/local-mirror/file?path=<绝对路径>`

> 如需允许 `/local-mirror/file` 访问 `$HOME` 以外的目录，可设置环境变量 `LOCAL_MIRROR_EXTRA_ROOTS=/path/a,/path/b`。

### 3. 部署 Cloudflare Pages 固定代理 *（可选）*

1. 在 Cloudflare Pages 创建项目，绑定 KV 命名空间 `TUNNEL_KV`，并配置环境变量 `ADMIN_SECRET`。
2. 部署 `cf-pages-proxy/`：
   ```bash
   cd cf-pages-proxy
   CF_ACCOUNT="<account_id>" CF_EMAIL="<email>" CF_KEY="<api_key>" CF_PROJECT="<project_name>" node deploy.mjs
   ```
3. 参考 `scripts/start-mcp.example.sh` 启动 `cloudflared` 与 `node dist/cli.js serve`，并向 `POST https://<project>.pages.dev/__set_origin` 同步最新隧道地址。

### 4. 客户端配置示例

#### Hermes Agent（`~/.hermes/config.yaml`）
```yaml
mcp_servers:
  antigravity:
    url: "https://<your-project>.pages.dev/mcp"
    headers:
      Authorization: "Bearer ${AGY_MCP_TOKEN}"
    timeout: 180
    connect_timeout: 60
```

#### Antigravity 扩展
将 `extensions/gemini-mirror` 复制到 Antigravity 扩展目录并重载窗口即可。

## 安全机制

- `/mcp` 必须通过 OAuth 2.1 或本地 `~/.devspace/auth.json`（权限 `0600`）中的 `ownerToken` 鉴权。
- `/local-mirror/*` 拒绝所有经反向代理转发的外部请求，仅放行本机回环访问。
- `cf-pages-proxy` 的源站更新接口 `/__set_origin` 受 `Authorization: Bearer <ADMIN_SECRET>` 保护。

## 开源协议

本项目采用 [MIT License](./LICENSE)，基于 [cunninghamcard-bit/gemini-space](https://github.com/cunninghamcard-bit/gemini-space) 扩展并保留原始版权声明。
