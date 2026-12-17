import type { DriveCredentialSummary } from '@colab-deck/shared';
import { ColabApiError } from '../colab/errors.js';
import {
  buildRcloneIniFromOAuth,
  DRIVE_OAUTH_SCOPES,
  parseRcloneDriveInput,
  RCLONE_REMOTE_NAME,
} from '../colab/rclone-config.js';
import type { ColabDeckDb } from '../db/sqlite.js';
import type { EventBus } from '../services/event-bus.js';
import {
  isInvalidGrantError,
  type OAuthFlowHandle,
  refreshGoogleToken,
  startLoopbackOAuthFlow,
} from './oauth.js';

export interface DriveOAuthLoginStatus {
  state: string;
  status: 'pending' | 'completed' | 'failed';
  authUrl: string;
  credential?: DriveCredentialSummary;
  error?: string;
}

export interface ResolvedMountCredential {
  credentialId: string;
  summary: DriveCredentialSummary;
  rcloneIni: string;
}

export class DriveCredentialManager {
  private readonly db: ColabDeckDb;
  private readonly eventBus: EventBus;
  private readonly refreshTokensFn: typeof refreshGoogleToken;
  private readonly startOAuthFlowFn: typeof startLoopbackOAuthFlow;
  private readonly activeLogins = new Map<
    string,
    DriveOAuthLoginStatus & { handle: OAuthFlowHandle }
  >();
  private readonly refreshInFlight = new Map<string, Promise<ResolvedMountCredential>>();

  constructor(
    db: ColabDeckDb,
    eventBus: EventBus,
    deps?: {
      refreshTokensFn?: typeof refreshGoogleToken;
      startOAuthFlowFn?: typeof startLoopbackOAuthFlow;
    },
  ) {
    this.db = db;
    this.eventBus = eventBus;
    this.refreshTokensFn = deps?.refreshTokensFn ?? refreshGoogleToken;
    this.startOAuthFlowFn = deps?.startOAuthFlowFn ?? startLoopbackOAuthFlow;
  }

  private emitUpdated(): void {
    this.eventBus.emit({
      type: 'drive.credentials_updated',
      credentials: this.listCredentials(),
    });
  }

  close(): void {
    for (const login of this.activeLogins.values()) {
      if (login.status === 'pending') login.handle.cancel();
    }
    this.activeLogins.clear();
  }

  listCredentials(): DriveCredentialSummary[] {
    return this.db.listDriveCredentials();
  }

  getConfigStatus(): {
    driveOAuthConfigured: boolean;
    driveOAuthClientIdMask: string;
    credentials: DriveCredentialSummary[];
  } {
    const settings = this.db.getSettings();
    return {
      driveOAuthConfigured: settings.driveOAuthConfigured,
      driveOAuthClientIdMask: settings.driveOAuthClientIdMask,
      credentials: this.listCredentials(),
    };
  }

  hasCredentialForAccount(accountId: string): boolean {
    return Boolean(this.db.resolveDriveCredentialForAccount(accountId));
  }

