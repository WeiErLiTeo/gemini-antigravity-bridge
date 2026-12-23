<div align="center">

# gemini-antigravity-bridge

**用于将远程 MCP 客户端连接至本地工作区的 MCP 服务、Antigravity 扩展与 Cloudflare Pages 固定代理套件。**

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.19-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Protocol](https://img.shields.io/badge/MCP-StreamableHTTP-2563EB)](https://modelcontextprotocol.io/)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-64748B)](#运行要求)
[![License: MIT](https://img.shields.io/badge/License-MIT-F59E0B)](./LICENSE)

[English](./README.md) | **简体中文**

</div>

---

## 简介

`gemini-antigravity-bridge` 基于 [cunninghamcard-bit/gemini-space](https://github.com/cunninghamcard-bit/gemini-space)（MIT 协议）扩展而来，面向 Google Gemini Web 以及 Hermes Agent、Claude、Cursor 等支持 StreamableHTTP 的远程 MCP 客户端。

它在提供本地文件与命令行工具的同时，支持将远程会话记录同步回 Antigravity 本地数据库，并通过 Cloudflare Pages 代理保持固定访问地址。

## 模块说明

| 模块 | 路径 | 说明 |
| :--- | :--- | :--- |
| **MCP 服务端** | `src/`、`bin/` | 基于 Express 5 的 StreamableHTTP MCP 服务，支持 OAuth 2.1 与 Bearer Token 鉴权，提供 `read_file`、`write_file`、`edit_file`、`run_command`、`manage_task` 与批量 JS 执行（`execute`）。 |
| **原生对话镜像** | `src/agy-db-sync.ts`、`src/mirror-router.ts` | 通过 `mirror_create_chat` / `mirror_append_message` 将远程对话和工具结果写入 Antigravity 本地 SQLite 对话库与 `brain/gemini_proxy_history.md`。 |
| **规则与技能同步** | `src/agy-bridge.ts`、`src/skills.ts` | 自动扫描 `~/.gemini/config/rules/*.md` 与 `~/.gemini/config/skills/`，生成精简指令注入给云端客户端。 |
| **Antigravity 扩展** | `extensions/gemini-mirror/` | 侧边栏状态扩展（v5.4.1），提供连接健康检测、脱敏日志查看、服务重启控制以及 `/local-mirror/file` 本地文件预览。 |
| **固定入口代理** | `cf-pages-proxy/` | Cloudflare Pages Functions + KV 反向代理模板，后端隧道地址变更时客户端无需修改 `https://<project>.pages.dev/mcp`。 |

## 运行要求

- **操作系统**：macOS / Linux / Windows
- **Node.js**：`>= 22.19 < 27`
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

服务默认监听 `http://127.0.0.1:7676`：

- `/mcp` — StreamableHTTP MCP 入口（支持 OAuth 2.1 与 `Authorization: Bearer <ownerToken>`）
- `/healthz` — 健康检查接口
- `/local-mirror/*` — 本地镜像状态、日志及 `/local-mirror/file?path=<绝对路径>`

> 如需允许 `/local-mirror/file` 访问 `$HOME` 以外的目录，可设置环境变量 `LOCAL_MIRROR_EXTRA_ROOTS=/path/a,/path/b`。

### 3. 部署 Cloudflare Pages 固定代理 *（可选）*

1. 在 Cloudflare Pages 创建项目，绑定 KV 命名空间 `TUNNEL_KV`，并配置环境变量 `ADMIN_SECRET`。
2. 部署 `cf-pages-proxy/`：
   ```bash
   cd cf-pages-proxy
   CF_ACCOUNT="<account_id>" CF_EMAIL="<email>" CF_KEY="<api_key>" CF_PROJECT="<project_name>" node deploy.mjs
   ```
3. 参考 `scripts/start-mcp.example.sh` 启动 `cloudflared` 与 `node dist/cli.js serve`，并通过 `POST https://<project>.pages.dev/__set_origin` 同步最新隧道地址。

### 4. 客户端接入

#### Gemini Web
在自定义 MCP 连接器中填写 `https://<your-project>.pages.dev/mcp` 并完成 OAuth 授权。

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

## 开源协议

本项目采用 [MIT License](./LICENSE)，基于 [cunninghamcard-bit/gemini-space](https://github.com/cunninghamcard-bit/gemini-space) 开发并保留原项目版权声明。
