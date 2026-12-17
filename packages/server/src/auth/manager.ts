import crypto from 'node:crypto';
import type { AccountSummary, CcuInfo, SubscriptionTier } from '@colab-deck/shared';
import { ColabApiError } from '../colab/errors.js';
import type { ColabDeckDb } from '../db/sqlite.js';
import {
  COLAB_BASE_SCOPES,
  isInvalidGrantError,
  type OAuthFlowHandle,
  refreshGoogleToken,
  startLoopbackOAuthFlow,
} from './oauth.js';
import { resolveColabOAuthClient } from './default-oauth.js';
import { GoogleHttpClient } from '../services/google-http.js';
import { ColabV1Client } from '../colab/v1-client.js';

export interface OAuthLoginStatus {
  state: string;
  status: 'pending' | 'completed' | 'failed';
  authUrl: string;
  account?: AccountSummary;
  error?: string;
}

export class AccountManager {
  private readonly db: ColabDeckDb;
  private readonly activeLogins = new Map<string, OAuthLoginStatus & { handle: OAuthFlowHandle }>();
  private readonly refreshInFlight = new Map<string, Promise<string>>();
  private readonly refreshTokensFn: typeof refreshGoogleToken;
  private readonly httpClient: GoogleHttpClient;
  private onAccountsChanged?: () => void;

  constructor(
    db: ColabDeckDb,
    deps?: {
      refreshTokensFn?: typeof refreshGoogleToken;
      onAccountsChanged?: () => void;
      httpClient?: GoogleHttpClient;
    },
  ) {
    this.db = db;
    this.httpClient = deps?.httpClient ?? new GoogleHttpClient();
    this.refreshTokensFn = deps?.refreshTokensFn ?? ((params) => refreshGoogleToken(params, this.httpClient));
    this.onAccountsChanged = deps?.onAccountsChanged;
  }

  setOnAccountsChanged(cb: () => void): void {
    this.onAccountsChanged = cb;
  }

  listAccounts(): AccountSummary[] {
    return this.db.listAccountRows().map((row) => this.db.rowToAccountSummary(row));
  }

  getActiveAccount(): AccountSummary | null {
    const accounts = this.listAccounts();
    return accounts.find((a) => a.isActive) ?? accounts[0] ?? null;
  }

  getAccount(accountId: string): AccountSummary | null {
    const row = this.db.getAccountRow(accountId);
    return row ? this.db.rowToAccountSummary(row) : null;
  }

  setActiveAccount(accountId: string): AccountSummary[] {
    this.db.setActiveAccount(accountId);
    const list = this.listAccounts();
    this.onAccountsChanged?.();
    return list;
  }

  removeAccount(accountId: string): AccountSummary[] {
    this.db.deleteAccount(accountId);
    const list = this.listAccounts();
    this.onAccountsChanged?.();
    return list;
  }

  updateAccountCcu(accountId: string, ccu: CcuInfo): AccountSummary {
    this.db.updateAccountCcu(accountId, ccu);
    const row = this.db.getAccountRow(accountId)!;
    return this.db.rowToAccountSummary(row);
  }

  createMockAccount(params: {
    email: string;
    name: string;
    subscriptionTier: SubscriptionTier;
    balance: number;
  }): AccountSummary {
    const id = `acct-mock-${crypto.createHash('sha1').update(params.email).digest('hex').slice(0, 8)}`;
    const eligible =
      params.subscriptionTier === 'NONE'
        ? (['T4', 'CPU'] as const)
        : (['A100', 'L4', 'T4', 'V5E1', 'CPU'] as const);
    const summary = this.db.upsertAccount({
      id,
      email: params.email,
      name: params.name,
      scopes: [...COLAB_BASE_SCOPES],
      tokens: {
        accessToken: `mock-access-${id}`,
        refreshToken: `mock-refresh-${id}`,
        expiryDate: Date.now() + 86400_000,
      },
      status: 'active',
      isActive: true,
      ccu: {
        subscriptionTier: params.subscriptionTier,
        paidComputeUnitsBalance: params.balance,
        consumptionRateHourly: 0,
        rateSource: 'live',
        estimatedHoursRemaining: null,
        assignmentsCount: 0,
        eligibleAccelerators: [...eligible],
        freeCcuQuotaInfo:
          params.subscriptionTier === 'NONE'
            ? { remainingTokens: 30, nextRefillTimestampSec: Math.floor(Date.now() / 1000) + 10800 }
            : undefined,
        fetchedAt: new Date().toISOString(),
      },
    });
    this.onAccountsChanged?.();
    return summary;
  }

