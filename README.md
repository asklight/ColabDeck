# ColabDeck

[简体中文](./README.md) | [English](./README.en.md)

## 1.2.0 的 Google Drive 自动挂载

在账号管理中选择绑定范围，通过浏览器授权或导入 rclone 配置。新建受管实例时可自动挂载，跨账号共享需要手动开启。请先阅读[配置步骤和凭据使用范围](./docs/google-cloud-setup.md)。[项目工作区说明](./docs/PROJECT_WORKBENCH_UPGRADE.md)介绍同步、训练恢复和交付校验。

ColabDeck 是一个面向 Google Colab 算力管理、远程交互终端、双向文件同步、训练监控与 AI Agent（MCP）自动化的本地 Web / Electron 桌面工作台。

---

## 核心特性

- **多 Google 账号管理与本地加密存储**：支持 Loopback OAuth2 + PKCE 浏览器登录、多账号切换与 `invalid_grant` 状态隔离；所有 OAuth 令牌及凭据使用 **AES-256-GCM**（`CredentialVault`）加密保存在本地 SQLite 数据库中。
- **GPU / TPU / CPU 运行时管理与 CCU 监控**：统一管理多个 Colab Runtime（连接、保活、释放），实时轮询各账号的 CCU 余额、消耗速率与可用加速器规格。
- **稳定交互式终端（xterm.js）**：内置 `TerminalBridge`，支持多标签会话隔离、输出控制序列清洗以及上游瞬断时的自动令牌刷新与透明重连。
- **Google Drive 与本地目录双向同步**：提供独立文件管理器停靠栏，支持 Colab SSD 与已挂载 Google Drive 的浏览、文本预览/写入、打包上传（POSIX tar.gz）、文件夹下载与本地目录同步。
- **遥测监控与后台训练任务**：通过 Helper Kernel 与遥测服务实时采集 GPU 显存/温度/功耗/利用率、系统内存与 CUDA 训练进程，支持终止指定 PID、后台命令执行与训练状态追踪。
- **算力使用账本**：自动记录各账号和实例的运行时长与 CCU 消耗，支持账本查看与导出。
- **Electron 桌面端与 MCP Bridge** 支持托盘后台运行、桌面通知和 34 个 MCP 工具。

---

## 项目架构

本仓库采用 `pnpm` workspace monorepo 结构：

| 包名 | 路径 | 职责说明 |
| --- | --- | --- |
| `@colab-deck/shared` | `packages/shared` | 共享 TypeScript 类型定义、Zod 校验 Schema 与 SSE 事件契约 |
| `@colab-deck/server` | `packages/server` | Fastify HTTP/WebSocket 后端服务、SQLite 加密持久化、Colab v1/v2 客户端、终端桥接与同步服务 |
| `@colab-deck/web` | `packages/web` | React 19 + Vite + Tailwind CSS v4 + xterm.js + Recharts 前端工作台 |
| `@colab-deck/desktop` | `packages/desktop` | Electron 桌面外壳、托盘守护进程、esbuild 打包脚本与 MCP stdio Bridge |

---

## 环境要求

- **Node.js**：`>= 22.0.0`（推荐 **Node.js 24+**，后端使用 Node 内置 `node:sqlite`）
- **pnpm**：`11.x`（可通过 `corepack enable` 或 `npm install -g pnpm` 安装）

---

## 快速开始

### 1. 安装依赖

```bash
pnpm install
```

### 2. 配置环境变量

复制 `.env.example` 为 `.env`：

```bash
cp .env.example .env
```

环境变量说明：

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `COLAB_DECK_PORT` | `3845` | 后端服务监听端口 |
| `COLAB_DECK_DATA_DIR` | 系统本地应用数据目录 | SQLite 数据库（`colab-deck.db`）与主密钥（`master.key`）存储目录 |
| `COLAB_OAUTH_CLIENT_ID` | 空 | 可选自定义 Google OAuth Desktop Client ID；与 Secret 同时留空时使用内置客户端，也可通过设置接口加密保存 |
| `COLAB_OAUTH_CLIENT_SECRET` | 空 | 可选自定义 Google OAuth Client Secret，需与 Client ID 一起配置 |
| `COLAB_MOCK` | `0` | 设为 `1` 可启用离线 Mock 模式，无需 Google 账号即可体验全部工作台功能 |

