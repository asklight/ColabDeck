import crypto from 'node:crypto';
import type {
  AcceleratorModel,
  ConnectRuntimeSchema,
  PreemptedRuntimeNotice,
  RuntimeInstance,
  RuntimeQueueState,
  RuntimeShape,
  RuntimeSpecInfo,
  RuntimeVariant,
} from '@colab-deck/shared';
import type { z } from 'zod';
import type { AccountManager } from '../auth/manager.js';
import type { ColabBackendAdapter } from '../colab/adapter.js';
import { ColabApiError } from '../colab/errors.js';
import { ConnectionRefresher } from '../colab/refresher.js';
import type { ColabRuntimeRecord } from '../colab/v2-client.js';
import type { ColabDeckDb } from '../db/sqlite.js';
import type { CcuPollerService } from './ccu-poller.js';
import type { EventBus } from './event-bus.js';
import type { LedgerService } from './ledger.js';

export type ConnectRuntimeInput = z.infer<typeof ConnectRuntimeSchema>;

function variantForAccelerator(acc: AcceleratorModel, requestedVariant: RuntimeVariant): RuntimeVariant {
  if (acc === 'CPU') return 'DEFAULT';
  if (acc === 'V5E1' || acc === 'V28') return 'TPU';
  return requestedVariant === 'DEFAULT' || requestedVariant === 'TPU' ? 'GPU' : requestedVariant;
}

export class RuntimeService {
  private readonly db: ColabDeckDb;
  private readonly accounts: AccountManager;
  private readonly getAdapter: () => ColabBackendAdapter;
  private readonly eventBus: EventBus;
  private readonly ledger: LedgerService;
  private readonly ccuPoller: CcuPollerService;
  private readonly refresher: ConnectionRefresher;

  private readonly managedRuntimes = new Map<string, RuntimeInstance>();
  private readonly externalRuntimes = new Map<string, RuntimeInstance>();
  private readonly externalProxyTokens = new Map<string, string>();
  private readonly queueControllers = new Map<string, { cancelled: boolean }>();
  private recentPreempted: PreemptedRuntimeNotice[] = [];
  private backgroundEnabled = false;

  private onBeforeDisconnectHook?: (runtimeId: string) => Promise<void>;
  private assertReleaseReady?: (runtimeId: string) => void;
  private onTokenRefreshedHook?: (runtimeId: string) => Promise<void>;
  private onRuntimeReadyHook?: (runtime: RuntimeInstance) => void;

  constructor(deps: {
    db: ColabDeckDb;
    accounts: AccountManager;
    getAdapter: () => ColabBackendAdapter;
    eventBus: EventBus;
    ledger: LedgerService;
    ccuPoller: CcuPollerService;
  }) {
    this.db = deps.db;
    this.accounts = deps.accounts;
    this.getAdapter = deps.getAdapter;
    this.eventBus = deps.eventBus;
    this.ledger = deps.ledger;
    this.ccuPoller = deps.ccuPoller;

    this.refresher = new ConnectionRefresher({
      onRefresh: async (runtimeId) => {
        if (!this.getRuntime(runtimeId)) return null;
        const updated = await this.refreshRuntimeConnection(runtimeId);
        return { tokenExpiresAt: updated.tokenExpiresAt };
      },
      onError: () => {
        // Ignore transient refresh failure; next poll or request will reconcile
      },
    });

    this.rehydrateFromDb();
  }

  setBackgroundEnabled(enabled: boolean): void {
    this.backgroundEnabled = enabled;
  }

  isBackgroundEnabled(): boolean {
    return this.backgroundEnabled;
  }

  getRecentPreempted(): PreemptedRuntimeNotice[] {
    return [...this.recentPreempted];
  }

  dismissPreempted(runtimeId: string): void {
    this.recentPreempted = this.recentPreempted.filter((n) => n.runtimeId !== runtimeId);
  }

