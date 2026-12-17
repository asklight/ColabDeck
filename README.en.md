# ColabDeck

[简体中文](./README.md) | [English](./README.en.md)

## Drive auto-mount in 1.2.0

In Accounts, select a Colab account and authorize Drive or import an rclone profile. Global sharing is optional. A managed runtime receives the Drive credentials, so enable this only for code you trust. See the [configuration guide in Chinese](./docs/google-cloud-setup.md) for fallback behavior, workspace verification and release checks.

ColabDeck is a local Web & Electron desktop workbench for managing Google Colab runtimes, multi-account CCU quotas, interactive terminals, bidirectional file synchronization, training telemetry, and AI agent automation via MCP.

---

## Key Features

- **Multi-Account Management & Local Encryption**: Loopback OAuth2 + PKCE browser login, seamless active account switching, and isolated `invalid_grant` re-auth handling. All OAuth tokens and secrets are encrypted at rest with **AES-256-GCM** (`CredentialVault`) in local SQLite.
- **Runtime Lifecycle & CCU Quota Monitoring**: Launch, keep-alive, and release GPU/TPU/CPU Colab runtimes across multiple accounts while tracking CCU balance, burn rate, and eligible accelerators.
- **Resilient Interactive Terminal (xterm.js)**: Built-in `TerminalBridge` supporting per-tab session isolation, terminal query/auto-response sanitization, and transparent upstream reconnect with token refresh on transient drops.
- **Google Drive & Local Directory Sync**: Integrated file manager dock for browsing Colab SSD and mounted Google Drive, previewing/editing remote text files, chunked tar.gz uploads, directory downloads, and local folder synchronization.
- **Telemetry & Background Training Watch**: Real-time GPU memory/temperature/power/utilization, RAM, disk, and CUDA process monitoring via Helper Kernel, plus PID termination, background command execution, and training watch.
- **Compute Usage Ledger**: Tracks runtime sessions and CCU usage per account with ledger inspection and export.
- **Electron Desktop & MCP Bridge** supports tray operation, desktop notifications and 34 tools over MCP stdio.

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
| `COLAB_OAUTH_CLIENT_ID` | Empty | Optional custom Google OAuth Desktop Client ID; leave both fields blank to use the bundled client, or save a custom pair encrypted via the Settings API |
| `COLAB_OAUTH_CLIENT_SECRET` | Empty | Optional custom Google OAuth Client Secret; must be configured together with the Client ID |
| `COLAB_MOCK` | `0` | Set to `1` to enable offline Mock mode without Google credentials |

**Add a real Google account**: start with `COLAB_MOCK=0`, click the Google sign-in button or **Add Account**, authorize in your system browser, and return to ColabDeck. Creating a Google Cloud project or entering Client ID/Secret is no longer required. Google's consent screen may identify the app as **Google Cloud SDK**: the bundled public desktop client is also distributed by the [official Google Colab CLI](https://github.com/googlecolab/google-colab-cli/blob/7370b25f953a3f9a29f925a85607359f2f05d749/src/colab_cli/oauth_config.json). ColabDeck keeps its local loopback callback, PKCE, and state validation, requesting only profile, email, and Colab scopes.

The desktop app uses the system proxy for sign-in, token refresh, and CCU requests. Balances come from Colab's session API; subscription tiers are shown as unknown when absent. Transient network failures receive a bounded retry while retaining the last balance, and login completion does not wait for a balance refresh. If the browser fails at `accounts.youtube.com`, check that your proxy route can reach this Google sign-in redirect host, then reopen the sign-in page using the link in ColabDeck.

To use your own OAuth app, configure both variables with a **Desktop app** client; an incomplete pair produces a configuration error. Each newly signed-in account stores its client alongside its encrypted tokens, so later global configuration changes do not break token refresh. Accounts created before this update use the current custom configuration on their first refresh: keep that configuration until they have refreshed, or sign in again. Google controls the availability of the bundled client; use a custom client if sign-in is restricted.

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
