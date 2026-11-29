import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/api/client';
import { waitForOAuthCompletion } from '../src/api/oauth';

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('OAuth status polling', () => {
  it('recovers after a transient status request failure', async () => {
    vi.useFakeTimers();
    const getStatus = vi.spyOn(api, 'getOAuthStatus')
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce({ state: 'test', status: 'completed', authUrl: '' });
    const completion = waitForOAuthCompletion('test');
    await vi.advanceTimersByTimeAsync(1500);
    await completion;
    expect(getStatus).toHaveBeenCalledTimes(2);
  });

  it('never overlaps slow status requests', async () => {
    vi.useFakeTimers();
    let resolveStatus!: (value: Awaited<ReturnType<typeof api.getOAuthStatus>>) => void;
    const getStatus = vi.spyOn(api, 'getOAuthStatus').mockImplementation(() => new Promise(resolve => { resolveStatus = resolve; }));
    const completion = waitForOAuthCompletion('test');
    await vi.advanceTimersByTimeAsync(4500);
    expect(getStatus).toHaveBeenCalledTimes(1);
    resolveStatus({ state: 'test', status: 'completed', authUrl: '' });
    await completion;
  });

  it('reports persistent failures instead of silently stopping', async () => {
    vi.useFakeTimers();
    vi.spyOn(api, 'getOAuthStatus').mockRejectedValue(new TypeError('fetch failed'));
    const check = expect(waitForOAuthCompletion('test')).rejects.toThrow('无法获取登录状态');
    await vi.advanceTimersByTimeAsync(3000);
    await check;
  });
});
