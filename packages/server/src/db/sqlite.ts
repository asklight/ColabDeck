import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AccountStatus,
  AccountSummary,
  AppSettings,
  CcuInfo,
  DriveCredentialSource,
  DriveCredentialSummary,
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
  driveClientId: string;
  driveClientSecret: string;
}

export interface StoredDriveCredentialPayload {
  source: DriveCredentialSource;
  remoteName: string;
  rcloneSectionIni: string;
  clientId?: string;
  clientSecret?: string;
  tokenJson?: string;
  rootFolderId?: string;
  teamDrive?: string;
}

export interface DriveCredentialRow {
  id: string;
  account_id: string | null;
  source: DriveCredentialSource;
  label: string;
  drive_email: string | null;
  remote_name: string;
  has_custom_client: number;
  is_default: number;
  status: 'active' | 'error';
  status_message: string | null;
  encrypted_payload: string;
  updated_at: string;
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

      CREATE TABLE IF NOT EXISTS drive_credentials (
        id TEXT PRIMARY KEY,
        account_id TEXT UNIQUE,
        source TEXT NOT NULL,
        label TEXT NOT NULL,
        drive_email TEXT,
        remote_name TEXT NOT NULL DEFAULT 'colabdeck_drive',
        has_custom_client INTEGER NOT NULL DEFAULT 0,
        is_default INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        status_message TEXT,
        encrypted_payload TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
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
        driveClientId: this.config.envDriveClientId,
        driveClientSecret: this.config.envDriveClientSecret,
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
        driveClientId: this.config.envDriveClientId,
        driveClientSecret: this.config.envDriveClientSecret,
      };
    }
    const stored = this.vault.decryptJson<Partial<StoredOAuthSecrets>>(
      payload.encryptedOAuthSecrets,
    );
    return {
      colabClientId: stored.colabClientId || this.config.envColabClientId,
      colabClientSecret: stored.colabClientSecret || this.config.envColabClientSecret,
      driveClientId: stored.driveClientId || this.config.envDriveClientId,
      driveClientSecret: stored.driveClientSecret || this.config.envDriveClientSecret,
    };
  }

  getSettings(): AppSettings {
    const payload = this.getPersistedSettingsPayload();
    const secrets = this.getOAuthSecrets();
    return {
      mockMode: payload.mockMode,
      colabOAuthConfigured: Boolean(secrets.colabClientId && secrets.colabClientSecret),
      colabOAuthClientIdMask: maskSecret(secrets.colabClientId),
      driveOAuthConfigured: Boolean(secrets.driveClientId && secrets.driveClientSecret),
      driveOAuthClientIdMask: maskSecret(secrets.driveClientId),
      ccuPollIntervalSec: payload.ccuPollIntervalSec,
      telemetryIntervalSec: payload.telemetryIntervalSec,
    };
  }

  updateSettings(patch: {
    mockMode?: boolean;
    colabOAuthClientId?: string;
    colabOAuthClientSecret?: string;
    driveOAuthClientId?: string;
    driveOAuthClientSecret?: string;
    ccuPollIntervalSec?: number;
    telemetryIntervalSec?: number;
  }): AppSettings {
    const current = this.getPersistedSettingsPayload();
    const secrets = this.getOAuthSecrets();
    if (patch.driveOAuthClientId !== undefined) secrets.driveClientId = patch.driveOAuthClientId.trim();
    if (patch.driveOAuthClientSecret !== undefined) secrets.driveClientSecret = patch.driveOAuthClientSecret.trim();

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

  rowToDriveCredentialSummary(row: DriveCredentialRow): DriveCredentialSummary {
    return {
      id: row.id,
      accountId: row.account_id,
      source: row.source,
      label: row.label,
      driveEmail: row.drive_email,
      remoteName: row.remote_name,
      hasCustomClient: row.has_custom_client === 1,
      isDefault: row.is_default === 1,
      status: row.status,
      statusMessage: row.status_message,
      updatedAt: row.updated_at,
    };
  }

  listDriveCredentials(): DriveCredentialSummary[] {
    const rows = this.db
      .prepare('SELECT * FROM drive_credentials ORDER BY is_default DESC, updated_at DESC')
      .all() as unknown as DriveCredentialRow[];
    return rows.map((row) => this.rowToDriveCredentialSummary(row));
  }

  getDriveCredentialRow(id: string): DriveCredentialRow | null {
    const row = this.db
      .prepare('SELECT * FROM drive_credentials WHERE id = ?')
      .get(id) as DriveCredentialRow | undefined;
    return row ? { ...row } : null;
  }

  getDriveCredentialByAccountId(accountId: string): DriveCredentialRow | null {
    const row = this.db
      .prepare('SELECT * FROM drive_credentials WHERE account_id = ?')
      .get(accountId) as DriveCredentialRow | undefined;
    return row ? { ...row } : null;
  }

  getUnscopedDriveCredentialRow(): DriveCredentialRow | null {
    const row = this.db
      .prepare('SELECT * FROM drive_credentials WHERE account_id IS NULL ORDER BY updated_at DESC LIMIT 1')
      .get() as DriveCredentialRow | undefined;
    return row ? { ...row } : null;
  }

  getDriveCredentialSummary(id: string): DriveCredentialSummary | null {
    const row = this.getDriveCredentialRow(id);
    return row ? this.rowToDriveCredentialSummary(row) : null;
  }

  getDriveCredentialPayload(id: string): StoredDriveCredentialPayload {
    const row = this.getDriveCredentialRow(id);
    if (!row) {
      throw new Error(`Drive credential not found: ${id}`);
    }
    return this.vault.decryptJson<StoredDriveCredentialPayload>(row.encrypted_payload);
  }

  resolveDriveCredentialForAccount(accountId: string): {
    summary: DriveCredentialSummary;
    payload: StoredDriveCredentialPayload;
  } | null {
    const accountRow = this.db
      .prepare('SELECT * FROM drive_credentials WHERE account_id = ? LIMIT 1')
      .get(accountId) as DriveCredentialRow | undefined;
    const targetRow =
      accountRow ??
      (this.db
        .prepare('SELECT * FROM drive_credentials WHERE is_default = 1 ORDER BY updated_at DESC LIMIT 1')
        .get() as DriveCredentialRow | undefined);
    if (!targetRow) {
      return null;
    }
    return {
      summary: this.rowToDriveCredentialSummary(targetRow),
      payload: this.vault.decryptJson<StoredDriveCredentialPayload>(targetRow.encrypted_payload),
    };
  }

  upsertDriveCredential(params: {
    id?: string;
    accountId: string | null;
    source: DriveCredentialSource;
    label: string;
    driveEmail?: string | null;
    remoteName: string;
    hasCustomClient: boolean;
    isDefault?: boolean;
    status?: 'active' | 'error';
    statusMessage?: string | null;
    payload: StoredDriveCredentialPayload;
  }): DriveCredentialSummary {
    const now = new Date().toISOString();
    const encrypted = this.vault.encryptJson(params.payload);

    const existing = params.accountId
      ? this.getDriveCredentialByAccountId(params.accountId)
      : this.getUnscopedDriveCredentialRow();
    const id = existing?.id ?? params.id ?? `drv-${crypto.randomUUID().slice(0, 12)}`;

    const isDefault = params.isDefault ?? (existing?.is_default === 1);

    if (isDefault) {
      this.db.prepare('UPDATE drive_credentials SET is_default = 0').run();
    }

    if (existing) {
      this.db
        .prepare(
          `UPDATE drive_credentials SET
            account_id = ?, source = ?, label = ?, drive_email = ?, remote_name = ?,
            has_custom_client = ?, is_default = ?, status = ?, status_message = ?,
            encrypted_payload = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          params.accountId,
          params.source,
          params.label,
          params.driveEmail ?? null,
          params.remoteName,
          params.hasCustomClient ? 1 : 0,
          isDefault ? 1 : 0,
          params.status ?? 'active',
          params.statusMessage ?? null,
          encrypted,
          now,
          id,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO drive_credentials (
            id, account_id, source, label, drive_email, remote_name,
            has_custom_client, is_default, status, status_message,
            encrypted_payload, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          params.accountId,
          params.source,
          params.label,
          params.driveEmail ?? null,
          params.remoteName,
          params.hasCustomClient ? 1 : 0,
          isDefault ? 1 : 0,
          params.status ?? 'active',
          params.statusMessage ?? null,
          encrypted,
          now,
        );
    }

    return this.getDriveCredentialSummary(id)!;
  }

  updateDriveCredentialMeta(
    id: string,
    patch: { label?: string; isDefault?: boolean; accountId?: string | null },
  ): DriveCredentialSummary | null {
    const existing = this.getDriveCredentialRow(id);
    if (!existing) return null;

    if (patch.accountId !== undefined && patch.accountId !== null) {
      const owner = this.getDriveCredentialByAccountId(patch.accountId);
      if (owner && owner.id !== id) {
        throw new Error(`Account ${patch.accountId} already has a dedicated Drive credential`);
      }
    }

    if (patch.isDefault === true) {
      this.db.prepare('UPDATE drive_credentials SET is_default = 0').run();
    }

    const nextLabel = patch.label !== undefined ? patch.label : existing.label;
    const nextIsDefault = patch.isDefault !== undefined ? (patch.isDefault ? 1 : 0) : existing.is_default;
    const nextAccountId = patch.accountId !== undefined ? patch.accountId : existing.account_id;
    const now = new Date().toISOString();

    this.db
      .prepare(
        `UPDATE drive_credentials
         SET label = ?, is_default = ?, account_id = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(nextLabel, nextIsDefault, nextAccountId, now, id);

    return this.getDriveCredentialSummary(id);
  }

  updateDriveCredentialStatus(id: string, status: 'active' | 'error', statusMessage: string | null): void {
    this.db
      .prepare('UPDATE drive_credentials SET status = ?, status_message = ?, updated_at = ? WHERE id = ?')
      .run(status, statusMessage, new Date().toISOString(), id);
  }

  updateDriveCredentialPayload(id: string, payload: StoredDriveCredentialPayload): void {
    const encrypted = this.vault.encryptJson(payload);
    this.db
      .prepare(
        `UPDATE drive_credentials
         SET encrypted_payload = ?, has_custom_client = ?, status = 'active', status_message = NULL, updated_at = ?
         WHERE id = ?`,
      )
      .run(encrypted, payload.clientId && payload.clientSecret ? 1 : 0, new Date().toISOString(), id);
  }

  deleteDriveCredential(id: string): boolean {
    const existing = this.getDriveCredentialRow(id);
    if (!existing) return false;
    this.db.prepare('DELETE FROM drive_credentials WHERE id = ?').run(id);
    return true;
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
