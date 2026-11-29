import { randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';

type OAuthPageStatus = 'success' | 'cancelled' | 'error' | 'invalid' | 'processing';

interface OAuthPageOptions {
  status: OAuthPageStatus;
  email?: string;
  workbenchUrl?: string;
}

const states = {
  success: {
    label: '连接成功', title: '账号已连接',
    description: 'Google 授权已完成，回到工作台即可查看算力余额、管理运行实例。',
    icon: '<path d="m7 12 3.5 3.5L17 9"/>',
  },
  cancelled: {
    label: '授权已取消', title: '这次先不连接',
    description: '本次授权未完成。需要连接时，回到 ColabDeck 点击“添加账号”即可重新开始。',
    icon: '<path d="M9 8v8m6-8v8"/>',
  },
  error: {
    label: '连接未完成', title: '暂时无法连接账号',
    description: '请回到 ColabDeck 查看错误提示，检查网络或代理后重新发起登录。',
    icon: '<path d="M12 7v6m0 4h.01"/>',
  },
  invalid: {
    label: '登录链接无效', title: '请重新开始登录',
    description: '这个页面与当前登录请求不匹配。请回到 ColabDeck，重新点击“添加账号”。',
    icon: '<path d="M12 7v6m0 4h.01"/>',
  },
  processing: {
    label: '正在连接', title: '授权正在处理中',
    description: 'ColabDeck 已收到授权请求，请回到工作台等待登录结果。',
    icon: '<path d="M12 7v5l3 2"/>',
  },
} as const;

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]!);
}

function localWorkbenchUrl(value?: string): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' || url.username || url.password ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return null;
    return `${url.origin}/`;
  } catch {
    return null;
  }
}

