# ColabDeck

[简体中文](./README.md) | [English](./README.en.md)

ColabDeck is a local Web & Electron desktop workbench for managing Google Colab runtimes, multi-account CCU quotas, interactive terminals, bidirectional file synchronization, training telemetry, and AI agent automation via MCP.

---

## Key Features

- **Multi-Account Management & Local Encryption**: Loopback OAuth2 + PKCE browser login, seamless active account switching, and isolated `invalid_grant` re-auth handling. All OAuth tokens and secrets are encrypted at rest with **AES-256-GCM** (`CredentialVault`) in local SQLite.
- **Runtime Lifecycle & CCU Quota Monitoring**: Launch, keep-alive, and release GPU/TPU/CPU Colab runtimes across multiple accounts while tracking CCU balance, burn rate, and eligible accelerators.
- **Resilient Interactive Terminal (xterm.js)**: Built-in `TerminalBridge` supporting per-tab session isolation, terminal query/auto-response sanitization, and transparent upstream reconnect with token refresh on transient drops.
- **Google Drive & Local Directory Sync**: Integrated file manager dock for browsing Colab SSD and mounted Google Drive, previewing/editing remote text files, chunked tar.gz uploads, directory downloads, and local folder synchronization.
- **Telemetry & Background Training Watch**: Real-time GPU memory/temperature/power/utilization, RAM, disk, and CUDA process monitoring via Helper Kernel, plus PID termination, background command execution, and training watch.
- **Compute Usage Ledger**: Tracks runtime sessions and CCU usage per account with ledger inspection and export.
- **Electron Desktop & MCP Bridge**: System tray background daemon, native notifications, and a stdio MCP Server (20 tools) for AI coding assistants such as Codex.

---

## Architecture

This repository is a `pnpm` workspace monorepo:

| Package | Path | Description |
| --- | --- | --- |
| `@colab-deck/shared` | `packages/shared` | Shared TypeScript types, Zod schemas, and SSE event contracts |
| `@colab-deck/server` | `packages/server` | Fastify HTTP/WebSocket backend, encrypted SQLite store, Colab v1/v2 clients, terminal bridge, and sync services |
| `@colab-deck/web` | `packages/web` | React 19 + Vite + Tailwind CSS v4 + xterm.js + Recharts workbench UI |
| `@colab-deck/desktop` | `packages/desktop` | Electron shell, system tray daemon, esbuild bundler, and MCP stdio bridge |

---

## Requirements

- **Node.js**: `>= 22.0.0` (**Node.js 24+** recommended; uses built-in `node:sqlite`)
- **pnpm**: `11.x` (via `corepack enable` or `npm install -g pnpm`)

---

## Quick Start

### 1. Install Dependencies

```bash
pnpm install
```

### 2. Configure Environment Variables

Copy `.env.example` to `.env`:

```bash
cp .env.example .env
```

Available environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `COLAB_DECK_PORT` | `3845` | Backend HTTP/WebSocket port |
| `COLAB_DECK_DATA_DIR` | Local app data dir | Directory for `colab-deck.db` and `master.key` |
| `COLAB_OAUTH_CLIENT_ID` | Empty | Google OAuth 2.0 Client ID (required for Live mode; can also be saved encrypted via Settings API) |
| `COLAB_OAUTH_CLIENT_SECRET` | Empty | Google OAuth 2.0 Client Secret (required for Live mode) |
| `COLAB_MOCK` | `0` | Set to `1` to enable offline Mock mode without Google credentials |

### 3. Run in Development or Production Mode

- **Offline Mock Mode (no Google OAuth credentials required)**:

```bash
COLAB_MOCK=1 pnpm --filter @colab-deck/shared build && COLAB_MOCK=1 pnpm dev:server
```

In a second terminal, start the Vite dev server:

```bash
pnpm dev:web
```

Open `http://127.0.0.1:5173`.

- **Production Build & Single-Port Start**:

```bash
pnpm build
pnpm start
```

On Windows, you can also run `scripts\dev.cmd` (dev mode) or `scripts\start.cmd` (build and start).

### 4. Desktop App & Windows Installer

```bash
# Build all packages and bundle Electron main / MCP bridge
pnpm build:desktop

# Launch Electron desktop workbench locally
pnpm --filter @colab-deck/desktop dev

# Package Windows NSIS installer into release/
pnpm pack:exe
```

---

## MCP / Codex Integration

`@colab-deck/desktop` bundles `mcp-bridge.cjs` (a stdio MCP Server built on `@modelcontextprotocol/sdk`), with automatic daemon discovery and configuration sync via `/api/codex/sync`.

Exposed MCP tools:
- **Accounts & Status**: `get_workbench_status`, `list_accounts_and_specs`, `activate_account`, `start_google_login`
- **Runtimes & Telemetry**: `connect_runtime`, `disconnect_runtime`, `get_telemetry`, `kill_process`
- **Terminal & Training**: `terminal_send`, `terminal_read`, `exec_background`, `watch_training`
- **Drive & File Sync**: `mount_drive`, `continue_drive_auth`, `upload_local_path`, `download_to_local_path`, `list_remote_files`, `read_remote_file`, `write_remote_file`, `mutate_remote_path`

---

## Verification Commands

```bash
# Typecheck all packages
pnpm typecheck

# Run unit & integration tests (Vitest)
pnpm test

# Build all packages
pnpm build
```

---

## Security Notes

- Never commit `.env`, `*.db`, `master.key`, or real OAuth client secrets (all excluded by `.gitignore`).
- The local server binds to `127.0.0.1` and enforces loopback `Host` / `Origin` checks.

---

## License

Released under the [MIT License](./LICENSE).
