import type {
  AcceleratorModel,
  AccountSummary,
  AppSettings,
  CodexIntegrationStatus,
  DriveCredentialSummary,
  LedgerSummary,
  PreemptedRuntimeNotice,
  RuntimeInstance,
  RuntimeQueueState,
  ServerEvent,
  TelemetrySnapshot,
  TransferTask,
} from '@colab-deck/shared';
import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { api } from './client';

export interface PendingDriveAuth {
  runtimeId: string;
  consentUrl: string;
  fallbackFromRclone?: boolean;
  fallbackReason?: string;
}

export interface ToastMessage {
  id: string;
  kind: 'info' | 'success' | 'warning' | 'error';
  text: string;
}

interface ColabDeckContextValue {
  wsConnected: boolean;
  accounts: AccountSummary[];
  activeAccount: AccountSummary | null;
  runtimes: RuntimeInstance[];
  selectedRuntimeId: string | null;
  selectedRuntime: RuntimeInstance | null;
  setSelectedRuntimeId: (id: string | null) => void;
  telemetryByRuntime: Record<string, TelemetrySnapshot[]>;
  ledgerSummary: LedgerSummary | null;
  settings: AppSettings | null;
  queueProgress: { requestId: string; accountId: string; state: RuntimeQueueState } | null;
  pendingDriveAuth: PendingDriveAuth | null;
  setPendingDriveAuth: (val: PendingDriveAuth | null) => void;
  preemptedNotice: PreemptedRuntimeNotice | null;
  relaunchingPreempted: boolean;
  dismissPreemptedNotice: (runtimeId?: string) => void;
  relaunchPreemptedRuntime: (overrideNotice?: PreemptedRuntimeNotice) => Promise<void>;
  toasts: ToastMessage[];
  pushToast: (kind: ToastMessage['kind'], text: string) => void;
  dismissToast: (id: string) => void;
  transfers: TransferTask[];
  dismissTransfer: (id: string) => void;
  clearCompletedTransfers: () => void;
  codexStatus: CodexIntegrationStatus | null;
  setCodexStatus: (status: CodexIntegrationStatus | null) => void;
  driveCredentials: DriveCredentialSummary[];
  refreshAll: () => Promise<void>;
}

const ColabDeckContext = createContext<ColabDeckContextValue | null>(null);

