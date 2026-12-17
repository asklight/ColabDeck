import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CcuInfo, ServerEvent } from '@colab-deck/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildServerApp } from '../src/app.js';
import { ColabApiError } from '../src/colab/errors.js';
import { ColabV1Client } from '../src/colab/v1-client.js';

const apps: Awaited<ReturnType<typeof buildServerApp>>[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const ccu: CcuInfo = {
  subscriptionTier: null,
  paidComputeUnitsBalance: 200,
  consumptionRateHourly: 0,
  rateSource: 'live',
  estimatedHoursRemaining: null,
  assignmentsCount: 0,
  eligibleAccelerators: ['A100', 'L4', 'T4', 'V5E1', 'CPU'],
  fetchedAt: '2026-11-29T00:00:00.000Z',
};

async function createApp() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'colabdeck-ccu-test-'));
  tempDirs.push(dataDir);
  const app = await buildServerApp({
    configOverrides: { dataDir, initialMockMode: false },
    startBackground: false,
  });
  apps.push(app);
  for (const id of ['first', 'second']) {
    app.db.upsertAccount({
      id,
      email: `${id}@example.com`,
      name: id,
      scopes: [],
      tokens: { accessToken: 'test', refreshToken: 'test', expiryDate: Date.now() + 3600_000 },
      ccu,
    });
  }
  return app;
}

describe('Session CCU endpoint', () => {
  it('reads the subscription tier from the official Colab user-info endpoint', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      `)]}'\n${JSON.stringify({ subscriptionTier: 'SUBSCRIPTION_TIER_PRO_PLUS' })}`,
    ));
    await expect(new ColabV1Client().getSubscription('synthetic-access')).resolves.toBe('PRO_PLUS');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://colab.pa.googleapis.com/v1/user-info?get_ccu_consumption_info=true',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer synthetic-access',
          'X-Colab-Client-Agent': 'vscode',
        }),
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it.each([200, 0])('reads a %s balance without inferring a subscription tier', async (balance) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      `)]}'\n${JSON.stringify({
        currentBalance: balance,
        consumptionRateHourly: 0,
        assignmentsCount: 0,
        eligibleGpus: ['G4', 'A100', 'L4', 'T4'],
        eligibleTpus: ['V6E1', 'V5E1'],
      })}`,
    ));
    const result = await new ColabV1Client().getUserInfo('synthetic-access');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://colab.research.google.com/tun/m/ccu-info?authuser=0',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer synthetic-access',
          'X-Colab-Client-Agent': 'colab-cli',
        }),
        signal: expect.any(AbortSignal),
      }),
    );
    expect(result).toMatchObject({ ...ccu, paidComputeUnitsBalance: balance, fetchedAt: expect.any(String) });
  });

  it('keeps live consumption rates and calculates remaining hours', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
      currentBalance: 12.5, consumptionRateHourly: 2.5, assignmentsCount: 1, eligibleGpus: [],
    }));
    const result = await new ColabV1Client().getUserInfo('synthetic-access', ['A100']);
    expect(result).toMatchObject({
      consumptionRateHourly: 2.5, estimatedHoursRemaining: 5, rateSource: 'live',
      assignmentsCount: 1, eligibleAccelerators: ['CPU'],
    });
  });

  it('rejects malformed responses instead of displaying a fabricated zero balance', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}));
    await expect(new ColabV1Client().getUserInfo('synthetic-access')).rejects.toMatchObject({
      httpStatus: 502,
    });
  });

  it('preserves Google permission errors for the account status', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
      error: { status: 'PERMISSION_DENIED', message: 'permission denied' },
    }, { status: 403 }));
    await expect(new ColabV1Client().getUserInfo('synthetic-access')).rejects.toMatchObject({
      httpStatus: 403, message: 'permission denied',
    });
  });
});