**添加真实 Google 账号**：使用 `COLAB_MOCK=0` 启动后，点击“登录 Google 账号”或账号管理中的“添加账号”，在系统浏览器完成授权并返回即可，无需先在 Google Cloud Console 创建项目或填写 Client ID/Secret。Google 授权页面可能显示“Google Cloud SDK”；内置客户端与 [Google 官方 Colab CLI](https://github.com/googlecolab/google-colab-cli/blob/7370b25f953a3f9a29f925a85607359f2f05d749/src/colab_cli/oauth_config.json) 使用的公开桌面客户端相同。ColabDeck 保留本机回环回调、PKCE 与 state 校验，仅请求个人资料、邮箱和 Colab 权限。

桌面版的登录、令牌刷新和 CCU 查询使用系统代理。余额来自 Colab 的会话接口；接口未返回订阅套餐时显示“套餐未知”。网络错误会有限重试并保留上次余额，登录完成不会等待余额刷新。若浏览器在 `accounts.youtube.com` 报连接错误，需要检查当前代理线路对该 Google 登录跳转域名的连通性，再点“重新打开登录页”。

如需使用自己的 OAuth 应用，可同时配置上述两个变量（Desktop app 类型）；只填写其中一项会提示配置不完整。每个新登录账号会将所用客户端与令牌一起加密保存，后续修改全局客户端不影响这些账号刷新。升级前的账号会在首次刷新时沿用当前自定义配置，因此请保留原配置直到刷新完成，或重新登录账号。内置客户端的可用性受 Google 策略控制；登录被限制时可使用自定义客户端。

### 3. 启动开发或生产模式

- **离线 Mock 体验（无需 Google OAuth 凭据）**：

```bash
# Windows PowerShell
$env:COLAB_MOCK="1"; pnpm --filter @colab-deck/shared build; pnpm dev:server
```

另开终端启动前端开发服务器：

```bash
pnpm dev:web
```

然后访问 `http://127.0.0.1:5173`。

- **完整构建并以单端口启动**：

```bash
pnpm build
pnpm start
```

Windows 用户也可直接运行 `scripts\dev.cmd`（开发模式）或 `scripts\start.cmd`（构建后启动）。

### 4. 构建桌面端与 Windows 安装包

```bash
# 构建全量包及 Electron 主进程/MCP Bridge
pnpm build:desktop

# 启动本地 Electron 桌面应用
pnpm --filter @colab-deck/desktop dev

# 打包 Windows NSIS 安装程序（输出到 release/）
pnpm pack:exe
```

---

## MCP / Codex 集成

`@colab-deck/desktop` 内置 `mcp-bridge.cjs`（基于 `@modelcontextprotocol/sdk` 的 stdio MCP Server），可通过服务端的 `CodexIntegrationService`（`/api/codex/sync`）自动发现并写入配置。

暴露的 MCP 工具涵盖：
- **账号与状态**：`get_workbench_status`、`list_accounts_and_specs`、`activate_account`、`start_google_login`
- **运行时控制**：`connect_runtime`、`disconnect_runtime`、`get_telemetry`、`kill_process`
- **终端与训练**：`terminal_send`、`terminal_read`、`exec_background`、`watch_training`
- **Drive 与文件同步**：`mount_drive`、`continue_drive_auth`、`upload_local_path`、`download_to_local_path`、`list_remote_files`、`read_remote_file`、`write_remote_file`、`mutate_remote_path`

---

## 开发与测试命令

```bash
# 全量类型检查
pnpm typecheck

# 运行单元测试与集成测试（Vitest）
pnpm test

# 全量构建
pnpm build
```

---

## 安全提示

- 请勿将 `.env`、`*.db`、`master.key` 或真实的 OAuth 客户端密钥提交到版本控制中（默认已被 `.gitignore` 忽略）。
- 本地服务默认仅绑定 `127.0.0.1` 并校验 loopback `Host` / `Origin` 头。

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
