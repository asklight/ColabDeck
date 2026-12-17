import {
  CheckCircle2,
  FileCode2,
  HardDrive,
  KeyRound,
  RefreshCw,
  ShieldAlert,
  Star,
  Trash2,
  UserCheck,
  UserPlus,
  X,
} from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { useColabDeck } from '../api/ColabDeckContext';

import { useGoogleLogin } from '../api/useGoogleLogin';
import { waitForOAuthCompletion } from '../api/oauth';

export const AccountsModal: React.FC<{
  open: boolean;
  onClose: () => void;
  initialDriveTargetAccountId?: string | null;
  onConsumeDriveTarget?: () => void;
}> = ({ open, onClose, initialDriveTargetAccountId, onConsumeDriveTarget }) => {
  const { accounts, driveCredentials, settings, refreshAll, pushToast } = useColabDeck();
  const [refreshing, setBusy] = useState(false);
  const [subscriptionBusyId, setSubscriptionBusyId] = useState<string | null>(null);
  const googleLogin = useGoogleLogin();
  const busy = refreshing || googleLogin.busy;

  const [driveTab, setDriveTab] = useState<'rclone' | 'oauth'>('rclone');
  const [targetAccountId, setTargetAccountId] = useState<string>('');
  const [credLabel, setCredLabel] = useState('');
  const [setAsDefault, setSetAsDefault] = useState(false);
  const [rcloneConfigText, setRcloneConfigText] = useState('');
  const [rcloneRemoteName, setRcloneRemoteName] = useState('');
  const [driveClientId, setDriveClientId] = useState('');
  const [driveClientSecret, setDriveClientSecret] = useState('');
  const [driveBusy, setDriveBusy] = useState(false);

  const [colabClientId, setColabClientId] = useState('');
  const [colabClientSecret, setColabClientSecret] = useState('');
  const [colabOAuthBusy, setColabOAuthBusy] = useState(false);
  const [colabOAuthExpanded, setColabOAuthExpanded] = useState(false);

  const driveSectionRef = useRef<HTMLDivElement | null>(null);
  const pollTimersRef = useRef<Set<number>>(new Set());

  useEffect(() => {
    return () => {
      for (const id of pollTimersRef.current) {
        window.clearInterval(id);
      }
      pollTimersRef.current.clear();
    };
  }, []);

  useEffect(() => {
    if (!open || initialDriveTargetAccountId === undefined) return;
    setTargetAccountId(initialDriveTargetAccountId ?? '');
    setSetAsDefault(false);
    const raf = window.requestAnimationFrame(() => {
      onConsumeDriveTarget?.();
      driveSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open, initialDriveTargetAccountId, onConsumeDriveTarget]);

  if (!open) return null;

  const defaultCred = driveCredentials.find((c) => c.isDefault) ?? null;

  const focusDriveConfigFor = (accountId: string | null) => {
    setTargetAccountId(accountId ?? '');
    setSetAsDefault(false);
    driveSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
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

  const handleSubscriptionRefresh = async (accountId: string) => {
    if (subscriptionBusyId) return;
    setSubscriptionBusyId(accountId);
    try {
      const flow = await api.startSubscriptionOAuth(accountId);
      window.open(flow.authUrl, '_blank', 'noopener,noreferrer');
      pushToast('info', '请在浏览器使用对应 Google 账号授权读取套餐信息');
      await waitForOAuthCompletion(flow.state);
      await refreshAll();
      pushToast('success', '套餐信息已更新');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '套餐授权失败，请重试');
    } finally {
      setSubscriptionBusyId(null);
    }
  };

  const confirmScope = () => {
    if (!targetAccountId) {
      pushToast('warning', '请先选择绑定的算力账号或全局共享范围');
      return false;
    }
    const scope = targetAccountId === '__global__' || setAsDefault
      ? '所有未单独绑定的账号将共用此云盘。' : '仅绑定选中的账号。';
    return window.confirm(scope + '自动挂载会把 Drive 凭据发送到受管实例，仅在信任运行代码时启用。继续吗？');
  };

  const handleImportRclone = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rcloneConfigText.trim()) {
      pushToast('warning', '请先粘贴 rclone.conf 或 rclone authorize 输出的 Token');
      return;
    }
    setDriveBusy(true);
    try {
      const scopedAccountId = targetAccountId === '__global__' ? null : targetAccountId;
      if (!confirmScope()) return;
      await api.importDriveRclone({
        accountId: scopedAccountId,
        label: credLabel.trim() || undefined,
        remoteName: rcloneRemoteName.trim() || undefined,
        configText: rcloneConfigText,
        isDefault: scopedAccountId === null ? true : setAsDefault,
      });
      setRcloneConfigText('');
      setRcloneRemoteName('');
      setCredLabel('');
      await refreshAll();
      pushToast('success', '已保存 Google Drive 自动挂载凭据，新建实例将自动挂载云盘');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '导入 rclone 凭据失败');
    } finally {
      setDriveBusy(false);
    }
  };

  const handleStartDriveOAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    setDriveBusy(true);
    try {
      const scopedAccountId = targetAccountId === '__global__' ? null : targetAccountId;
      if (!confirmScope()) {
        setDriveBusy(false);
        return;
      }
      const { state, authUrl } = await api.startDriveOAuth({
        accountId: scopedAccountId,
        label: credLabel.trim() || undefined,
        isDefault: scopedAccountId === null ? true : setAsDefault,
        clientId: driveClientId.trim() || undefined,
        clientSecret: driveClientSecret.trim() || undefined,
      });
      window.open(authUrl, '_blank', 'noopener,noreferrer');
      pushToast('info', '已在浏览器打开 Google Drive 授权页，请点击“允许”完成一次性授权');

      let checking = false;
      const poll = window.setInterval(async () => {
        if (checking) return;
        checking = true;
        try {
          const st = await api.getDriveOAuthStatus(state);
          if (st.status === 'completed') {
            window.clearInterval(poll);
            pollTimersRef.current.delete(poll);
            setDriveBusy(false);
            setCredLabel('');
            setDriveClientId('');
            setDriveClientSecret('');
            await refreshAll();
            pushToast('success', `Drive 一次性授权完成：${st.credential?.driveEmail || st.credential?.label}`);
          } else if (st.status === 'failed') {
            window.clearInterval(poll);
            pollTimersRef.current.delete(poll);
            setDriveBusy(false);
            pushToast('error', st.error || 'Drive OAuth 授权失败');
          }
        } catch {
          window.clearInterval(poll);
          pollTimersRef.current.delete(poll);
          setDriveBusy(false);
        }
        checking = false;
      }, 1500);
      pollTimersRef.current.add(poll);
    } catch (err) {
      setDriveBusy(false);
      pushToast('error', err instanceof Error ? err.message : '无法启动 Drive OAuth 授权');
    }
  };

  const handleSaveColabOAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    const idTrimmed = colabClientId.trim();
    const secTrimmed = colabClientSecret.trim();
    if (!idTrimmed || !secTrimmed) {
      pushToast('warning', '请填写完整的 Colab OAuth Client ID 与 Client Secret');
      return;
    }
    setColabOAuthBusy(true);
    try {
      await api.updateSettings({
        colabOAuthClientId: idTrimmed,
        colabOAuthClientSecret: secTrimmed,
      });
      setColabClientId('');
      setColabClientSecret('');
      setColabOAuthExpanded(false);
      await api.refreshAllCcu().catch(() => undefined);
      await refreshAll();
      pushToast('success', 'Colab OAuth 客户端配置已加密保存，正在刷新账号令牌');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '保存 Colab OAuth 客户端配置失败');
    } finally {
      setColabOAuthBusy(false);
    }
  };

  const handleSetDefaultCred = async (id: string, isDefault: boolean) => {
    try {
      if (isDefault && !window.confirm('让所有未单独绑定的账号共用此云盘？')) return;
      await api.updateDriveCredential(id, { isDefault });
      await refreshAll();
      pushToast('success', '已更新全局默认云盘凭据');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '设置默认凭据失败');
    }
  };

  const handleDeleteCred = async (id: string) => {
    try {
      if (!window.confirm('删除本机保存的云盘凭据？已挂载的实例不会自动断开。')) return;
      await api.deleteDriveCredential(id);
      await refreshAll();
      pushToast('info', '已删除云盘凭据');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '删除凭据失败');
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-xs">
      <div className="flex max-h-[88vh] w-full max-w-3xl flex-col overflow-hidden rounded-lg border border-slate-200 bg-white shadow-2xl">
        <div className="fs-header flex items-center justify-between px-4 py-3 text-sm">
          <div>
            <div className="text-base font-semibold text-slate-900">Google 账号、算力余额与云盘自动挂载</div>
            <div className="text-[13px] text-slate-600">
              所有令牌与云盘凭据均通过 AES-256-GCM 加密保存在本地数据库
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
              onClick={() => void googleLogin.login()}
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

        <div className="flex-1 space-y-4 overflow-y-auto bg-[#f8fafc] p-4 text-sm">
          {googleLogin.authUrl && (
            <p className="text-blue-700">等待 Google 授权。
              <a className="ml-2 underline" href={googleLogin.authUrl} target="_blank" rel="noopener noreferrer">重新打开登录页</a>
            </p>
          )}
          {/* Colab OAuth Client Configuration */}
          <div
            className={`rounded-md border p-3.5 shadow-2xs ${
              settings?.colabOAuthConfigured
                ? 'border-slate-200 bg-white'
                : 'border-amber-300 bg-amber-50/70'
            }`}
          >
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                {settings?.colabOAuthConfigured ? (
                  <KeyRound className="h-4 w-4 text-emerald-600" />
                ) : (
                  <ShieldAlert className="h-4 w-4 text-amber-600" />
                )}
                <div>
                  <div className="text-[13px] font-semibold text-slate-900">
                    {settings?.colabOAuthConfigured
                      ? `已配置 Colab OAuth 客户端 (${settings.colabOAuthClientIdMask})`
                      : '使用内置登录客户端，可按需配置自己的 OAuth 应用'}
                  </div>
                  <div className="text-xs text-slate-600">
                    凭据将通过 AES-256-GCM 加密保存在本地数据库（也可写入 %LOCALAPPDATA%\colab-deck\.env）
                  </div>
                </div>
              </div>
              {settings?.colabOAuthConfigured && (
                <button
                  type="button"
                  onClick={() => setColabOAuthExpanded((v) => !v)}
                  className="shrink-0 rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:border-blue-500 hover:text-blue-700"
                >
                  {colabOAuthExpanded ? '收起' : '修改'}
                </button>
              )}
            </div>

            {(colabOAuthExpanded || !settings?.colabOAuthConfigured) && (
              <form onSubmit={handleSaveColabOAuth} className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-12">
                <input
                  type="text"
                  value={colabClientId}
                  onChange={(e) => setColabClientId(e.target.value)}
                  placeholder="Google OAuth Client ID (*.apps.googleusercontent.com)"
                  className="sm:col-span-5 rounded border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 focus:border-blue-500 focus:outline-none"
                />
                <input
                  type="password"
                  value={colabClientSecret}
                  onChange={(e) => setColabClientSecret(e.target.value)}
                  placeholder="Google OAuth Client Secret"
                  className="sm:col-span-4 rounded border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 focus:border-blue-500 focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={colabOAuthBusy}
                  className="sm:col-span-3 rounded bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-60"
                >
                  {colabOAuthBusy ? '保存中...' : '保存并刷新令牌'}
                </button>
              </form>
            )}
          </div>

          <div className="space-y-3">
            {accounts.map((acct) => {
              const ccu = acct.ccu;
              const dedicatedCred = driveCredentials.find((c) => c.accountId === acct.id) ?? null;
              const effectiveCred = dedicatedCred ?? defaultCred;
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
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[15px] font-semibold text-slate-900">{acct.name}</span>
                        <span className="rounded bg-blue-100 px-1.5 py-0.5 font-mono text-xs font-medium text-blue-800">
                        {ccu?.subscriptionTier ?? '套餐未知'}
                      </span>
                      {!ccu?.subscriptionTier && (
                        <button
                          type="button"
                          disabled={busy || subscriptionBusyId !== null}
                          onClick={() => void handleSubscriptionRefresh(acct.id)}
                          className="rounded border border-blue-300 bg-white px-2 py-0.5 text-[11px] font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-50"
                        >
                          {subscriptionBusyId === acct.id ? '授权中…' : '读取套餐'}
                        </button>
                      )}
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
                        {acct.status === 'error' && (
                          <span
                            title={acct.statusMessage || undefined}
                            className="inline-flex items-center gap-1 rounded bg-rose-100 px-2 py-0.5 text-xs font-medium text-rose-800"
                          >
                            <ShieldAlert className="h-3.5 w-3.5" />
                            认证异常
                          </span>
                        )}
                        {effectiveCred ? (
                          <span
                            title={effectiveCred.statusMessage || undefined}
                            className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs font-medium ${
                              effectiveCred.status === 'error'
                                ? 'bg-rose-100 text-rose-800'
                                : dedicatedCred
                                  ? 'bg-emerald-100 text-emerald-800'
                                  : 'bg-sky-100 text-sky-800'
                            }`}
                          >
                            <HardDrive className="h-3 w-3" />
                            {effectiveCred.status === 'error'
                              ? '云盘凭据失效'
                              : dedicatedCred
                                ? '专属云盘自动挂载'
                                : '复用全局默认云盘'}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-600">
                            未配置自动挂载
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 font-mono text-[13px] text-slate-600">{acct.email}</div>
                      {acct.statusMessage && (
                        <div className="mt-1 text-xs text-rose-700">{acct.statusMessage}</div>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => focusDriveConfigFor(acct.id)}
                        className="rounded border border-slate-300 bg-white px-2.5 py-1 text-[13px] text-slate-700 hover:border-emerald-500 hover:bg-emerald-50 hover:text-emerald-800"
                      >
                        {effectiveCred?.status === 'error' ? '重新授权云盘' : '配置云盘'}
                      </button>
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
              <div className="py-6 text-center text-sm text-slate-500">
                尚未绑定任何 Google 账号，点击右上角“添加账号”开始使用。
              </div>
            )}
          </div>

          {/* Google Drive Auto-Mount Configuration Section */}
          <div
            ref={driveSectionRef}
            className="rounded-md border border-slate-200 bg-white p-4 shadow-2xs"
          >
            <div className="flex items-start justify-between gap-2 border-b border-slate-200 pb-3">
              <div className="flex items-center gap-2">
                <HardDrive className="h-5 w-5 text-emerald-600" />
                <div>
                  <h4 className="text-[15px] font-semibold text-slate-900">
                    Google Drive 自动挂载配置 (rclone FUSE)
                  </h4>
                  <p className="text-xs text-slate-600">
                    一次授权后新建 Colab 实例自动挂载 /content/drive/MyDrive 并打通 /content/workspace，无需每次点击同意；失败时自动降级官方授权
                  </p>
                </div>
              </div>
            </div>

            {driveCredentials.length > 0 && (
              <div className="mt-3 space-y-2">
                <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                  已保存的自动挂载凭据 ({driveCredentials.length})
                </div>
                {driveCredentials.map((cred) => {
                  const ownerAcct = cred.accountId
                    ? accounts.find((a) => a.id === cred.accountId)
                    : null;
                  return (
                    <div
                      key={cred.id}
                      className={`flex items-center justify-between gap-3 rounded border px-3 py-2 text-[13px] ${
                        cred.status === 'error'
                          ? 'border-rose-300 bg-rose-50/70'
                          : 'border-slate-200 bg-slate-50'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-slate-900">{cred.label}</span>
                          <span className="rounded bg-slate-200 px-1.5 py-0.5 font-mono text-[11px] text-slate-700">
                            {cred.source === 'oauth' ? 'Drive OAuth' : 'rclone 导入'}
                          </span>
                          {cred.isDefault && (
                            <span className="inline-flex items-center gap-1 rounded bg-emerald-100 px-1.5 py-0.5 text-[11px] font-semibold text-emerald-800">
                              <Star className="h-3 w-3" />
                              全局默认兜底
                            </span>
                          )}
                          {cred.status === 'error' ? (
                            <span className="rounded bg-rose-100 px-1.5 py-0.5 text-[11px] font-semibold text-rose-800">
                              已失效
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-0.5 text-[11px] font-medium text-emerald-700">
                              <CheckCircle2 className="h-3 w-3" />
                              可用
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 truncate text-xs text-slate-600">
                          作用范围：{ownerAcct ? `绑定账号 ${ownerAcct.email}` : cred.isDefault ? '未单独配置的账号共用' : '未启用共享'}
                          {cred.driveEmail ? ` · 云盘邮箱：${cred.driveEmail}` : ''}
                        </div>
                        {cred.statusMessage && (
                          <div className="mt-0.5 text-xs text-rose-700">{cred.statusMessage}</div>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => void handleSetDefaultCred(cred.id, !cred.isDefault)}
                            className="rounded border border-slate-300 bg-white px-2 py-1 text-xs text-slate-700 hover:border-blue-500 hover:bg-blue-50"
                          >
                            {cred.isDefault ? '取消全局共享' : '设为全局默认'}
                          </button>
                        <button
                          type="button"
                          title="删除此凭据"
                          onClick={() => void handleDeleteCred(cred.id)}
                          className="rounded p-1 text-slate-500 hover:bg-rose-100 hover:text-rose-600"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Dual-mode Add / Update Drive Credential Form */}
            <div className="mt-4 rounded border border-slate-200 bg-slate-50 p-3.5">
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-700">绑定范围</label>
                  <select
                    value={targetAccountId}
                    onChange={(e) => { setTargetAccountId(e.target.value); setSetAsDefault(false); }}
                    className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-[13px] text-slate-900 focus:border-blue-500 focus:outline-none"
                  >
                    <option value="" disabled>请选择绑定范围</option>
                    <option value="__global__">全局共享给未单独配置的账号</option>
                    {accounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        仅绑定账号：{a.email}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-700">凭据备注（可选）</label>
                  <input
                    type="text"
                    value={credLabel}
                    onChange={(e) => setCredLabel(e.target.value)}
                    placeholder="例如：主研究号 MyDrive"
                    className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-[13px] text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none"
                  />
                </div>
              </div>

              {targetAccountId !== '__global__' && (
                <label className="mt-2.5 flex items-center gap-2 text-xs text-slate-700">
                  <input
                    type="checkbox"
                    checked={setAsDefault}
                    onChange={(e) => setSetAsDefault(e.target.checked)}
                  />
                  <span>同时设为全局默认兜底（其他未单独绑定云盘的账号也会自动挂载此云盘）</span>
                </label>
              )}

              <div className="mt-3 flex gap-1.5 border-b border-slate-200 pb-2">
                <button
                  type="button"
                  onClick={() => setDriveTab('rclone')}
                  className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-semibold ${
                    driveTab === 'rclone'
                      ? 'bg-emerald-600 text-white'
                      : 'bg-white text-slate-700 ring-1 ring-slate-300 hover:bg-slate-100'
                  }`}
                >
                  <FileCode2 className="h-3.5 w-3.5" />
                  导入 rclone.conf / Token（免配 GCP）
                </button>
                <button
                  type="button"
                  onClick={() => setDriveTab('oauth')}
                  className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-semibold ${
                    driveTab === 'oauth'
                      ? 'bg-blue-600 text-white'
                      : 'bg-white text-slate-700 ring-1 ring-slate-300 hover:bg-slate-100'
                  }`}
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  Google Drive 浏览器授权
                </button>
              </div>

              {driveTab === 'rclone' ? (
                <form onSubmit={(e) => void handleImportRclone(e)} className="mt-3 space-y-2.5">
                  <div className="rounded border border-slate-200 bg-white px-3 py-2 text-xs text-slate-700">
                    在本机终端执行{' '}
                    <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-emerald-700">
                      rclone authorize "drive"
                    </code>{' '}
                    完成一次浏览器授权，把输出的 JSON（含 <code className="font-mono">refresh_token</code>）或整段{' '}
                    <code className="font-mono">rclone.conf</code> 粘贴到下方，授权有效期间可自动挂载。
                  </div>
                  <textarea
                    rows={4}
                    value={rcloneConfigText}
                    onChange={(e) => setRcloneConfigText(e.target.value)}
                    placeholder={`粘贴 rclone authorize "drive" 输出的 JSON，或完整 [gdrive] 配置段落...`}
                    className="w-full rounded border border-slate-300 bg-white p-2.5 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-emerald-500 focus:outline-none"
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <input
                      type="text"
                      value={rcloneRemoteName}
                      onChange={(e) => setRcloneRemoteName(e.target.value)}
                      placeholder="可选：多区块 rclone.conf 指定 remote 名称"
                      className="w-64 rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-emerald-500 focus:outline-none"
                    />
                    <button
                      type="submit"
                      disabled={driveBusy}
                      className="inline-flex items-center gap-1.5 rounded bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-60"
                    >
                      {driveBusy ? '保存中...' : '保存并启用自动挂载'}
                    </button>
                  </div>
                </form>
              ) : (
                <form onSubmit={(e) => void handleStartDriveOAuth(e)} className="mt-3 space-y-2.5">
                  <div className="rounded border border-slate-200 bg-white px-3 py-2 text-xs text-slate-700">
                    使用自建 Google Cloud Desktop OAuth 客户端（需启用 Google Drive API），享有独占 API 配额。
                    {settings?.driveOAuthConfigured && (
                      <span className="ml-1 font-semibold text-emerald-700">
                        当前已配置客户端 ({settings.driveOAuthClientIdMask})，可直接点击下方按钮授权，或重新填写以覆盖。
                      </span>
                    )}
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <input
                      type="text"
                      value={driveClientId}
                      onChange={(e) => setDriveClientId(e.target.value)}
                      placeholder={
                        settings?.driveOAuthConfigured
                          ? `已保存 (${settings.driveOAuthClientIdMask})，留空沿用`
                          : 'Drive OAuth Client ID'
                      }
                      className="rounded border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none"
                    />
                    <input
                      type="password"
                      value={driveClientSecret}
                      onChange={(e) => setDriveClientSecret(e.target.value)}
                      placeholder={
                        settings?.driveOAuthConfigured ? '已加密保存，留空沿用' : 'Drive OAuth Client Secret'
                      }
                      className="rounded border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none"
                    />
                  </div>
                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={driveBusy}
                      className="inline-flex items-center gap-1.5 rounded bg-blue-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-60"
                    >
                      {driveBusy ? '等待浏览器授权...' : '浏览器一键授权 Drive'}
                    </button>
                  </div>
                </form>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
