import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AccountStatus,
  AccountSummary,
  AppSettings,
  CcuInfo,
  UsageSession,
} from '@colab-deck/shared';
import type { ServerConfig } from '../config.js';
import { CredentialVault, maskSecret } from './crypto.js';

export interface StoredOAuthTokens {
  accessToken: string;
  refreshToken: string;
  expiryDate: number;
  tokenType?: string;
  idToken?: string;
  oauthClientId?: string;
  oauthClientSecret?: string;
}

export interface StoredOAuthSecrets {
  colabClientId: string;
  colabClientSecret: string;
}

export interface AccountRow {
  id: string;
  email: string;
  name: string;
  avatar_url: string | null;
  scopes_json: string;
  encrypted_tokens: string;
  status: AccountStatus;
  status_message: string | null;
  is_active: number;
  last_ccu_json: string | null;
  updated_at: string;
}

export interface ManagedRuntimeRow {
  runtime_id: string;
  account_id: string;
  label: string;
  variant: string;
  accelerator: string;
  shape: string;
  endpoint: string;
  base_url: string;
  encrypted_proxy_token: string;
  token_expiry: string;
  drive_mounted: number;
  created_at: string;
}

interface PersistedSettingsPayload {
  mockMode: boolean;
  ccuPollIntervalSec: number;
  telemetryIntervalSec: number;
  encryptedOAuthSecrets?: string;
}

export class ColabDeckDb {
  readonly db: DatabaseSync;
  readonly vault: CredentialVault;
  private readonly config: ServerConfig;

