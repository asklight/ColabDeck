import { EventBus } from '../src/services/event-bus.js';
import { DriveCredentialManager } from '../src/auth/drive-credentials.js';
import { LiveColabAdapter } from '../src/colab/adapter.js';
import type { HelperKernelManager } from '../src/colab/helper-kernel.js';
import type { ColabV1Client } from '../src/colab/v1-client.js';
import type { ColabV2Client } from '../src/colab/v2-client.js';
import type { RuntimeProxyClient } from '../src/colab/runtime-proxy.js';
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


describe('Auto mount scope', () => {
  it('LiveColabAdapter prefers rclone when configured and falls back to official dfs_ephemeral on failure', async () => {
    const dir = makeTempDir('colabdeck-adapter-rclone-');
    const config = loadConfig({ dataDir: dir, initialMockMode: false });
    const db = new ColabDeckDb(config);
    const bus = new EventBus();

    try {
      db.upsertAccount({
        id: 'acct-live',
        email: 'live@gmail.com',
        name: 'Live User',
        scopes: ['profile', 'email'],
        tokens: { accessToken: 'tok', refreshToken: 'ref', expiryDate: Date.now() + 3600_000 },
        isActive: true,
      });
      const accounts = new AccountManager(db);
      const driveCredentials = new DriveCredentialManager(db, bus);
      driveCredentials.importRcloneConfig({
        accountId: 'acct-live',
        configText: JSON.stringify({ access_token: 'acc', refresh_token: 'ref-live' }),
        isDefault: true,
      });

      const mountDriveWithRclone = vi.fn();
      const executePython = vi.fn();
      const sendColabInputReply = vi.fn();
      const kernels = {
        getOrCreate: () => ({
          mountDriveWithRclone,
          executePython,
          sendColabInputReply,
          unmountRcloneDrive: vi.fn(),
        }),
        get: () => undefined,
      } as unknown as HelperKernelManager;

      const v1 = {
        enableCredentialPropagation: vi.fn().mockResolvedValue({
          consentRequired: true,
          consentUrl: 'https://accounts.google.com/consent-fallback',
        }),
      } as unknown as ColabV1Client;

      const adapter = new LiveColabAdapter({
        db,
        accounts,
        v1,
        v2: {} as ColabV2Client,
        proxy: {} as RuntimeProxyClient,
        kernels,
        driveCredentials,
      });
      adapter.setRuntimeAuthResolver(() => ({
        accountId: 'acct-live',
        endpoint: 'ep-live',
        baseUrl: 'http://127.0.0.1:9999',
        proxyToken: 'ptok',
      }));

      const getRow = vi.spyOn(db, 'getManagedRuntimeRow').mockImplementation((id) =>
        id === 'external' ? null : { account_id: 'acct-live' } as never);
      vi.spyOn(db, 'updateRuntimeDriveMounted').mockImplementation(() => {});
      const noop = {onAuthRequired: vi.fn(), onMounted: vi.fn(), onError: vi.fn(), onCancelled: vi.fn()};
      const lookup = vi.spyOn(driveCredentials, 'resolveForMount');
      executePython.mockResolvedValueOnce({ stdout: 'WS_READY', stderr: '' });
      await adapter.mountDrive('external', noop);
      expect(getRow).toHaveBeenCalledWith('external');
      expect(lookup).not.toHaveBeenCalled();
      expect(mountDriveWithRclone).not.toHaveBeenCalled();
      executePython.mockClear();
      // 1. Success path: rclone succeeds, official executePython is never called
      mountDriveWithRclone.mockResolvedValueOnce({ ok: true, method: 'rclone', timingsMs: { totalMs: 5 } });
      const mountedMethods: Array<string | undefined> = [];
      const res1 = await adapter.mountDrive('rt-1', {
        onAuthRequired: () => {
          throw new Error('Unexpected auth_required on rclone success');
        },
        onMounted: (m) => mountedMethods.push(m),
        onCancelled: () => undefined,
        onError: () => undefined,
      });
      expect(res1).toBe('mounted');
      expect(mountedMethods).toEqual(['rclone']);
      expect(executePython).not.toHaveBeenCalled();

      mountDriveWithRclone.mockResolvedValueOnce({ ok: false, code: 'WORKSPACE_CONFLICT', blocked: true });
      await expect(adapter.mountDrive('conflict', noop)).rejects.toThrow('WORKSPACE_CONFLICT');
      expect(executePython).not.toHaveBeenCalled();
      // 2. Fallback path: rclone returns INVALID_GRANT -> marks credential error and triggers official dfs_ephemeral with fallback metadata
      mountDriveWithRclone.mockResolvedValueOnce({
        ok: false,
        code: 'INVALID_GRANT',
        blocked: false,
      });
      executePython.mockImplementationOnce(
        async (_code: string, opts: { onColabAuthRequest?: (id: number, authType: 'dfs_ephemeral') => void }) => {
          await opts.onColabAuthRequest?.(11, 'dfs_ephemeral');
          return { stdout: '', stderr: '' };
        },
      );
      const authEvents: Array<{ url: string; meta?: { fallbackFromRclone?: boolean; fallbackReason?: string } }> = [];
      const res2 = await adapter.mountDrive('rt-2', {
        onAuthRequired: (url, meta) => authEvents.push({ url, meta }),
        onMounted: () => undefined,
        onCancelled: () => undefined,
        onError: () => undefined,
      });
      expect(res2).toBe('auth_required');
      expect(authEvents).toHaveLength(1);
      expect(authEvents[0].url).toBe('https://accounts.google.com/consent-fallback');
      expect(authEvents[0].meta?.fallbackFromRclone).toBe(true);
      expect(authEvents[0].meta?.fallbackReason).toContain('INVALID_GRANT');
      expect(driveCredentials.listCredentials()[0].status).toBe('error');


      const scoped = driveCredentials.importRcloneConfig({
        accountId: 'acct-live', isDefault: false,
        configText: JSON.stringify({ access_token: 'fake', refresh_token: 'mock' }),
      });
      expect(scoped.isDefault).toBe(false);
      expect(driveCredentials.hasCredentialForAccount('unbound')).toBe(false);
      driveCredentials.updateCredential(scoped.id, {isDefault:true});
      expect(driveCredentials.hasCredentialForAccount('unbound')).toBe(true);
      driveCredentials.updateCredential(scoped.id, {isDefault:false});
      expect(driveCredentials.hasCredentialForAccount('unbound')).toBe(false);
      driveCredentials.close();
    } finally {
      db.close();
    }
  });
});
