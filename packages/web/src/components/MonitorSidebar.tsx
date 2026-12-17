import type { TelemetrySnapshot } from '@colab-deck/shared';
import {
  Activity,
  Cpu,
  HardDrive,
  Lock,
  RefreshCw,
  ShieldCheck,
  Skull,
  Thermometer,
  Zap,
} from 'lucide-react';
import React, { useEffect, useState } from 'react';
import {
  Area,
  AreaChart,
  ResponsiveContainer,
  Tooltip,
  YAxis,
} from 'recharts';
import { api } from '../api/client';
import { useColabDeck } from '../api/ColabDeckContext';

export const MonitorSidebar: React.FC = () => {
  const { selectedRuntime, telemetryByRuntime, pushToast } = useColabDeck();
  const [history, setHistory] = useState<TelemetrySnapshot[]>([]);
  const [latest, setLatest] = useState<TelemetrySnapshot | null>(null);
  const [busy, setBusy] = useState(false);

  const runtimeId = selectedRuntime?.id ?? null;

  useEffect(() => {
    if (!runtimeId) {
      setHistory([]);
      setLatest(null);
      return;
    }
    void api
      .getTelemetry(runtimeId, true)
      .then((res) => {
        setLatest(res.latest);
        setHistory(res.history);
      })
      .catch(() => undefined);
  }, [runtimeId]);

  useEffect(() => {
    if (!runtimeId) return;
    const ticks = telemetryByRuntime[runtimeId];
    if (ticks && ticks.length > 0) {
      setHistory((prev) => {
        const merged = [
          ...prev,
          ...ticks.filter((t) => !prev.some((p) => p.timestamp === t.timestamp)),
        ];
        return merged.slice(-60);
      });
      setLatest(ticks[ticks.length - 1]);
    }
  }, [runtimeId, telemetryByRuntime]);

  const handleSample = async () => {
    if (!runtimeId) return;
    setBusy(true);
    try {
      const res = await api.getTelemetry(runtimeId, true);
      setLatest(res.latest);
      setHistory(res.history);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '采样失败');
    } finally {
      setBusy(false);
    }
  };

  const handleKill = async (pid: number, signal: 'SIGTERM' | 'SIGKILL') => {
    if (!runtimeId) return;
    setBusy(true);
    try {
      const res = await api.killProcess(runtimeId, pid, signal);
      setLatest(res.telemetry);
      pushToast('success', `已向 PID ${pid} 发送 ${signal}`);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '终止进程失败');
    } finally {
      setBusy(false);
    }
  };

  const primaryGpu = latest?.gpus[0];
  const ramPct =
    latest && latest.ramTotalMb > 0
      ? Math.min(100, Math.round((latest.ramUsedMb / latest.ramTotalMb) * 100))
      : 0;
  const diskPct =
    latest && latest.diskTotalGb > 0
      ? Math.min(100, Math.round((latest.diskUsedGb / latest.diskTotalGb) * 100))
      : 0;
  const vramPct =
    primaryGpu && primaryGpu.memoryTotalMb > 0
      ? Math.min(100, Math.round((primaryGpu.memoryUsedMb / primaryGpu.memoryTotalMb) * 100))
      : 0;

  const chartData = history.map((snap) => {
    const gpu = snap.gpus[0];
    return {
      time: new Date(snap.timestamp).toLocaleTimeString('zh-CN', { hour12: false }),
      gpuUtil: gpu?.utilizationGpuPct ?? 0,
      vramPct:
        gpu && gpu.memoryTotalMb > 0
          ? Number(((gpu.memoryUsedMb / gpu.memoryTotalMb) * 100).toFixed(1))
          : 0,
    };
  });

  return (
    <aside className="fs-panel flex h-full w-full flex-col overflow-hidden text-sm">
      <div className="fs-header flex h-10 shrink-0 items-center justify-between px-3.5">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-800">
          <Activity className="h-4 w-4 text-blue-600" />
          <span>硬件与进程监控</span>
        </div>
        {selectedRuntime && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleSample()}
            title="立即刷新遥测"
            className="rounded p-1.5 text-slate-600 hover:bg-slate-200 hover:text-slate-900"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
          </button>
        )}
      </div>

      {!selectedRuntime ? (
        <div className="flex flex-1 items-center justify-center bg-white p-4 text-center text-sm text-slate-500">
          未选中运行实例
        </div>
      ) : (
        <div className="flex-1 space-y-3 overflow-y-auto bg-[#f8fafc] p-3">
          {/* Runtime Identity */}
          <div className="rounded-md border border-slate-200 bg-white px-3 py-2.5 shadow-2xs">
            <div className="flex items-center justify-between">
              <span className="text-[15px] font-bold text-slate-900">{selectedRuntime.accelerator}</span>
              <span className="rounded border border-slate-200 bg-slate-100 px-2 py-0.5 font-mono text-xs font-medium text-slate-700">
                {selectedRuntime.shape === 'SHAPE_HIGHMEM' ? 'HIGH-RAM' : 'STD'}
              </span>
            </div>
            <div className="mt-1 truncate font-mono text-xs text-slate-600">
              {selectedRuntime.endpoint}
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <span
                className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs font-medium ${
                  latest?.keepAliveActive
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                    : 'border-slate-200 bg-slate-100 text-slate-600'
                }`}
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                {latest?.keepAliveActive ? '智能保活中（训练活跃）' : '空闲待机（不额外续命）'}
              </span>
              <span
                className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs font-medium ${
                  selectedRuntime.driveMounted
                    ? 'border-blue-200 bg-blue-50 text-blue-700'
                    : 'border-slate-200 bg-slate-100 text-slate-600'
                }`}
              >
                <HardDrive className="h-3.5 w-3.5" />
                {selectedRuntime.driveMounted ? 'Drive 已核验' : 'Drive 未就绪'} · {selectedRuntime.workspaceReady ? '工作区已核验' : (selectedRuntime.workspacePhase ?? '等待准备')}
                {selectedRuntime.driveMountMethod && <span> · {selectedRuntime.driveMountMethod}</span>}
              </span>
              {selectedRuntime.driveMountTimings && (
                <div className="mt-1 text-xs text-slate-500">
                  挂载 {(selectedRuntime.driveMountTimings.totalMs / 1000).toFixed(1)} 秒
                  {selectedRuntime.driveMountTimings.prepMs !== undefined && (
                    <span> · 准备 {selectedRuntime.driveMountTimings.prepMs} ms · 挂载 {selectedRuntime.driveMountTimings.mountMs} ms · 工作区 {selectedRuntime.driveMountTimings.workspaceMs} ms</span>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* System RAM & Disk */}
          <div className="space-y-2.5 rounded-md border border-slate-200 bg-white p-3 shadow-2xs">
            <div>
              <div className="mb-1.5 flex justify-between text-[13px]">
                <span className="font-medium text-slate-700">内存 (RAM)</span>
                <span className="font-mono font-semibold text-slate-900">
                  {latest
                    ? `${(latest.ramUsedMb / 1024).toFixed(1)} / ${(latest.ramTotalMb / 1024).toFixed(1)} GB (${ramPct}%)`
                    : '--'}
                </span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200">
                <div className="h-full bg-purple-500 transition-all" style={{ width: `${ramPct}%` }} />
              </div>
            </div>

            <div>
              <div className="mb-1.5 flex justify-between text-[13px]">
                <span className="flex items-center gap-1 font-medium text-slate-700">
                  <HardDrive className="h-3.5 w-3.5" />
                  SSD (/content)
                </span>
                <span className="font-mono font-semibold text-slate-900">
                  {latest ? `${latest.diskUsedGb} / ${latest.diskTotalGb} GB (${diskPct}%)` : '--'}
                </span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200">
                <div className="h-full bg-cyan-500 transition-all" style={{ width: `${diskPct}%` }} />
              </div>
            </div>
          </div>

          {/* GPU Metrics */}
          <div className="space-y-2.5 rounded-md border border-slate-200 bg-white p-3 shadow-2xs">
            <div className="flex items-center justify-between text-[13px]">
              <span className="flex items-center gap-1.5 font-semibold text-slate-900">
                <Cpu className="h-4 w-4 text-blue-600" />
                {primaryGpu ? primaryGpu.name : '无独立 GPU (CPU 模式)'}
              </span>
            </div>

            {primaryGpu && (
              <>
                <div>
                  <div className="mb-1.5 flex justify-between text-[13px]">
                    <span className="font-medium text-slate-700">GPU 计算负载</span>
                    <span className="font-mono font-semibold text-blue-700">{primaryGpu.utilizationGpuPct}%</span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200">
                    <div
                      className="h-full bg-blue-600 transition-all"
                      style={{ width: `${primaryGpu.utilizationGpuPct}%` }}
                    />
                  </div>
                </div>

                <div>
                  <div className="mb-1.5 flex justify-between text-[13px]">
                    <span className="font-medium text-slate-700">显存 (VRAM)</span>
                    <span className="font-mono font-semibold text-emerald-700">
                      {(primaryGpu.memoryUsedMb / 1024).toFixed(1)} /{' '}
                      {(primaryGpu.memoryTotalMb / 1024).toFixed(0)} GB ({vramPct}%)
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200">
                    <div
                      className="h-full bg-emerald-600 transition-all"
                      style={{ width: `${vramPct}%` }}
                    />
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-1.5 pt-1 text-center font-mono text-xs font-semibold">
                  <div className="rounded border border-slate-200 bg-slate-50 py-1.5 text-amber-700">
                    <Thermometer className="mx-auto mb-0.5 h-3.5 w-3.5" />
                    {primaryGpu.temperatureC}°C
                  </div>
                  <div className="rounded border border-slate-200 bg-slate-50 py-1.5 text-purple-700">
                    <Zap className="mx-auto mb-0.5 h-3.5 w-3.5" />
                    {primaryGpu.powerDrawW}W
                  </div>
                  <div className="rounded border border-slate-200 bg-slate-50 py-1.5 text-cyan-700">
                    <span className="block text-[11px] font-normal text-slate-500">SM</span>
                    {primaryGpu.clockSmMhz}MHz
                  </div>
                </div>
              </>
            )}

            {/* Mini Live Sparkline */}
            {chartData.length > 0 && (
              <div className="h-28 w-full pt-1">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={chartData}>
                    <YAxis domain={[0, 100]} hide />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: '#ffffff',
                        borderColor: '#cbd5e1',
                        color: '#0f172a',
                        fontSize: '12px',
                        padding: '6px 10px',
                        borderRadius: '6px',
                      }}
                    />
                    <Area
                      type="monotone"
                      dataKey="gpuUtil"
                      name="GPU%"
                      stroke="#2563eb"
                      fill="#2563eb"
                      fillOpacity={0.2}
                      isAnimationActive={false}
                    />
                    <Area
                      type="monotone"
                      dataKey="vramPct"
                      name="VRAM%"
                      stroke="#059669"
                      fill="#059669"
                      fillOpacity={0.15}
                      isAnimationActive={false}
                    />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>

          {/* CUDA Processes */}
          <div className="rounded-md border border-slate-200 bg-white shadow-2xs">
            <div className="border-b border-slate-200 bg-slate-50 px-3 py-2 text-[13px] font-semibold text-slate-800">
              占卡 CUDA 进程 ({latest?.processes.length ?? 0})
            </div>
            <div className="divide-y divide-slate-200">
              {(latest?.processes ?? []).map((proc) => (
                <div key={proc.pid} className="flex items-center justify-between gap-2 px-3 py-2 text-[13px]">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono text-slate-600">{proc.pid}</span>
                      <span className="truncate font-semibold text-slate-900">{proc.processName}</span>
                    </div>
                    <div className="truncate font-mono text-xs text-slate-600">{proc.command}</div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <span className="font-mono text-xs font-semibold text-emerald-700">
                      {proc.usedMemoryMb}M
                    </span>
                    {proc.protected ? (
                      <Lock className="h-3.5 w-3.5 text-slate-500" />
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleKill(proc.pid, 'SIGTERM')}
                          className="rounded bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-800 hover:bg-amber-200"
                        >
                          TERM
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleKill(proc.pid, 'SIGKILL')}
                          title="SIGKILL 强杀"
                          className="rounded bg-rose-100 p-1 text-rose-700 hover:bg-rose-200"
                        >
                          <Skull className="h-3.5 w-3.5" />
                        </button>
                      </>
                    )}
                  </div>
                </div>
              ))}
              {(!latest || latest.processes.length === 0) && (
                <div className="py-5 text-center text-[13px] text-slate-500">暂无占卡进程</div>
              )}
            </div>
          </div>
        </div>
      )}
    </aside>
  );
};