describe('CCU refresh error visibility and recovery', () => {
  it('coalesces concurrent refreshes for the same account', async () => {
    const app = await createApp();
    let release!: (value: CcuInfo) => void;
    const getUserInfo = vi.spyOn(app.getAdapter(), 'getUserInfo').mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const first = app.ccuPoller.refreshAccountNow('first');
    const second = app.ccuPoller.refreshAccountNow('first');
    release(ccu);
    await Promise.all([first, second]);
    expect(getUserInfo).toHaveBeenCalledTimes(1);
  });

  it('returns completed login immediately while balance refresh is pending and starts only one refresh', async () => {
    const app = await createApp();
    vi.spyOn(app.accounts, 'getOAuthLoginStatus').mockReturnValue({
      state: 'test-state', status: 'completed', authUrl: 'https://accounts.google.com/', account: app.accounts.getAccount('first')!,
    });
    let release!: (value: CcuInfo) => void;
    const getUserInfo = vi.spyOn(app.getAdapter(), 'getUserInfo').mockImplementation(() => new Promise(resolve => { release = resolve; }));
    try {
      const response = await app.fastify.inject({ method: 'GET', url: '/api/accounts/oauth/status/test-state' });
      expect(response.json().status).toBe('completed');
      await app.fastify.inject({ method: 'GET', url: '/api/accounts/oauth/status/test-state' });
      expect(getUserInfo).toHaveBeenCalledTimes(1);
    } finally { release(ccu); await app.ccuPoller.refreshAccountNow('first'); }
  });

  it('preserves a previously verified subscription tier when tier refresh is temporarily unavailable', async () => {
    const app = await createApp();
    app.db.updateAccountCcu('first', { ...ccu, subscriptionTier: 'PRO' });
    vi.spyOn(app.getAdapter(), 'getUserInfo').mockResolvedValue(ccu);
    vi.spyOn(app.getAdapter(), 'getSubscription').mockRejectedValue(new Error('quota unavailable'));

    await app.ccuPoller.refreshAccountNow('first');
    expect(app.accounts.getAccount('first')?.ccu?.subscriptionTier).toBe('PRO');
  });

  it('returns partial failures, retains the last balance and clears the error on recovery', async () => {
    const app = await createApp();
    const getUserInfo = vi.spyOn(app.getAdapter(), 'getUserInfo').mockImplementation(async (id) => {
      if (id === 'first') throw new ColabApiError('INTERNAL_ERROR', 'Google CCU unavailable', 503);
      return { ...ccu, paidComputeUnitsBalance: 0 };
    });
    const response = await app.fastify.inject({ method: 'POST', url: '/api/accounts/refresh-ccu' });
    expect(response.statusCode).toBe(200);
    expect(response.json().accounts).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'first', status: 'error', statusMessage: 'CCU 刷新失败：Google CCU unavailable', ccu: expect.objectContaining({ paidComputeUnitsBalance: 200 }) }),
      expect.objectContaining({ id: 'second', status: 'active', ccu: expect.objectContaining({ paidComputeUnitsBalance: 0 }) }),
    ]));
    getUserInfo.mockResolvedValue(ccu);
    await app.ccuPoller.refreshAllNow();
    expect(app.accounts.getAccount('first')).toMatchObject({ status: 'active', statusMessage: null });
  });

  it('emits scheduled refresh failures even when every account fails', async () => {
    const app = await createApp();
    vi.spyOn(app.getAdapter(), 'getUserInfo').mockRejectedValue(new Error('network unavailable'));
    const events: ServerEvent[] = [];
    app.eventBus.subscribe((event) => events.push(event));
    vi.useFakeTimers();
    app.ccuPoller.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events).toContainEqual({
      type: 'accounts.updated',
      accounts: expect.arrayContaining([expect.objectContaining({ status: 'error', statusMessage: 'CCU 刷新失败：network unavailable' })]),
    });
  });

  it('preserves reauthentication status and publishes immediate refresh errors', async () => {
    const app = await createApp();
    vi.spyOn(app.getAdapter(), 'getUserInfo').mockRejectedValue(new ColabApiError('REAUTH_REQUIRED', 'expired token', 401));
    const events: ServerEvent[] = [];
    app.eventBus.subscribe((event) => events.push(event));
    await expect(app.ccuPoller.refreshAccountNow('first')).rejects.toMatchObject({ code: 'REAUTH_REQUIRED' });
    expect(app.accounts.getAccount('first')?.status).toBe('reauth_required');
    expect(events).toContainEqual(expect.objectContaining({ type: 'accounts.updated' }));
  });
});
