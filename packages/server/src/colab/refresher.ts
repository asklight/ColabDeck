export interface RefresherEntry {
  runtimeId: string;
  tokenExpiresAt: string;
  retryAttempt: number;
  timer: NodeJS.Timeout;
}

export class ConnectionRefresher {
  private readonly entries = new Map<string, RefresherEntry>();
  private readonly leadTimeMs: number;
  private readonly minDelayMs: number;
  private readonly retryBaseDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly onRefresh: (runtimeId: string) => Promise<{ tokenExpiresAt: string } | null>;
  private readonly onError?: (runtimeId: string, err: unknown) => void;

  constructor(options: {
    leadTimeMs?: number;
    minDelayMs?: number;
    retryBaseDelayMs?: number;
    maxRetryDelayMs?: number;
    onRefresh: (runtimeId: string) => Promise<{ tokenExpiresAt: string } | null>;
    onError?: (runtimeId: string, err: unknown) => void;
  }) {
    this.leadTimeMs = options.leadTimeMs ?? 5 * 60_000;
    this.minDelayMs = options.minDelayMs ?? 10_000;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 15_000;
    this.maxRetryDelayMs = options.maxRetryDelayMs ?? 120_000;
    this.onRefresh = options.onRefresh;
    this.onError = options.onError;
  }

  schedule(runtimeId: string, tokenExpiresAt: string): void {
    const expiryMs = Date.parse(tokenExpiresAt);
    const rawDelay = Number.isFinite(expiryMs)
      ? expiryMs - Date.now() - this.leadTimeMs
      : this.minDelayMs;
    const delayMs = Math.max(this.minDelayMs, rawDelay);
    this.scheduleTimer(runtimeId, tokenExpiresAt, delayMs, 0);
  }

  private scheduleTimer(
    runtimeId: string,
    tokenExpiresAt: string,
    delayMs: number,
    retryAttempt: number,
  ): void {
    this.cancel(runtimeId);

    const timer = setTimeout(async () => {
      const activeAtFire = this.entries.get(runtimeId);
      if (!activeAtFire || activeAtFire.timer !== timer) {
        return;
      }

      try {
        const result = await this.onRefresh(runtimeId);
        const activeAfter = this.entries.get(runtimeId);
        if (!activeAfter || activeAfter.timer !== timer) {
          return;
        }

        if (result) {
          this.schedule(runtimeId, result.tokenExpiresAt);
        } else {
          this.entries.delete(runtimeId);
        }
      } catch (err) {
        this.onError?.(runtimeId, err);
        const activeOnErr = this.entries.get(runtimeId);
        if (!activeOnErr || activeOnErr.timer !== timer) {
          return;
        }
        const retryDelayMs = Math.min(
          this.maxRetryDelayMs,
          this.retryBaseDelayMs * 2 ** retryAttempt,
        );
        this.scheduleTimer(runtimeId, tokenExpiresAt, retryDelayMs, retryAttempt + 1);
      }
    }, delayMs);
    timer.unref?.();

    this.entries.set(runtimeId, { runtimeId, tokenExpiresAt, retryAttempt, timer });
  }

  cancel(runtimeId: string): void {
    const existing = this.entries.get(runtimeId);
    if (existing) {
      clearTimeout(existing.timer);
      this.entries.delete(runtimeId);
    }
  }

  cancelAll(): void {
    for (const id of Array.from(this.entries.keys())) {
      this.cancel(id);
    }
  }

  has(runtimeId: string): boolean {
    return this.entries.has(runtimeId);
  }
}
