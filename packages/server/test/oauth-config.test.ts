import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountManager } from '../src/auth/manager.js';
import { loadConfig } from '../src/config.js';
import { ColabDeckDb } from '../src/db/sqlite.js';
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Colab OAuth config resolution & token recovery', () => {
  it('loadConfig loads dataDir/.env without mutating process.env and honors process.env and overrides precedence', () => {
    const keys = [
      'COLAB_OAUTH_CLIENT_ID',
      'COLAB_OAUTH_CLIENT_SECRET',
      'DRIVE_OAUTH_CLIENT_ID',
      'DRIVE_OAUTH_CLIENT_SECRET',
    ] as const;
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    for (const k of keys) {
      delete process.env[k];
    }

    try {
      const dir = makeTempDir('colabdeck-datadir-env-');
      fs.writeFileSync(
        path.join(dir, '.env'),
        [
          '\uFEFFCOLAB_OAUTH_CLIENT_ID="datadir-colab-id"',
          'COLAB_OAUTH_CLIENT_SECRET=datadir-colab-sec',
          "DRIVE_OAUTH_CLIENT_ID='datadir-drive-id'",
          'DRIVE_OAUTH_CLIENT_SECRET=datadir-drive-sec',
        ].join('\n'),
        'utf8',
      );

      const cfgFromDataDir = loadConfig({ dataDir: dir });
      expect(cfgFromDataDir.envColabClientId).toBe('datadir-colab-id');
      expect(cfgFromDataDir.envColabClientSecret).toBe('datadir-colab-sec');
      expect(cfgFromDataDir.envDriveClientId).toBe('datadir-drive-id');
      expect(cfgFromDataDir.envDriveClientSecret).toBe('datadir-drive-sec');
      expect(process.env.COLAB_OAUTH_CLIENT_ID).toBeUndefined();
      expect(process.env.DRIVE_OAUTH_CLIENT_ID).toBeUndefined();

      process.env.COLAB_OAUTH_CLIENT_ID = 'env-colab-id';
      const cfgWithEnv = loadConfig({ dataDir: dir });
      expect(cfgWithEnv.envColabClientId).toBe('env-colab-id');
      expect(cfgWithEnv.envColabClientSecret).toBe('datadir-colab-sec');

      const cfgWithOverride = loadConfig({
        dataDir: dir,
        envColabClientId: 'override-colab-id',
      });
      expect(cfgWithOverride.envColabClientId).toBe('override-colab-id');
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = saved[k];
        }
      }
    }
  });

  it('AccountManager records error when Colab OAuth config is incomplete and recovers active status once saved', async () => {
    const dir = makeTempDir('colabdeck-oauth-recover-');
    const config = loadConfig({
      dataDir: dir,
      initialMockMode: false,
      envColabClientId: 'incomplete',
      envColabClientSecret: '',
    });
    const db = new ColabDeckDb(config);

    try {
      db.upsertAccount({
        id: 'acct-recover',
        email: 'recover@gmail.com',
        name: 'Recover User',
        scopes: ['profile', 'email', 'https://www.googleapis.com/auth/colaboratory'],
        tokens: {
          accessToken: 'stale-access',
          refreshToken: 'ref-tok',
          expiryDate: Date.now() - 60_000,
        },
        status: 'active',
        isActive: true,
      });

      let accountChanges = 0;
      const refreshTokensFn = vi.fn().mockResolvedValue({
        accessToken: 'fresh-access-token',
        refreshToken: 'ref-tok',
        expiryDate: Date.now() + 3600_000,
      });
      const mgr = new AccountManager(db, {
        refreshTokensFn,
        onAccountsChanged: () => {
          accountChanges += 1;
        },
      });

      await expect(mgr.getValidAccessToken('acct-recover')).rejects.toThrow(
        'Set both Google Colab OAuth Client ID and Client Secret, or leave both blank to use the bundled client.',
      );
      expect(refreshTokensFn).not.toHaveBeenCalled();
      expect(accountChanges).toBe(1);
      expect(db.getAccountRow('acct-recover')).toMatchObject({
        status: 'error',
        status_message: 'Set both Google Colab OAuth Client ID and Client Secret, or leave both blank to use the bundled client.',
      });

      db.updateSettings({
        colabOAuthClientId: 'new-cid',
        colabOAuthClientSecret: 'new-csec',
      });

      const freshToken = await mgr.getValidAccessToken('acct-recover');
      expect(freshToken).toBe('fresh-access-token');
      expect(refreshTokensFn).toHaveBeenCalledTimes(1);
      expect(refreshTokensFn).toHaveBeenCalledWith({
        clientId: 'new-cid',
        clientSecret: 'new-csec',
        refreshToken: 'ref-tok',
      });
      expect(accountChanges).toBe(2);
      expect(db.getAccountRow('acct-recover')).toMatchObject({
        status: 'active',
        status_message: null,
      });
    } finally {
      db.close();
    }
  });
});