export function sendOAuthResultPage(res: ServerResponse, options: OAuthPageOptions): void {
  const state = states[options.status];
  const nonce = randomBytes(18).toString('base64');
  const workbenchUrl = localWorkbenchUrl(options.workbenchUrl);
  const account = options.status === 'success' && options.email
    ? `<div class="account">
        <span class="avatar" aria-hidden="true"><svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="3"/><path d="M5 20v-2a7 7 0 0 1 14 0v2"/></svg></span>
        <div class="account-text"><span class="account-label">已授权的 Google 账号</span><strong>${escapeHtml(options.email)}</strong></div>
        <span class="account-check" aria-label="已连接">✓</span>
      </div>`
    : '';

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', `default-src 'none'; img-src data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`);
  res.end(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${state.label} · ColabDeck</title>
  <link rel="icon" href="data:,">
  <style nonce="${nonce}">
    :root { color-scheme: light; font-family: "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; color: #17243b; background: #f5f7fb; }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; min-height: 100svh; display: grid; place-items: center; padding: 40px 20px; background-image: radial-gradient(ellipse at 50% 15%, #e8efff 0, transparent 65%); }
    .shell { width: 100%; max-width: 540px; }
    .brand { display: flex; justify-content: center; align-items: center; gap: 10px; margin-bottom: 28px; font-size: 21px; font-weight: 700; letter-spacing: -.5px; }
    .brand-mark { display: grid; place-items: center; width: 34px; height: 34px; border-radius: 10px; color: white; background: #255bd9; box-shadow: 0 3px 8px #255bd921; }
    svg { width: 24px; height: 24px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
    .card { --accent: #168066; --tint: #e9f7f0; border: 1px solid #e1e7f0; border-radius: 24px; padding: 40px; background: #fff; box-shadow: 0 16px 56px #263e6a0b, 0 2px 6px #263e6a04; animation: enter .3s ease-out; }
    .card[data-status="cancelled"] { --accent: #9a6617; --tint: #fff5e2; }
    .card[data-status="error"], .card[data-status="invalid"] { --accent: #bd4050; --tint: #fff0f1; }
    .card[data-status="processing"] { --accent: #255bd9; --tint: #edf2ff; }
    .status-icon { display: grid; place-items: center; width: 64px; height: 64px; margin: 0 auto 22px; border: 1px solid color-mix(in srgb, var(--accent) 15%, transparent); border-radius: 50%; color: var(--accent); background: var(--tint); }
    .status-icon svg { width: 36px; height: 36px; }
    .intro { text-align: center; }
    .eyebrow { margin: 0 0 10px; font-size: 12px; font-weight: 600; letter-spacing: 2px; color: var(--accent); }
    h1 { margin: 0; font-size: 28px; line-height: 1.4; font-weight: 650; letter-spacing: -.6px; }
    .description { margin: 14px 0 0; font-size: 14px; line-height: 1.85; color: #65738a; }
    .account { display: flex; align-items: center; gap: 12px; margin-top: 28px; padding: 16px; border: 1px solid #e7ecf3; border-radius: 12px; background: #f8fafd; }
    .avatar { display: grid; place-items: center; flex-shrink: 0; width: 38px; height: 38px; border: 1px solid #e0e7f2; border-radius: 50%; background: #fff; color: #7182a0; }
    .avatar svg { width: 20px; height: 20px; }
    .account-text { min-width: 0; flex: 1; }
    .account-label { display: block; margin-bottom: 4px; color: #68768c; font-size: 11px; }
    .account strong { display: block; font-size: 14px; font-weight: 600; overflow-wrap: anywhere; line-height: 1.5; }
    .account-check { color: var(--accent); font-size: 18px; }
    .actions { display: flex; flex-direction: column; gap: 10px; margin-top: 28px; }
    .button { display: flex; justify-content: center; align-items: center; gap: 8px; width: 100%; min-height: 46px; border: 1px solid transparent; border-radius: 10px; padding: 11px 16px; font: inherit; font-size: 14px; font-weight: 600; cursor: pointer; text-decoration: none; transition: background .15s, border-color .15s; }
    .primary { color: #fff; background: #255bd9; box-shadow: 0 3px 7px #255bd91a; }
    .primary:hover { background: #1e4cbb; }
    .primary svg { width: 17px; height: 17px; }
    .secondary { color: #5d6d85; background: #fff; border-color: #e5eaf2; }
    .secondary:hover { background: #f6f8fc; border-color: #cad4e5; }
    .button:focus-visible { outline: 3px solid #9bbcff; outline-offset: 3px; }
    .hint { margin: 20px 0 0; text-align: center; font-size: 12px; line-height: 1.8; color: #69778e; }
    .footer { margin: 24px 0 0; text-align: center; font-size: 12px; letter-spacing: .2px; color: #78859a; }
    @keyframes enter { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
    @media (max-width: 480px) { body { padding: 24px 16px; } .brand { margin-bottom: 22px; } .card { padding: 28px 22px; border-radius: 20px; } h1 { font-size: 25px; } .account { padding: 13px; gap: 10px; } }
    @media (prefers-reduced-motion: reduce) { .card { animation: none; } .button { transition: none; } }
  </style>
</head>
<body>
  <div class="shell">
    <header class="brand"><span class="brand-mark" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="m6 7 5 5-5 5m8 0h4"/></svg></span>ColabDeck</header>
    <main class="card" data-status="${options.status}" aria-labelledby="title">
      <div class="status-icon" aria-hidden="true"><svg viewBox="0 0 24 24">${state.icon}</svg></div>
      <div class="intro"><p class="eyebrow">${state.label}</p><h1 id="title">${state.title}</h1><p class="description">${state.description}</p></div>
      ${account}
      <div class="actions">
        ${workbenchUrl ? `<a class="button primary" href="${escapeHtml(workbenchUrl)}" rel="noreferrer">打开工作台<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14m-5-5 5 5-5 5"/></svg></a>` : ''}
        <button class="button ${workbenchUrl ? 'secondary' : 'primary'}" id="close-page" type="button">关闭此页</button>
      </div>
      <p class="hint" id="close-hint" role="status">${workbenchUrl ? '桌面版用户也可以直接切回 ColabDeck。' : '你可以关闭此页，回到 ColabDeck 工作台。'}</p>
    </main>
    <footer class="footer">ColabDeck · 你的 Colab 算力工作台</footer>
  </div>
  <script nonce="${nonce}">
    try { history.replaceState(null, '', location.pathname); } catch {}
    document.getElementById('close-page').addEventListener('click', () => {
      window.close();
      document.getElementById('close-hint').textContent = '如果页面未关闭，请手动关闭此标签页并返回 ColabDeck。';
    });
  </script>
</body>
</html>`);
}
