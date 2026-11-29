import { RefreshCw, ShieldAlert, Trash2, UserCheck, UserPlus, X } from 'lucide-react';
import React, { useState } from 'react';
import { api } from '../api/client';
import { useColabDeck } from '../api/ColabDeckContext';

export const AccountsModal: React.FC<{ open: boolean; onClose: () => void }> = ({
  open,
  onClose,
}) => {
  const { accounts, refreshAll, pushToast, settings } = useColabDeck();
  const [busy, setBusy] = useState(false);

  if (!open) return null;

  const handleAddAccount = async () => {
    setBusy(true);
    try {
      const { state, authUrl } = await api.startOAuth();
      window.open(authUrl, '_blank', 'noopener,noreferrer');
      pushToast('info', '已在浏览器打开 Google 登录，请在完成授权后返回');

      const poll = window.setInterval(async () => {
        try {
          const st = await api.getOAuthStatus(state);
          if (st.status === 'completed') {
            window.clearInterval(poll);
            setBusy(false);
            await refreshAll();
            pushToast('success', `登录成功：${st.account?.email}`);
          } else if (st.status === 'failed') {
            window.clearInterval(poll);
            setBusy(false);
            pushToast('error', st.error || 'OAuth 登录失败');
          }
        } catch {
          window.clearInterval(poll);
          setBusy(false);
        }
      }, 1500);
    } catch (err) {
      setBusy(false);
      pushToast('error', err instanceof Error ? err.message : '启动登录失败');
    }
  };

  const handleRefreshCcu = async () => {
    setBusy(true);
    try {
      const { accounts: updated } = await api.refreshAllCcu();
      await refreshAll();
      const failed = updated.filter((account) => account.status !== 'active' || !account.ccu);
      pushToast(
        failed.length ? 'error' : 'success',
        failed.length ? `${failed.length} 个账号未能刷新 CCU，请查看账号下方提示` : '已刷新所有账号 CCU 状态',
      );
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '刷新失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-xs">
      <div className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-lg border border-slate-200 bg-white shadow-2xl">
        <div className="fs-header flex items-center justify-between px-4 py-3 text-sm">
          <div>
            <div className="text-base font-semibold text-slate-900">Google 账号与算力余额管理</div>
            <div className="text-[13px] text-slate-600">
              所有令牌通过 AES-256-GCM 加密保存在本地数据库
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleRefreshCcu()}
              className="inline-flex items-center gap-1.5 rounded border border-slate-300 bg-white px-3 py-1.5 text-[13px] font-medium text-slate-800 hover:border-blue-500"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
              刷新 CCU
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleAddAccount()}
              className="inline-flex items-center gap-1.5 rounded bg-blue-600 px-3 py-1.5 text-[13px] font-semibold text-white hover:bg-blue-700"
            >
              <UserPlus className="h-3.5 w-3.5" />
              添加账号
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded p-1 text-slate-500 hover:bg-slate-200 hover:text-slate-900"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto bg-[#f8fafc] p-4 text-sm">
          {settings && !settings.colabOAuthConfigured && (
            <div className="rounded border border-blue-200 bg-blue-50 px-3 py-2 text-[13px] text-blue-900">
              点击“添加账号”即可在浏览器登录 Google，无需自行创建 OAuth 应用。
              授权页面可能显示“Google Cloud SDK”，这是内置登录客户端的名称。
            </div>
          )}
          {accounts.map((acct) => {
            const ccu = acct.ccu;
            return (
              <div
                key={acct.id}
                className={`rounded-md border p-4 ${
                  acct.isActive
                    ? 'border-blue-500 bg-blue-50/40'
                    : 'border-slate-200 bg-white'
                }`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-[15px] font-semibold text-slate-900">{acct.name}</span>
                      <span className="rounded bg-blue-100 px-1.5 py-0.5 font-mono text-xs font-medium text-blue-800">
                        {ccu?.subscriptionTier ?? '套餐未知'}
                      </span>
                      {acct.isActive && (
                        <span className="inline-flex items-center gap-1 rounded bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-800">
                          <UserCheck className="h-3.5 w-3.5" />
                          当前主账号
                        </span>
                      )}
                      {acct.status === 'reauth_required' && (
                        <span className="inline-flex items-center gap-1 rounded bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">
                          <ShieldAlert className="h-3.5 w-3.5" />
                          需要重新登录
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 font-mono text-[13px] text-slate-600">{acct.email}</div>
                  </div>

                  <div className="flex items-center gap-1.5">
                    {!acct.isActive && (
                      <button
                        type="button"
                        onClick={() => void api.activateAccount(acct.id)}
                        className="rounded border border-slate-300 bg-white px-2.5 py-1 text-[13px] text-slate-800 hover:border-blue-500 hover:bg-blue-50"
                      >
                        设为当前
                      </button>
                    )}
                    <button
                      type="button"
                      title="移除账号"
                      onClick={() => void api.deleteAccount(acct.id)}
                      className="rounded p-1.5 text-slate-500 hover:bg-rose-100 hover:text-rose-600"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>

                {acct.statusMessage && (
                  <div role="alert" className="mt-3 break-words rounded border border-amber-200 bg-amber-50 p-2 text-[13px] text-amber-900">
                    {acct.statusMessage}{ccu ? '（下方为上次成功获取的数据）' : ''}
                  </div>
                )}
                <div className="mt-3 grid grid-cols-4 gap-2 rounded border border-slate-200 bg-slate-50 p-3 text-[13px]">
                  <div>
                    <div className="text-slate-600">CCU 余额</div>
                    <div className="font-mono text-base font-bold text-emerald-700">
                      {ccu ? ccu.paidComputeUnitsBalance.toFixed(1) : '--'}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-600">消耗速率</div>
                    <div className="font-mono font-medium text-slate-900">
                      {ccu ? `${ccu.consumptionRateHourly} /hr` : '--'}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-600">预计续航</div>
                    <div className="font-mono font-medium text-slate-900">
                      {!ccu ? '--' : ccu.estimatedHoursRemaining !== null ? `${ccu.estimatedHoursRemaining}h` : ccu.consumptionRateHourly === 0 ? '待机' : '--'}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-600">可用卡型</div>
                    <div className="truncate font-mono font-medium text-slate-900">
                      {ccu ? ccu.eligibleAccelerators.join(', ') : '--'}
                    </div>
                  </div>
                </div>
              </div>
            );
          })}

          {accounts.length === 0 && (
            <div className="py-10 text-center text-sm text-slate-500">
              尚未绑定任何 Google 账号，点击右上角“添加账号”开始使用。
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
