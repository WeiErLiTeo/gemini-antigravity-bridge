<div align="center">

# gemini-antigravity-bridge

**用于将 Google Gemini Web 连接至本地 Antigravity 工作区的 MCP 服务端、Antigravity 扩展与 Cloudflare Pages 固定入口代理。**

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.19-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Protocol](https://img.shields.io/badge/MCP-StreamableHTTP-2563EB)](https://modelcontextprotocol.io/)
[![Database](https://img.shields.io/badge/SQLite-node%3Asqlite-003B57?logo=sqlite&logoColor=white)](https://nodejs.org/api/sqlite.html)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-64748B)](#运行要求)
[![License: MIT](https://img.shields.io/badge/License-MIT-F59E0B)](./LICENSE)

[English](./README.md) | **简体中文**

</div>

---

## 简介

`gemini-antigravity-bridge` 基于 [cunninghamcard-bit/gemini-space](https://github.com/cunninghamcard-bit/gemini-space)（MIT 协议）扩展，用于将 **Google Gemini Web**（基于 MCP StreamableHTTP + OAuth 2.1）连接到本地工作区与 Antigravity 环境。

除提供本地文件读写、命令行长任务托管与 Code Mode 批处理外，本项目还支持将远程会话按会话隔离写入 Antigravity 原生 SQLite 对话数据库、通过 `agy_get_context` 实时读取用户规则与已启用插件技能，并附带 Cloudflare Pages + KV 固定入口代理。

## 架构与运行机制

```mermaid
flowchart LR
    Client["Google Gemini Web\n(MCP StreamableHTTP)"]
    CF["Cloudflare Pages 代理\n(functions/[[path]].js + TUNNEL_KV)"]
    Tunnel["Cloudflare Tunnel\n(固定 Named / 临时 Quick · HTTP/2)"]
    MCP["本地 Express 5 服务\n127.0.0.1:7676 (/mcp)"]
    Bridge["AgyBridge、上下文工具与 Code Mode\n(node:vm + 后台任务管理)"]
    DB["SQLite & Protobuf 同步\n(node:sqlite -> Antigravity .db)"]
    Ext["Antigravity 扩展\n(gemini-mirror v5.5.0)"]

    Client -- "HTTPS (OAuth 2.1 / Bearer)" --> CF
    CF -- "动态查询 KV 源站" --> Tunnel
    Tunnel --> MCP
    MCP --> Bridge
    Bridge --> DB
    MCP -- "仅限本机同源回环 (SSE + REST)" --> Ext
    Ext -. "读取与展示" .-> DB
```

### 核心机制说明

1. **固定入口代理（`cf-pages-proxy/`）**：远程端只需配置一次固定地址 `https://<project>.pages.dev/mcp`。本地启动隧道（支持多连接冗余的 **Named 固定隧道** 与 **Quick 临时隧道**）后，脚本携带 `ADMIN_SECRET` 调用 `/__set_origin` 更新 `TUNNEL_KV` 源站；上游断连时自动返回结构化 JSON `502`。
2. **MCP 传输与鉴权（`/mcp`）**：基于 Express 5 与官方 `@modelcontextprotocol/sdk` 实现 StreamableHTTP 传输，支持 OAuth 2.1（PKCE + Resource Indicator + 授权表单防爆破限速）及静态 Bearer `ownerToken` 鉴权。
3. **长任务托管与 Code Mode**：
   - `run_command` 服务端默认同步等待最长 **45 秒**；超时未结束的命令自动转为后台任务，可通过 `manage_task`（`list` / `status` / `send_input` / `kill`）管理，完成通知会自动附带在后续工具返回中。
   - `execute` 在本地 `node:vm` 环境中执行异步 JavaScript，支持在单次 MCP 往返内批量编排 `tools.*`（含 `tools.agy_get_context`，单脚本最多 64 次调用、最多 6 个并发任务、最长运行 5 分钟），配合 `poll_execution` 与 `cancel_execution` 控制进度。
4. **Antigravity 原生数据库同步（`src/agy-db-sync.ts`、`src/mirror-store.ts`）**：
   - 直接使用 Node.js 22+ 内置 `node:sqlite`（`DatabaseSync`），零原生 C++ 编译依赖。
   - 内置零依赖 Protobuf 编解码器，将远程对话内容、思考摘要与工具记录写入 Antigravity 原生 SQLite 对话文件（`~/.gemini/antigravity-app/conversations/*.db`）、摘要库（`conversation_summaries.db`）、索引文件（`agyhub_summaries_proto.pb`）以及 Markdown 归档（`brain/<id>/gemini_proxy_history.md`）。
   - **会话级工具暂存隔离**：按 `mcpSessionId` 隔离工具事件并在本轮最终回复到达时一次性闭环落盘，杜绝跨会话串台污染或尾随工具导致正文被折叠。
5. **实时规则、插件技能与配置读取（`src/agy-context-tool.ts`、`src/skills.ts`）**：
   - 按 15 秒缓存动态刷新 MCP 指令并严格控制总长度，防止云端截断。
   - 自动扫描用户技能（`~/.gemini/config/skills/`）与**已启用插件自带技能**（`~/.gemini/config/plugins/*/skills/`），自动遵循 `config.json` 的插件开关。
   - 新增 `agy_get_context` 工具，可免重启实时读取 `AGENTS.md`、`rules/*.md`、插件规则、任意技能 `SKILL.md` 及自动脱敏后的用户配置偏好。
6. **加固的本机回环扩展接口（`/local-mirror/*`）**：
   - 仅接受本机直接 `127.0.0.1` / `::1` 访问，显式拒绝携带 `cf-connecting-ip`、`cf-ray`、`x-forwarded-for`、`x-forwarded-host` 的代理请求；严格校验本地 `Origin` / `Referer` 白名单，并对 `/local-mirror/file` 强制执行敏感凭据文件黑名单与 `realpath` 校验。
   - 为 `extensions/gemini-mirror`（`v5.5.0`）提供 SSE 实时热重载提醒、全链路状态与抖动诊断面板、自动脱敏日志查看以及宿主前后台省电联动。

## 暴露的 MCP 工具

| 分类 | 工具名 | 说明 |
| :--- | :--- | :--- |
| **文件系统** | `read_file` | 读取文本文件（单次最多 800 行 / 46 KB）或图片、PDF、音视频等二进制文件。 |
| **文件系统** | `write_file` | 创建、覆盖或追加写入文件，内置按路径串行写锁。 |
| **文件系统** | `edit_file` | 对现有文件执行精确字符串替换。 |
| **命令与任务** | `run_command` | 执行本地 Shell 命令，支持 45 秒同步等待与后台任务自动接管。 |
| **命令与任务** | `manage_task` | 查看后台任务列表与日志、发送标准输入或终止任务。 |
| **Code Mode** | `execute`、`poll_execution`、`cancel_execution` | 在 `node:vm` 中批量执行异步 JS 脚本，减少远程往返次数。 |
| **实时上下文** | `agy_get_context` | 免重启实时读取用户规则、全部用户与插件技能（`SKILL.md`）、插件状态及脱敏配置。 |
| **对话镜像** | `mirror_create_chat`、`mirror_append_message` | 新建 Antigravity 原生会话，或按 UUID 追加写入已有会话。 |

## 已验证接入方式

| 组件 | 协议 | 鉴权方式 | 说明 |
| :--- | :--- | :--- | :--- |
| **Google Gemini Web** | StreamableHTTP（`/mcp`） | OAuth 2.1 | 在自定义 MCP 连接器中填写 `https://<project>.pages.dev/mcp`（或固定隧道域名）并完成授权。 |
| **Antigravity 扩展（`gemini-mirror`）** | 本地 REST + SSE（`/local-mirror/*`） | 本机回环 + 同源白名单 | 将 `extensions/gemini-mirror` 复制到 Antigravity 扩展目录并刷新加载。 |

> 服务端遵循标准 MCP StreamableHTTP 与 OAuth 2.1 / Bearer 规范，但当前仅对 Google Gemini Web 与配套 Antigravity 扩展进行了完整实测验证。

## 目录结构

```text
.
├── src/                         # TypeScript MCP 服务端、Code Mode、实时上下文工具、SQLite/Protobuf 同步与回环路由
├── bin/                         # CLI 入口（`gemini-space` / `devspace`）
├── extensions/gemini-mirror/    # Antigravity 状态面板、抖动诊断、脱敏日志与热重载扩展（v5.5.0）
├── cf-pages-proxy/              # Cloudflare Pages Functions + KV 固定入口代理与直接部署脚本
└── scripts/start-mcp.example.sh # 支持 Named 固定隧道与 Quick 临时隧道（HTTP/2）的参考启动脚本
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
- `/healthz` — 最小健康检查接口（`{"ok":true}`）
- `/web` — 仅限本机回环访问的活动监控面板
- `/local-mirror/*` — 仅限本机同源回环的镜像接口、脱敏日志与 `/local-mirror/file?path=<绝对路径>`

> 如需允许 `/local-mirror/file` 访问 `$HOME` 以外的非敏感目录，可设置环境变量 `LOCAL_MIRROR_EXTRA_ROOTS=/path/a,/path/b`。

### 3. 通过 Cloudflare Tunnel 与 Pages 固定代理暴露公网 *（可选）*

1. 在 Cloudflare Pages 创建项目，绑定 KV 命名空间 `TUNNEL_KV`，并配置环境变量 `ADMIN_SECRET`。
2. 部署 `cf-pages-proxy/`：
   ```bash
   cd cf-pages-proxy
   CF_ACCOUNT="<account_id>" CF_EMAIL="<email>" CF_KEY="<api_key>" CF_PROJECT="<project_name>" node deploy.mjs
   ```
3. 参考 `scripts/start-mcp.example.sh` 启动 `cloudflared`（推荐配置 `CF_TUNNEL_TOKEN` + `CF_TUNNEL_DOMAIN` 启用多连接冗余 **Named 固定隧道**，也可自动回退 Quick 临时隧道）与 `node dist/cli.js serve`，并向 `POST https://<project>.pages.dev/__set_origin` 同步最新源站。
4. 在 **Google Gemini Web** 中添加 `https://<project>.pages.dev/mcp` 并使用本地 `ownerToken` 完成 OAuth 授权。

### 4. 安装 Antigravity 扩展

将 `extensions/gemini-mirror` 复制到 Antigravity 扩展目录并重载即可使用。

## 安全机制

- `/mcp` 必须通过 OAuth 2.1（PKCE + 15 分钟失败限速）或本地 `~/.devspace/auth.json`（权限 `0600`）中的 `ownerToken` 鉴权。
- `/local-mirror/*` 与 `/web` 拒绝所有经反向代理转发的外部请求；`/local-mirror/*` 额外实施回环 `Origin`/`Referer` 校验与敏感文件（`.devspace/`、`.ssh/`、`.cf_tunnel*`、`.admin_secret`、`*.sqlite`、`*.pem`、`*.key`）读取黑名单。
- `/local-mirror/logs` 自动脱敏 JWT、Bearer Token、Cloudflare 密钥与 `OWNER` 密码。
- `cf-pages-proxy` 的源站更新接口 `/__set_origin` 受 `Authorization: Bearer <ADMIN_SECRET>` 保护。

## 开源协议

本项目采用 [MIT License](./LICENSE)，基于 [cunninghamcard-bit/gemini-space](https://github.com/cunninghamcard-bit/gemini-space) 扩展并保留原始版权声明。