  async startDriveOAuth(input: {
    accountId?: string | null;
    label?: string;
    isDefault?: boolean;
    clientId?: string;
    clientSecret?: string;
  }): Promise<{ state: string; authUrl: string }> {
    const accountId = input.accountId ?? null;
    if (accountId && !this.db.getAccountRow(accountId)) {
      throw new ColabApiError('VALIDATION_ERROR', `Account ${accountId} not found`, 404);
    }

    const trimmedCid = input.clientId?.trim();
    const trimmedSecret = input.clientSecret?.trim();
    if (Boolean(trimmedCid) !== Boolean(trimmedSecret)) {
      throw new ColabApiError('VALIDATION_ERROR', 'Google Drive OAuth Client ID 与 Client Secret 必须成对填写', 400);
    }
    if (trimmedCid && trimmedSecret) {
      this.db.updateSettings({
        driveOAuthClientId: trimmedCid,
        driveOAuthClientSecret: trimmedSecret,
      });
    }

    const secrets = this.db.getOAuthSecrets();
    if (!secrets.driveClientId || !secrets.driveClientSecret) {
      throw new ColabApiError(
        'VALIDATION_ERROR',
        '尚未配置 Google Drive OAuth Client ID 与 Client Secret。请先填写 GCP Desktop Client 凭据，或改用「导入 rclone.conf / Token」免配模式。',
        400,
      );
    }

    const handle = await this.startOAuthFlowFn({
      clientId: secrets.driveClientId,
      clientSecret: secrets.driveClientSecret,
      scopes: [...DRIVE_OAUTH_SCOPES],
    });

    const entry: DriveOAuthLoginStatus & { handle: OAuthFlowHandle } = {
      state: handle.state,
      status: 'pending',
      authUrl: handle.authUrl,
      handle,
    };
    this.activeLogins.set(handle.state, entry);

    handle.waitForCompletion
      .then((result) => {
        if (!this.activeLogins.has(handle.state)) return;
        if (!result.tokens.refreshToken) {
          throw new Error(
            'Google OAuth 未返回 refresh_token，请在 Google 账号第三方应用权限中移除后重新授权',
          );
        }

        const { rcloneSectionIni, tokenJson } = buildRcloneIniFromOAuth({
          clientId: secrets.driveClientId,
          clientSecret: secrets.driveClientSecret,
          accessToken: result.tokens.accessToken,
          refreshToken: result.tokens.refreshToken,
          expiryDate: result.tokens.expiryDate,
          tokenType: result.tokens.tokenType,
        });

        const label =
          input.label?.trim() ||
          (accountId ? `Drive (${result.profile.email})` : `全局默认 Drive (${result.profile.email})`);

        const credential = this.db.upsertDriveCredential({
          accountId,
          source: 'oauth',
          label,
          driveEmail: result.profile.email,
          remoteName: RCLONE_REMOTE_NAME,
          hasCustomClient: true,
          isDefault: input.isDefault,
          status: 'active',
          statusMessage: null,
          payload: {
            source: 'oauth',
            remoteName: RCLONE_REMOTE_NAME,
            rcloneSectionIni,
            clientId: secrets.driveClientId,
            clientSecret: secrets.driveClientSecret,
            tokenJson,
          },
        });

        entry.status = 'completed';
        entry.credential = credential;
        this.emitUpdated();
      })
      .catch((err) => {
        entry.status = 'failed';
        entry.error = err instanceof Error ? err.message : String(err);
      });

    return {
      state: handle.state,
      authUrl: handle.authUrl,
    };
  }

  getDriveOAuthStatus(state: string): Omit<DriveOAuthLoginStatus, 'handle'> | null {
    const entry = this.activeLogins.get(state);
    if (!entry) return null;
    return {
      state: entry.state,
      status: entry.status,
      authUrl: entry.authUrl,
      credential: entry.credential,
      error: entry.error,
    };
  }

  importRcloneConfig(input: {
    accountId?: string | null;
    label?: string;
    remoteName?: string;
    configText: string;
    isDefault?: boolean;
    clientId?: string;
    clientSecret?: string;
    driveEmail?: string;
  }): DriveCredentialSummary {
    const accountId = input.accountId ?? null;
    const accountRow = accountId ? this.db.getAccountRow(accountId) : null;
    if (accountId && !accountRow) {
      throw new ColabApiError('VALIDATION_ERROR', `Account ${accountId} not found`, 404);
    }

    const parsed = parseRcloneDriveInput({
      configText: input.configText,
      remoteName: input.remoteName,
      clientId: input.clientId,
      clientSecret: input.clientSecret,
    });

    const label =
      input.label?.trim() ||
      (parsed.remoteName && parsed.remoteName !== RCLONE_REMOTE_NAME
        ? `rclone (${parsed.remoteName})`
        : accountId
          ? 'rclone 云盘凭据'
          : '全局默认 rclone 云盘');

    const summary = this.db.upsertDriveCredential({
      accountId,
      source: 'rclone_import',
      label,
      driveEmail: input.driveEmail ?? accountRow?.email ?? null,
      remoteName: parsed.remoteName,
      hasCustomClient: parsed.hasCustomClient,
      isDefault: input.isDefault,
      status: 'active',
      statusMessage: null,
      payload: {
        source: 'rclone_import',
        remoteName: parsed.remoteName,
        rcloneSectionIni: parsed.rcloneSectionIni,
        clientId: parsed.clientId,
        clientSecret: parsed.clientSecret,
        tokenJson: parsed.tokenJson,
        rootFolderId: parsed.rootFolderId,
        teamDrive: parsed.teamDrive,
      },
    });

    this.emitUpdated();
    return summary;
  }

  updateCredential(
    id: string,
    patch: { label?: string; isDefault?: boolean; accountId?: string | null },
  ): DriveCredentialSummary {
    if (patch.accountId && !this.db.getAccountRow(patch.accountId)) {
      throw new ColabApiError('VALIDATION_ERROR', `Account ${patch.accountId} not found`, 404);
    }
    let updated: DriveCredentialSummary | null;
    try {
      updated = this.db.updateDriveCredentialMeta(id, patch);
    } catch (err) {
      throw new ColabApiError(
        'VALIDATION_ERROR',
        err instanceof Error ? err.message : String(err),
        409,
      );
    }
    if (!updated) {
      throw new ColabApiError('VALIDATION_ERROR', `Drive credential ${id} not found`, 404);
    }
    this.emitUpdated();
    return updated;
  }