  setLifecycleHooks(hooks: {
    onBeforeDisconnect?: (runtimeId: string) => Promise<void>;
    assertReleaseReady?: (runtimeId: string) => void;
    onTokenRefreshed?: (runtimeId: string) => Promise<void>;
    onRuntimeReady?: (runtime: RuntimeInstance) => void;
  }): void {
    this.onBeforeDisconnectHook = hooks.onBeforeDisconnect;
    this.assertReleaseReady = hooks.assertReleaseReady;
    this.onTokenRefreshedHook = hooks.onTokenRefreshed;
    this.onRuntimeReadyHook = hooks.onRuntimeReady;
  }

  private rehydrateFromDb(): void {
    const rows = this.db.listManagedRuntimeRows();
    for (const row of rows) {
      const account = this.accounts.getAccount(row.account_id);
      if (!account) continue;
      const rt: RuntimeInstance = {
        id: row.runtime_id,
        accountId: row.account_id,
        accountEmail: account.email,
        label: row.label,
        ownership: 'managed',
        status: 'connected',
        variant: row.variant as RuntimeVariant,
        accelerator: row.accelerator as AcceleratorModel,
        shape: row.shape as RuntimeShape,
        endpoint: row.endpoint,
        baseUrl: row.base_url,
        tokenExpiresAt: row.token_expiry,
        // Persisted flags are hints. Re-probe each runtime after a restart.
        driveMounted: false,
        workspaceReady: false,
        workspacePhase: 'connected',
        createdAt: row.created_at,
      };
      this.managedRuntimes.set(rt.id, rt);
      this.refresher.schedule(rt.id, rt.tokenExpiresAt);
    }
  }

  stop(): void {
    this.refresher.cancelAll();
    for (const ctrl of this.queueControllers.values()) {
      ctrl.cancelled = true;
    }
    this.queueControllers.clear();
  }

  getRuntimeProxyAuth(runtimeId: string): {
    accountId: string;
    endpoint: string;
    baseUrl: string;
    proxyToken: string;
  } | null {
    const managed = this.managedRuntimes.get(runtimeId);
    if (managed) {
      const token = this.db.getRuntimeProxyToken(runtimeId);
      if (token) {
        return {
          accountId: managed.accountId,
          endpoint: managed.endpoint,
          baseUrl: managed.baseUrl,
          proxyToken: token,
        };
      }
    }
    const external = this.externalRuntimes.get(runtimeId);
    if (external) {
      const token = this.externalProxyTokens.get(runtimeId);
      if (token) {
        return {
          accountId: external.accountId,
          endpoint: external.endpoint,
          baseUrl: external.baseUrl,
          proxyToken: token,
        };
      }
    }
    return null;
  }

  getRuntime(runtimeId: string): RuntimeInstance | null {
    const rt = this.managedRuntimes.get(runtimeId) ?? this.externalRuntimes.get(runtimeId);
    return rt ? { ...rt } : null;
  }

  setWorkspacePhase(runtimeId: string, phase: NonNullable<RuntimeInstance['workspacePhase']>, error?: string): void {
    const rt = this.managedRuntimes.get(runtimeId) ?? this.externalRuntimes.get(runtimeId);
    if (!rt) return;
    rt.workspacePhase = phase;
    rt.workspaceError = error;
    this.eventBus.emit({ type: 'runtimes.updated', runtimes: this.getAllRuntimes() });
  }

  getManagedRuntimes(): RuntimeInstance[] {
    return Array.from(this.managedRuntimes.values()).map((rt) => ({ ...rt }));
  }

  getAllRuntimes(): RuntimeInstance[] {
    return [
      ...this.getManagedRuntimes(),
      ...Array.from(this.externalRuntimes.values()).map((rt) => ({ ...rt })),
    ];
  }

  getActiveAcceleratorsForAccount(accountId: string): AcceleratorModel[] {
    return this.getAllRuntimes()
      .filter((r) => r.accountId === accountId)
      .map((r) => r.accelerator);
  }

