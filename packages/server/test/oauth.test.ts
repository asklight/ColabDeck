import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OAuth2Client } from 'google-auth-library';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildServerApp } from '../src/app.js';
import { BUNDLED_COLAB_OAUTH_CLIENT } from '../src/auth/default-oauth.js';
import { AccountManager } from '../src/auth/manager.js';
import { COLAB_BASE_SCOPES } from '../src/auth/oauth.js';

const apps: Awaited<ReturnType<typeof buildServerApp>>[] = [];
const tempDirs: string[] = [];
const logins: Array<{ manager: AccountManager; state: string }> = [];

async function createApp(clientId = '', clientSecret = '') {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'colabdeck-oauth-test-'));
  tempDirs.push(dataDir);
  const app = await buildServerApp({
    configOverrides: {
      dataDir,
      initialMockMode: false,
      envColabClientId: clientId,
      envColabClientSecret: clientSecret,
    },
    startBackground: false,
  });
  apps.push(app);
  return app;
}

afterEach(async () => {
  for (const { manager, state } of logins.splice(0)) manager.cancelOAuthLogin(state);
  for (const app of apps.splice(0)) await app.close();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('Google sign-in without manual OAuth setup', () => {
  it('returns to the actual workbench port and shows cancellation without reflecting callback input', async () => {
    const app = await createApp();
    await app.fastify.listen({ host: '127.0.0.1', port: 0 });
    const address = app.fastify.server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    const start = await app.fastify.inject({
      method: 'POST', url: '/api/accounts/oauth/start', headers: { host: 'localhost:9999' },
    });
    expect(start.statusCode).toBe(200);
    const { state, authUrl } = start.json<{ state: string; authUrl: string }>();
    logins.push({ manager: app.accounts, state });
    const callback = new URL(new URL(authUrl).searchParams.get('redirect_uri')!);
    callback.searchParams.set('state', 'wrong-state');
    callback.searchParams.set('error', '<script>untrusted</script>');
    const invalid = await fetch(callback);
    expect(invalid.status).toBe(400);
    const invalidHtml = await invalid.text();
    expect(invalidHtml).toContain('请重新开始登录');
    expect(invalidHtml).not.toContain('<script>untrusted</script>');
    callback.searchParams.set('state', state);
    callback.searchParams.set('error', 'access_denied');
    const response = await fetch(callback);
    expect(response.status).toBe(400);
    const html = await response.text();
    expect(html).toContain('这次先不连接');
    expect(html).toContain(`href="http://127.0.0.1:${address.port}/"`);
    expect(html).not.toContain('localhost:9999');
    expect(app.accounts.getOAuthLoginStatus(state)?.status).toBe('failed');
    expect(app.accounts.listAccounts()).toEqual([]);
  });

  it.each(['bundled', 'custom'] as const)(
    'completes %s login and keeps its encrypted client for later refreshes',
    async (source) => {
      const client = source === 'bundled'
        ? BUNDLED_COLAB_OAUTH_CLIENT
        : { clientId: 'custom-client', clientSecret: 'custom-secret' };
      const app = await createApp(
        source === 'custom' ? client.clientId : '',
        source === 'custom' ? client.clientSecret : '',
      );
      const getToken = vi.spyOn(OAuth2Client.prototype, 'getToken').mockResolvedValue({
        tokens: {
          access_token: 'test-access',
          refresh_token: 'test-refresh',
          expiry_date: Date.now() + 3600_000,
          scope: COLAB_BASE_SCOPES.join(' '),
        },
        res: null,
      } as never);
      const realFetch = globalThis.fetch;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        if (String(input) === 'https://www.googleapis.com/oauth2/v2/userinfo') {
          expect(init?.headers).toEqual({ Authorization: 'Bearer test-access' });
          return Response.json({ id: 'test-user', email: 'test@example.com', name: 'Test' });
        }
        if (!String(input).startsWith('http://127.0.0.1:')) {
          throw new Error('Unexpected external request during OAuth test');
        }
        return realFetch(input, init);
      });

      const start = await app.fastify.inject({ method: 'POST', url: '/api/accounts/oauth/start' });
      expect(start.statusCode).toBe(200);
      const { state, authUrl } = start.json<{ state: string; authUrl: string }>();
      logins.push({ manager: app.accounts, state });
      const url = new URL(authUrl);
      expect(url.origin).toBe('https://accounts.google.com');
      expect(url.searchParams.get('client_id')).toBe(client.clientId);
      expect(url.searchParams.get('code_challenge_method')).toBe('S256');
      expect(url.searchParams.get('code_challenge')).toMatch(/^[\w-]{43}$/);
      expect(url.searchParams.get('access_type')).toBe('offline');
      expect(url.searchParams.get('scope')?.split(' ')).toEqual(COLAB_BASE_SCOPES);
      expect(start.body).not.toContain(client.clientSecret);

      // Changing settings while the browser is open must not rebind this login.
      app.db.updateSettings({ colabOAuthClientId: 'next-client', colabOAuthClientSecret: 'next-secret' });
      const callback = new URL(url.searchParams.get('redirect_uri')!);
      expect(callback.hostname).toBe('127.0.0.1');
      callback.searchParams.set('state', 'wrong-state');
      callback.searchParams.set('code', 'test-code');
      expect((await fetch(callback.href)).status).toBe(400);
      expect(getToken).not.toHaveBeenCalled();
      callback.searchParams.set('state', state);
      expect((await fetch(callback.href)).status).toBe(200);
      expect(getToken).toHaveBeenCalledWith({ code: 'test-code', codeVerifier: expect.any(String) });
      expect(app.accounts.getOAuthLoginStatus(state)?.status).toBe('completed');

      const accountId = 'acct-test-user';
      expect(app.db.getAccountTokens(accountId)).toMatchObject({
        oauthClientId: client.clientId,
        oauthClientSecret: client.clientSecret,
        refreshToken: 'test-refresh',
      });
      const encrypted = app.db.getAccountRow(accountId)!.encrypted_tokens;
      expect(encrypted).toMatch(/^v1:/);
      expect(encrypted).not.toContain(client.clientSecret);
      expect(encrypted).not.toContain('test-refresh');
      const accounts = await app.fastify.inject({ method: 'GET', url: '/api/accounts' });
      expect(accounts.body).not.toContain(client.clientSecret);
      expect(accounts.body).not.toContain('test-refresh');

      const refreshTokensFn = vi.fn(async () => ({
        accessToken: 'refreshed-access',
        refreshToken: 'test-refresh',
        expiryDate: Date.now() + 3600_000,
      }));
      const manager = new AccountManager(app.db, { refreshTokensFn });
      await expect(manager.getValidAccessToken(accountId, true)).resolves.toBe('refreshed-access');
      await manager.getValidAccessToken(accountId, true);
      expect(refreshTokensFn).toHaveBeenNthCalledWith(2, {
        clientId: client.clientId,
        clientSecret: client.clientSecret,
        refreshToken: 'test-refresh',
      });
      expect(app.db.getAccountTokens(accountId).oauthClientId).toBe(client.clientId);
    },
  );

  it.each([
    ['only-id', ''],
    ['', 'only-secret'],
  ])('rejects incomplete custom credentials (%s, %s)', async (clientId, clientSecret) => {
    const app = await createApp(clientId, clientSecret);
    const response = await app.fastify.inject({ method: 'POST', url: '/api/accounts/oauth/start' });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(response.body).toContain('Set both');
    expect(app.accounts.listAccounts()).toEqual([]);
  });

  it('preserves legacy custom accounts and binds their client on the first refresh', async () => {
    const app = await createApp('legacy-client', 'legacy-secret');
    app.db.upsertAccount({
      id: 'legacy',
      email: 'legacy@example.com',
      name: 'Legacy',
      scopes: [...COLAB_BASE_SCOPES],
      tokens: { accessToken: 'expired', refreshToken: 'legacy-refresh', expiryDate: 0 },
    });
    const refreshTokensFn = vi.fn(async () => ({
      accessToken: 'new-access', refreshToken: 'legacy-refresh', expiryDate: Date.now() + 3600_000,
    }));
    const manager = new AccountManager(app.db, { refreshTokensFn });
    await manager.getValidAccessToken('legacy');
    app.db.updateSettings({ colabOAuthClientId: 'another-client', colabOAuthClientSecret: 'another-secret' });
    await manager.getValidAccessToken('legacy', true);
    expect(refreshTokensFn).toHaveBeenNthCalledWith(2, {
      clientId: 'legacy-client', clientSecret: 'legacy-secret', refreshToken: 'legacy-refresh',
    });
  });
});