  deleteCredential(id: string): void {
    const deleted = this.db.deleteDriveCredential(id);
    if (!deleted) {
      throw new ColabApiError('VALIDATION_ERROR', `Drive credential ${id} not found`, 404);
    }
    this.emitUpdated();
  }

  markCredentialError(id: string, message: string): void {
    this.db.updateDriveCredentialStatus(id, 'error', message);
    this.emitUpdated();
  }

  async resolveForMount(accountId: string): Promise<ResolvedMountCredential | null> {
    const resolved = this.db.resolveDriveCredentialForAccount(accountId);
    if (!resolved) {
      return null;
    }

    const { summary, payload } = resolved;
    if (summary.status === 'error') {
      throw new ColabApiError(
        'REAUTH_REQUIRED',
        summary.statusMessage || 'Google Drive 自动挂载凭据已失效，请重新授权或导入',
        401,
        { credentialId: summary.id },
      );
    }

    if (
      payload.source === 'oauth' &&
      payload.clientId &&
      payload.clientSecret &&
      payload.tokenJson
    ) {
      let parsedToken: {
        access_token?: string;
        refresh_token?: string;
        token_type?: string;
        expiry?: string;
      } | null = null;
      try {
        parsedToken = JSON.parse(payload.tokenJson) as {
          access_token?: string;
          refresh_token?: string;
          token_type?: string;
          expiry?: string;
        };
      } catch {
        parsedToken = null;
      }

      const refreshToken = parsedToken?.refresh_token?.trim();
      const expiryMs = parsedToken?.expiry ? Date.parse(parsedToken.expiry) : Number.NaN;
      const fiveMinutesMs = 5 * 60_000;
      const needsRefresh =
        Boolean(refreshToken) &&
        (!Number.isFinite(expiryMs) || expiryMs - fiveMinutesMs <= Date.now() || !parsedToken?.access_token);

      if (needsRefresh && refreshToken) {
        const existingFlight = this.refreshInFlight.get(summary.id);
        if (existingFlight) {
          return existingFlight;
        }

        const flight = Promise.resolve().then(async (): Promise<ResolvedMountCredential> => {
          try {
            const nextTokens = await this.refreshTokensFn({
              clientId: payload.clientId!,
              clientSecret: payload.clientSecret!,
              refreshToken,
            });
            const { rcloneSectionIni, tokenJson } = buildRcloneIniFromOAuth({
              clientId: payload.clientId!,
              clientSecret: payload.clientSecret!,
              accessToken: nextTokens.accessToken,
              refreshToken: nextTokens.refreshToken || refreshToken,
              expiryDate: nextTokens.expiryDate,
              tokenType: nextTokens.tokenType,
              rootFolderId: payload.rootFolderId,
              teamDrive: payload.teamDrive,
            });
            if (this.db.getDriveCredentialSummary(summary.id)?.updatedAt !== summary.updatedAt) {
              throw new Error('Drive binding changed');
            }
            this.db.updateDriveCredentialPayload(summary.id, {
              ...payload,
              rcloneSectionIni,
              tokenJson,
            });
            const freshSummary = this.db.getDriveCredentialSummary(summary.id) ?? summary;
            this.emitUpdated();
            return {
              credentialId: freshSummary.id,
              summary: freshSummary,
              rcloneIni: rcloneSectionIni,
            };
          } catch (err) {
            if (this.db.getDriveCredentialSummary(summary.id)?.updatedAt !== summary.updatedAt) throw err;
            if (isInvalidGrantError(err)) {
              const reason = 'Google Drive OAuth 授权已过期或被撤销 (invalid_grant)，请重新授权';
              this.markCredentialError(summary.id, reason);
              throw new ColabApiError('REAUTH_REQUIRED', reason, 401, {
                credentialId: summary.id,
              });
            }
            // Transient local refresh error: fall back to existing INI so rclone can still attempt refresh on the VM
            return {
              credentialId: summary.id,
              summary,
              rcloneIni: payload.rcloneSectionIni,
            };
          } finally {
            this.refreshInFlight.delete(summary.id);
          }
        });

        this.refreshInFlight.set(summary.id, flight);
        return flight;
      }
    }

    return {
      credentialId: summary.id,
      summary,
      rcloneIni: payload.rcloneSectionIni,
    };
  }
}
