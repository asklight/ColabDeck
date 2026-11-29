import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoogleHttpClient } from '../src/services/google-http.js';
import { isInvalidGrantError, refreshGoogleToken, startLoopbackOAuthFlow } from '../src/auth/oauth.js';

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('Google requests', () => {
  it('retries a failed connection and reads the body through the injected transport', async () => {
    const transport = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(Response.json({ currentBalance: 200 }));
    const response = await new GoogleHttpClient(transport, 1000, 0).request('https://example.com/ccu');
    expect(JSON.parse(response.body)).toEqual({ currentBalance: 200 });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('retries transient HTTP errors but not permission errors or long Retry-After delays', async () => {
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(new Response('{}'));
    const client = new GoogleHttpClient(transport, 1000, 0);
    expect((await client.request('https://example.com/ccu')).status).toBe(200);
    transport.mockClear().mockResolvedValueOnce(new Response('', { status: 403 }));
    expect((await client.request('https://example.com/ccu')).status).toBe(403);
    expect(transport).toHaveBeenCalledTimes(1);
    transport.mockClear().mockResolvedValueOnce(new Response('', { status: 429, headers: { 'Retry-After': '120' } }));
    expect((await client.request('https://example.com/ccu')).status).toBe(429);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('bounds stalled requests and reports a useful error without request secrets', async () => {
    const transport = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    }));
    const pending = new GoogleHttpClient(transport, 10, 1).request('https://example.com/', { headers: { Authorization: 'Bearer secret-token' } });
    await expect(pending).rejects.toThrow('请检查网络或系统代理');
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('does not retry an explicitly cancelled request', async () => {
    const controller = new AbortController();
    const transport = vi.fn<typeof fetch>().mockImplementation(async () => {
      controller.abort();
      throw new TypeError('fetch failed');
    });
    await expect(new GoogleHttpClient(transport).request('https://example.com/', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('refreshes tokens through the same transport with bounded retry and retains refresh tokens', async () => {
    const transport = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(Response.json({ access_token: 'next-access', expires_in: 3600 }));
    const result = await refreshGoogleToken({ clientId: 'test-client', clientSecret: 'test-secret', refreshToken: 'old-refresh' }, new GoogleHttpClient(transport, 1000, 0));
    expect(result).toMatchObject({ accessToken: 'next-access', refreshToken: 'old-refresh' });
    const [url, init] = transport.mock.calls[1];
    expect(url).toBe('https://oauth2.googleapis.com/token');
    expect(new URLSearchParams(String(init?.body)).get('grant_type')).toBe('refresh_token');
  });

  it('preserves invalid_grant and does not retry revoked refresh tokens', async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    const error = await refreshGoogleToken({ clientId: 'id', clientSecret: 'secret', refreshToken: 'revoked' }, new GoogleHttpClient(transport)).catch(err => err);
    expect(isInvalidGrantError(error)).toBe(true);
    expect(transport).toHaveBeenCalledTimes(1);
  });
});

describe('OAuth callback resilience', () => {
  it('does not replay single-use authorization codes when transport fails', async () => {
    const transport = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('fetch failed'));
    const flow = await startLoopbackOAuthFlow({ clientId: 'id', clientSecret: 'secret', scopes: ['email'], httpClient: new GoogleHttpClient(transport, 1000, 0) });
    const failure = expect(flow.waitForCompletion).rejects.toThrow('请检查网络或系统代理');
    try {
      const response = await fetch(`${flow.redirectUri}?state=${flow.state}&code=one-use-code`);
      expect(response.status).toBe(500);
      const html = await response.text();
      expect(html).toContain('暂时无法连接账号');
      expect(html).not.toContain('one-use-code');
      await failure;
      expect(transport).toHaveBeenCalledTimes(1);
    } finally { flow.cancel(); }
  });

  it('retries profile retrieval without replaying the authorization code, and rejects duplicate callbacks', async () => {
    let releaseProfile!: () => void;
    let profileStarted!: () => void;
    const started = new Promise<void>(resolve => { profileStarted = resolve; });
    const blocked = new Promise<void>(resolve => { releaseProfile = resolve; });
    let profileCalls = 0;
    const transport = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      if (String(url).includes('/token')) return Response.json({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 });
      profileCalls += 1;
      if (profileCalls === 1) throw new TypeError('fetch failed');
      profileStarted();
      await blocked;
      return Response.json({ id: '123', email: '<img src=x onerror=alert(1)>@example.com' });
    });
    const flow = await startLoopbackOAuthFlow({ clientId: 'id', clientSecret: 'secret', scopes: ['email'], httpClient: new GoogleHttpClient(transport, 1000, 0), workbenchUrl: 'javascript:alert(1)' });
    const url = `${flow.redirectUri}?state=${flow.state}&code=one-use-code`;
    try {
      const callback = fetch(url);
      await started;
      expect((await fetch(url)).status).toBe(409);
      releaseProfile();
      const response = await callback;
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;@example.com');
      expect(html).not.toContain('<img src=x');
      expect(html).not.toContain('javascript:');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('referrer-policy')).toBe('no-referrer');
      expect(response.headers.get('content-security-policy')).toContain("script-src 'nonce-");
      expect((await flow.waitForCompletion).profile.email).toBe('<img src=x onerror=alert(1)>@example.com');
      expect(transport.mock.calls.filter(([target]) => String(target).includes('/token'))).toHaveLength(1);
      expect(profileCalls).toBe(2);
    } finally { releaseProfile(); flow.cancel(); }
  });
});
