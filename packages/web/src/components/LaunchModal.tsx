import {
  type AcceleratorModel,
  REFERENCE_CCU_RATES,
  type RuntimeVariant,
} from '@colab-deck/shared';
import { Cpu, Loader2, X } from 'lucide-react';
import React, { useState } from 'react';
import { api } from '../api/client';
import { useColabDeck } from '../api/ColabDeckContext';

const ALL_ACCELERATORS: AcceleratorModel[] = ['A100', 'L4', 'T4', 'V5E1', 'V28', 'CPU'];

export const LaunchModal: React.FC<{ open: boolean; onClose: () => void }> = ({
  open,
  onClose,
}) => {
  const { accounts, activeAccount, queueProgress, setSelectedRuntimeId, pushToast } = useColabDeck();

  const [accountId, setAccountId] = useState<string>(activeAccount?.id || '');
  const [accelerator, setAccelerator] = useState<AcceleratorModel>('L4');
  const [fallbacks, setFallbacks] = useState<AcceleratorModel[]>(['T4']);
  const [highMem, setHighMem] = useState(false);
  const [retryOnUnavailable, setRetryOnUnavailable] = useState(true);
  const [label, setLabel] = useState('');
  const [submitting, setSubmitting] = useState(false);

  if (!open) return null;

  const selectedAccountId = accountId || activeAccount?.id || '';

  const toggleFallback = (acc: AcceleratorModel) => {
    if (acc === accelerator) return;
    setFallbacks((prev) =>
      prev.includes(acc) ? prev.filter((item) => item !== acc) : [...prev, acc],
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      const variant: RuntimeVariant =
        accelerator === 'CPU'
          ? 'DEFAULT'
          : accelerator === 'V5E1' || accelerator === 'V28'
            ? 'TPU'
            : 'GPU';
      const res = await api.connectRuntime({
        accountId: selectedAccountId || undefined,
        label: label.trim() || undefined,
        variant,
        accelerator,
        fallbackAccelerators: fallbacks.filter((f) => f !== accelerator),
        highMem,
        retryOnUnavailable,
        retryIntervalSec: 8,
        maxRetryAttempts: 4,
      });
      setSelectedRuntimeId(res.runtime.id);
      pushToast('success', `已连接 ${res.runtime.accelerator} 运行时 (${res.runtime.endpoint})`);
      onClose();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '申请运行时失败');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-xs">
      <div className="w-full max-w-lg rounded-lg border border-slate-200 bg-white p-5 text-slate-900 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-200 pb-3">
          <div className="flex items-center gap-2">
            <Cpu className="h-5 w-5 text-blue-600" />
            <div>
              <h3 className="text-base font-semibold text-slate-900">高级开卡配置</h3>
              <p className="text-[13px] text-slate-600">支持 High-MEM、库存降级链与排队重试</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-slate-500 hover:bg-slate-200 hover:text-slate-900"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="mt-4 space-y-3.5 text-sm">
          <div>
            <label className="mb-1 block font-medium text-slate-700">扣费账号</label>
            <select
              value={selectedAccountId}
              onChange={(e) => setAccountId(e.target.value)}
              className="w-full rounded border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-500 focus:outline-none"
            >
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.email} ({a.ccu?.subscriptionTier ?? '套餐未知'} ·{' '}
                  {a.ccu ? `${a.ccu.paidComputeUnitsBalance.toFixed(1)} CU` : '--'})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="mb-1 block font-medium text-slate-700">目标加速器卡型</label>
            <div className="grid grid-cols-3 gap-2">
              {ALL_ACCELERATORS.map((acc) => (
                <button
                  key={acc}
                  type="button"
                  onClick={() => {
                    setAccelerator(acc);
                    setFallbacks((prev) => prev.filter((item) => item !== acc));
                  }}
                  className={`rounded border px-3 py-2 text-left transition ${
                    accelerator === acc
                      ? 'border-blue-600 bg-blue-50 text-blue-900'
                      : 'border-slate-200 bg-slate-50 text-slate-800 hover:border-slate-400'
                  }`}
                >
                  <div className="font-semibold">{acc}</div>
                  <div className="text-xs text-slate-600">~{REFERENCE_CCU_RATES[acc]} CU/hr</div>
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="mb-1 block font-medium text-slate-700">库存不足降级链</label>
            <div className="flex flex-wrap gap-1.5">
              {ALL_ACCELERATORS.filter((acc) => acc !== accelerator).map((acc) => {
                const selected = fallbacks.includes(acc);
                return (
                  <button
                    key={acc}
                    type="button"
                    onClick={() => toggleFallback(acc)}
                    className={`rounded px-2.5 py-1 text-[13px] font-medium ${
                      selected
                        ? 'bg-emerald-100 text-emerald-800 ring-1 ring-emerald-400'
                        : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                    }`}
                  >
                    {selected ? `→ ${acc}` : acc}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <label className="flex items-center gap-2 rounded border border-slate-200 bg-slate-50 px-3 py-2 text-slate-800">
              <input
                type="checkbox"
                checked={highMem}
                onChange={(e) => setHighMem(e.target.checked)}
              />
              <span>High-MEM 高内存</span>
            </label>

            <label className="flex items-center gap-2 rounded border border-slate-200 bg-slate-50 px-3 py-2 text-slate-800">
              <input
                type="checkbox"
                checked={retryOnUnavailable}
                onChange={(e) => setRetryOnUnavailable(e.target.checked)}
              />
              <span>无卡自动排队重试</span>
            </label>
          </div>

          <div>
            <label className="mb-1 block font-medium text-slate-700">备注名称（可选）</label>
            <input
              type="text"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder={`例如：${accelerator} 训练`}
              className="w-full rounded border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none"
            />
          </div>

          {submitting && queueProgress && (
            <div className="rounded border border-blue-300 bg-blue-50 p-3 text-blue-800">
              <div className="flex items-center gap-2 font-medium">
                <Loader2 className="h-4 w-4 animate-spin" />
                正在尝试申请 {queueProgress.state.activeCandidate} (第{' '}
                {queueProgress.state.attempt} 轮)...
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded border border-slate-300 bg-white px-4 py-2 text-slate-700 hover:bg-slate-100"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="inline-flex items-center gap-1.5 rounded bg-blue-600 px-4 py-2 font-semibold text-white hover:bg-blue-700 disabled:opacity-60"
            >
              {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
              {submitting ? '分配中...' : '立即连接'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
