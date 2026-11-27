import WebSocket from 'ws';
import { cleanTerminalOutput } from '../utils/terminal-cleaner.js';
import { safeCloseWebSocket } from './ws-utils.js';

export const DEFAULT_TERMINAL_SESSION_ID = 'main';

const DA1_QUERY_RE = /\x1b\[0?c/g;
const DA2_QUERY_RE = /\x1b\[>0?c/g;
const DA3_QUERY_RE = /\x1b\[=0?c/g;
const XTVERSION_QUERY_RE = /\x1b\[>0?q/g;
const DECRQM_QUERY_RE = /\x1b\[\??\d+\$p/g;
const OSC_COLOR_QUERY_RE = /\x1b\](?:4;\d+|1[012]);\?(?:\x07|\x1b\\)/g;
const DSR_CPR_QUERY_RE = /\x1b\[\??[56]n/g;

const DA1_RESPONSE_RE = /\x1b\[\?[\d;]*c/g;
const DA2_RESPONSE_RE = /\x1b\[>[\d;]*c/g;
const DA3_RESPONSE_RE = /\x1bP!\|[0-9a-fA-F]*\x1b\\/g;
const XTVERSION_RESPONSE_RE = /\x1bP>\|[^\x1b]*\x1b\\/g;
const DECRPM_RESPONSE_RE = /\x1b\[\??\d+;\d+\$y/g;
const OSC_COLOR_RESPONSE_RE = /\x1b\](?:4;\d+|1[012]);rgb:[^\x07\x1b]*(?:\x07|\x1b\\)/g;
const DSR_CPR_RESPONSE_RE = /\x1b\[(?:0n|\d+;\d+R)/g;

/**
 * Strip terminal capability query escape sequences (DA1/DA2/DA3, XTVERSION,
 * DECRQM, OSC color queries, and optionally DSR/CPR cursor queries) that would
 * cause xterm.js to auto-emit replies into the shell input stream.
 */
export function stripTerminalQuerySequences(
  raw: string,
  opts?: { includeCursorQueries?: boolean },
): string {
  if (!raw) return raw;
  let out = raw
    .replace(DA1_QUERY_RE, '')
    .replace(DA2_QUERY_RE, '')
    .replace(DA3_QUERY_RE, '')
    .replace(XTVERSION_QUERY_RE, '')
    .replace(DECRQM_QUERY_RE, '')
    .replace(OSC_COLOR_QUERY_RE, '');
  if (opts?.includeCursorQueries) {
    out = out.replace(DSR_CPR_QUERY_RE, '');
  }
  return out;
}

/**
 * Strip unsolicited terminal-emulator capability responses (e.g. xterm.js DA1
 * `^[[?1;2c` / DA2 `^[[>0;276;0c`) so they never reach the remote shell.
 */
export function stripTerminalAutoResponses(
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

export interface OpenTerminalUpstreamOptions {
  sessionId?: string;
  ephemeral?: boolean;
  initialCwd?: string;
}

export interface TerminalUpstreamHandle {
  write: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  close: () => void;
}

export interface TerminalUpstreamProvider {
  openTerminalUpstream(
    runtimeId: string,
    handlers: {
      onOutput: (data: string) => void;
      onClose: () => void;
    },
    options?: OpenTerminalUpstreamOptions,
  ): Promise<TerminalUpstreamHandle>;
  isRuntimeActive?: (runtimeId: string) => boolean;
  isWorkspaceReady?: (runtimeId: string) => boolean;
  refreshRuntimeAuth?: (runtimeId: string) => Promise<void>;
}

export interface TerminalOutputChunk {
  seq: number;
  data: string;
  bytes: number;
  ts: number;
}

export interface ReadTerminalOutputOptions {
  sinceSeq?: number;
  tailLines?: number;
  stripAnsi?: boolean;
  collapseProgressBars?: boolean;
}

export interface ReadTerminalOutputResult {
  output: string;
  nextSeq: number;
  lastActivityAt: number | null;
  activeClients: number;
}

interface RuntimeTerminalSession {
  key: string;
  runtimeId: string;
  sessionId: string;
  ephemeral: boolean;
  upstream: TerminalUpstreamHandle | null;
  connectPromise: Promise<void> | null;
  clients: Set<WebSocket>;
  closing: boolean;
  hasUserInput: boolean;
  workspaceEntered: boolean;
  cols: number;
  rows: number;
  reconnecting: boolean;
  reconnectTimer: NodeJS.Timeout | null;
  ephemeralCleanupTimer: NodeJS.Timeout | null;
  chunks: TerminalOutputChunk[];
  totalBufferedBytes: number;
  nextSeq: number;
  listeners: Set<(chunk: { seq: number; data: string }) => void>;
}

const RECONNECT_DELAYS_MS = [600, 1500, 3000, 5000, 8000];
const MAX_BUFFER_BYTES = 256 * 1024;
const EPHEMERAL_IDLE_GRACE_MS = 1500;

function normalizeSessionId(sessionId?: string): string {
  const trimmed = sessionId?.trim();
  return trimmed ? trimmed : DEFAULT_TERMINAL_SESSION_ID;
}

function makeSessionKey(runtimeId: string, sessionId: string): string {
  return `${runtimeId}::${sessionId}`;
}

export class TerminalBridge {
  private readonly provider: TerminalUpstreamProvider;
  private readonly sessions = new Map<string, RuntimeTerminalSession>();
  private readonly lastActivityByRuntime = new Map<string, number>();

  constructor(provider: TerminalUpstreamProvider) {
    this.provider = provider;
  }

  getLastActivityAt(runtimeId: string): number | null {
    return this.lastActivityByRuntime.get(runtimeId) ?? null;
  }

  recordActivity(runtimeId: string): void {
    this.lastActivityByRuntime.set(runtimeId, Date.now());
  }

  getActiveClientCount(runtimeId: string, sessionId = DEFAULT_TERMINAL_SESSION_ID): number {
    const session = this.sessions.get(makeSessionKey(runtimeId, normalizeSessionId(sessionId)));
    if (!session) return 0;
    let count = 0;
    for (const ws of session.clients) {
      if (ws.readyState === WebSocket.OPEN) {
        count += 1;
      }
    }
    return count;
  }

  getNextSeq(runtimeId: string, sessionId = DEFAULT_TERMINAL_SESSION_ID): number {
    return (
      this.sessions.get(makeSessionKey(runtimeId, normalizeSessionId(sessionId)))?.nextSeq ?? 1
    );
  }

  private getSessionsForRuntime(runtimeId: string): RuntimeTerminalSession[] {
    const result: RuntimeTerminalSession[] = [];
    for (const session of this.sessions.values()) {
      if (session.runtimeId === runtimeId) {
        result.push(session);
      }
    }
    return result;
  }

  private getOrCreateSession(
    runtimeId: string,
    sessionId = DEFAULT_TERMINAL_SESSION_ID,
  ): RuntimeTerminalSession {
    const normalizedId = normalizeSessionId(sessionId);
    const key = makeSessionKey(runtimeId, normalizedId);
    let session = this.sessions.get(key);
    if (session) return session;
    session = {
      key,
      runtimeId,
      sessionId: normalizedId,
      ephemeral: normalizedId !== DEFAULT_TERMINAL_SESSION_ID,
      upstream: null,
      connectPromise: null,
      clients: new Set(),
      closing: false,
      hasUserInput: false,
      workspaceEntered: false,
      cols: 120,
      rows: 32,
      reconnecting: false,
      reconnectTimer: null,
      ephemeralCleanupTimer: null,
      chunks: [],
      totalBufferedBytes: 0,
      nextSeq: 1,
      listeners: new Set(),
    };
    this.sessions.set(key, session);
    return session;
  }

  private sendToSocket(ws: WebSocket, data: string, replay = false): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(replay ? { data, replay: true } : { data }));
    }
  }

  private broadcastOutput(session: RuntimeTerminalSession, data: string): void {
    const sanitized = stripTerminalQuerySequences(data, { includeCursorQueries: false });
    if (!sanitized) return;
    this.recordActivity(session.runtimeId);

    const bytes = Buffer.byteLength(sanitized, 'utf8');
    const chunk: TerminalOutputChunk = {
      seq: session.nextSeq++,
      data: sanitized,
      bytes,
      ts: Date.now(),
    };

    session.chunks.push(chunk);
    session.totalBufferedBytes += bytes;
    while (session.totalBufferedBytes > MAX_BUFFER_BYTES && session.chunks.length > 1) {
      const removed = session.chunks.shift();
      if (removed) {
        session.totalBufferedBytes -= removed.bytes;
      }
    }

    for (const ws of session.clients) {
      this.sendToSocket(ws, sanitized);
    }

    for (const listener of session.listeners) {
      try {
        listener({ seq: chunk.seq, data: chunk.data });
      } catch {
        // Ignore listener errors
      }
    }
  }

  private openUpstreamForSession(session: RuntimeTerminalSession): Promise<TerminalUpstreamHandle> {
    const initialCwd = this.provider.isWorkspaceReady?.(session.runtimeId)
      ? '/content/workspace'
      : undefined;
    return this.provider.openTerminalUpstream(
      session.runtimeId,
      {
        onOutput: (data) => this.broadcastOutput(session, data),
        onClose: () => {
          if (session.closing) {
            return;
          }
          session.upstream = null;
          if (this.provider.isRuntimeActive && !this.provider.isRuntimeActive(session.runtimeId)) {
            this.broadcastOutput(
              session,
              '\r\n\x1b[33m[ColabDeck] 实例已断开或被释放，终端历史输出已保留。\x1b[0m\r\n',
            );
            for (const ws of session.clients) {
              if (ws.readyState === WebSocket.OPEN) {
                ws.close();
              }
            }
            return;
          }
          void this.attemptUpstreamReconnect(session);
        },
      },
      {
        sessionId: session.sessionId,
        ephemeral: session.ephemeral,
        initialCwd,
      },
    );
  }

  private waitReconnectDelay(session: RuntimeTerminalSession, delayMs: number): Promise<boolean> {
    if (session.closing) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (session.reconnectTimer === timer) {
          session.reconnectTimer = null;
        }
        resolve(!session.closing);
      }, delayMs);
      timer.unref?.();
      session.reconnectTimer = timer;
    });
  }

  private async attemptUpstreamReconnect(session: RuntimeTerminalSession): Promise<void> {
    if (session.reconnecting || session.closing) {
      return;
    }
    session.reconnecting = true;

    try {
      for (let idx = 0; idx < RECONNECT_DELAYS_MS.length; idx++) {
        if (idx === 0) {
          this.broadcastOutput(
            session,
            '\r\n\x1b[33m[ColabDeck] 终端连接波动，正在自动重连回 tmux 会话...\x1b[0m\r\n',
          );
        }

        const stillActive = await this.waitReconnectDelay(session, RECONNECT_DELAYS_MS[idx]);
        if (!stillActive) {
          return;
        }

        if (this.provider.isRuntimeActive && !this.provider.isRuntimeActive(session.runtimeId)) {
          this.broadcastOutput(
            session,
            '\r\n\x1b[33m[ColabDeck] 实例已断开或被释放，终端历史输出已保留。\x1b[0m\r\n',
          );
          for (const ws of session.clients) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.close();
            }
          }
          return;
        }

        if (idx >= 1) {
          await this.provider.refreshRuntimeAuth?.(session.runtimeId).catch(() => undefined);
        }

        try {
          const next = await this.openUpstreamForSession(session);
          if (session.closing) {
            next.close();
            return;
          }
          session.upstream = next;
          next.resize(session.cols, session.rows);
          this.broadcastOutput(session, '\r\n\x1b[32m[ColabDeck] 终端已自动恢复连接。\x1b[0m\r\n');
          return;
        } catch {
          // Retry on next backoff step
        }
      }

      if (!session.closing) {
        this.broadcastOutput(session, '\r\n\x1b[31m[ColabDeck] 终端自动重连失败。\x1b[0m\r\n');
        for (const ws of session.clients) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.close();
          }
        }
      }
    } finally {
      if (session.reconnectTimer) {
        clearTimeout(session.reconnectTimer);
        session.reconnectTimer = null;
      }
      session.reconnecting = false;
    }
  }

  async ensureSession(
    runtimeId: string,
    sessionId = DEFAULT_TERMINAL_SESSION_ID,
  ): Promise<void> {
    const session = this.getOrCreateSession(runtimeId, sessionId);
    if (session.closing) {
      session.closing = false;
    }
    if (session.upstream) {
      return;
    }
    if (session.connectPromise) {
      return session.connectPromise;
    }

    session.connectPromise = (async () => {
      try {
        const upstream = await this.openUpstreamForSession(session);
        if (session.closing) {
          upstream.close();
          return;
        }
        session.upstream = upstream;
        upstream.resize(session.cols, session.rows);
      } finally {
        session.connectPromise = null;
      }
    })();

    return session.connectPromise;
  }

  async attachClient(
    runtimeId: string,
    ws: WebSocket,
    options?: { sessionId?: string },
  ): Promise<void> {
    this.recordActivity(runtimeId);
    const sessionId = normalizeSessionId(options?.sessionId);
    const session = this.getOrCreateSession(runtimeId, sessionId);
    if (session.closing) {
      session.closing = false;
    }
    if (session.ephemeralCleanupTimer) {
      clearTimeout(session.ephemeralCleanupTimer);
      session.ephemeralCleanupTimer = null;
    }

    // Replay existing buffered scrollback to late-joining UI windows (with DSR/CPR queries stripped)
    if (session.chunks.length > 0) {
      const replay = stripTerminalQuerySequences(
        session.chunks.map((c) => c.data).join(''),
        { includeCursorQueries: true },
      );
      if (replay) {
        this.sendToSocket(ws, replay, true);
      }
    }

    session.clients.add(ws);
    ws.on('error', () => {
      // Handled via close cleanup
    });

    const forwardInput = (rawData: string) => {
      const cleaned = stripTerminalAutoResponses(rawData, { includeCursorReports: false });
      if (!cleaned) {
        return;
      }
      if (stripTerminalAutoResponses(cleaned, { includeCursorReports: true }).length > 0) {
        session.hasUserInput = true;
      }
      session.upstream?.write(cleaned);
    };

    ws.on('message', (raw) => {
      this.recordActivity(runtimeId);
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');

      try {
        const parsed = JSON.parse(text) as {
          data?: unknown;
          cols?: unknown;
          rows?: unknown;
        };
        if (typeof parsed.cols === 'number' && typeof parsed.rows === 'number') {
          session.cols = parsed.cols;
          session.rows = parsed.rows;
          session.upstream?.resize(parsed.cols, parsed.rows);
          return;
        }
        if (typeof parsed.data === 'string') {
          forwardInput(parsed.data);
          return;
        }
      } catch {
        // Not JSON; treat as raw terminal input
      }

      forwardInput(text);
    });

    ws.on('close', (code) => {
      session.clients.delete(ws);
      if (session.ephemeral) {
        if (session.clients.size === 0) {
          if (code === 4000) {
            this.closeSession(runtimeId, sessionId, { notifyClients: false });
          } else {
            if (session.ephemeralCleanupTimer) {
              clearTimeout(session.ephemeralCleanupTimer);
            }
            session.ephemeralCleanupTimer = setTimeout(() => {
              session.ephemeralCleanupTimer = null;
              if (session.clients.size === 0) {
                this.closeSession(runtimeId, sessionId, { notifyClients: false });
              }
            }, EPHEMERAL_IDLE_GRACE_MS);
            session.ephemeralCleanupTimer.unref?.();
          }
        }
        return;
      }

      // Keep primary upstream alive while runtime is active so closing UI to tray never kills training
      if (
        session.clients.size === 0 &&
        this.provider.isRuntimeActive &&
        !this.provider.isRuntimeActive(runtimeId)
      ) {
        this.closeRuntimeTerminals(runtimeId);
      }
    });

    try {
      await this.ensureSession(runtimeId, sessionId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.sendToSocket(ws, `\r\n\x1b[31m[ColabDeck] Failed to connect terminal: ${msg}\x1b[0m\r\n`);
      session.clients.delete(ws);
      if (ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
      if (session.ephemeral && session.clients.size === 0) {
        this.closeSession(runtimeId, sessionId, { notifyClients: false });
      }
    }
  }

  async sendInput(
    runtimeId: string,
    data: string,
    sessionId = DEFAULT_TERMINAL_SESSION_ID,
  ): Promise<{ seq: number }> {
    const normalizedId = normalizeSessionId(sessionId);
    await this.ensureSession(runtimeId, normalizedId);
    const session = this.getOrCreateSession(runtimeId, normalizedId);
    if (!session.upstream) {
      throw new Error(`Terminal upstream for runtime ${runtimeId} is not connected`);
    }
    this.recordActivity(runtimeId);
    if (data.length > 0) {
      session.hasUserInput = true;
    }
    const seq = session.nextSeq;
    session.upstream.write(data);
    return { seq };
  }

  readOutput(runtimeId: string, opts: ReadTerminalOutputOptions = {}): ReadTerminalOutputResult {
    const session = this.sessions.get(makeSessionKey(runtimeId, DEFAULT_TERMINAL_SESSION_ID));
    if (!session) {
      return {
        output: '',
        nextSeq: 1,
        lastActivityAt: this.getLastActivityAt(runtimeId),
        activeClients: 0,
      };
    }

    const sinceSeq = opts.sinceSeq ?? 0;
    const raw = session.chunks
      .filter((c) => c.seq >= sinceSeq)
      .map((c) => c.data)
      .join('');

    const output = cleanTerminalOutput(raw, {
      stripAnsi: opts.stripAnsi ?? true,
      collapseCarriageReturns: opts.collapseProgressBars ?? true,
      tailLines: opts.tailLines,
    });

    return {
      output,
      nextSeq: session.nextSeq,
      lastActivityAt: this.getLastActivityAt(runtimeId),
      activeClients: this.getActiveClientCount(runtimeId),
    };
  }

  subscribeOutput(
    runtimeId: string,
    listener: (chunk: { seq: number; data: string }) => void,
  ): () => void {
    const session = this.getOrCreateSession(runtimeId, DEFAULT_TERMINAL_SESSION_ID);
    session.listeners.add(listener);
    return () => {
      session.listeners.delete(listener);
    };
  }

  notifyWorkspaceReady(runtimeId: string): void {
    for (const session of this.getSessionsForRuntime(runtimeId)) {
      if (!session.closing && !session.workspaceEntered && !session.hasUserInput && session.upstream) {
        session.workspaceEntered = true;
        session.upstream.write('cd /content/workspace\r');
      }
    }
  }

  async reconnectRuntime(runtimeId: string): Promise<void> {
    const sessions = this.getSessionsForRuntime(runtimeId);
    await Promise.all(
      sessions.map(async (session) => {
        if (session.closing || !session.upstream) return;

        const prev = session.upstream;
        session.upstream = null;
        try {
          const next = await this.openUpstreamForSession(session);
          if (session.closing) {
            next.close();
            return;
          }
          session.upstream = next;
          next.resize(session.cols, session.rows);
          this.broadcastOutput(
            session,
            '\r\n\x1b[36m[ColabDeck] Runtime proxy token refreshed; terminal session active.\x1b[0m\r\n',
          );
        } catch {
          void this.attemptUpstreamReconnect(session);
        } finally {
          prev.close();
        }
      }),
    );
  }

  closeSession(
    runtimeId: string,
    sessionId = DEFAULT_TERMINAL_SESSION_ID,
    opts?: { notifyClients?: boolean },
  ): void {
    const key = makeSessionKey(runtimeId, normalizeSessionId(sessionId));
    const session = this.sessions.get(key);
    if (!session) return;
    session.closing = true;
    if (session.reconnectTimer) {
      clearTimeout(session.reconnectTimer);
      session.reconnectTimer = null;
    }
    if (session.ephemeralCleanupTimer) {
      clearTimeout(session.ephemeralCleanupTimer);
      session.ephemeralCleanupTimer = null;
    }
    session.upstream?.close();
    session.upstream = null;

    for (const ws of Array.from(session.clients)) {
      if (ws.readyState === WebSocket.OPEN) {
        if (opts?.notifyClients !== false) {
          this.sendToSocket(
            ws,
            '\r\n\x1b[33m[ColabDeck] 实例已断开或被释放，终端历史输出已保留。\x1b[0m\r\n',
          );
        }
        ws.close();
      }
    }
    session.clients.clear();
    session.listeners.clear();
    session.chunks = [];
    session.totalBufferedBytes = 0;
    this.sessions.delete(key);
  }

  closeRuntimeTerminals(runtimeId: string): void {
    for (const session of this.getSessionsForRuntime(runtimeId)) {
      this.closeSession(runtimeId, session.sessionId, { notifyClients: true });
    }
  }

  closeAll(): void {
    for (const session of Array.from(this.sessions.values())) {
      this.closeSession(session.runtimeId, session.sessionId, { notifyClients: true });
    }
  }
}

export function createLiveColabTtyUpstream(params: {
  baseUrl: string;
  proxyToken: string;
  handshakeTimeoutMs?: number;
  handlers: { onOutput: (data: string) => void; onClose: () => void };
}): Promise<TerminalUpstreamHandle> {
  const url = new URL(params.baseUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const ttyUrl = `${url.toString().replace(/\/$/, '')}/colab/tty`;
  const handshakeTimeoutMs = params.handshakeTimeoutMs ?? 15_000;

  return new Promise((resolve, reject) => {
    const upstreamWs = new WebSocket(ttyUrl, {
      headers: {
        'X-Colab-Runtime-Proxy-Token': params.proxyToken,
        'X-Colab-Client-Agent': 'vscode',
      },
    });

    let settled = false;
    let awaitingPong = false;
    let pingTimer: NodeJS.Timeout | null = null;
    let handshakeTimer: NodeJS.Timeout | null = null;

    const clearPing = () => {
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
    };

    const clearHandshakeTimer = () => {
      if (handshakeTimer) {
        clearTimeout(handshakeTimer);
        handshakeTimer = null;
      }
    };

    handshakeTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      clearHandshakeTimer();
      clearPing();
      safeCloseWebSocket(upstreamWs, 'terminate');
      reject(new Error('Colab TTY WebSocket handshake timed out'));
    }, handshakeTimeoutMs);
    handshakeTimer.unref?.();

    upstreamWs.once('open', () => {
      if (settled) return;
      settled = true;
      clearHandshakeTimer();
      pingTimer = setInterval(() => {
        if (upstreamWs.readyState !== WebSocket.OPEN) return;
        if (awaitingPong) {
          try {
            upstreamWs.terminate();
          } catch {
            // Ignore terminate errors on closing socket
          }
          return;
        }
        awaitingPong = true;
        try {
          upstreamWs.ping();
        } catch {
          try {
            upstreamWs.terminate();
          } catch {
            // Ignore terminate errors on closing socket
          }
        }
      }, 20_000);
      pingTimer.unref?.();

      resolve({
        write: (data) => {
          if (upstreamWs.readyState === WebSocket.OPEN) {
            upstreamWs.send(JSON.stringify({ data }));
          }
        },
        resize: (cols, rows) => {
          if (upstreamWs.readyState === WebSocket.OPEN) {
            upstreamWs.send(JSON.stringify({ cols, rows }));
          }
        },
        close: () => {
          clearHandshakeTimer();
          clearPing();
          safeCloseWebSocket(upstreamWs, 'close');
        },
      });
    });

    upstreamWs.on('pong', () => {
      awaitingPong = false;
    });

    upstreamWs.on('error', (err) => {
      clearHandshakeTimer();
      clearPing();
      if (!settled) {
        settled = true;
        safeCloseWebSocket(upstreamWs, 'terminate');
        reject(err);
      }
    });

    upstreamWs.on('message', (raw) => {
      awaitingPong = false;
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      try {
        const parsed = JSON.parse(text) as { data?: string };
        if (typeof parsed.data === 'string') {
          params.handlers.onOutput(parsed.data);
          return;
        }
      } catch {
        // Plain text frame
      }
      params.handlers.onOutput(text);
    });

    upstreamWs.on('close', () => {
      clearHandshakeTimer();
      clearPing();
      params.handlers.onClose();
    });
  });
}

