import type {
  AcceleratorModel,
  PreemptedRuntimeNotice,
  RuntimeShape,
  RuntimeVariant,
} from '@colab-deck/shared';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal } from '@xterm/xterm';
import { Loader2, Plus, RotateCcw, Terminal as TerminalIcon, X } from 'lucide-react';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useColabDeck } from '../api/ColabDeckContext';

interface TermTab {
  id: string;
  title: string;
  sessionId: string;
  isPrimary: boolean;
  runtimeId: string;
  accountId: string;
  accountEmail: string;
  label: string;
  variant: RuntimeVariant;
  accelerator: AcceleratorModel;
  shape: RuntimeShape;
}

const DA1_RESPONSE_RE = /\x1b\[\?[\d;]*c/g;
const DA2_RESPONSE_RE = /\x1b\[>[\d;]*c/g;
const DA3_RESPONSE_RE = /\x1bP!\|[0-9a-fA-F]*\x1b\\/g;
const XTVERSION_RESPONSE_RE = /\x1bP>\|[^\x1b]*\x1b\\/g;
const DECRPM_RESPONSE_RE = /\x1b\[\??\d+;\d+\$y/g;
const OSC_COLOR_RESPONSE_RE = /\x1b\](?:4;\d+|1[012]);rgb:[^\x07\x1b]*(?:\x07|\x1b\\)/g;
const DSR_CPR_RESPONSE_RE = /\x1b\[(?:0n|\d+;\d+R)/g;

function stripTerminalAutoResponses(
  raw: string,
  opts?: { includeCursorReports?: boolean },
): string {
  if (!raw) return raw;
  let out = raw
    .replace(DA1_RESPONSE_RE, '')
    .replace(DA2_RESPONSE_RE, '')
    .replace(DA3_RESPONSE_RE, '')
    .replace(XTVERSION_RESPONSE_RE, '')
    .replace(DECRPM_RESPONSE_RE, '')
    .replace(OSC_COLOR_RESPONSE_RE, '');
  if (opts?.includeCursorReports) {
    out = out.replace(DSR_CPR_RESPONSE_RE, '');
  }
  return out;
}

const FINALSHELL_TERMINAL_THEME = {
  background: '#0f192a',
  foreground: '#e8eef5',
  cursor: '#38bdf8',
  cursorAccent: '#0f192a',
  selectionBackground: 'rgba(56, 189, 248, 0.30)',
  black: '#1e293b',
  red: '#f87171',
  green: '#4ade80',
  yellow: '#facc15',
  blue: '#60a5fa',
  magenta: '#e879f9',
  cyan: '#22d3ee',
  white: '#e2e8f0',
  brightBlack: '#64748b',
  brightRed: '#fca5a5',
  brightGreen: '#86efac',
  brightYellow: '#fde047',
  brightBlue: '#93c5fd',
  brightMagenta: '#f0abfc',
  brightCyan: '#67e8f9',
  brightWhite: '#ffffff',
};

const TerminalPane: React.FC<{
  tab: TermTab;
  active: boolean;
  runtimeLive: boolean;
  quickCommandSignal: { tabId: string; cmd: string; seq: number } | null;
  closingTabIdsRef: React.MutableRefObject<Set<string>>;
}> = ({ tab, active, runtimeLive, quickCommandSignal, closingTabIdsRef }) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const replayPendingRef = useRef(0);
  const lastSentSizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const runtimeLiveRef = useRef(runtimeLive);
  runtimeLiveRef.current = runtimeLive;

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const term = new Terminal({
      cursorBlink: true,
      scrollback: 10000,
      fontSize: 15,
      lineHeight: 1.3,
      fontFamily: '"JetBrains Mono", "Cascadia Code", Consolas, monospace',
      theme: FINALSHELL_TERMINAL_THEME,
    });
    const fitAddon = new FitAddon();
    const linksAddon = new WebLinksAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(linksAddon);
    term.open(el);
    if (el.clientWidth > 0 && el.clientHeight > 0) {
      fitAddon.fit();
    }
    termRef.current = term;
    fitRef.current = fitAddon;
    replayPendingRef.current = 0;

    let disposed = false;
    let reconnectTimer: number | null = null;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const qs = tab.isPrimary ? '' : `?sessionId=${encodeURIComponent(tab.sessionId)}`;
    const wsUrl = `${proto}//${window.location.host}/ws/terminal/${encodeURIComponent(tab.runtimeId)}${qs}`;

    const sendResizeIfChanged = (ws: WebSocket | null) => {
      if (el.clientWidth > 0 && el.clientHeight > 0) {
        fitAddon.fit();
      }
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (term.cols <= 0 || term.rows <= 0) return;
      const last = lastSentSizeRef.current;
      if (!last || last.cols !== term.cols || last.rows !== term.rows) {
        lastSentSizeRef.current = { cols: term.cols, rows: term.rows };
        ws.send(JSON.stringify({ cols: term.cols, rows: term.rows }));
      }
    };

    const connectSocket = (attempt = 0) => {
      if (disposed) return;
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        lastSentSizeRef.current = null;
        sendResizeIfChanged(ws);
      };

      ws.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(String(ev.data)) as { data?: string; replay?: boolean };
          if (typeof parsed.data === 'string') {
            if (parsed.replay) {
              replayPendingRef.current += 1;
              term.write(parsed.data, () => {
                replayPendingRef.current = Math.max(0, replayPendingRef.current - 1);
              });
            } else {
              term.write(parsed.data);
            }
            return;
          }
        } catch {
          // Fallback to raw text
        }
        term.write(String(ev.data));
      };

      ws.onclose = () => {
        if (wsRef.current === ws) {
          wsRef.current = null;
        }
        if (!disposed && runtimeLiveRef.current && attempt < 6) {
          reconnectTimer = window.setTimeout(() => {
            connectSocket(attempt + 1);
          }, 1200);
        }
      };
    };

    connectSocket(0);

    const dataDisp = term.onData((data) => {
      const filtered = stripTerminalAutoResponses(data, {
        includeCursorReports: replayPendingRef.current > 0,
      });
      if (filtered.length > 0 && wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ data: filtered }));
      }
    });

    const resizeObserver = new ResizeObserver(() => {
      try {
        if (el.clientWidth <= 0 || el.clientHeight <= 0) return;
        sendResizeIfChanged(wsRef.current);
      } catch {
        // Ignore when hidden
      }
    });
    resizeObserver.observe(el);

    return () => {
      disposed = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      resizeObserver.disconnect();
      dataDisp.dispose();
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        if (closingTabIdsRef.current.has(tab.id)) {
          closingTabIdsRef.current.delete(tab.id);
          try {
            ws.close(4000, 'tab_closed');
          } catch {
            ws.close();
          }
        } else {
          ws.close();
        }
      }
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      lastSentSizeRef.current = null;
    };
  }, [tab.runtimeId, tab.sessionId]);

  useEffect(() => {
    if (active) {
      setTimeout(() => {
        const el = containerRef.current;
        if (el && el.clientWidth > 0 && el.clientHeight > 0) {
          fitRef.current?.fit();
          const term = termRef.current;
          const ws = wsRef.current;
          if (
            term &&
            ws?.readyState === WebSocket.OPEN &&
            term.cols > 0 &&
            term.rows > 0 &&
            (!lastSentSizeRef.current ||
              lastSentSizeRef.current.cols !== term.cols ||
              lastSentSizeRef.current.rows !== term.rows)
          ) {
            lastSentSizeRef.current = { cols: term.cols, rows: term.rows };
            ws.send(JSON.stringify({ cols: term.cols, rows: term.rows }));
          }
        }
        termRef.current?.focus();
      }, 20);
    }
  }, [active]);

  useEffect(() => {
    if (
      quickCommandSignal &&
      quickCommandSignal.tabId === tab.id &&
      wsRef.current?.readyState === WebSocket.OPEN
    ) {
      wsRef.current.send(JSON.stringify({ data: `${quickCommandSignal.cmd}\r` }));
    }
  }, [quickCommandSignal, tab.id]);

  return (
    <div
      className={`h-full w-full bg-[#0f192a] px-2.5 py-1.5 ${active ? 'block' : 'hidden'}`}
    >
      <div ref={containerRef} className="h-full w-full overflow-hidden" />
    </div>
  );
};

