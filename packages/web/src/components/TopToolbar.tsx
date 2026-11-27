import type { AcceleratorModel } from '@colab-deck/shared';
import {
  Bot,
  ChevronDown,
  Cpu,
  HardDrive,
  Loader2,
  PanelBottom,
  PanelLeft,
  Plus,
  Receipt,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
  UserPlus,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import React, { useState } from 'react';
import { api } from '../api/client';
import { useColabDeck } from '../api/ColabDeckContext';

export const TopToolbar: React.FC<{
  showSidebar: boolean;
  onToggleSidebar: () => void;
  showFiles: boolean;
  onToggleFiles: () => void;
  onOpenAccounts: () => void;
  onOpenLedger: () => void;
  onOpenLaunch: () => void;
}> = ({
  showSidebar,
  onToggleSidebar,
  showFiles,
  onToggleFiles,
  onOpenAccounts,
  onOpenLedger,
  onOpenLaunch,
}) => {
  const {
    accounts,
    activeAccount,
    runtimes,
    selectedRuntimeId,
    setSelectedRuntimeId,
    telemetryByRuntime,
    preemptedNotice,
    relaunchingPreempted,
    dismissPreemptedNotice,
    relaunchPreemptedRuntime,
    wsConnected,
    codexStatus,
    setCodexStatus,
    refreshAll,
    pushToast,
  } = useColabDeck();

  const [busyKey, setBusyKey] = useState<string | null>(null);

  const handleQuickOAuth = async () => {
    setBusyKey('oauth');
    try {
      const { state, authUrl } = await api.startOAuth();
      window.open(authUrl, '_blank', 'noopener,noreferrer');
      pushToast('info', '已在浏览器打开 Google 登录，请在完成授权后返回');

      const poll = window.setInterval(async () => {
        try {
          const st = await api.getOAuthStatus(state);
          if (st.status === 'completed') {
            window.clearInterval(poll);
            setBusyKey(null);
            await refreshAll();
            pushToast('success', `登录成功：${st.account?.email}`);
          } else if (st.status === 'failed') {
            window.clearInterval(poll);
            setBusyKey(null);
            pushToast('error', st.error || 'OAuth 登录失败');
          }
        } catch {
          window.clearInterval(poll);
          setBusyKey(null);
        }
      }, 1500);
    } catch (err) {
      setBusyKey(null);
      pushToast('error', err instanceof Error ? err.message : '无法启动 OAuth 登录');
    }
  };

  const handleQuickConnect = async (acc: AcceleratorModel) => {
    setBusyKey(`connect-${acc}`);
    try {
      const res = await api.connectRuntime({
        accountId: activeAccount?.id,
        variant: acc === 'CPU' ? 'DEFAULT' : 'GPU',
        accelerator: acc,
        fallbackAccelerators: acc === 'A100' ? ['L4', 'T4'] : acc === 'L4' ? ['T4'] : [],
        highMem: acc === 'A100',
        retryOnUnavailable: false,
      });
      setSelectedRuntimeId(res.runtime.id);
      pushToast('success', `已连接 ${res.runtime.accelerator} (${res.runtime.endpoint})`);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '开机失败');
    } finally {
      setBusyKey(null);
    }
  };

  const handleCloseRuntime = async (e: React.MouseEvent, runtimeId: string) => {
    e.stopPropagation();
    setBusyKey(`close-${runtimeId}`);
    try {
      await api.disconnectRuntime(runtimeId, 'manual_release');
      pushToast('info', '已释放实例并结算账单');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '释放失败');
    } finally {
      setBusyKey(null);
    }
  };

  const handleRefreshAll = async () => {
    setBusyKey('refresh');
    try {
      await api.refreshAllCcu().catch(() => undefined);
      await refreshAll();
    } finally {
      setBusyKey(null);
    }
  };

  const handleSyncCodex = async () => {
    setBusyKey('codex');
    try {
      const res = await api.syncCodex();
      setCodexStatus(res.status);
      if (res.status.pathValid && res.status.skillInstalled) {
        pushToast('success', '已重新校准本机 Codex MCP 与 Skill 配置');
      } else {
        pushToast('warning', 'Codex 配置已写入，但部分路径校验未通过，请在打包版 exe 中运行');
      }
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '校准 Codex 接入失败');
    } finally {
      setBusyKey(null);
    }
  };

  const codexReady = Boolean(
    codexStatus?.configured && codexStatus.pathValid && codexStatus.skillInstalled,
  );
  const codexTooltip = codexStatus
    ? [
        `配置: ${codexStatus.configPath}`,
        `Skill: ${codexStatus.skillInstalled ? '已安装' : '未安装'}`,
        `路径校验: ${codexStatus.pathValid ? '通过' : '需校准'}`,
        codexStatus.lastMcpTool
          ? `最近调用: ${codexStatus.lastMcpTool} (${new Date(codexStatus.lastMcpCallAt || '').toLocaleTimeString()})`
          : '点击可重新校准 ~/.codex 配置',
      ].join('\n')
    : '点击校准本机 Codex MCP 配置';

  return (
    <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-slate-200 bg-white px-3.5 text-sm text-slate-900 select-none">
      {/* Left: Brand & Account Status */}
      <div className="flex min-w-0 items-center gap-2.5">
        <div className="flex items-center gap-2 pr-1">
          <div className="flex h-7 w-7 items-center justify-center rounded bg-blue-600 text-white">
            <Cpu className="h-4 w-4" />
          </div>
          <span className="text-base font-bold tracking-tight text-slate-900">ColabDeck</span>
          <span
            title={wsConnected ? '事件通道在线' : '重连中'}
            className={wsConnected ? 'text-emerald-600' : 'text-rose-600'}
          >
            {wsConnected ? <Wifi className="h-3.5 w-3.5" /> : <WifiOff className="h-3.5 w-3.5" />}
          </span>
        </div>

        <div className="h-5 w-px bg-slate-200" />

        {accounts.length === 0 ? (
          <button
            type="button"
            disabled={busyKey === 'oauth'}
            onClick={handleQuickOAuth}
            className="inline-flex items-center gap-1.5 rounded bg-blue-600 px-3 py-1.5 text-[13px] font-semibold text-white hover:bg-blue-700 disabled:opacity-60"
          >
            <UserPlus className="h-3.5 w-3.5" />
            {busyKey === 'oauth' ? '等待 Google 授权...' : '登录 Google 账号'}
          </button>
        ) : (
          <button
            type="button"
            onClick={onOpenAccounts}
            className="inline-flex items-center gap-2 rounded border border-slate-300 bg-slate-50 px-3 py-1 text-[13px] text-slate-800 hover:border-blue-500 hover:bg-blue-50/50"
          >
            <span className="max-w-[180px] truncate font-medium text-slate-900">
              {activeAccount?.email}
            </span>
            <span className="rounded bg-blue-100 px-1.5 py-0.5 font-mono text-xs font-semibold text-blue-800">
              {activeAccount?.ccu?.subscriptionTier ?? 'NONE'}
            </span>
            <span className="font-mono font-semibold text-emerald-700">
              {activeAccount?.ccu ? `${activeAccount.ccu.paidComputeUnitsBalance.toFixed(1)} CU` : '--'}
            </span>
            {activeAccount?.ccu && activeAccount.ccu.consumptionRateHourly > 0 && (
              <span className="font-mono font-semibold text-amber-700">
                -{activeAccount.ccu.consumptionRateHourly}/h
              </span>
            )}
            <ChevronDown className="h-3.5 w-3.5 text-slate-500" />
          </button>
        )}
      </div>

      {/* Center: Session Tabs + One-Click GPU Launch */}
      <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto px-2">
        {runtimes.map((rt) => {
          const active = rt.id === selectedRuntimeId;
          const isExternal = rt.ownership === 'external';
          const ticks = telemetryByRuntime[rt.id];
          const latestTele = ticks && ticks.length > 0 ? ticks[ticks.length - 1] : null;
          return (
            <div
              key={rt.id}
              onClick={() => setSelectedRuntimeId(rt.id)}
              className={`group flex shrink-0 cursor-pointer items-center gap-1.5 rounded border px-3 py-1 text-[13px] transition ${
                active
                  ? 'border-blue-500 bg-blue-50 text-slate-900 shadow-2xs'
                  : 'border-slate-200 bg-slate-50 text-slate-700 hover:border-slate-300 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  rt.status === 'releasing'
                    ? 'bg-slate-400 animate-pulse'
                    : isExternal
                      ? 'bg-amber-500'
                      : 'bg-emerald-500'
                }`}
              />
              <span className="font-semibold">{rt.accelerator}</span>
              <span className="max-w-[120px] truncate font-mono text-xs text-slate-600">
                {isExternal ? '外部·' : ''}
                {rt.endpoint || rt.id}
              </span>
              {(rt.workspaceReady || rt.driveMounted) && (
                <span title="云盘持久工作区 /content/workspace 已就绪" className="text-emerald-600">
                  <HardDrive className="h-3.5 w-3.5" />
                </span>
              )}
              {latestTele?.keepAliveActive && (
                <span
                  title="检测到训练负载，智能保活已开启"
                  className="inline-flex items-center gap-0.5 rounded bg-emerald-100 px-1.5 py-0.5 text-[11px] font-medium text-emerald-800"
                >
                  <ShieldCheck className="h-3 w-3" />
                  保活中
                </span>
              )}
              <button
                type="button"
                title={isExternal ? '释放外部实例' : '释放实例'}
                disabled={busyKey === `close-${rt.id}`}
                onClick={(e) => void handleCloseRuntime(e, rt.id)}
                className="ml-0.5 rounded p-0.5 text-slate-400 hover:bg-rose-100 hover:text-rose-700"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          );
        })}

        {preemptedNotice && (
          <div className="flex shrink-0 items-center gap-1.5 rounded border border-amber-400 bg-amber-50 px-2.5 py-1 text-[13px] text-amber-900">
            <span className="font-semibold">{preemptedNotice.accelerator} 已断开</span>
            <button
              type="button"
              disabled={relaunchingPreempted}
              onClick={() => void relaunchPreemptedRuntime()}
              className="inline-flex items-center gap-1 rounded bg-amber-600 px-2 py-0.5 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-60"
            >
              {relaunchingPreempted ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <RotateCcw className="h-3 w-3" />
              )}
              一键重开并恢复工作区
            </button>
            <button
              type="button"
              title="忽略提示"
              onClick={() => dismissPreemptedNotice(preemptedNotice.runtimeId)}
              className="rounded p-0.5 text-amber-700 hover:bg-amber-200/70 hover:text-amber-950"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {accounts.length > 0 && (
          <div className="flex shrink-0 items-center gap-1.5 pl-1">
            {(['A100', 'L4', 'T4', 'CPU'] as AcceleratorModel[]).map((acc) => (
              <button
                key={acc}
                type="button"
                disabled={busyKey !== null}
                onClick={() => void handleQuickConnect(acc)}
                className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2.5 py-1 text-[13px] font-medium text-slate-800 hover:border-blue-500 hover:bg-blue-50 hover:text-blue-700 disabled:opacity-50"
              >
                <Plus className="h-3.5 w-3.5 text-blue-600" />
                {acc}
              </button>
            ))}
            <button
              type="button"
              onClick={onOpenLaunch}
              title="高级开机选项（High-MEM / 降级链）"
              className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2.5 py-1.5 text-slate-600 hover:border-blue-500 hover:bg-blue-50 hover:text-blue-700"
            >
              <SlidersHorizontal className="h-4 w-4" />
            </button>
          </div>
        )}
      </div>

      {/* Right: Codex Status, Ledger, Refresh, Layout Toggles */}
      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          title={codexTooltip}
          disabled={busyKey === 'codex'}
          onClick={() => void handleSyncCodex()}
          className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1 text-[13px] font-medium disabled:opacity-60 ${
            codexReady
              ? 'border-emerald-300 bg-emerald-50 text-emerald-800 hover:border-emerald-500 hover:bg-emerald-100'
              : 'border-amber-300 bg-amber-50 text-amber-800 hover:border-amber-500 hover:bg-amber-100'
          }`}
        >
          {busyKey === 'codex' ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <span
              className={`h-2 w-2 rounded-full ${codexReady ? 'bg-emerald-500' : 'bg-amber-500'}`}
            />
          )}
          <Bot className="h-3.5 w-3.5" />
          <span>{codexReady ? 'Codex 已接入' : '绑定 Codex'}</span>
        </button>

        <button
          type="button"
          onClick={onOpenLedger}
          className="inline-flex items-center gap-1.5 rounded border border-slate-300 bg-white px-3 py-1 text-[13px] font-medium text-slate-800 hover:border-blue-500 hover:bg-blue-50"
        >
          <Receipt className="h-4 w-4 text-emerald-600" />
          账单
        </button>

        <button
          type="button"
          title="同步算力与实例"
          disabled={busyKey === 'refresh'}
          onClick={() => void handleRefreshAll()}
          className="rounded border border-slate-300 bg-white p-1.5 text-slate-700 hover:border-blue-500 hover:text-slate-900"
        >
          <RefreshCw className={`h-4 w-4 ${busyKey === 'refresh' ? 'animate-spin' : ''}`} />
        </button>

        <div className="h-5 w-px bg-slate-200" />

        <button
          type="button"
          title="显示/隐藏左侧监控"
          onClick={onToggleSidebar}
          className={`rounded border p-1.5 ${
            showSidebar
              ? 'border-blue-500 bg-blue-50 text-blue-700'
              : 'border-slate-300 bg-white text-slate-500 hover:text-slate-800'
          }`}
        >
          <PanelLeft className="h-4 w-4" />
        </button>

        <button
          type="button"
          title="显示/隐藏底部文件管理"
          onClick={onToggleFiles}
          className={`rounded border p-1.5 ${
            showFiles
              ? 'border-blue-500 bg-blue-50 text-blue-700'
              : 'border-slate-300 bg-white text-slate-500 hover:text-slate-800'
          }`}
        >
          <PanelBottom className="h-4 w-4" />
        </button>
      </div>
    </header>
  );
};