export async function createJupyterTerminalUpstream(params: {
  baseUrl: string;
  proxyToken: string;
  cwd?: string;
  handshakeTimeoutMs?: number;
  handlers: { onOutput: (data: string) => void; onClose: () => void };
}): Promise<TerminalUpstreamHandle> {
  const cleanBase = params.baseUrl.replace(/\/$/, '');
  const commonHeaders = {
    'X-Colab-Runtime-Proxy-Token': params.proxyToken,
    'X-Colab-Client-Agent': 'vscode',
  };
  const handshakeTimeoutMs = params.handshakeTimeoutMs ?? 15_000;

  const createRes = await fetch(`${cleanBase}/api/terminals`, {
    method: 'POST',
    headers: {
      ...commonHeaders,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(params.cwd ? { cwd: params.cwd } : {}),
  });
  if (!createRes.ok) {
    throw new Error(`Failed to create Jupyter terminal: HTTP ${createRes.status}`);
  }
  const created = (await createRes.json()) as { name?: string };
  if (!created.name) {
    throw new Error('Jupyter terminal response did not include a terminal name');
  }
  const termName = created.name;

  const wsUrlObj = new URL(cleanBase);
  wsUrlObj.protocol = wsUrlObj.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${wsUrlObj.toString().replace(/\/$/, '')}/terminals/websocket/${encodeURIComponent(termName)}`;

  const deleteRemoteTerminal = () => {
    void fetch(`${cleanBase}/api/terminals/${encodeURIComponent(termName)}`, {
      method: 'DELETE',
      headers: commonHeaders,
    }).catch(() => undefined);
  };

  return new Promise((resolve, reject) => {
    const upstreamWs = new WebSocket(wsUrl, {
      headers: commonHeaders,
    });

    let settled = false;
    let awaitingPong = false;
    let pingTimer: NodeJS.Timeout | null = null;
    let handshakeTimer: NodeJS.Timeout | null = null;
    let closedByUs = false;

    const clearPing = () => {
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
    };

    const clearHandshakeTimer = () => {
      if (handshakeTimer) {
        clearTimeout(handshakeTimer);
        handshakeTimer = null;
      }
    };

    handshakeTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      closedByUs = true;
      clearHandshakeTimer();
      clearPing();
      safeCloseWebSocket(upstreamWs, 'terminate');
      deleteRemoteTerminal();
      reject(new Error('Jupyter terminal WebSocket handshake timed out'));
    }, handshakeTimeoutMs);
    handshakeTimer.unref?.();

    upstreamWs.once('open', () => {
      if (settled) return;
      settled = true;
      clearHandshakeTimer();
      pingTimer = setInterval(() => {
        if (upstreamWs.readyState !== WebSocket.OPEN) return;
        if (awaitingPong) {
          try {
            upstreamWs.terminate();
          } catch {
            // Ignore terminate errors on closing socket
          }
          return;
        }
        awaitingPong = true;
        try {
          upstreamWs.ping();
        } catch {
          try {
            upstreamWs.terminate();
          } catch {
            // Ignore terminate errors on closing socket
          }
        }
      }, 20_000);
      pingTimer.unref?.();

      resolve({
        write: (data) => {
          if (upstreamWs.readyState === WebSocket.OPEN) {
            upstreamWs.send(JSON.stringify(['stdin', data]));
          }
        },
        resize: (cols, rows) => {
          if (upstreamWs.readyState === WebSocket.OPEN) {
            upstreamWs.send(JSON.stringify(['set_size', rows, cols]));
          }
        },
        close: () => {
          closedByUs = true;
          clearHandshakeTimer();
          clearPing();
          safeCloseWebSocket(upstreamWs, 'close');
          deleteRemoteTerminal();
        },
      });
    });

    upstreamWs.on('pong', () => {
      awaitingPong = false;
    });

    upstreamWs.on('error', (err) => {
      clearHandshakeTimer();
      clearPing();
      if (!settled) {
        settled = true;
        closedByUs = true;
        safeCloseWebSocket(upstreamWs, 'terminate');
        deleteRemoteTerminal();
        reject(err);
      }
    });

    upstreamWs.on('message', (raw) => {
      awaitingPong = false;
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      try {
        const parsed = JSON.parse(text) as unknown;
        if (Array.isArray(parsed)) {
          const [msgType, payload] = parsed;
          if (msgType === 'stdout' && typeof payload === 'string') {
            params.handlers.onOutput(payload);
            return;
          }
          if (msgType === 'disconnect') {
            upstreamWs.close();
            return;
          }
        }
      } catch {
        // Ignore malformed non-JSON frames
      }
    });

    upstreamWs.on('close', () => {
      clearHandshakeTimer();
      clearPing();
      if (!closedByUs) {
        params.handlers.onClose();
      }
    });
  });
}