  async listRuntimeSpecs(accountId?: string): Promise<RuntimeSpecInfo[]> {
    const account = accountId
      ? this.accounts.getAccount(accountId)
      : this.accounts.getActiveAccount();
    if (!account) {
      throw new ColabApiError('VALIDATION_ERROR', 'No active Google account available', 400);
    }
    return this.getAdapter().listRuntimeSpecs(account.id);
  }

  async reconcileRuntimes(accountId?: string): Promise<RuntimeInstance[]> {
    const targetAccounts = accountId
      ? [this.accounts.getAccount(accountId)].filter((a): a is NonNullable<typeof a> => Boolean(a))
      : this.accounts.listAccounts().filter((a) => a.status !== 'reauth_required');

    const adapter = this.getAdapter();
    let changed = false;
    const newlyDiscoveredExternal: RuntimeInstance[] = [];

    const settled = await Promise.allSettled(
      targetAccounts.map(async (account) => ({
        account,
        remote: await adapter.listRuntimes(account.id),
      })),
    );

    for (const result of settled) {
      if (result.status === 'rejected') {
        if (result.reason instanceof ColabApiError && result.reason.code === 'REAUTH_REQUIRED') {
          changed = true;
        }
        continue;
      }

      const { account, remote } = result.value;
      const remoteById = new Map(remote.map((r) => [r.id, r]));
      const remoteByEndpoint = new Map(remote.map((r) => [r.endpoint, r]));

      for (const [id, managed] of Array.from(this.managedRuntimes.entries())) {
        if (managed.accountId !== account.id) continue;
        const matched = remoteById.get(id) ?? remoteByEndpoint.get(managed.endpoint);
        if (!matched) {
          await this.handleRuntimePreempted(id);
          changed = true;
        } else {
          if (matched.proxyToken) {
            this.db.updateRuntimeProxyToken(id, matched.proxyToken, matched.tokenExpiresAt);
          }
          managed.baseUrl = matched.baseUrl || managed.baseUrl;
          managed.tokenExpiresAt = matched.tokenExpiresAt;
        }
      }

      for (const [extId, ext] of Array.from(this.externalRuntimes.entries())) {
        if (ext.accountId === account.id && !remoteById.has(extId) && !remoteByEndpoint.has(ext.endpoint)) {
          await this.handleRuntimePreempted(extId);
          changed = true;
        }
      }

      const managedEndpoints = new Set(
        Array.from(this.managedRuntimes.values()).map((m) => m.endpoint),
      );

      for (const rec of remote) {
        if (this.managedRuntimes.has(rec.id) || managedEndpoints.has(rec.endpoint)) continue;
        if (rec.proxyToken) {
          this.externalProxyTokens.set(rec.id, rec.proxyToken);
        }
        const existing = this.externalRuntimes.get(rec.id);
        if (existing) {
          existing.baseUrl = rec.baseUrl || existing.baseUrl;
          existing.tokenExpiresAt = rec.tokenExpiresAt;
          existing.endpoint = rec.endpoint;
          this.refresher.schedule(rec.id, rec.tokenExpiresAt);
        } else {
          const extInstance: RuntimeInstance = {
            id: rec.id,
            accountId: account.id,
            accountEmail: account.email,
            label: `Colab Web · ${rec.accelerator}`,
            ownership: rec.ownershipHint ?? 'external',
            status: 'connected',
            variant: rec.variant,
            accelerator: rec.accelerator,
            shape: rec.shape,
            endpoint: rec.endpoint,
            baseUrl: rec.baseUrl,
            tokenExpiresAt: rec.tokenExpiresAt,
            driveMounted: false,
            workspaceReady: false,
            createdAt: new Date().toISOString(),
          };
          this.externalRuntimes.set(rec.id, extInstance);
          this.refresher.schedule(rec.id, rec.tokenExpiresAt);
          newlyDiscoveredExternal.push(extInstance);
          changed = true;
        }
      }
    }

    if (this.backgroundEnabled) {
      for (const ext of newlyDiscoveredExternal) {
        const token = this.externalProxyTokens.get(ext.id) || '';
        this.onRuntimeReadyHook?.(ext);
        void adapter.onRuntimeConnected?.(ext, token).catch(() => undefined);
      }
    }
    if (changed) {
      this.eventBus.emit({ type: 'runtimes.updated', runtimes: this.getAllRuntimes() });
    }
    return this.getAllRuntimes();
  }

