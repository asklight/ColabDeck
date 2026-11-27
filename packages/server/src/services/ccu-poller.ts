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
        if (err instanceof ColabApiError && err.code === 'REAUTH_REQUIRED') {
          changed = true;
          continue;
        }
        const prevErrors = state?.consecutiveErrors ?? 0;
        const nextErrors = prevErrors + 1;
        const skip = Math.min(15, Math.pow(2, nextErrors - 1) - 1);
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

  private async refreshAccountInternal(accountId: string): Promise<AccountSummary> {
    const adapter = this.getAdapter();
    const activeAccs = this.getActiveAccelerators(accountId);
    const ccu = await adapter.getUserInfo(accountId, activeAccs);
    return this.accounts.updateAccountCcu(accountId, ccu);
  }

  async refreshAccountNow(accountId: string): Promise<AccountSummary> {
    const updated = await this.refreshAccountInternal(accountId);
    this.backoffByAccount.delete(accountId);
    this.eventBus.emit({
      type: 'accounts.updated',
      accounts: this.accounts.listAccounts(),
    });
    return updated;
  }

  async refreshAllNow(): Promise<AccountSummary[]> {
    const accounts = this.accounts.listAccounts();
    for (const account of accounts) {
      if (account.status === 'reauth_required') continue;
      await this.refreshAccountInternal(account.id).catch(() => undefined);
    }
    const latest = this.accounts.listAccounts();
    this.eventBus.emit({
      type: 'accounts.updated',
      accounts: latest,
    });
    return latest;
  }
}
