import type { AcceleratorModel, AccountSummary } from '@colab-deck/shared';
import type { AccountManager } from '../auth/manager.js';
import type { ColabBackendAdapter } from '../colab/adapter.js';
import { ColabApiError } from '../colab/errors.js';
import type { ColabDeckDb } from '../db/sqlite.js';
import type { EventBus } from './event-bus.js';

interface BackoffState {
  consecutiveErrors: number;
  cyclesToSkip: number;
}

export class CcuPollerService {
  private readonly db: ColabDeckDb;
  private readonly accounts: AccountManager;
  private readonly getAdapter: () => ColabBackendAdapter;
  private readonly eventBus: EventBus;
  private readonly getActiveAccelerators: (accountId: string) => AcceleratorModel[];

  private timer: NodeJS.Timeout | null = null;
  private readonly backoffByAccount = new Map<string, BackoffState>();
  private readonly refreshInFlight = new Map<string, Promise<AccountSummary>>();
  private cycleInFlight = false;

  constructor(deps: {
    db: ColabDeckDb;
    accounts: AccountManager;
    getAdapter: () => ColabBackendAdapter;
    eventBus: EventBus;
    getActiveAccelerators: (accountId: string) => AcceleratorModel[];
  }) {
    this.db = deps.db;
    this.accounts = deps.accounts;
    this.getAdapter = deps.getAdapter;
    this.eventBus = deps.eventBus;
    this.getActiveAccelerators = deps.getActiveAccelerators;
  }

  start(): void {
    this.stop();
    const intervalSec = Math.max(15, this.db.getSettings().ccuPollIntervalSec);
    this.timer = setInterval(() => {
      void this.pollCycle();
    }, intervalSec * 1000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  restart(): void {
    this.start();
  }

  private async pollCycle(): Promise<void> {
    if (this.cycleInFlight) return;
    this.cycleInFlight = true;
    try {
      await this.runPollCycle();
    } finally {
      this.cycleInFlight = false;
    }
  }

  private async runPollCycle(): Promise<void> {
    const all = this.accounts.listAccounts();
    let changed = false;

    for (const account of all) {
      if (account.status === 'reauth_required') continue;
      const state = this.backoffByAccount.get(account.id);
      if (state && state.cyclesToSkip > 0) {
        state.cyclesToSkip -= 1;
        continue;
      }

      try {
        await this.refreshAccountInternal(account.id);
        this.backoffByAccount.delete(account.id);
        changed = true;
      } catch (err) {
        changed = true;
        if (err instanceof ColabApiError && err.code === 'REAUTH_REQUIRED') {
          continue;
        }
        const prevErrors = state?.consecutiveErrors ?? 0;
        const nextErrors = prevErrors + 1;
        const skip = Math.min(2, Math.pow(2, nextErrors - 1) - 1);
        this.backoffByAccount.set(account.id, {
          consecutiveErrors: nextErrors,
          cyclesToSkip: skip,
        });
      }
    }

    if (changed) {
      this.eventBus.emit({
        type: 'accounts.updated',
        accounts: this.accounts.listAccounts(),
      });
    }
  }

  private refreshAccountInternal(accountId: string): Promise<AccountSummary> {
    const existing = this.refreshInFlight.get(accountId);
    if (existing) return existing;
    const pending = this.fetchAccountCcu(accountId).finally(() => {
      this.refreshInFlight.delete(accountId);
    });
    this.refreshInFlight.set(accountId, pending);
    return pending;
  }

  private async fetchAccountCcu(accountId: string): Promise<AccountSummary> {
    const adapter = this.getAdapter();
    const activeAccs = this.getActiveAccelerators(accountId);
    try {
      const ccu = await adapter.getUserInfo(accountId, activeAccs);
      let resolvedCcu = ccu;
      if (ccu.subscriptionTier === null && adapter.getSubscription) {
        try {
          resolvedCcu = {
            ...ccu,
            subscriptionTier: await adapter.getSubscription(accountId),
          };
        } catch {
          // The balance endpoint remains useful when the subscription endpoint
          // is unavailable. Preserve a previously verified tier so a transient
          // Public API/quota failure does not erase the user's plan label.
          const previousTier = this.accounts.getAccount(accountId)?.ccu?.subscriptionTier;
          if (previousTier) {
            resolvedCcu = { ...ccu, subscriptionTier: previousTier };
          }
        }
      }
      this.db.updateAccountStatus(accountId, 'active', null);
      return this.accounts.updateAccountCcu(accountId, resolvedCcu);
    } catch (err) {
      const requiresLogin =
        (err instanceof ColabApiError && err.code === 'REAUTH_REQUIRED') ||
        this.accounts.getAccount(accountId)?.status === 'reauth_required';
      const message = err instanceof Error ? err.message : String(err);
      this.db.updateAccountStatus(
        accountId,
        requiresLogin ? 'reauth_required' : 'error',
        `CCU 刷新失败：${message.slice(0, 500)}`,
      );
      throw err;
    }
  }

  async refreshAccountNow(accountId: string): Promise<AccountSummary> {
    try {
      const updated = await this.refreshAccountInternal(accountId);
      this.backoffByAccount.delete(accountId);
      return updated;
    } finally {
      this.eventBus.emit({
        type: 'accounts.updated',
        accounts: this.accounts.listAccounts(),
      });
    }
  }

  async refreshAllNow(): Promise<AccountSummary[]> {
    const accounts = this.accounts.listAccounts();
    for (const account of accounts) {
      if (account.status === 'reauth_required') continue;
      try {
        await this.refreshAccountInternal(account.id);
        this.backoffByAccount.delete(account.id);
      } catch {
        // The per-account error is saved above; continue refreshing other accounts.
      }
    }
    const latest = this.accounts.listAccounts();
    this.eventBus.emit({
      type: 'accounts.updated',
      accounts: latest,
    });
    return latest;
  }
}