  cancelQueue(requestId: string): void {
    const ctrl = this.queueControllers.get(requestId);
    if (ctrl) {
      ctrl.cancelled = true;
    }
  }

  async connectRuntime(input: ConnectRuntimeInput): Promise<RuntimeInstance> {
    const account = input.accountId
      ? this.accounts.getAccount(input.accountId)
      : this.accounts.getActiveAccount();
    if (!account) {
      throw new ColabApiError('VALIDATION_ERROR', 'No active Google account selected', 400);
    }

    const requestId = crypto.randomUUID();
    const ctrl = { cancelled: false };
    this.queueControllers.set(requestId, ctrl);

    const fallbackChain: AcceleratorModel[] = [
      input.accelerator,
      ...input.fallbackAccelerators.filter((a, idx, arr) => a !== input.accelerator && arr.indexOf(a) === idx),
    ];
    const shape: RuntimeShape = input.highMem ? 'SHAPE_HIGHMEM' : 'SHAPE_STANDARD';
    const maxAttempts = input.retryOnUnavailable ? input.maxRetryAttempts : 1;
    const adapter = this.getAdapter();

    try {
      let lastUnavailableErr: ColabApiError | null = null;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        for (const candidate of fallbackChain) {
          if (ctrl.cancelled) {
            throw new ColabApiError('VALIDATION_ERROR', 'Runtime launch cancelled by user', 499);
          }

          const queueState: RuntimeQueueState = {
            attempt,
            activeCandidate: candidate,
            fallbackChain,
            nextRetryAt: null,
            lastError: lastUnavailableErr?.message,
          };
          this.eventBus.emit({
            type: 'runtime.queue_progress',
            requestId,
            accountId: account.id,
            state: queueState,
          });

          let allocated: {
            record: Awaited<ReturnType<ColabBackendAdapter['assignRuntime']>>;
            instance: RuntimeInstance;
          } | null = null;

          try {
            const record = await adapter.assignRuntime(account.id, {
              variant: variantForAccelerator(candidate, input.variant),
              accelerator: candidate,
              shape,
            });

            const createdAt = new Date().toISOString();
            const label =
              input.label ||
              `${record.accelerator} ${record.shape === 'SHAPE_HIGHMEM' ? 'High-RAM' : 'Standard'}`;

            this.db.saveManagedRuntime({
              runtimeId: record.id,
              accountId: account.id,
              label,
              variant: record.variant,
              accelerator: record.accelerator,
              shape: record.shape,
              endpoint: record.endpoint,
              baseUrl: record.baseUrl,
              proxyToken: record.proxyToken,
              tokenExpiry: record.tokenExpiresAt,
              driveMounted: false,
              createdAt,
            });

            const instance: RuntimeInstance = {
              id: record.id,
              accountId: account.id,
              accountEmail: account.email,
              label,
              ownership: 'managed',
              status: 'connected',
              variant: record.variant,
              accelerator: record.accelerator,
              shape: record.shape,
              endpoint: record.endpoint,
              baseUrl: record.baseUrl,
              tokenExpiresAt: record.tokenExpiresAt,
              driveMounted: false,
              workspaceReady: false,
              createdAt,
            };

            allocated = { record, instance };

            this.managedRuntimes.set(instance.id, instance);
            this.refresher.schedule(instance.id, instance.tokenExpiresAt);
            this.ledger.startSession({
              runtime: instance,
              startCcu: account.ccu?.paidComputeUnitsBalance ?? 0,
            });
            if (this.backgroundEnabled) {
              // Start Drive auto-mount synchronously BEFORE emitting runtimes.updated so it
              // acquires the helper kernel priority lock ahead of UI telemetry/terminal probes.
              this.onRuntimeReadyHook?.(instance);
              void this.ccuPoller.refreshAccountNow(account.id).catch(() => undefined);
              void adapter.onRuntimeConnected?.(instance, record.proxyToken).catch(() => undefined);
              this.eventBus.emit({ type: 'runtimes.updated', runtimes: this.getAllRuntimes() });
            } else {
              this.eventBus.emit({ type: 'runtimes.updated', runtimes: this.getAllRuntimes() });
              await adapter.onRuntimeConnected?.(instance, record.proxyToken);
              await this.ccuPoller.refreshAccountNow(account.id).catch(() => undefined);
            }

            return this.getRuntime(instance.id)!;
          } catch (err) {
            // Allocation can succeed before local Jupyter/kernel setup fails.
            // Release that runtime immediately so a failed request cannot leave
            // a paid instance running in the background.
            if (allocated) {
              let released = false;
              try {
                await adapter.deleteRuntime(account.id, allocated.record.id, {
                  baseUrl: allocated.record.baseUrl,
                  proxyToken: allocated.record.proxyToken,
                });
                released = true;
              } catch {
                // Keep the managed row when release fails so the user can retry
                // from the normal release action and we do not lose its endpoint.
              }
              if (released) {
                this.refresher.cancel(allocated.instance.id);
                this.managedRuntimes.delete(allocated.instance.id);
                this.db.deleteManagedRuntime(allocated.instance.id);
                this.ledger.endSession({
                  runtimeId: allocated.instance.id,
                  endCcu: null,
                  stopReason: 'connection_failed',
                });
                this.eventBus.emit({ type: 'runtimes.updated', runtimes: this.getAllRuntimes() });
              }
            }
            if (err instanceof ColabApiError && err.code === 'ACCELERATOR_UNAVAILABLE') {
              lastUnavailableErr = err;
              continue;
            }
            throw err;
          }
        }

        if (attempt < maxAttempts) {
          const nextRetryAt = new Date(Date.now() + input.retryIntervalSec * 1000).toISOString();
          this.eventBus.emit({
            type: 'runtime.queue_progress',
            requestId,
            accountId: account.id,
            state: {
              attempt,
              activeCandidate: fallbackChain[fallbackChain.length - 1],
              fallbackChain,
              nextRetryAt,
              lastError: lastUnavailableErr?.message,
            },
          });
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, input.retryIntervalSec * 1000);
            t.unref?.();
          });
        }
      }

      throw (
        lastUnavailableErr ??
        new ColabApiError(
          'ACCELERATOR_UNAVAILABLE',
          `No accelerators available for candidates: ${fallbackChain.join(', ')}`,
          503,
        )
      );
    } finally {
      this.queueControllers.delete(requestId);
    }
  }

  async refreshRuntimeConnection(runtimeId: string): Promise<RuntimeInstance> {
    if (this.releaseFlights.has(runtimeId) || this.getRuntime(runtimeId)?.status === 'releasing')
      throw new ColabApiError('VALIDATION_ERROR', 'Runtime release is in progress', 409);
    const managed = this.managedRuntimes.get(runtimeId);
    const external = this.externalRuntimes.get(runtimeId);
    const existing = managed ?? external;
    if (!existing) {
      throw new ColabApiError('RUNTIME_NOT_FOUND', `Runtime ${runtimeId} not found`, 404);
    }

    const adapter = this.getAdapter();
    let refreshed: ColabRuntimeRecord;
    try {
      refreshed = await adapter.refreshRuntimeConnection(existing.accountId, runtimeId);
    } catch (err) {
      if (err instanceof ColabApiError && err.code === 'RUNTIME_NOT_FOUND') {
        await this.handleRuntimePreempted(runtimeId);
        throw new ColabApiError(
          'RUNTIME_NOT_FOUND',
          'Colab 运行时已过期或被回收，请重新开机',
          404,
        );
      }
      throw err;
    }
    if (managed) {
      this.db.updateRuntimeProxyToken(runtimeId, refreshed.proxyToken, refreshed.tokenExpiresAt);
    } else if (external && refreshed.proxyToken) {
      this.externalProxyTokens.set(runtimeId, refreshed.proxyToken);
    }
    existing.baseUrl = refreshed.baseUrl || existing.baseUrl;
    existing.tokenExpiresAt = refreshed.tokenExpiresAt;
    if (existing.status !== 'releasing') existing.status = 'connected';

    await adapter.onRuntimeTokenRefreshed?.(runtimeId, existing.baseUrl, refreshed.proxyToken);
    await this.onTokenRefreshedHook?.(runtimeId);
    this.refresher.schedule(runtimeId, existing.tokenExpiresAt);
    this.eventBus.emit({ type: 'runtimes.updated', runtimes: this.getAllRuntimes() });
    return this.getRuntime(runtimeId)!;
  }

  private readonly releaseFlights=new Map<string,Promise<void>>();
  disconnectRuntime(runtimeId:string,stopReason='manual_release',beforeDelete?:()=>Promise<void>):Promise<void> {
    const existing=this.releaseFlights.get(runtimeId);if(existing)return existing;
    const flight=this.releaseRuntime(runtimeId,stopReason,beforeDelete).finally(()=>this.releaseFlights.delete(runtimeId));
    this.releaseFlights.set(runtimeId,flight);return flight;
  }
  private async releaseRuntime(runtimeId: string, stopReason: string,beforeDelete?:()=>Promise<void>): Promise<void> {
    const managed = this.managedRuntimes.get(runtimeId);
    const external = this.externalRuntimes.get(runtimeId);
    const target = managed ?? external;
    if (!target) {
      throw new ColabApiError('RUNTIME_NOT_FOUND', `Runtime ${runtimeId} not found`, 404);
    }

    if (managed) this.assertReleaseReady?.(runtimeId);
    target.status = 'releasing';
    this.eventBus.emit({ type: 'runtimes.updated', runtimes: this.getAllRuntimes() });

    await this.onBeforeDisconnectHook?.(runtimeId).catch(() => undefined);
    this.refresher.cancel(runtimeId);

    const adapter = this.getAdapter();
    const auth = this.getRuntimeProxyAuth(runtimeId);
    const proxyToken = auth?.proxyToken ?? this.db.getRuntimeProxyToken(runtimeId);
    try {
      if (beforeDelete) await beforeDelete();
      else if (managed) await adapter.beforeManualRelease?.(runtimeId);
      try {
        await adapter.deleteRuntime(
          target.accountId,
          target.id,
          proxyToken ? { baseUrl: target.baseUrl, proxyToken } : undefined,
        );
      } catch (err) {
        if (!(err instanceof ColabApiError && err.code === 'RUNTIME_NOT_FOUND')) throw err;
        const remaining = await adapter.listRuntimes(target.accountId);
        if (remaining.some((r) => r.id === target.id || r.endpoint === target.endpoint)) throw err;
      }
      let remaining = await adapter.listRuntimes(target.accountId);
      for(let check=1;check<=2&&remaining.some(r=>r.id===target.id||r.endpoint===target.endpoint);check++){
        await new Promise(resolve=>setTimeout(resolve,500*check));
        remaining=await adapter.listRuntimes(target.accountId);
      }
      if (remaining.some((r) => r.id === target.id || r.endpoint === target.endpoint)) {
        throw new Error('Remote runtime still exists after release; local billing session retained');
      }
    } catch (err) {
      target.status = 'connected';
      this.refresher.schedule(runtimeId, target.tokenExpiresAt);
      this.eventBus.emit({ type: 'runtimes.updated', runtimes: this.getAllRuntimes() });
      throw err;
    }
    await adapter.onRuntimeDisconnected?.(runtimeId).catch(() => undefined);

    if (managed) {
      this.managedRuntimes.delete(runtimeId);
      this.db.deleteManagedRuntime(runtimeId);
    }
    if (external) {
      this.externalRuntimes.delete(runtimeId);
      this.externalProxyTokens.delete(runtimeId);
    }

    const updatedAcct = await this.ccuPoller.refreshAccountNow(target.accountId).catch(() => null);
    if (managed) {
      this.ledger.endSession({
        runtimeId,
        endCcu: updatedAcct?.ccu?.paidComputeUnitsBalance ?? null,
        stopReason,
      });
    }

    this.eventBus.emit({ type: 'runtimes.updated', runtimes: this.getAllRuntimes() });
  }

  async handleRuntimePreempted(
    runtimeId: string,
    reason = '已被 Google Colab 远端回收或闲置释放',
  ): Promise<void> {
    const managed = this.managedRuntimes.get(runtimeId);
    const external = this.externalRuntimes.get(runtimeId);
    const target = managed ?? external;
    if (!target) return;

    await this.onBeforeDisconnectHook?.(runtimeId).catch(() => undefined);
    this.refresher.cancel(runtimeId);
    await this.getAdapter().onRuntimeDisconnected?.(runtimeId).catch(() => undefined);

    if (managed) {
      this.managedRuntimes.delete(runtimeId);
      this.db.deleteManagedRuntime(runtimeId);

      const updatedAcct = await this.ccuPoller.refreshAccountNow(managed.accountId).catch(() => null);
      this.ledger.endSession({
        runtimeId,
        endCcu: updatedAcct?.ccu?.paidComputeUnitsBalance ?? null,
        stopReason: 'preempted',
      });
    } else if (external) {
      this.externalRuntimes.delete(runtimeId);
      this.externalProxyTokens.delete(runtimeId);
    }

    const notice: PreemptedRuntimeNotice = {
      runtimeId: target.id,
      accountId: target.accountId,
      accountEmail: target.accountEmail,
      label: target.label,
      variant: target.variant,
      accelerator: target.accelerator,
      shape: target.shape,
      preemptedAt: new Date().toISOString(),
      reason,
    };
    this.recentPreempted = [
      notice,
      ...this.recentPreempted.filter((n) => n.runtimeId !== notice.runtimeId),
    ].slice(0, 5);

    this.eventBus.emit({ type: 'runtimes.updated', runtimes: this.getAllRuntimes() });
    this.eventBus.emit({ type: 'runtime.preempted', notice });
  }

  setDriveMounted(
    runtimeId: string, mounted: boolean, workspaceReady = mounted,
    method?: RuntimeInstance['driveMountMethod'], timings?: RuntimeInstance['driveMountTimings'],
  ): void {
    const rt = this.managedRuntimes.get(runtimeId) ?? this.externalRuntimes.get(runtimeId);
    if (!rt) return;
    rt.driveMounted = mounted;
    rt.workspaceReady = workspaceReady;
    rt.driveMountMethod = mounted ? method ?? rt.driveMountMethod : undefined;
    rt.driveMountTimings = mounted ? timings ?? rt.driveMountTimings : undefined;
    if (this.managedRuntimes.has(runtimeId)) {
      this.db.updateRuntimeDriveMounted(runtimeId, mounted);
    }
    this.eventBus.emit({ type: 'runtimes.updated', runtimes: this.getAllRuntimes() });
  }
}