  async startOAuthLogin(workbenchUrl?: string): Promise<{
    state: string;
    authUrl: string;
  }> {
    const oauthClient = resolveColabOAuthClient(this.db.getOAuthSecrets());

    const scopes = [...COLAB_BASE_SCOPES];

    const handle = await startLoopbackOAuthFlow({
      clientId: oauthClient.clientId,
      clientSecret: oauthClient.clientSecret,
      scopes,
      httpClient: this.httpClient,
      workbenchUrl,
    });

    const entry: OAuthLoginStatus & { handle: OAuthFlowHandle } = {
      state: handle.state,
      status: 'pending',
      authUrl: handle.authUrl,
      handle,
    };
    this.activeLogins.set(handle.state, entry);

    handle.waitForCompletion
      .then((result) => {
        const account = this.db.upsertAccount({
          id: `acct-${result.profile.id}`,
          email: result.profile.email,
          name: result.profile.name,
          avatarUrl: result.profile.avatarUrl,
          scopes: result.scopes,
          tokens: {
            ...result.tokens,
            oauthClientId: oauthClient.clientId,
            oauthClientSecret: oauthClient.clientSecret,
          },
          status: 'active',
          isActive: true,
        });
        entry.status = 'completed';
        entry.account = account;
        this.onAccountsChanged?.();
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

  async startSubscriptionOAuthLogin(accountId: string, workbenchUrl?: string): Promise<{
    state: string;
    authUrl: string;
  }> {
    const account = this.getAccount(accountId);
    if (!account) throw new ColabApiError('RUNTIME_NOT_FOUND', `Account ${accountId} not found`, 404);

    const clientId = process.env.COLAB_SUBSCRIPTION_OAUTH_CLIENT_ID?.trim();
    const clientSecret = process.env.COLAB_SUBSCRIPTION_OAUTH_CLIENT_SECRET?.trim();
    if (!clientId || !clientSecret) {
      throw new ColabApiError(
        'VALIDATION_ERROR',
        '查询套餐前，请配置 COLAB_SUBSCRIPTION_OAUTH_CLIENT_ID 和 COLAB_SUBSCRIPTION_OAUTH_CLIENT_SECRET。',
        400,
      );
    }
    const handle = await startLoopbackOAuthFlow({
      clientId,
      clientSecret,
      scopes: ['profile', 'email', 'https://www.googleapis.com/auth/colaboratory'],
      httpClient: this.httpClient,
      workbenchUrl,
    });
    const entry: OAuthLoginStatus & { handle: OAuthFlowHandle } = {
      state: handle.state,
      status: 'pending',
      authUrl: handle.authUrl,
      handle,
    };
    this.activeLogins.set(handle.state, entry);

    handle.waitForCompletion
      .then(async (result) => {
        if (result.profile.email.toLowerCase() !== account.email.toLowerCase()) {
          throw new Error(`授权账号不匹配，请使用 ${account.email} 完成授权`);
        }
        const tier = await new ColabV1Client(undefined, undefined, this.httpClient).getSubscription(
          result.tokens.accessToken,
        );
        const current = this.getAccount(accountId);
        if (!current?.ccu) throw new Error('账号尚未有 CCU 数据，请先刷新 CCU');
        this.db.updateAccountCcu(accountId, {
          ...current.ccu,
          subscriptionTier: tier,
          fetchedAt: new Date().toISOString(),
        });
        entry.status = 'completed';
        entry.account = this.getAccount(accountId) ?? undefined;
        this.onAccountsChanged?.();
      })
      .catch((err) => {
        entry.status = 'failed';
        entry.error = err instanceof Error ? err.message : String(err);
      });

    return { state: handle.state, authUrl: handle.authUrl };
  }

  cancelOAuthLogin(state: string): boolean {
    const entry = this.activeLogins.get(state);
    if (!entry) return false;
    this.activeLogins.delete(state);
    entry.handle.cancel();
    return true;
  }

  close(): void {
    for (const state of this.activeLogins.keys()) this.cancelOAuthLogin(state);
  }

  requireReauthentication(accountId: string, message: string): void {
    this.db.updateAccountStatus(accountId, 'reauth_required', message);
    this.onAccountsChanged?.();
  }

  getOAuthLoginStatus(state: string): Omit<OAuthLoginStatus, 'handle'> | null {
    const entry = this.activeLogins.get(state);
    if (!entry) return null;
    return {
      state: entry.state,
      status: entry.status,
      authUrl: entry.authUrl,
      account: entry.account,
      error: entry.error,
    };
  }

  async getValidAccessToken(accountId: string, forceRefresh = false): Promise<string> {
    const row = this.db.getAccountRow(accountId);
    if (!row) {
      throw new ColabApiError('VALIDATION_ERROR', `Account ${accountId} not found`, 404);
    }
    if (row.status === 'reauth_required' && !forceRefresh) {
      throw new ColabApiError(
        'REAUTH_REQUIRED',
        `Account ${row.email} requires re-authentication`,
        401,
        { accountId },
      );
    }

    const tokens = this.db.getAccountTokens(accountId);
    if (tokens.accessToken.startsWith('mock-access-') || this.db.getSettings().mockMode) {
      if (tokens.accessToken.startsWith('mock-access-')) {
        return tokens.accessToken;
      }
    }

    const fiveMinutesMs = 5 * 60_000;
    if (!forceRefresh && tokens.expiryDate - fiveMinutesMs > Date.now() && tokens.accessToken) {
      return tokens.accessToken;
    }

    const existing = this.refreshInFlight.get(accountId);
    if (existing) {
      return existing;
    }

    const refreshPromise = Promise.resolve().then(async () => {
      try {
        if (!tokens.refreshToken) {
          throw new Error('invalid_grant: missing refresh token');
        }
        const oauthClient =
          tokens.oauthClientId && tokens.oauthClientSecret
            ? {
                clientId: tokens.oauthClientId,
                clientSecret: tokens.oauthClientSecret,
              }
            : resolveColabOAuthClient(this.db.getOAuthSecrets());
        const nextTokens = await this.refreshTokensFn({
          clientId: oauthClient.clientId,
          clientSecret: oauthClient.clientSecret,
          refreshToken: tokens.refreshToken,
        });
        this.db.updateAccountTokens(accountId, {
          ...nextTokens,
          oauthClientId: oauthClient.clientId,
          oauthClientSecret: oauthClient.clientSecret,
        });
        if (row.status !== 'active') this.onAccountsChanged?.();
        return nextTokens.accessToken;
      } catch (err) {
        if (isInvalidGrantError(err)) {
          this.db.updateAccountStatus(
            accountId,
            'reauth_required',
            'OAuth refresh token expired or revoked (invalid_grant)',
          );
          this.onAccountsChanged?.();
          throw new ColabApiError(
            'REAUTH_REQUIRED',
            `Account ${row.email} needs re-authentication (invalid_grant)`,
            401,
            { accountId },
          );
        }
        const msg = err instanceof Error ? err.message : String(err);
        this.db.updateAccountStatus(accountId, 'error', msg);
        this.onAccountsChanged?.();
        throw err;
      } finally {
        if (this.refreshInFlight.get(accountId) === refreshPromise) {
          this.refreshInFlight.delete(accountId);
        }
      }
    });

    this.refreshInFlight.set(accountId, refreshPromise);
    return refreshPromise;
  }
}
