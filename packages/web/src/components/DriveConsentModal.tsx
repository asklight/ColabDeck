import { AlertTriangle, CheckCircle2, ExternalLink, HardDrive, Settings2, XCircle } from 'lucide-react';
import React, { useState } from 'react';
import { api } from '../api/client';
import { useColabDeck } from '../api/ColabDeckContext';

export const DriveConsentModal: React.FC<{
  onOpenDriveSetup?: (accountId?: string | null) => void;
}> = ({ onOpenDriveSetup }) => {
  const { pendingDriveAuth, setPendingDriveAuth, runtimes, pushToast } = useColabDeck();
  const [busy, setBusy] = useState(false);

  if (!pendingDriveAuth) return null;

  const targetRuntime = runtimes.find((r) => r.id === pendingDriveAuth.runtimeId) ?? null;

  const handleContinue = async () => {
    setBusy(true);
    try {
      await api.continueDriveAuth(pendingDriveAuth.runtimeId);
      setPendingDriveAuth(null);
      pushToast('success', 'Google Drive 已成功挂载到 /content/drive');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '继续挂载失败');
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async () => {
    setBusy(true);
    try {
      await api.cancelDriveAuth(pendingDriveAuth.runtimeId);
      setPendingDriveAuth(null);
    } catch {
      setPendingDriveAuth(null);
    } finally {
      setBusy(false);
    }
  };

  const handleGoConfigureAutoMount = async () => {
    const accountId = targetRuntime?.accountId ?? null;
    await handleCancel();
    onOpenDriveSetup?.(accountId);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-xs">
      <div className="w-full max-w-lg rounded-lg border border-slate-200 bg-white p-5 shadow-2xl">
        <div className="flex items-center gap-2.5 border-b border-slate-200 pb-3">
          <HardDrive className="h-5 w-5 text-emerald-600" />
          <div>
            <h3 className="text-base font-semibold text-slate-900">Google Drive 临时挂载授权 (dfs_ephemeral)</h3>
            <p className="text-[13px] text-slate-600">
              官方 Colab 运行时要求完成一次 Drive 访问同意后方可挂载 /content/drive
            </p>
          </div>
        </div>

        {pendingDriveAuth.fallbackFromRclone && (
          <div className="mt-3 flex items-start gap-2 rounded border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
            <div>
              <div className="font-semibold">rclone 自动挂载失败，已自动降级为官方授权</div>
              {pendingDriveAuth.fallbackReason && (
                <div className="mt-0.5 text-amber-800">{pendingDriveAuth.fallbackReason}</div>
              )}
            </div>
          </div>
        )}

        <div className="mt-4 space-y-3 text-sm text-slate-800">
          <p>1. 点击下方链接在新标签页中授权 Google Drive 访问权限（已尝试自动拉起浏览器）：</p>
          <a
            href={pendingDriveAuth.consentUrl}
            target="_blank"
            rel="noreferrer"
            className="flex items-center justify-between rounded border border-blue-300 bg-blue-50 px-3 py-2.5 font-mono text-[13px] text-blue-700 hover:bg-blue-100"
          >
            <span>打开 Google 授权页</span>
            <ExternalLink className="ml-2 h-4 w-4 shrink-0" />
          </a>
          <p className="text-slate-700">
            2. 在弹出的 Google 授权页点击“允许”完成同意后，后台会自动检测完成挂载；也可点击下方“我已完成授权”立即确认。
          </p>
        </div>

        <div className="mt-5 flex flex-wrap items-center justify-between gap-2">
          {onOpenDriveSetup ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleGoConfigureAutoMount()}
              className="inline-flex items-center gap-1 rounded border border-emerald-300 bg-emerald-50 px-2.5 py-2 text-xs font-medium text-emerald-800 hover:bg-emerald-100"
            >
              <Settings2 className="h-3.5 w-3.5" />
              配置一次授权自动挂载
            </button>
          ) : (
            <span />
          )}

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleCancel()}
              className="inline-flex items-center gap-1.5 rounded border border-slate-300 bg-white px-3.5 py-2 text-sm text-slate-700 hover:bg-slate-100"
            >
              <XCircle className="h-4 w-4" />
              取消挂载
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleContinue()}
              className="inline-flex items-center gap-1.5 rounded bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-60"
            >
              <CheckCircle2 className="h-4 w-4" />
              {busy ? '正在完成挂载...' : '我已完成授权'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