  constructor(config: ServerConfig) {
    this.config = config;
    fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
    this.vault = new CredentialVault(config.masterKeyPath);
    this.db = new DatabaseSync(config.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
    this.seedDefaults();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        avatar_url TEXT,
        scopes_json TEXT NOT NULL,
        encrypted_tokens TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        status_message TEXT,
        is_active INTEGER NOT NULL DEFAULT 0,
        last_ccu_json TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS managed_runtimes (
        runtime_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        label TEXT NOT NULL,
        variant TEXT NOT NULL,
        accelerator TEXT NOT NULL,
        shape TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        base_url TEXT NOT NULL,
        encrypted_proxy_token TEXT NOT NULL,
        token_expiry TEXT NOT NULL,
        profile_id TEXT,
        drive_mounted INTEGER NOT NULL DEFAULT 0,
        guardrail_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS usage_sessions (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        account_email TEXT NOT NULL,
        runtime_id TEXT NOT NULL,
        accelerator TEXT NOT NULL,
        shape TEXT NOT NULL,
        profile_name TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        start_ccu REAL NOT NULL,
        end_ccu REAL,
        consumed_ccu REAL NOT NULL DEFAULT 0,
        stop_reason TEXT
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workbench_records (
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (kind, id)
      );
    `);
  }

  private seedDefaults(): void {
    const existingSettings = this.db
      .prepare('SELECT value_json FROM settings WHERE key = ?')
      .get('app_settings') as { value_json: string } | undefined;

    if (!existingSettings) {
      const secrets: StoredOAuthSecrets = {
        colabClientId: this.config.envColabClientId,
        colabClientSecret: this.config.envColabClientSecret,
      };
      const payload: PersistedSettingsPayload = {
        mockMode: this.config.initialMockMode,
        ccuPollIntervalSec: 60,
        telemetryIntervalSec: 5,
        encryptedOAuthSecrets: this.vault.encryptJson(secrets),
      };
      this.db
        .prepare('INSERT INTO settings (key, value_json) VALUES (?, ?)')
        .run('app_settings', JSON.stringify(payload));
    }

    if (this.config.initialMockMode) {
      this.seedMockDataIfEmpty();
    } else {
      const current = this.getPersistedSettingsPayload();
      if (current.mockMode) {
        this.db
          .prepare('INSERT OR REPLACE INTO settings (key, value_json) VALUES (?, ?)')
          .run('app_settings', JSON.stringify({ ...current, mockMode: false }));
      }
      this.db.prepare("DELETE FROM accounts WHERE id LIKE 'acct-mock-%'").run();
      this.db.prepare("DELETE FROM usage_sessions WHERE id LIKE 'sess-seed-%'").run();
    }
  }

  seedMockDataIfEmpty(): void {
    const accountCount = (
      this.db.prepare('SELECT COUNT(*) AS cnt FROM accounts').get() as { cnt: number }
    ).cnt;

    if (accountCount === 0) {
      const now = new Date().toISOString();
      const mockAccounts: Array<{
        id: string;
        email: string;
        name: string;
        isActive: boolean;
        ccu: CcuInfo;
      }> = [
        {
          id: 'acct-mock-proplus',
          email: 'alex.research@gmail.com',
          name: 'Alex Chen (Pro+)',
          isActive: true,
          ccu: {
            subscriptionTier: 'PRO_PLUS',
            paidComputeUnitsBalance: 418.6,
            consumptionRateHourly: 2.3,
            rateSource: 'live',
            estimatedHoursRemaining: 182.0,
            assignmentsCount: 1,
            eligibleAccelerators: ['A100', 'L4', 'T4', 'V5E1', 'V28', 'CPU'],
            fetchedAt: now,
          },
        },
        {
          id: 'acct-mock-pro',
          email: 'ml.lab.backup@gmail.com',
          name: 'ML Lab Backup (AI Pro)',
          isActive: false,
          ccu: {
            subscriptionTier: 'PRO',
            paidComputeUnitsBalance: 164.2,
            consumptionRateHourly: 0,
            rateSource: 'live',
            estimatedHoursRemaining: null,
            assignmentsCount: 0,
            eligibleAccelerators: ['A100', 'L4', 'T4', 'V5E1', 'CPU'],
            fetchedAt: now,
          },
        },
      ];

      for (const acct of mockAccounts) {
        const encryptedTokens = this.vault.encryptJson({
          accessToken: `mock-access-${acct.id}`,
          refreshToken: `mock-refresh-${acct.id}`,
          expiryDate: Date.now() + 3600_000,
        } satisfies StoredOAuthTokens);
        this.db
          .prepare(
            `INSERT INTO accounts (
              id, email, name, avatar_url, scopes_json, encrypted_tokens,
              status, status_message, is_active, last_ccu_json, updated_at
            ) VALUES (?, ?, ?, NULL, ?, ?, 'active', NULL, ?, ?, ?)`,
          )
          .run(
            acct.id,
            acct.email,
            acct.name,
            JSON.stringify(['profile', 'email', 'https://www.googleapis.com/auth/colaboratory']),
            encryptedTokens,
            acct.isActive ? 1 : 0,
            JSON.stringify(acct.ccu),
            now,
          );
      }
    }
  }

  private getPersistedSettingsPayload(): PersistedSettingsPayload {
    const row = this.db
      .prepare('SELECT value_json FROM settings WHERE key = ?')
      .get('app_settings') as { value_json: string };
    return JSON.parse(row.value_json) as PersistedSettingsPayload;
  }

  getOAuthSecrets(): StoredOAuthSecrets {
    const payload = this.getPersistedSettingsPayload();
    if (!payload.encryptedOAuthSecrets) {
      return {
        colabClientId: this.config.envColabClientId,
        colabClientSecret: this.config.envColabClientSecret,
      };
    }
    const stored = this.vault.decryptJson<Partial<StoredOAuthSecrets>>(
      payload.encryptedOAuthSecrets,
    );
    return {
      colabClientId: stored.colabClientId || this.config.envColabClientId,
      colabClientSecret: stored.colabClientSecret || this.config.envColabClientSecret,
    };
  }

  getSettings(): AppSettings {
    const payload = this.getPersistedSettingsPayload();
    const secrets = this.getOAuthSecrets();
    return {
      mockMode: payload.mockMode,
      colabOAuthConfigured: Boolean(secrets.colabClientId && secrets.colabClientSecret),
      colabOAuthClientIdMask: maskSecret(secrets.colabClientId),
      ccuPollIntervalSec: payload.ccuPollIntervalSec,
      telemetryIntervalSec: payload.telemetryIntervalSec,
    };
  }

  updateSettings(patch: {
    mockMode?: boolean;
    colabOAuthClientId?: string;
    colabOAuthClientSecret?: string;
    ccuPollIntervalSec?: number;
    telemetryIntervalSec?: number;
  }): AppSettings {
    const current = this.getPersistedSettingsPayload();
    const secrets = this.getOAuthSecrets();

    if (patch.colabOAuthClientId !== undefined) {
      secrets.colabClientId = patch.colabOAuthClientId.trim();
    }
    if (patch.colabOAuthClientSecret !== undefined) {
      secrets.colabClientSecret = patch.colabOAuthClientSecret.trim();
    }

    const next: PersistedSettingsPayload = {
      mockMode: patch.mockMode ?? current.mockMode,
      ccuPollIntervalSec: patch.ccuPollIntervalSec ?? current.ccuPollIntervalSec,
      telemetryIntervalSec: patch.telemetryIntervalSec ?? current.telemetryIntervalSec,
      encryptedOAuthSecrets: this.vault.encryptJson(secrets),
    };

    this.db
      .prepare('INSERT OR REPLACE INTO settings (key, value_json) VALUES (?, ?)')
      .run('app_settings', JSON.stringify(next));

    if (next.mockMode) {
      this.seedMockDataIfEmpty();
    }

    return this.getSettings();
  }

  listAccountRows(): AccountRow[] {
    const rows = this.db
      .prepare('SELECT * FROM accounts ORDER BY is_active DESC, updated_at DESC')
      .all() as unknown as AccountRow[];
    return rows.map((row) => ({ ...row }));
  }

  getAccountRow(id: string): AccountRow | null {
    const row = this.db
      .prepare('SELECT * FROM accounts WHERE id = ?')
      .get(id) as AccountRow | undefined;
    return row ? { ...row } : null;
  }

  getAccountRowByEmail(email: string): AccountRow | null {
    const row = this.db
      .prepare('SELECT * FROM accounts WHERE email = ?')
      .get(email) as AccountRow | undefined;
    return row ? { ...row } : null;
  }

  rowToAccountSummary(row: AccountRow): AccountSummary {
    return {
      id: row.id,
      email: row.email,
      name: row.name,
      avatarUrl: row.avatar_url,
      scopes: JSON.parse(row.scopes_json) as string[],
      status: row.status,
      statusMessage: row.status_message,
      isActive: row.is_active === 1,
      ccu: row.last_ccu_json ? (JSON.parse(row.last_ccu_json) as CcuInfo) : null,
      updatedAt: row.updated_at,
    };
  }

  upsertAccount(params: {
    id: string;
    email: string;
    name: string;
    avatarUrl?: string | null;
    scopes: string[];
    tokens: StoredOAuthTokens;
    status?: AccountStatus;
    statusMessage?: string | null;
    isActive?: boolean;
    ccu?: CcuInfo | null;
  }): AccountSummary {
    const now = new Date().toISOString();
    const encryptedTokens = this.vault.encryptJson(params.tokens);

    if (params.isActive) {
      this.db.prepare('UPDATE accounts SET is_active = 0').run();
    }

    const existing = this.getAccountRow(params.id) || this.getAccountRowByEmail(params.email);
    const id = existing ? existing.id : params.id;
    const isActiveNum = params.isActive !== undefined ? (params.isActive ? 1 : 0) : existing ? existing.is_active : 0;

    if (existing) {
      this.db
        .prepare(
          `UPDATE accounts SET
            name = ?, avatar_url = ?, scopes_json = ?, encrypted_tokens = ?,
            status = ?, status_message = ?, is_active = ?,
            last_ccu_json = COALESCE(?, last_ccu_json), updated_at = ?
           WHERE id = ?`,
        )
        .run(
          params.name,
          params.avatarUrl ?? existing.avatar_url,
          JSON.stringify(params.scopes),
          encryptedTokens,
          params.status ?? 'active',
          params.statusMessage ?? null,
          isActiveNum,
          params.ccu !== undefined ? (params.ccu ? JSON.stringify(params.ccu) : null) : null,
          now,
          id,
        );
    } else {
      const hasAnyActive = (
        this.db.prepare('SELECT COUNT(*) AS cnt FROM accounts WHERE is_active = 1').get() as { cnt: number }
      ).cnt > 0;
      const activeFlag = params.isActive !== undefined ? (params.isActive ? 1 : 0) : hasAnyActive ? 0 : 1;

      this.db
        .prepare(
          `INSERT INTO accounts (
            id, email, name, avatar_url, scopes_json, encrypted_tokens,
            status, status_message, is_active, last_ccu_json, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          params.email,
          params.name,
          params.avatarUrl ?? null,
          JSON.stringify(params.scopes),
          encryptedTokens,
          params.status ?? 'active',
          params.statusMessage ?? null,
          activeFlag,
          params.ccu ? JSON.stringify(params.ccu) : null,
          now,
        );
    }

    const updated = this.getAccountRow(id)!;
    return this.rowToAccountSummary(updated);
  }

  getAccountTokens(accountId: string): StoredOAuthTokens {
    const row = this.getAccountRow(accountId);
    if (!row) {
      throw new Error(`Account not found: ${accountId}`);
    }
    return this.vault.decryptJson<StoredOAuthTokens>(row.encrypted_tokens);
  }

  updateAccountTokens(accountId: string, tokens: StoredOAuthTokens): void {
    const encrypted = this.vault.encryptJson(tokens);
    this.db
      .prepare('UPDATE accounts SET encrypted_tokens = ?, status = ?, status_message = NULL, updated_at = ? WHERE id = ?')
      .run(encrypted, 'active', new Date().toISOString(), accountId);
  }

  updateAccountStatus(accountId: string, status: AccountStatus, statusMessage: string | null): void {
    this.db
      .prepare('UPDATE accounts SET status = ?, status_message = ?, updated_at = ? WHERE id = ?')
      .run(status, statusMessage, new Date().toISOString(), accountId);
  }

  updateAccountCcu(accountId: string, ccu: CcuInfo): void {
    this.db
      .prepare('UPDATE accounts SET last_ccu_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(ccu), new Date().toISOString(), accountId);
  }

  setActiveAccount(accountId: string): void {
    const target = this.getAccountRow(accountId);
    if (!target) {
      throw new Error(`Account not found: ${accountId}`);
    }
    this.db.prepare('UPDATE accounts SET is_active = 0').run();
    this.db
      .prepare('UPDATE accounts SET is_active = 1, updated_at = ? WHERE id = ?')
      .run(new Date().toISOString(), accountId);
  }

  deleteAccount(accountId: string): void {
    const target = this.getAccountRow(accountId);
    if (!target) return;
    this.db.prepare('DELETE FROM accounts WHERE id = ?').run(accountId);
    if (target.is_active === 1) {
      const next = this.db
        .prepare('SELECT id FROM accounts ORDER BY updated_at DESC LIMIT 1')
        .get() as { id: string } | undefined;
      if (next) {
        this.setActiveAccount(next.id);
      }
    }
  }

  saveManagedRuntime(params: {
    runtimeId: string;
    accountId: string;
    label: string;
    variant: string;
    accelerator: string;
    shape: string;
    endpoint: string;
    baseUrl: string;
    proxyToken: string;
    tokenExpiry: string;
    driveMounted: boolean;
    createdAt: string;
  }): void {
    const encryptedToken = this.vault.encryptJson({ token: params.proxyToken });
    this.db
      .prepare(
        `INSERT OR REPLACE INTO managed_runtimes (
          runtime_id, account_id, label, variant, accelerator, shape, endpoint,
          base_url, encrypted_proxy_token, token_expiry, profile_id,
          drive_mounted, guardrail_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, '{}', ?)`,
      )
      .run(
        params.runtimeId,
        params.accountId,
        params.label,
        params.variant,
        params.accelerator,
        params.shape,
        params.endpoint,
        params.baseUrl,
        encryptedToken,
        params.tokenExpiry,
        params.driveMounted ? 1 : 0,
        params.createdAt,
      );
  }

  listManagedRuntimeRows(): ManagedRuntimeRow[] {
    const rows = this.db
      .prepare('SELECT * FROM managed_runtimes ORDER BY created_at DESC')
      .all() as unknown as ManagedRuntimeRow[];
    return rows.map((r) => ({ ...r }));
  }

  getManagedRuntimeRow(runtimeId: string): ManagedRuntimeRow | null {
    const row = this.db
      .prepare('SELECT * FROM managed_runtimes WHERE runtime_id = ?')
      .get(runtimeId) as ManagedRuntimeRow | undefined;
    return row ? { ...row } : null;
  }

  getRuntimeProxyToken(runtimeId: string): string | null {
    const row = this.getManagedRuntimeRow(runtimeId);
    if (!row) return null;
    const decrypted = this.vault.decryptJson<{ token: string }>(row.encrypted_proxy_token);
    return decrypted.token;
  }

  updateRuntimeProxyToken(runtimeId: string, proxyToken: string, tokenExpiry: string): void {
    const encryptedToken = this.vault.encryptJson({ token: proxyToken });
    this.db
      .prepare('UPDATE managed_runtimes SET encrypted_proxy_token = ?, token_expiry = ? WHERE runtime_id = ?')
      .run(encryptedToken, tokenExpiry, runtimeId);
  }

  updateRuntimeDriveMounted(runtimeId: string, mounted: boolean): void {
    this.db
      .prepare('UPDATE managed_runtimes SET drive_mounted = ? WHERE runtime_id = ?')
      .run(mounted ? 1 : 0, runtimeId);
  }

  deleteManagedRuntime(runtimeId: string): void {
    this.db.prepare('DELETE FROM managed_runtimes WHERE runtime_id = ?').run(runtimeId);
  }

  insertUsageSession(session: UsageSession): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO usage_sessions (
          id, account_id, account_email, runtime_id, accelerator, shape,
          profile_name, started_at, ended_at, start_ccu, end_ccu, consumed_ccu, stop_reason
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.id,
        session.accountId,
        session.accountEmail,
        session.runtimeId,
        session.accelerator,
        session.shape,
        session.startedAt,
        session.endedAt,
        session.startCcu,
        session.endCcu,
        session.consumedCcu,
        session.stopReason,
      );
  }

  listUsageSessions(limit = 200): UsageSession[] {
    const rows = this.db
      .prepare('SELECT * FROM usage_sessions ORDER BY started_at DESC LIMIT ?')
      .all(limit) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      accountId: String(r.account_id),
      accountEmail: String(r.account_email),
      runtimeId: String(r.runtime_id),
      accelerator: r.accelerator as UsageSession['accelerator'],
      shape: r.shape as UsageSession['shape'],
      startedAt: String(r.started_at),
      endedAt: r.ended_at ? String(r.ended_at) : null,
      startCcu: Number(r.start_ccu),
      endCcu: r.end_ccu !== null && r.end_ccu !== undefined ? Number(r.end_ccu) : null,
      consumedCcu: Number(r.consumed_ccu),
      stopReason: r.stop_reason ? String(r.stop_reason) : null,
    }));
  }

  getActiveSessionForRuntime(runtimeId: string): UsageSession | null {
    const row = this.db
      .prepare('SELECT * FROM usage_sessions WHERE runtime_id = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1')
      .get(runtimeId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      accountId: String(row.account_id),
      accountEmail: String(row.account_email),
      runtimeId: String(row.runtime_id),
      accelerator: row.accelerator as UsageSession['accelerator'],
      shape: row.shape as UsageSession['shape'],
      startedAt: String(row.started_at),
      endedAt: null,
      startCcu: Number(row.start_ccu),
      endCcu: null,
      consumedCcu: Number(row.consumed_ccu),
      stopReason: null,
    };
  }

  closeUsageSession(params: {
    runtimeId: string;
    endedAt: string;
    endCcu: number | null;
    consumedCcu: number;
    stopReason: string;
  }): void {
    this.db
      .prepare(
        `UPDATE usage_sessions
         SET ended_at = ?, end_ccu = ?, consumed_ccu = ?, stop_reason = ?
         WHERE runtime_id = ? AND ended_at IS NULL`,
      )
      .run(params.endedAt, params.endCcu, params.consumedCcu, params.stopReason, params.runtimeId);
  }
}