export const TerminalWorkspace: React.FC = () => {
  const {
    selectedRuntime,
    runtimes,
    accounts,
    preemptedNotice,
    relaunchingPreempted,
    relaunchPreemptedRuntime,
  } = useColabDeck();

  const [tabs, setTabs] = useState<TermTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [quickSignal, setQuickSignal] = useState<{
    tabId: string;
    cmd: string;
    seq: number;
  } | null>(null);
  const nextTabNumByRuntimeRef = useRef<Record<string, number>>({});
  const closingTabIdsRef = useRef<Set<string>>(new Set());

  const liveIds = useMemo(() => new Set(runtimes.map((r) => r.id)), [runtimes]);

  // Auto-open primary terminal tab when selecting a runtime without an existing tab (preserving historical disconnected tabs)
  useEffect(() => {
    if (!selectedRuntime) return;
    setTabs((prev) => {
      const existing = prev.find((t) => t.runtimeId === selectedRuntime.id);
      if (existing) {
        setActiveTabId(existing.id);
        return prev;
      }
      nextTabNumByRuntimeRef.current[selectedRuntime.id] = Math.max(
        nextTabNumByRuntimeRef.current[selectedRuntime.id] ?? 2,
        2,
      );
      const id = `term-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
      setActiveTabId(id);
      return [
        ...prev,
        {
          id,
          title: `${selectedRuntime.accelerator} #1`,
          sessionId: 'main',
          isPrimary: true,
          runtimeId: selectedRuntime.id,
          accountId: selectedRuntime.accountId,
          accountEmail: selectedRuntime.accountEmail,
          label: selectedRuntime.label,
          variant: selectedRuntime.variant,
          accelerator: selectedRuntime.accelerator,
          shape: selectedRuntime.shape,
        },
      ];
    });
  }, [selectedRuntime]);

  const handleNewTab = () => {
    if (!selectedRuntime) return;
    const num = Math.max(2, nextTabNumByRuntimeRef.current[selectedRuntime.id] ?? 2);
    nextTabNumByRuntimeRef.current[selectedRuntime.id] = num + 1;
    const id = `term-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
    const sessionId = `tab-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setTabs((prev) => [
      ...prev,
      {
        id,
        title: `${selectedRuntime.accelerator} #${num}`,
        sessionId,
        isPrimary: false,
        runtimeId: selectedRuntime.id,
        accountId: selectedRuntime.accountId,
        accountEmail: selectedRuntime.accountEmail,
        label: selectedRuntime.label,
        variant: selectedRuntime.variant,
        accelerator: selectedRuntime.accelerator,
        shape: selectedRuntime.shape,
      },
    ]);
    setActiveTabId(id);
  };

  const handleOpenPrimaryTab = () => {
    if (!selectedRuntime) return;
    const hasPrimary = tabs.some((t) => t.runtimeId === selectedRuntime.id && t.isPrimary);
    if (hasPrimary) {
      handleNewTab();
      return;
    }
    nextTabNumByRuntimeRef.current[selectedRuntime.id] = Math.max(
      nextTabNumByRuntimeRef.current[selectedRuntime.id] ?? 2,
      2,
    );
    const id = `term-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
    setTabs((prev) => [
      ...prev,
      {
        id,
        title: `${selectedRuntime.accelerator} #1`,
        sessionId: 'main',
        isPrimary: true,
        runtimeId: selectedRuntime.id,
        accountId: selectedRuntime.accountId,
        accountEmail: selectedRuntime.accountEmail,
        label: selectedRuntime.label,
        variant: selectedRuntime.variant,
        accelerator: selectedRuntime.accelerator,
        shape: selectedRuntime.shape,
      },
    ]);
    setActiveTabId(id);
  };

  const handleCloseTab = (id: string) => {
    const target = tabs.find((t) => t.id === id);
    if (target && !target.isPrimary) {
      closingTabIdsRef.current.add(id);
    }
    setTabs((prev) => {
      const next = prev.filter((t) => t.id !== id);
      if (activeTabId === id) {
        setActiveTabId(next[next.length - 1]?.id ?? null);
      }
      return next;
    });
  };

  const sendQuickCommand = (cmd: string) => {
    if (!activeTabId) return;
    setQuickSignal((prev) => ({ tabId: activeTabId, cmd, seq: (prev?.seq ?? 0) + 1 }));
  };

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null;
  const activeTabIsLive = Boolean(activeTab && liveIds.has(activeTab.runtimeId));

  const handleRelaunchFromTab = async (tab: TermTab) => {
    const notice: PreemptedRuntimeNotice =
      preemptedNotice && preemptedNotice.runtimeId === tab.runtimeId
        ? preemptedNotice
        : {
            runtimeId: tab.runtimeId,
            accountId: tab.accountId,
            accountEmail: tab.accountEmail,
            label: tab.label,
            variant: tab.variant,
            accelerator: tab.accelerator,
            shape: tab.shape,
            preemptedAt: new Date().toISOString(),
            reason: '实例已断开',
          };
    await relaunchPreemptedRuntime(notice);
  };

  return (
    <section className="fs-panel flex h-full w-full flex-col overflow-hidden">
      {/* Terminal Tab Strip */}
      <div className="fs-header flex h-10 shrink-0 items-center justify-between gap-2 px-2.5">
        <div className="flex min-w-0 items-center gap-1.5 overflow-x-auto">
          <TerminalIcon className="mx-1 h-4 w-4 shrink-0 text-blue-600" />
          {tabs.map((tab) => {
            const isLive = liveIds.has(tab.runtimeId);
            return (
              <div
                key={tab.id}
                onClick={() => setActiveTabId(tab.id)}
                className={`flex shrink-0 cursor-pointer items-center gap-1.5 rounded px-2.5 py-1 text-[13px] ${
                  activeTabId === tab.id
                    ? 'border border-slate-300 border-t-2 border-t-blue-600 bg-white font-semibold text-slate-900 shadow-2xs'
                    : 'text-slate-600 hover:bg-slate-200/70 hover:text-slate-900'
                }`}
              >
                <span>{tab.title}</span>
                {!isLive && (
                  <span className="rounded bg-amber-100 px-1.5 py-0.2 text-[11px] font-medium text-amber-800">
                    已断开
                  </span>
                )}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleCloseTab(tab.id);
                  }}
                  className="text-slate-400 hover:text-slate-800"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })}
          <button
            type="button"
            disabled={!selectedRuntime}
            onClick={handleNewTab}
            title="新建终端标签"
            className="rounded p-1.5 text-slate-600 hover:bg-slate-200 hover:text-slate-900 disabled:opacity-40"
          >
            <Plus className="h-4 w-4" />
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {['nvidia-smi', 'df -h', 'ps aux', 'ls -la', 'free -h', 'clear'].map((cmd) => (
            <button
              key={cmd}
              type="button"
              disabled={!activeTabIsLive}
              onClick={() => sendQuickCommand(cmd)}
              className="hidden rounded border border-slate-300 bg-white px-2 py-0.5 font-mono text-xs font-medium text-slate-700 hover:border-blue-500 hover:bg-blue-50 hover:text-blue-700 disabled:opacity-40 sm:inline-block"
            >
              {cmd}
            </button>
          ))}
        </div>
      </div>

      {/* Disconnected Tab Recovery Notice */}
      {activeTab && !activeTabIsLive && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-[13px] text-amber-900">
          <span>
            该实例已断开，下方保留了断线前的完整训练日志；重开后将自动挂载 /content/workspace 持久工作区。
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              disabled={relaunchingPreempted}
              onClick={() => void handleRelaunchFromTab(activeTab)}
              className="inline-flex items-center gap-1 rounded bg-amber-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-60"
            >
              {relaunchingPreempted ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RotateCcw className="h-3.5 w-3.5" />
              )}
              一键重开并恢复工作区
            </button>
            <button
              type="button"
              onClick={() => handleCloseTab(activeTab.id)}
              className="rounded border border-amber-300 bg-white px-2.5 py-1 text-xs font-medium text-amber-900 hover:bg-amber-100"
            >
              关闭此历史标签
            </button>
          </div>
        </div>
      )}

      {/* Terminal Body */}
      <div className="relative min-h-0 flex-1 bg-[#0f192a]">
        {tabs.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center p-6 text-center text-sm text-slate-200">
            {accounts.length === 0 ? (
              <p>请先点击左上角“登录 Google 账号”，授权后即可一键开卡并连接终端。</p>
            ) : !selectedRuntime ? (
              <p>当前未连接 GPU/CPU 实例，点击顶部工具栏「+ A100 / + L4 / + T4 / + CPU」立即连接。</p>
            ) : (
              <button
                type="button"
                onClick={handleOpenPrimaryTab}
                className="rounded bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500"
              >
                打开终端
              </button>
            )}
          </div>
        ) : (
          tabs.map((tab) => (
            <TerminalPane
              key={tab.id}
              tab={tab}
              active={tab.id === activeTabId}
              runtimeLive={liveIds.has(tab.runtimeId)}
              quickCommandSignal={quickSignal}
              closingTabIdsRef={closingTabIdsRef}
            />
          ))
        )}
      </div>
    </section>
  );
};
