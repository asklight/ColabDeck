import { RuntimeService } from '../src/services/runtimes.js';
import { EventBus } from '../src/services/event-bus.js';
import { HelperKernelSession } from '../src/colab/helper-kernel.js';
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


describe('Mount priority', () => {
  it('releases a nested priority lock exactly once', () => {
    const kernel = new HelperKernelSession({ runtimeId: 'r', baseUrl: 'http://localhost', proxyToken: 'mock' });
    const a = kernel.acquirePriorityLock();
    const b = kernel.acquirePriorityLock();
    a();
    a();
    expect(kernel.isBusy()).toBe(true);
    b();
    expect(kernel.isBusy()).toBe(false);
  });
  it('RuntimeService.connectRuntime triggers onRuntimeReady before runtimes.updated without blocking on onRuntimeConnected', async () => {
    const dir = makeTempDir('colabdeck-runtime-order-');
    const config = loadConfig({ dataDir: dir, initialMockMode: false });
    const db = new ColabDeckDb(config);
    const bus = new EventBus();

    let runtimeService!: RuntimeService;
    try {
      db.upsertAccount({
        id: 'acct-order',
        email: 'order@gmail.com',
        name: 'Order User',
        scopes: ['profile', 'email'],
        tokens: { accessToken: 'tok', refreshToken: 'ref', expiryDate: Date.now() + 3600_000 },
        isActive: true,
      });
      const accounts = new AccountManager(db);
      let releaseSlowConnect!: () => void;
      const slowConnectPromise = new Promise<void>((res) => {
        releaseSlowConnect = res;
      });
      const fakeAdapter = {
        assignRuntime: vi.fn().mockResolvedValue({
          id: 'rt-order-1',
          name: 'runtimes/rt-order-1',
          endpoint: 'ep-order-1',
          variant: 'DEFAULT',
          accelerator: 'CPU',
          shape: 'SHAPE_STANDARD',
          baseUrl: 'http://127.0.0.1:9999',
          proxyToken: 'ptok-order',
          tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
        }),
        onRuntimeConnected: vi.fn().mockImplementation(() => slowConnectPromise),
      };

      runtimeService = new RuntimeService({
        db,
        accounts,
        getAdapter: () => fakeAdapter as never,
        eventBus: bus,
        ledger: { startSession: vi.fn(), endSession: vi.fn() } as never,
        ccuPoller: { refreshAccountNow: vi.fn().mockResolvedValue(undefined) } as never,
      });
      runtimeService.setBackgroundEnabled(true);

      const order: string[] = [];
      bus.subscribe((ev) => {
        if (ev.type === 'runtimes.updated') {
          order.push('runtimes.updated');
        }
      });
      runtimeService.setLifecycleHooks({
        onRuntimeReady: (rt) => {
          order.push(`onRuntimeReady:${rt.id}`);
        },
      });

      const rt = await runtimeService.connectRuntime({
        accountId: 'acct-order',
        variant: 'DEFAULT',
        accelerator: 'CPU',
        fallbackAccelerators: [],
        highMem: false,
        retryOnUnavailable: false,
        retryIntervalSec: 10,
        maxRetryAttempts: 1,
      });

      expect(rt.id).toBe('rt-order-1');
      expect(fakeAdapter.onRuntimeConnected).toHaveBeenCalledTimes(1);
      expect(order).toEqual(['onRuntimeReady:rt-order-1', 'runtimes.updated']);

      releaseSlowConnect();
      await slowConnectPromise;
    } finally {
      runtimeService?.stop();
      db.close();
    }
  });
});
