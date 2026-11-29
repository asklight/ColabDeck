import { setTimeout as delay } from 'node:timers/promises';

const TRANSIENT_STATUS = new Set([429, 500, 502, 503, 504]);

export interface GoogleResponse {
  ok: boolean;
  status: number;
  statusText: string;
  headers: Headers;
  body: string;
}

export class GoogleHttpClient {
  constructor(
    private readonly fetchFn: typeof fetch = (...args) => fetch(...args),
    private readonly timeoutMs = 12_000,
    private readonly retryDelayMs = 400,
  ) {}

  async request(
    url: string,
    init: RequestInit = {},
    retry = (init.method ?? 'GET').toUpperCase() === 'GET',
  ): Promise<GoogleResponse> {
    const attempts = retry ? 2 : 1;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      init.signal?.throwIfAborted();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      const signal = init.signal
        ? AbortSignal.any([init.signal, controller.signal])
        : controller.signal;
      let retryAfterMs = this.retryDelayMs;
      try {
        const response = await this.fetchFn(url, { ...init, signal });
        const body = await response.text();
        const retryAfter = response.headers.get('retry-after');
        if (retryAfter) {
          retryAfterMs = /^\d+$/.test(retryAfter)
            ? Number(retryAfter) * 1000
            : Math.max(0, Date.parse(retryAfter) - Date.now());
        }
        // Never retry before Google's requested delay, or keep a UI action waiting indefinitely.
        if (!TRANSIENT_STATUS.has(response.status) || attempt + 1 === attempts || retryAfterMs > 2000) {
          return { ok: response.ok, status: response.status, statusText: response.statusText, headers: response.headers, body };
        }
      } catch (err) {
        init.signal?.throwIfAborted();
        const error = err as Error & { cause?: { code?: string } };
        const code = error.cause?.code ?? '';
        const transient = controller.signal.aborted || error instanceof TypeError ||
          /TIMEOUT|ECONNRESET|EAI_AGAIN|ECONNREFUSED/.test(code) ||
          /net::ERR_(CONNECTION|TIMED_OUT|NAME_NOT_RESOLVED|PROXY|NETWORK)/.test(error.message);
        if (!transient) throw err;
        if (attempt + 1 === attempts) {
          throw new Error('无法连接 Google，请检查网络或系统代理后重试', { cause: err });
        }
      } finally {
        clearTimeout(timer);
      }
      await delay(Number.isFinite(retryAfterMs) ? retryAfterMs : this.retryDelayMs, undefined, {
        signal: init.signal ?? undefined,
      });
    }
    throw new Error('Google request did not complete');
  }
}
