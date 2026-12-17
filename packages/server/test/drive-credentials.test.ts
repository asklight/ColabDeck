import { EventBus } from '../src/services/event-bus.js';
import { DriveCredentialManager } from '../src/auth/drive-credentials.js';
import { buildRcloneIniFromOAuth } from '../src/colab/rclone-config.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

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


describe('Drive credentials', () => {
  it('encrypts Drive credentials, resolves per-account vs global default, refreshes expiring OAuth tokens, and isolates invalid_grant', async () => {
    const dir = makeTempDir('colabdeck-drv-creds-');
    const config = loadConfig({
      dataDir: dir,
      initialMockMode: false,
      envColabClientId: 'colab-id',
      envColabClientSecret: 'colab-sec',
    });
    const db = new ColabDeckDb(config);
    const bus = new EventBus();
    const emitted: string[] = [];
    bus.subscribe((ev) => emitted.push(ev.type));

    try {
      db.upsertAccount({
        id: 'acct-1',
        email: 'user1@gmail.com',
        name: 'User 1',
        scopes: ['profile', 'email'],
        tokens: { accessToken: 't1', refreshToken: 'r1', expiryDate: Date.now() + 3600_000 },
        isActive: true,
      });
      db.upsertAccount({
        id: 'acct-2',
        email: 'user2@gmail.com',
        name: 'User 2',
        scopes: ['profile', 'email'],
        tokens: { accessToken: 't2', refreshToken: 'r2', expiryDate: Date.now() + 3600_000 },
        isActive: false,
      });

      let refreshCalls = 0;
      let forceInvalidGrant = false;
      const mgr = new DriveCredentialManager(db, bus, {
        refreshTokensFn: async () => {
          refreshCalls += 1;
          if (forceInvalidGrant) {
            const err = new Error('invalid_grant') as Error & {
              response?: { data?: { error?: string } };
            };
            err.response = { data: { error: 'invalid_grant' } };
            throw err;
          }
          return {
            accessToken: 'fresh-drive-access',
            refreshToken: 'ref-acct-1',
            expiryDate: Date.now() + 3600_000,
          };
        },
      });

      const globalCred = mgr.importRcloneConfig({
        accountId: null,
        label: 'Global Drive',
        configText: JSON.stringify({
          access_token: 'g-acc',
          refresh_token: 'g-ref-secret-xyz',
        }),
        isDefault: true,
      });
      expect(globalCred.isDefault).toBe(true);
      expect(emitted).toContain('drive.credentials_updated');

      const rawRow = db.getDriveCredentialRow(globalCred.id)!;
      expect(rawRow.encrypted_payload).toMatch(/^v1:/);
      expect(rawRow.encrypted_payload).not.toContain('g-ref-secret-xyz');

      // Expiring OAuth credential bound specifically to acct-1
      const expiredOAuth = buildRcloneIniFromOAuth({
        clientId: 'drv-cid',
        clientSecret: 'drv-csec',
        accessToken: 'stale-access',
        refreshToken: 'ref-acct-1',
        expiryDate: Date.now() - 60_000,
      });
      db.upsertDriveCredential({
        accountId: 'acct-1',
        source: 'oauth',
        label: 'Acct1 OAuth Drive',
        driveEmail: 'user1@gmail.com',
        remoteName: 'colabdeck_drive',
        hasCustomClient: true,
        isDefault: false,
        payload: {
          source: 'oauth',
          remoteName: 'colabdeck_drive',
          rcloneSectionIni: expiredOAuth.rcloneSectionIni,
          clientId: 'drv-cid',
          clientSecret: 'drv-csec',
          tokenJson: expiredOAuth.tokenJson,
        },
      });

      // acct-2 falls back to global default
      const resolved2 = await mgr.resolveForMount('acct-2');
      expect(resolved2?.credentialId).toBe(globalCred.id);
      expect(resolved2?.rcloneIni).toContain('g-ref-secret-xyz');

      // acct-1 uses dedicated credential and auto-refreshes expiring token
      const resolved1 = await mgr.resolveForMount('acct-1');
      expect(refreshCalls).toBe(1);
      expect(resolved1?.rcloneIni).toContain('fresh-drive-access');

      // Force expiration again and test invalid_grant isolation
      db.updateDriveCredentialPayload(resolved1!.credentialId, {
        source: 'oauth',
        remoteName: 'colabdeck_drive',
        rcloneSectionIni: expiredOAuth.rcloneSectionIni,
        clientId: 'drv-cid',
        clientSecret: 'drv-csec',
        tokenJson: expiredOAuth.tokenJson,
      });
      forceInvalidGrant = true;
      await expect(mgr.resolveForMount('acct-1')).rejects.toMatchObject({
        code: 'REAUTH_REQUIRED',
      });
      expect(db.getDriveCredentialSummary(resolved1!.credentialId)?.status).toBe('error');
      // acct-2 global fallback remains healthy
      expect((await mgr.resolveForMount('acct-2'))?.summary.status).toBe('active');
    } finally {
      db.close();
    }
  });
});
