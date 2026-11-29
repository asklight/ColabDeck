import { useEffect, useRef, useState } from 'react';
import { api } from './client';
import { useColabDeck } from './ColabDeckContext';
import { waitForOAuthCompletion } from './oauth';

export function useGoogleLogin() {
  const { refreshAll, pushToast } = useColabDeck();
  const [busy, setBusy] = useState(false);
  const [authUrl, setAuthUrl] = useState('');
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  const login = async () => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    try {
      const flow = await api.startOAuth();
      controller.signal.throwIfAborted();
      setAuthUrl(flow.authUrl);
      window.open(flow.authUrl, '_blank', 'noopener,noreferrer');
      pushToast('info', '请在浏览器完成 Google 授权；页面打不开时可重新打开登录页');
      const account = await waitForOAuthCompletion(flow.state, controller.signal);
      pushToast('success', `登录成功：${account?.email ?? 'Google 账号'}`);
      await refreshAll();
    } catch (err) {
      if (!controller.signal.aborted) pushToast('error', err instanceof Error ? err.message : '登录失败，请重试');
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) {
        setBusy(false);
        setAuthUrl('');
      }
    }
  };

  return { login, busy, authUrl };
}