export const ColabDeckProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [wsConnected, setWsConnected] = useState(false);
  const [accounts, setAccounts] = useState<AccountSummary[]>([]);
  const [runtimes, setRuntimes] = useState<RuntimeInstance[]>([]);
  const [selectedRuntimeId, setSelectedRuntimeId] = useState<string | null>(null);
  const [telemetryByRuntime, setTelemetryByRuntime] = useState<Record<string, TelemetrySnapshot[]>>({});
  const [ledgerSummary, setLedgerSummary] = useState<LedgerSummary | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [queueProgress, setQueueProgress] = useState<{
    requestId: string;
    accountId: string;
    state: RuntimeQueueState;
  } | null>(null);
  const [pendingDriveAuth, setPendingDriveAuth] = useState<PendingDriveAuth | null>(null);
  const [preemptedNotice, setPreemptedNotice] = useState<PreemptedRuntimeNotice | null>(null);
  const [relaunchingPreempted, setRelaunchingPreempted] = useState(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [transfers, setTransfers] = useState<TransferTask[]>([]);
  const [codexStatus, setCodexStatus] = useState<CodexIntegrationStatus | null>(null);
  const [driveCredentials, setDriveCredentials] = useState<DriveCredentialSummary[]>([]);

  const pushToast = useCallback((kind: ToastMessage['kind'], text: string) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => [...prev.slice(-4), { id, kind, text }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4500);
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const dismissTransfer = useCallback((id: string) => {
    setTransfers((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const clearCompletedTransfers = useCallback(() => {
    setTransfers((prev) =>
      prev.filter((t) => t.status !== 'completed' && t.status !== 'failed' && t.status !== 'cancelled'),
    );
  }, []);

  const refreshAll = useCallback(async () => {
    const [accts, rts, sum, cfg, tr, codex, driveCreds] = await Promise.all([
      api.listAccounts(),
      api.listRuntimes(),
      api.getLedgerSummary(),
      api.getSettings(),
      api.listTransfers().catch(() => ({ transfers: [] as TransferTask[] })),
      api.getCodexStatus().catch(() => null),
      api.listDriveCredentials().catch(() => null),
    ]);
    setAccounts(accts.accounts);
    setRuntimes(rts.runtimes);
    setLedgerSummary(sum.summary);
    setSettings(cfg.settings);
    setTransfers(tr.transfers);
    if (codex) {
      setCodexStatus(codex.status);
    }
    if (driveCreds) {
      setDriveCredentials(driveCreds.credentials);
    }
  }, []);

  const dismissPreemptedNotice = useCallback(
    (runtimeId?: string) => {
      const targetId = runtimeId ?? preemptedNotice?.runtimeId;
      if (targetId) {
        void api.dismissPreempted(targetId).catch(() => undefined);
      }
      setPreemptedNotice(null);
    },
    [preemptedNotice],
  );

  const relaunchPreemptedRuntime = useCallback(
    async (overrideNotice?: PreemptedRuntimeNotice) => {
      const target = overrideNotice ?? preemptedNotice;
      if (!target || relaunchingPreempted) return;
      setRelaunchingPreempted(true);
      try {
        const fallbacks: AcceleratorModel[] =
          target.accelerator === 'A100'
            ? ['L4', 'T4']
            : target.accelerator === 'L4'
              ? ['T4']
              : [];
        const res = await api.connectRuntime({
          accountId: target.accountId,
          label: target.label,
          variant: target.variant,
          accelerator: target.accelerator,
          fallbackAccelerators: fallbacks,
          highMem: target.shape === 'SHAPE_HIGHMEM',
          retryOnUnavailable: true,
          retryIntervalSec: 8,
          maxRetryAttempts: 4,
        });
        setSelectedRuntimeId(res.runtime.id);
        await api.dismissPreempted(target.runtimeId).catch(() => undefined);
        setPreemptedNotice((prev) => (prev?.runtimeId === target.runtimeId ? null : prev));
        pushToast('success', `已重开 ${res.runtime.accelerator} (${res.runtime.endpoint})，正在恢复工作区`);
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '重开实例失败');
      } finally {
        setRelaunchingPreempted(false);
      }
    },
    [preemptedNotice, relaunchingPreempted, pushToast],
  );

  useEffect(() => {
    void refreshAll().catch(() => undefined);
  }, [refreshAll]);

  useEffect(() => {
    const managed = runtimes.filter((r) => r.ownership === 'managed');
    if (selectedRuntimeId && runtimes.some((r) => r.id === selectedRuntimeId)) {
      return;
    }
    setSelectedRuntimeId(managed[0]?.id ?? runtimes[0]?.id ?? null);
  }, [runtimes, selectedRuntimeId]);

  useEffect(() => {
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let disposed = false;

    const connect = () => {
      if (disposed) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${proto}//${window.location.host}/ws/events`);

      ws.onopen = () => {
        setWsConnected(true);
      };

      ws.onclose = () => {
        setWsConnected(false);
        if (!disposed) {
          reconnectTimer = window.setTimeout(connect, 2000);
        }
      };

      ws.onmessage = (ev) => {
        try {
          const event = JSON.parse(String(ev.data)) as ServerEvent;
          switch (event.type) {
            case 'accounts.updated':
              setAccounts(event.accounts);
              break;
            case 'runtimes.updated':
              setRuntimes(event.runtimes);
              setQueueProgress(null);
              break;
            case 'runtime.queue_progress':
              setQueueProgress({
                requestId: event.requestId,
                accountId: event.accountId,
                state: event.state,
              });
              break;
            case 'runtime.preempted':
              setPreemptedNotice(event.notice);
              pushToast(
                'warning',
                `实例 ${event.notice.accelerator} 已被远端回收，请核对已持久化产物和恢复记录`,
              );
              break;
            case 'telemetry.tick':
              setTelemetryByRuntime((prev) => {
                const list = prev[event.snapshot.runtimeId] ?? [];
                return {
                  ...prev,
                  [event.snapshot.runtimeId]: [...list.slice(-59), event.snapshot],
                };
              });
              break;
            case 'drive.auth_required':
              setPendingDriveAuth({
                runtimeId: event.runtimeId,
                consentUrl: event.consentUrl,
                fallbackFromRclone: event.fallbackFromRclone,
                fallbackReason: event.fallbackReason,
              });
              if (event.fallbackFromRclone && event.fallbackReason) {
                pushToast('warning', `Drive 自动挂载已降级：${event.fallbackReason}`);
              }
              break;
            case 'drive.mount_status':
              if (event.status !== 'mounting') {
                setPendingDriveAuth(current => current?.runtimeId === event.runtimeId ? null : current);
              }
              if (event.status === 'mounted') {
                const timingParts: string[] = [];
                if (typeof event.timings?.kernelMs === 'number') {
                  timingParts.push(`内核 ${(event.timings.kernelMs / 1000).toFixed(1)}s`);
                }
                if (typeof event.timings?.prepMs === 'number') {
                  timingParts.push(`准备 ${(event.timings.prepMs / 1000).toFixed(1)}s`);
                }
                if (typeof event.timings?.mountMs === 'number') {
                  timingParts.push(`挂载 ${(event.timings.mountMs / 1000).toFixed(1)}s`);
                }
                if (
                  typeof event.timings?.workspaceMs === 'number' &&
                  event.timings.workspaceMs >= 500
                ) {
                  timingParts.push(`工作区 ${(event.timings.workspaceMs / 1000).toFixed(1)}s`);
                }
                const timingDetail = timingParts.length > 0 ? `：${timingParts.join(' / ')}` : '';
                const timingLabel =
                  typeof event.durationMs === 'number' && event.durationMs > 0
                    ? ` · ${(event.durationMs / 1000).toFixed(1)}s${timingDetail}`
                    : '';
                pushToast(
                  'success',
                  event.method === 'rclone'
                    ? `Google Drive 已自动挂载（rclone${timingLabel}），/content/workspace 已就绪`
                    : 'Google Drive 与 /content/workspace 工作区已就绪',
                );
              } else if (event.status === 'cancelled') {
                pushToast('info', '已取消 Google Drive 挂载授权');
              } else if (event.status === 'error') {
                pushToast('error', `Drive 挂载失败: ${event.message || '未知错误'}`);
              }
              break;
            case 'drive.credentials_updated':
              setDriveCredentials(event.credentials);
              break;
            case 'transfer.updated':
              setTransfers((prev) => {
                const idx = prev.findIndex((t) => t.id === event.task.id);
                if (idx === -1) {
                  return [event.task, ...prev].slice(0, 25);
                }
                const next = [...prev];
                next[idx] = event.task;
                return next;
              });
              break;
            case 'ledger.updated':
              setLedgerSummary(event.summary);
              break;
            case 'training.alert':
              pushToast(event.level, `${event.title}: ${event.message}`);
              break;
            case 'codex.activity':
              setCodexStatus((prev) =>
                prev
                  ? {
                      ...prev,
                      lastMcpCallAt: event.timestamp,
                      lastMcpTool: event.toolName,
                    }
                  : prev,
              );
              break;
          }
        } catch {
          // Ignore malformed WS message
        }
      };
    };

    connect();
    return () => {
      disposed = true;
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [pushToast]);

  const activeAccount = accounts.find((a) => a.isActive) ?? accounts[0] ?? null;
  const selectedRuntime = runtimes.find((r) => r.id === selectedRuntimeId) ?? null;

  return (
    <ColabDeckContext.Provider
      value={{
        wsConnected,
        accounts,
        activeAccount,
        runtimes,
        selectedRuntimeId,
        selectedRuntime,
        setSelectedRuntimeId,
        telemetryByRuntime,
        ledgerSummary,
        settings,
        queueProgress,
        pendingDriveAuth,
        setPendingDriveAuth,
        preemptedNotice,
        relaunchingPreempted,
        dismissPreemptedNotice,
        relaunchPreemptedRuntime,
        toasts,
        pushToast,
        dismissToast,
        transfers,
        dismissTransfer,
        clearCompletedTransfers,
        codexStatus,
        setCodexStatus,
        driveCredentials,
        refreshAll,
      }}
    >
      {children}
    </ColabDeckContext.Provider>
  );
};

export function useColabDeck(): ColabDeckContextValue {
  const ctx = useContext(ColabDeckContext);
  if (!ctx) {
    throw new Error('useColabDeck must be used inside ColabDeckProvider');
  }
  return ctx;
}
