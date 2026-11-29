import { api, ApiClientError } from './client';

export async function waitForOAuthCompletion(state: string, signal?: AbortSignal) {
  const deadline = Date.now() + 5 * 60_000;
  let failures = 0;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    let status: Awaited<ReturnType<typeof api.getOAuthStatus>>;
    try {
      const timeout = AbortSignal.timeout(10_000);
      status = await api.getOAuthStatus(state, signal ? AbortSignal.any([signal, timeout]) : timeout);
      failures = 0;
    } catch (err) {
      signal?.throwIfAborted();
      failures += 1;
      if (err instanceof ApiClientError && err.status === 404) {
        throw new Error('登录已过期，请重新点击登录');
      }
      if (failures >= 3) throw new Error('无法获取登录状态，请确认 ColabDeck 正在运行后重试');
      await new Promise((resolve) => setTimeout(resolve, 1500));
      continue;
    }
    if (status.status === 'completed') return status.account;
    if (status.status === 'failed') throw new Error(status.error || 'Google 登录失败，请重试');
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  throw new Error('Google 授权等待超时，请重新点击登录');
}
