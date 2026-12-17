import { mountScript, type RcloneMountResult } from './rclone-mount.js';
import crypto from 'node:crypto';
import type { CudaProcessInfo, GpuDeviceMetrics } from '@colab-deck/shared';
import WebSocket from 'ws';
import { ColabApiError } from './errors.js';
import { safeCloseWebSocket } from './ws-utils.js';

export type EphemeralAuthType = 'dfs_ephemeral' | 'auth_user_ephemeral';

interface JupyterMessage {
  header: {
    msg_id: string;
    session: string;
    username: string;
    date: string;
    msg_type: string;
    version: string;
  };
  parent_header: Record<string, unknown>;
  metadata: Record<string, unknown>;
  content: Record<string, unknown>;
  buffers?: unknown[];
  channel?: string;
}

interface PendingExecution {
  resolve: (result: { stdout: string; stderr: string; error?: string }) => void;
  reject: (err: Error) => void;
  stdoutChunks: string[];
  stderrChunks: string[];
  hasActivity: boolean;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  onColabAuthRequest?: (colabMsgId: number, authType: EphemeralAuthType) => void;
  timer?: NodeJS.Timeout;
}

interface QueuedExecution {
  priority: 'high' | 'normal';
  run: () => Promise<{ stdout: string; stderr: string; error?: string }>;
  resolve: (result: { stdout: string; stderr: string; error?: string }) => void;
  reject: (err: Error) => void;
}

export interface DeepTelemetryResult {
  gpus: GpuDeviceMetrics[];
  processes: CudaProcessInfo[];
  helperPid: number;
  hasActiveWorkload: boolean;
}

export { WORKSPACE_PY as PERSISTENT_WORKSPACE_SETUP_PY } from './workspace-scripts.js';
import { WORKSPACE_PY as PERSISTENT_WORKSPACE_SETUP_PY } from './workspace-scripts.js';

function toWebSocketUrl(baseUrl: string, pathSuffix: string): string {
  const url = new URL(baseUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const cleanBase = url.toString().replace(/\/$/, '');
  return `${cleanBase}${pathSuffix}`;
}

export class HelperKernelSession {
  readonly runtimeId: string;
  private baseUrl: string;
  private proxyToken: string;
  private kernelId: string | null = null;
  private jupyterSessionId: string | null = null;
  private ws: WebSocket | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private sessionId = crypto.randomUUID();
  private helperPid: number | null = null;
  private connectPromise: Promise<void> | null = null;
  private pendingExecutions = new Map<string, PendingExecution>();
  // Jupyter kernels execute cells serially. Queue requests here so periodic
  // telemetry/keep-alive work cannot race a user background command. High
  // priority user operations jump ahead of queued background telemetry.
  private executionQueue: QueuedExecution[] = [];
  private executionActive = false;
  private priorityLocks = 0;

  acquirePriorityLock(): () => void {
    this.priorityLocks += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.priorityLocks = Math.max(0, this.priorityLocks - 1);
    };
  }

  isBusy(): boolean {
    return this.priorityLocks > 0 || this.executionActive || this.pendingExecutions.size > 0;
  }
  private readonly handshakeTimeoutMs: number;

  constructor(params: {
    runtimeId: string;
    baseUrl: string;
    proxyToken: string;
    handshakeTimeoutMs?: number;
  }) {
    this.runtimeId = params.runtimeId;
    this.baseUrl = params.baseUrl.replace(/\/$/, '');
    this.proxyToken = params.proxyToken;
    this.handshakeTimeoutMs = params.handshakeTimeoutMs ?? 15_000;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      'X-Colab-Runtime-Proxy-Token': this.proxyToken,
      'X-Colab-Client-Agent': 'vscode',
      ...extra,
    };
  }

  private clearPingTimer(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  syncAuth(baseUrl: string, proxyToken: string): boolean {
    const normalizedBase = baseUrl.replace(/\/$/, '');
    const changed = this.baseUrl !== normalizedBase || this.proxyToken !== proxyToken;
    this.baseUrl = normalizedBase;
    this.proxyToken = proxyToken;
    return changed;
  }

  isIdleOpen(): boolean {
    return Boolean(
      this.ws &&
        this.ws.readyState === WebSocket.OPEN &&
        this.pendingExecutions.size === 0,
    );
  }

  private async createKernel(): Promise<void> {
    try {
      const sessRes = await fetch(`${this.baseUrl}/api/sessions`, {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          path: '__colabdeck_helper__.ipynb',
          name: '__colabdeck_helper__.ipynb',
          type: 'notebook',
          kernel: { name: 'python3' },
        }),
      });
      if (sessRes.ok) {
        const created = (await sessRes.json()) as { id?: string; kernel?: { id?: string } };
        if (created.kernel?.id) {
          this.jupyterSessionId = created.id ?? null;
          this.kernelId = created.kernel.id;
          return;
        }
      }
    } catch {
      // Fall back to direct /api/kernels creation if /api/sessions is unavailable
    }

    let lastStatus = 500;
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(`${this.baseUrl}/api/kernels`, {
          method: 'POST',
          headers: this.headers({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ name: 'python3' }),
        });
        if (res.ok) {
          const created = (await res.json()) as { id: string };
          this.jupyterSessionId = null;
          this.kernelId = created.id;
          return;
        }
        lastStatus = res.status;
        if (res.status < 500 || attempt === 2) {
          throw new ColabApiError(
            res.status === 404 ? 'RUNTIME_NOT_FOUND' : 'INTERNAL_ERROR',
            `Failed to start helper kernel: HTTP ${res.status}`,
            res.status,
          );
        }
      } catch (err) {
        if (err instanceof ColabApiError) {
          throw err;
        }
        lastErr = err;
        if (attempt === 2) {
          throw err;
        }
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 500 * (attempt + 1));
        timer.unref?.();
      });
    }

    throw lastErr instanceof Error
      ? lastErr
      : new ColabApiError('INTERNAL_ERROR', `Failed to start helper kernel: HTTP ${lastStatus}`, lastStatus);
  }

  async ensureConnected(): Promise<void> {
    if (this.connectPromise) {
      return this.connectPromise;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.kernelId) {
      return;
    }

    this.connectPromise = (async () => {
      try {
        if (this.kernelId) {
          try {
            await this.openChannelSocket();
            return;
          } catch {
            // Stale kernelId or rejected WS upgrade: discard and allocate a fresh kernel
            this.kernelId = null;
            this.jupyterSessionId = null;
          }
        }

        await this.createKernel();
        await this.openChannelSocket();
      } finally {
        this.connectPromise = null;
      }
    })();

    return this.connectPromise;
  }

  private async openChannelSocket(): Promise<void> {
    if (!this.kernelId) {
      throw new Error('Missing kernelId');
    }
    this.clearPingTimer();
    if (this.ws) {
      safeCloseWebSocket(this.ws, 'close');
      this.ws = null;
    }

    const wsUrl = toWebSocketUrl(
      this.baseUrl,
      `/api/kernels/${encodeURIComponent(this.kernelId)}/channels?session_id=${encodeURIComponent(this.sessionId)}`,
    );

    const ws = new WebSocket(wsUrl, {
      headers: this.headers(),
    });

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const handshakeTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        safeCloseWebSocket(ws, 'terminate');
        reject(new Error('Helper kernel WebSocket handshake timed out'));
      }, this.handshakeTimeoutMs);
      handshakeTimer.unref?.();

      const onOpen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(handshakeTimer);
        resolve();
      };
      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(handshakeTimer);
        ws.removeListener('open', onOpen);
        safeCloseWebSocket(ws, 'terminate');
        reject(err);
      };
      ws.once('open', onOpen);
      ws.on('error', onError);
    });

    ws.on('message', (raw) => {
      try {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        const msg = JSON.parse(text) as JupyterMessage;
        this.handleIncomingMessage(msg);
      } catch {
        // Ignore malformed frame
      }
    });

    ws.on('close', (code, reasonBuf) => {
      if (this.ws === ws) {
        this.clearPingTimer();
        this.ws = null;
      }
      const reason = typeof reasonBuf === 'string' ? reasonBuf : reasonBuf?.toString('utf8') || '';
      const detail = reason ? `code=${code}, reason=${reason}` : `code=${code}`;
      for (const [, pending] of this.pendingExecutions) {
        if (pending.timer) clearTimeout(pending.timer);
        const err = new Error(`Helper kernel WebSocket closed (${detail})`) as Error & {
          wsClosedWithoutActivity?: boolean;
        };
        err.wsClosedWithoutActivity = !pending.hasActivity;
        pending.reject(err);
      }
      this.pendingExecutions.clear();
    });

    this.ws = ws;
    this.pingTimer = setInterval(() => {
      if (this.ws === ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.ping();
        } catch {
          // Ignore ping error on closing socket
        }
      }
    }, 25_000);
    this.pingTimer.unref?.();
  }

  async updateProxyToken(newToken: string, newBaseUrl?: string): Promise<void> {
    this.proxyToken = newToken;
    if (newBaseUrl) {
      this.baseUrl = newBaseUrl.replace(/\/$/, '');
    }
    if (this.pendingExecutions.size > 0) {
      return;
    }
    if (this.kernelId) {
      if (this.connectPromise) {
        await this.connectPromise.catch(() => undefined);
      }
      const p = (async () => {
        try {
          await this.openChannelSocket();
        } catch {
          this.kernelId = null;
          this.jupyterSessionId = null;
          await this.createKernel();
          await this.openChannelSocket();
        }
      })().finally(() => {
        if (this.connectPromise === p) {
          this.connectPromise = null;
        }
      });
      this.connectPromise = p;
      await p;
    }
  }

  private createHeader(msgType: string, version = '5.2'): JupyterMessage['header'] {
    return {
      msg_id: crypto.randomUUID(),
      session: this.sessionId,
      username: 'username',
      date: new Date().toISOString(),
      msg_type: msgType,
      version,
    };
  }

  private sendMessage(msg: JupyterMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Helper kernel WebSocket is not open');
    }
    this.ws.send(JSON.stringify({ buffers: [], ...msg }));
  }

  private handleIncomingMessage(msg: JupyterMessage): void {
    const msgType = msg.header?.msg_type;
    const parentId = String(msg.parent_header?.msg_id || '');

    if (msgType === 'colab_request') {
      const reqType = String(
        msg.metadata?.colab_request_type ?? msg.content?.colab_request_type ?? '',
      );
      const rawMsgId = msg.metadata?.colab_msg_id ?? msg.content?.colab_msg_id;
      const colabMsgId = typeof rawMsgId === 'number' ? rawMsgId : Number(rawMsgId);
      const req = (msg.content?.request ?? msg.content) as Record<string, unknown> | undefined;
      const rawAuthType = String(req?.authType ?? msg.content?.authType ?? '');

      let targetPending = parentId ? this.pendingExecutions.get(parentId) : undefined;
      if (!targetPending) {
        for (const candidate of this.pendingExecutions.values()) {
          if (candidate.onColabAuthRequest) {
            targetPending = candidate;
            break;
          }
        }
      }

      if (
        targetPending?.onColabAuthRequest &&
        Number.isFinite(colabMsgId) &&
        (reqType === 'request_auth' ||
          rawAuthType === 'dfs_ephemeral' ||
          rawAuthType === 'auth_user_ephemeral')
      ) {
        targetPending.hasActivity = true;
        const authType: EphemeralAuthType =
          rawAuthType === 'auth_user_ephemeral' ? 'auth_user_ephemeral' : 'dfs_ephemeral';
        targetPending.onColabAuthRequest(colabMsgId, authType);
      }
      return;
    }

    const pendingKey = parentId;
    const pending = this.pendingExecutions.get(parentId);
    if (!pending) return;

    if (msgType === 'status') {
      if (msg.content?.execution_state === 'busy') {
        pending.hasActivity = true;
      }
      return;
    }

    if (msgType === 'stream') {
      pending.hasActivity = true;
      const name = String(msg.content?.name || 'stdout');
      const text = String(msg.content?.text || '');
      if (name === 'stderr') {
        pending.stderrChunks.push(text);
        pending.onStderr?.(text);
      } else {
        pending.stdoutChunks.push(text);
        pending.onStdout?.(text);
      }
      return;
    }

    if (msgType === 'execute_result' || msgType === 'display_data') {
      pending.hasActivity = true;
      const data = msg.content?.data as Record<string, unknown> | undefined;
      const text = data?.['text/plain'];
      if (typeof text === 'string' && text.length > 0) {
        pending.stdoutChunks.push(`${text}\n`);
        pending.onStdout?.(`${text}\n`);
      }
      return;
    }

    if (msgType === 'error') {
      pending.hasActivity = true;
      const ename = String(msg.content?.ename || 'Error');
      const evalue = String(msg.content?.evalue || '');
      const errLine = `${ename}: ${evalue}`;
      pending.stderrChunks.push(`${errLine}\n`);
      pending.onStderr?.(`${errLine}\n`);
      return;
    }

    if (msgType === 'execute_reply') {
      pending.hasActivity = true;
      this.pendingExecutions.delete(pendingKey);
      if (pending.timer) clearTimeout(pending.timer);
      const status = String(msg.content?.status || 'ok');
      pending.resolve({
        stdout: pending.stdoutChunks.join(''),
        stderr: pending.stderrChunks.join(''),
        error: status === 'error' ? String(msg.content?.evalue || 'Execution error') : undefined,
      });
    }
  }

  sendColabInputReply(colabMsgId: number, payload?: { error?: string }): void {
    const value: { type: 'colab_reply'; colab_msg_id: number; error?: string } = {
      type: 'colab_reply',
      colab_msg_id: colabMsgId,
      ...(payload?.error ? { error: payload.error } : {}),
    };
    this.sendMessage({
      header: this.createHeader('input_reply', '5.0'),
      parent_header: {},
      metadata: {},
      channel: 'stdin',
      buffers: [],
      content: { value },
    });
  }

  private async runExecuteOnce(
    code: string,
    options: {
      onStdout?: (chunk: string) => void;
      onStderr?: (chunk: string) => void;
      onColabAuthRequest?: (colabMsgId: number, authType: EphemeralAuthType) => void;
      timeoutMs?: number;
    },
  ): Promise<{ stdout: string; stderr: string; error?: string }> {
    await this.ensureConnected();
    const header = this.createHeader('execute_request', '5.2');
    const timeoutMs = options.timeoutMs ?? 60_000;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingExecutions.delete(header.msg_id);
        reject(new Error(`Helper kernel execution timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      this.pendingExecutions.set(header.msg_id, {
        resolve,
        reject,
        stdoutChunks: [],
        stderrChunks: [],
        hasActivity: false,
        onStdout: options.onStdout,
        onStderr: options.onStderr,
        onColabAuthRequest: options.onColabAuthRequest,
        timer,
      });

      try {
        this.sendMessage({
          header,
          parent_header: {},
          metadata: {},
          channel: 'shell',
          buffers: [],
          content: {
            code,
            silent: false,
            store_history: false,
            user_expressions: {},
            allow_stdin: true,
            stop_on_error: false,
          },
        });
      } catch (err) {
        this.pendingExecutions.delete(header.msg_id);
        clearTimeout(timer);
        const sendErr = err instanceof Error ? err : new Error(String(err));
        (sendErr as Error & { wsClosedWithoutActivity?: boolean }).wsClosedWithoutActivity = true;
        reject(sendErr);
      }
    });
  }

  private async runExecuteWithRecovery(
    code: string,
    options: {
      onStdout?: (chunk: string) => void;
      onStderr?: (chunk: string) => void;
      onColabAuthRequest?: (colabMsgId: number, authType: EphemeralAuthType) => void;
      timeoutMs?: number;
    },
  ): Promise<{ stdout: string; stderr: string; error?: string }> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await this.runExecuteOnce(code, options);
      } catch (err) {
        const closedBeforeActivity = Boolean(
          err &&
            typeof err === 'object' &&
            (err as { wsClosedWithoutActivity?: boolean }).wsClosedWithoutActivity,
        );
        if (attempt === 0 && closedBeforeActivity) {
          this.clearPingTimer();
          if (this.ws) {
            safeCloseWebSocket(this.ws, 'close');
            this.ws = null;
          }
          this.kernelId = null;
          this.jupyterSessionId = null;
          this.sessionId = crypto.randomUUID();
          await this.ensureConnected();
          continue;
        }
        throw err;
      }
    }
    throw new Error('Helper kernel execution failed');
  }

  private drainExecutionQueue(): void {
    if (this.executionActive) return;
    const highIndex = this.executionQueue.findIndex((item) => item.priority === 'high');
    const index = highIndex >= 0 ? highIndex : 0;
    const task = this.executionQueue.splice(index, 1)[0];
    if (!task) return;
    this.executionActive = true;
    void task
      .run()
      .then(task.resolve, task.reject)
      .finally(() => {
        this.executionActive = false;
        this.drainExecutionQueue();
      });
  }

  async executePython(
    code: string,
    options: {
      onStdout?: (chunk: string) => void;
      onStderr?: (chunk: string) => void;
      onColabAuthRequest?: (colabMsgId: number, authType: EphemeralAuthType) => void;
      timeoutMs?: number;
      priority?: 'high' | 'normal';
    } = {},
  ): Promise<{ stdout: string; stderr: string; error?: string }> {
    const { priority = 'high', ...runOptions } = options;
    return new Promise((resolve, reject) => {
      this.executionQueue.push({
        priority,
        run: () => this.runExecuteWithRecovery(code, runOptions),
        resolve,
        reject,
      });
      this.drainExecutionQueue();
    });
  }

  async disableTmuxStatusBar(): Promise<void> {
    const script = `
import glob, os, subprocess

conf_path = os.path.expanduser("~/.tmux.conf")
try:
    existing = ""
    if os.path.isfile(conf_path):
        with open(conf_path, "r", encoding="utf-8", errors="ignore") as f:
            existing = f.read()
    desired_lines = [
        "set -g status off",
        "set -ga terminal-overrides ',xterm*:smcup@:rmcup@'",
        "set -g history-limit 10000",
    ]
    missing = [line for line in desired_lines if line not in existing]
    if missing:
        with open(conf_path, "a", encoding="utf-8") as f:
            if existing and not existing.endswith("\\n"):
                f.write("\\n")
            for line in missing:
                f.write(line + "\\n")
except Exception:
    pass

sockets = [None] + sorted(set(glob.glob("/tmp/tmux-*/*")))
for sock in sockets:
    base = ["tmux", "-S", sock] if sock else ["tmux"]
    try:
        changed = False
        subprocess.run(base + ["set-option", "-ga", "terminal-overrides", ",xterm*:smcup@:rmcup@"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
        subprocess.run(base + ["set-option", "-g", "history-limit", "10000"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
        cur_global = subprocess.run(base + ["show-options", "-g", "-v", "status"], capture_output=True, text=True, timeout=3)
        if cur_global.returncode != 0 or cur_global.stdout.strip() != "off":
            subprocess.run(base + ["set-option", "-g", "status", "off"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
            changed = True
        ls = subprocess.run(base + ["list-sessions", "-F", "#{session_name}"], capture_output=True, text=True, timeout=3)
        if ls.returncode == 0:
            for sess in ls.stdout.splitlines():
                sess = sess.strip()
                if not sess:
                    continue
                cur_sess = subprocess.run(base + ["show-options", "-t", sess, "-v", "status"], capture_output=True, text=True, timeout=3)
                if cur_sess.returncode != 0 or cur_sess.stdout.strip() != "off":
                    subprocess.run(base + ["set-option", "-t", sess, "status", "off"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
                    changed = True
        if changed:
            subprocess.run(base + ["refresh-client"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
    except Exception:
        pass
`;
    await this.executePython(script, { timeoutMs: 10_000 }).catch(() => undefined);
  }

  async listTmuxClients(): Promise<Array<{ tty: string; session: string }>> {
    const script = `
import glob, json, subprocess

clients = []
seen = set()
sockets = [None] + sorted(set(glob.glob("/tmp/tmux-*/*")))
for sock in sockets:
    base = ["tmux", "-S", sock] if sock else ["tmux"]
    try:
        pr = subprocess.run(base + ["list-clients", "-F", "#{client_tty}|#{session_name}"], capture_output=True, text=True, timeout=3)
        if pr.returncode != 0:
            continue
        for line in pr.stdout.splitlines():
            parts = line.strip().split("|", 1)
            if len(parts) == 2 and parts[0] and parts[0] not in seen:
                seen.add(parts[0])
                clients.append({"tty": parts[0], "session": parts[1]})
    except Exception:
        pass
print(json.dumps(clients))
`;
    try {
      const res = await this.executePython(script, { timeoutMs: 6_000 });
      const line = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
      if (!line) return [];
      const parsed = JSON.parse(line);
      return Array.isArray(parsed)
        ? parsed.filter(
            (item): item is { tty: string; session: string } =>
              Boolean(item) && typeof item.tty === 'string' && typeof item.session === 'string',
          )
        : [];
    } catch {
      return [];
    }
  }

  async isolateTmuxClient(params: {
    beforeTtys: string[];
    sessionName: string;
    cwd?: string;
  }): Promise<boolean> {
    const safeSession = params.sessionName.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'colabdeck_tab';
    const script = `
import glob, json, os, subprocess, time

before_ttys = set(${JSON.stringify(params.beforeTtys)})
target_session = ${JSON.stringify(safeSession)}
cwd = ${JSON.stringify(params.cwd ?? '')}

def find_clients():
    sockets = [None] + sorted(set(glob.glob("/tmp/tmux-*/*")))
    for sock in sockets:
        base = ["tmux", "-S", sock] if sock else ["tmux"]
        try:
            pr = subprocess.run(base + ["list-clients", "-F", "#{client_tty}|#{session_name}"], capture_output=True, text=True, timeout=3)
            if pr.returncode != 0:
                continue
            rows = []
            for line in pr.stdout.splitlines():
                parts = line.strip().split("|", 1)
                if len(parts) == 2 and parts[0]:
                    rows.append((parts[0], parts[1]))
            if rows:
                yield base, rows
        except Exception:
            pass

isolated = False
deadline = time.time() + 1.2
while time.time() < deadline:
    for base, rows in find_clients():
        new_clients = [(tty, sess) for tty, sess in rows if tty not in before_ttys]
        if not new_clients:
            continue
        new_tty, new_sess = new_clients[-1]
        old_sessions = {sess for tty, sess in rows if tty in before_ttys}
        if new_sess in old_sessions:
            cmd = base + ["new-session", "-d", "-s", target_session]
            if cwd and os.path.isdir(cwd):
                cmd += ["-c", cwd]
            subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
            subprocess.run(base + ["set-option", "-t", target_session, "status", "off"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
            sw = subprocess.run(base + ["switch-client", "-c", new_tty, "-t", target_session], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
            if sw.returncode == 0:
                isolated = True
                break
        else:
            # Already on a separate tmux session
            isolated = False
            break
    if isolated:
        break
    time.sleep(0.2)

print(json.dumps({"isolated": isolated}))
`;
    try {
      const res = await this.executePython(script, { timeoutMs: 8_000 });
      const line = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
      if (!line) return false;
      const parsed = JSON.parse(line) as { isolated?: boolean };
      return Boolean(parsed.isolated);
    } catch {
      return false;
    }
  }

  async killTmuxSession(sessionName: string): Promise<void> {
    const safeSession = sessionName.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
    if (!safeSession) return;
    const script = `
import glob, subprocess

target = ${JSON.stringify(safeSession)}
for sock in [None] + sorted(set(glob.glob("/tmp/tmux-*/*"))):
    base = ["tmux", "-S", sock] if sock else ["tmux"]
    try:
        subprocess.run(base + ["kill-session", "-t", target], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
    except Exception:
        pass
`;
    await this.executePython(script, { timeoutMs: 6_000 }).catch(() => undefined);
  }

  async ensurePersistentWorkspace(): Promise<boolean> {
    const script = `${PERSISTENT_WORKSPACE_SETUP_PY}
import json
print(json.dumps({"ok": bool(_colabdeck_setup_workspace())}))
`;
    const res = await this.executePython(script, { timeoutMs: 20_000 });
    const line = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    if (!line) return false;
    try {
      const parsed = JSON.parse(line) as { ok?: boolean };
      return Boolean(parsed.ok);
    } catch {
      return false;
    }
  }

  async mountDriveWithRclone(ini: string, binding: string): Promise<RcloneMountResult> {
    const marker = '__COLABDECK_RCLONE_MOUNT__:';
    const result = await this.executePython(mountScript(ini, binding), { timeoutMs: 120_000 });
    const line = result.stdout.split(/\r?\n/).reverse().find(item => item.startsWith(marker));
    if (result.error || !line) throw new Error('Cannot confirm rclone mount state');
    return JSON.parse(line.slice(marker.length)) as RcloneMountResult;
  }

  async touchKeepAlive(): Promise<void> {
    await this.ensureConnected();
    if (this.kernelId) {
      await fetch(`${this.baseUrl}/api/kernels/${encodeURIComponent(this.kernelId)}`, {
        headers: this.headers(),
      }).catch(() => undefined);
    }
    await fetch(`${this.baseUrl}/api/sessions`, {
      headers: this.headers(),
    }).catch(() => undefined);
    if (this.pendingExecutions.size === 0) {
      await this.executePython('pass', { timeoutMs: 10_000, priority: 'normal' }).catch(() => undefined);
    }
  }

  async collectDeepTelemetry(): Promise<DeepTelemetryResult> {
    const script = `
import json, os, subprocess

def _run(cmd):
    return subprocess.run(cmd, capture_output=True, text=True, timeout=8)

gpus = []
try:
    r = _run([
        "nvidia-smi",
        "--query-gpu=index,name,uuid,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit,clocks.sm",
        "--format=csv,noheader,nounits"
    ])
    if r.returncode == 0:
        for line in r.stdout.strip().splitlines():
            parts = [p.strip() for p in line.split(",")]
            if len(parts) >= 10:
                def f(x):
                    try:
                        return float(x)
                    except Exception:
                        return 0.0
                gpus.append({
                    "index": int(f(parts[0])),
                    "name": parts[1],
                    "uuid": parts[2],
                    "utilizationGpuPct": f(parts[3]),
                    "memoryUsedMb": f(parts[4]),
                    "memoryTotalMb": f(parts[5]),
                    "temperatureC": f(parts[6]),
                    "powerDrawW": f(parts[7]),
                    "powerLimitW": f(parts[8]),
                    "clockSmMhz": f(parts[9]),
                })
except Exception:
    pass

processes = []
try:
    r = _run([
        "nvidia-smi",
        "--query-compute-apps=pid,process_name,used_memory",
        "--format=csv,noheader,nounits"
    ])
    if r.returncode == 0:
        for line in r.stdout.strip().splitlines():
            if not line.strip():
                continue
            parts = [p.strip() for p in line.split(",")]
            if len(parts) >= 3:
                pid = int(float(parts[0]))
                cmd = parts[1]
                try:
                    ps = _run(["ps", "-p", str(pid), "-o", "args="])
                    if ps.returncode == 0 and ps.stdout.strip():
                        cmd = ps.stdout.strip()
                except Exception:
                    pass
                processes.append({
                    "pid": pid,
                    "processName": parts[1],
                    "command": cmd,
                    "usedMemoryMb": float(parts[2]) if parts[2] not in ("[N/A]", "") else 0.0,
                    "protected": pid <= 1 or pid == os.getpid(),
                })
except Exception:
    pass

has_active = any(not p["protected"] for p in processes)
if not has_active:
    try:
        pr = subprocess.run(["ps", "-eo", "pid,pcpu,comm,args"], capture_output=True, text=True, timeout=5)
        if pr.returncode == 0:
            active_comms = {
                "python", "python3", "torchrun", "accelerate", "deepspeed",
                "vllm", "llamafactory-cli", "pytest", "nvcc", "gcc", "g++",
                "make", "cmake", "cargo", "aria2c", "wget", "curl",
                "tar", "unzip", "rsync", "ffmpeg"
            }
            ignored_substrs = (
                "ipykernel", "jupyter", "dap_multiplexer", "colab-fileshim",
                "/datalab/", "/usr/colab/", "opt/google/drive/drive", "tmux", "/sbin/init"
            )
            for line in pr.stdout.splitlines()[1:]:
                parts = line.strip().split(None, 3)
                if len(parts) < 4:
                    continue
                try:
                    pid = int(parts[0])
                    pcpu = float(parts[1])
                except Exception:
                    continue
                if pid <= 1 or pid == os.getpid():
                    continue
                comm = parts[2]
                args_str = parts[3]
                if any(s in args_str for s in ignored_substrs):
                    continue
                if comm in ("ps", "nvidia-smi"):
                    continue
                tokens = args_str.split()
                if comm in ("bash", "sh", "zsh") and len(tokens) <= 2 and "-c" not in args_str and not any(tok.endswith(".sh") for tok in tokens):
                    continue
                if comm in active_comms or pcpu >= 15.0:
                    has_active = True
                    break
    except Exception:
        pass

print(json.dumps({"gpus": gpus, "processes": processes, "helperPid": os.getpid(), "hasActiveWorkload": bool(has_active)}))
`;
    const res = await this.executePython(script, { timeoutMs: 15_000, priority: 'normal' });
    const line = res.stdout
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .pop();
    if (!line) {
      return {
        gpus: [],
        processes: [],
        helperPid: this.helperPid ?? -1,
        hasActiveWorkload: false,
      };
    }
    const parsed = JSON.parse(line) as DeepTelemetryResult;
    this.helperPid = parsed.helperPid;
    return parsed;
  }

  async killProcess(pid: number, signal: 'SIGTERM' | 'SIGKILL'): Promise<void> {
    if (!Number.isInteger(pid) || pid <= 1 || (this.helperPid && pid === this.helperPid)) {
      throw new ColabApiError(
        'VALIDATION_ERROR',
        `Process PID ${pid} is protected and cannot be killed`,
        400,
      );
    }

    const sigName = signal === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM';
    const script = `
import json, os, signal
pid = ${pid}
if pid <= 1 or pid == os.getpid():
    print(json.dumps({"ok": False, "error": "Protected PID"}))
else:
    try:
        os.kill(pid, signal.${sigName})
        print(json.dumps({"ok": True}))
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
`;
    const res = await this.executePython(script, { timeoutMs: 10_000 });
    const line = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    if (line) {
      const parsed = JSON.parse(line) as { ok: boolean; error?: string };
      if (!parsed.ok) {
        throw new ColabApiError('VALIDATION_ERROR', parsed.error || `Failed to kill PID ${pid}`, 400);
      }
    }
  }

  async extractTarGzArchive(params: {
    archiveCandidates: string[];
    targetDir: string;
    timeoutMs?: number;
  }): Promise<{ extractedFiles: number }> {
    const script = `
import json, os, shutil, tarfile

candidates = ${JSON.stringify(params.archiveCandidates)}
target_dir = ${JSON.stringify(params.targetDir)}

archive_path = next((p for p in candidates if os.path.isfile(p)), None)
if not archive_path:
    print(json.dumps({"ok": False, "error": f"Archive not found in candidates: {candidates}"}))
else:
    os.makedirs(target_dir, exist_ok=True)
    real_target = os.path.realpath(target_dir)
    extracted = 0
    try:
        with tarfile.open(archive_path, "r:gz") as tf:
            for member in tf:
                if member.issym() or member.islnk() or member.ischr() or member.isblk() or member.isfifo() or member.isdev():
                    raise ValueError(f"Unsafe tar member type rejected: {member.name}")
                raw_name = member.name.replace("\\\\", "/")
                if raw_name.startswith("/") or os.path.isabs(member.name):
                    raise ValueError(f"Absolute path blocked in archive: {member.name}")
                rel = raw_name
                while rel.startswith("./"):
                    rel = rel[2:]
                if not rel or rel == ".":
                    continue
                if ".." in rel.split("/"):
                    raise ValueError(f"Path traversal blocked in archive: {member.name}")
                dest_path = os.path.realpath(os.path.join(real_target, rel))
                if dest_path != real_target and not dest_path.startswith(real_target + os.sep):
                    raise ValueError(f"Path escape blocked in archive: {member.name}")
                if member.isdir():
                    os.makedirs(dest_path, exist_ok=True)
                    continue
                if member.isfile():
                    parent = os.path.dirname(dest_path)
                    if parent:
                        os.makedirs(parent, exist_ok=True)
                    src = tf.extractfile(member)
                    if src is None:
                        continue
                    with src, open(dest_path, "wb") as dst:
                        shutil.copyfileobj(src, dst)
                    extracted += 1
        print(json.dumps({"ok": True, "extractedFiles": extracted}))
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
    finally:
        try:
            if os.path.exists(archive_path):
                os.remove(archive_path)
        except Exception:
            pass
`;
    const res = await this.executePython(script, { timeoutMs: params.timeoutMs ?? 300_000 });
    const line = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    if (!line) {
      throw new ColabApiError(
        'INTERNAL_ERROR',
        res.error || res.stderr || 'Remote archive extraction produced no output',
        500,
      );
    }
    const parsed = JSON.parse(line) as { ok: boolean; extractedFiles?: number; error?: string };
    if (!parsed.ok) {
      throw new ColabApiError(
        'INTERNAL_ERROR',
        parsed.error || res.error || 'Remote archive extraction failed',
        500,
      );
    }
    if (res.error) {
      throw new ColabApiError('INTERNAL_ERROR', res.error, 500);
    }
    return { extractedFiles: parsed.extractedFiles ?? 0 };
  }

  /**
   * Delete a file, symlink, or directory tree recursively via the helper kernel.
   */
  async deletePathRecursive(params: {
    targetPath: string;
    fallbackCandidates?: string[];
    timeoutMs?: number;
  }): Promise<void> {
    const candidates = Array.from(
      new Set([params.targetPath, ...(params.fallbackCandidates ?? [])].filter(Boolean)),
    );
    const script = `
import json, os, shutil

candidates = ${JSON.stringify(candidates)}
PROTECTED = {
    "/",
    "/content",
    "/content/drive",
    "/content/drive/MyDrive",
    "/content/workspace",
    "/content/drive/MyDrive/ColabDeck",
    "/content/drive/MyDrive/ColabDeck/workspace",
}

found = next((c for c in candidates if os.path.lexists(c)), None)
if not found:
    print(json.dumps({"ok": True, "alreadyMissing": True}))
else:
    norm = os.path.normpath(found)
    real = os.path.realpath(found)
    if norm in PROTECTED or real in PROTECTED:
        print(json.dumps({"ok": False, "code": "VALIDATION_ERROR", "error": "Refusing to delete protected root path"}))
    else:
        try:
            if os.path.islink(found) or os.path.isfile(found):
                os.unlink(found)
            elif os.path.isdir(found):
                shutil.rmtree(found)
            else:
                os.unlink(found)
            print(json.dumps({"ok": True}))
        except Exception as exc:
            print(json.dumps({"ok": False, "code": "INTERNAL_ERROR", "error": str(exc)}))
`;
    const res = await this.executePython(script, { timeoutMs: params.timeoutMs ?? 60_000 });
    const line = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    if (!line) {
      throw new ColabApiError(
        'INTERNAL_ERROR',
        res.error || res.stderr || 'Remote delete produced no output',
        500,
      );
    }
    const parsed = JSON.parse(line) as { ok: boolean; code?: string; error?: string };
    if (!parsed.ok) {
      const isValidation = parsed.code === 'VALIDATION_ERROR';
      throw new ColabApiError(
        isValidation ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR',
        parsed.error || res.error || 'Remote delete failed',
        isValidation ? 400 : 500,
      );
    }
    if (res.error) {
      throw new ColabApiError('INTERNAL_ERROR', res.error, 500);
    }
  }

  /**
   * Rename or move a file/directory via the helper kernel.
   */
  async renamePath(params: {
    oldPath: string;
    newPath: string;
    fallbackOldCandidates?: string[];
    timeoutMs?: number;
  }): Promise<void> {
    const candidates = Array.from(
      new Set([params.oldPath, ...(params.fallbackOldCandidates ?? [])].filter(Boolean)),
    );
    const script = `
import json, os

candidates = ${JSON.stringify(candidates)}
new_path = ${JSON.stringify(params.newPath)}
PROTECTED = {
    "/",
    "/content",
    "/content/drive",
    "/content/drive/MyDrive",
    "/content/workspace",
    "/content/drive/MyDrive/ColabDeck",
    "/content/drive/MyDrive/ColabDeck/workspace",
}

found = next((c for c in candidates if os.path.lexists(c)), None)
if not found:
    print(json.dumps({"ok": False, "code": "NOT_FOUND", "error": "目标文件或文件夹不存在"}))
else:
    norm_src = os.path.normpath(found)
    real_src = os.path.realpath(found)
    norm_dst = os.path.normpath(new_path)
    if norm_src in PROTECTED or real_src in PROTECTED or norm_dst in PROTECTED:
        print(json.dumps({"ok": False, "code": "VALIDATION_ERROR", "error": "不允许重命名系统根目录或工作区根目录"}))
    elif norm_dst != norm_src and os.path.lexists(norm_dst):
        print(json.dumps({"ok": False, "code": "CONFLICT", "error": "目标名称已存在"}))
    else:
        try:
            parent = os.path.dirname(norm_dst)
            if parent:
                os.makedirs(parent, exist_ok=True)
            os.rename(found, norm_dst)
            print(json.dumps({"ok": True}))
        except Exception as exc:
            print(json.dumps({"ok": False, "code": "INTERNAL_ERROR", "error": str(exc)}))
`;
    const res = await this.executePython(script, { timeoutMs: params.timeoutMs ?? 30_000 });
    const line = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    if (!line) {
      throw new ColabApiError(
        'INTERNAL_ERROR',
        res.error || res.stderr || 'Remote rename produced no output',
        500,
      );
    }
    const parsed = JSON.parse(line) as { ok: boolean; code?: string; error?: string };
    if (!parsed.ok) {
      const status =
        parsed.code === 'CONFLICT'
          ? 409
          : parsed.code === 'NOT_FOUND'
            ? 404
            : parsed.code === 'VALIDATION_ERROR'
              ? 400
              : 500;
      const errCode =
        parsed.code === 'CONFLICT' || parsed.code === 'VALIDATION_ERROR'
          ? 'VALIDATION_ERROR'
          : parsed.code === 'NOT_FOUND'
            ? 'RUNTIME_NOT_FOUND'
            : 'INTERNAL_ERROR';
      throw new ColabApiError(errCode, parsed.error || res.error || 'Remote rename failed', status);
    }
    if (res.error) {
      throw new ColabApiError('INTERNAL_ERROR', res.error, 500);
    }
  }

  /**
   * Create a directory via the helper kernel.
   */
  async createDirectory(params: { targetPath: string; timeoutMs?: number }): Promise<void> {
    const script = `
import json, os

target = os.path.normpath(${JSON.stringify(params.targetPath)})
if os.path.lexists(target):
    print(json.dumps({"ok": False, "code": "CONFLICT", "error": "同名文件或文件夹已存在"}))
else:
    try:
        os.makedirs(target, exist_ok=False)
        print(json.dumps({"ok": True}))
    except FileExistsError:
        print(json.dumps({"ok": False, "code": "CONFLICT", "error": "同名文件或文件夹已存在"}))
    except Exception as exc:
        print(json.dumps({"ok": False, "code": "INTERNAL_ERROR", "error": str(exc)}))
`;
    const res = await this.executePython(script, { timeoutMs: params.timeoutMs ?? 30_000 });
    const line = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    if (!line) {
      throw new ColabApiError(
        'INTERNAL_ERROR',
        res.error || res.stderr || 'Remote mkdir produced no output',
        500,
      );
    }
    const parsed = JSON.parse(line) as { ok: boolean; code?: string; error?: string };
    if (!parsed.ok) {
      const isConflict = parsed.code === 'CONFLICT';
      throw new ColabApiError(
        isConflict ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR',
        parsed.error || res.error || 'Remote mkdir failed',
        isConflict ? 409 : 500,
      );
    }
    if (res.error) {
      throw new ColabApiError('INTERNAL_ERROR', res.error, 500);
    }
  }

  /**
   * Move a staged file (e.g. from /tmp) to its destination path safely across filesystems.
   */
  async moveFile(params: { srcPath: string; dstPath: string; timeoutMs?: number }): Promise<void> {
    const script = `
import json, os, shutil

src = os.path.normpath(${JSON.stringify(params.srcPath)})
dst = os.path.normpath(${JSON.stringify(params.dstPath)})
try:
    if not os.path.lexists(src):
        print(json.dumps({"ok": False, "error": f"Staged file missing: {src}"}))
    elif os.path.isdir(dst):
        print(json.dumps({"ok": False, "error": f"Destination is a directory: {dst}"}))
    else:
        parent = os.path.dirname(dst)
        if parent:
            os.makedirs(parent, exist_ok=True)
        if os.path.lexists(dst):
            os.unlink(dst)
        shutil.move(src, dst)
        print(json.dumps({"ok": True}))
except Exception as exc:
    print(json.dumps({"ok": False, "error": str(exc)}))
finally:
    try:
        if os.path.lexists(src):
            os.unlink(src)
    except Exception:
        pass
`;
    const res = await this.executePython(script, { timeoutMs: params.timeoutMs ?? 60_000 });
    const line = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    if (!line) {
      throw new ColabApiError(
        'INTERNAL_ERROR',
        res.error || res.stderr || 'Remote file move produced no output',
        500,
      );
    }
    const parsed = JSON.parse(line) as { ok: boolean; error?: string };
    if (!parsed.ok) {
      throw new ColabApiError('INTERNAL_ERROR', parsed.error || res.error || 'Remote file move failed', 500);
    }
    if (res.error) {
      throw new ColabApiError('INTERNAL_ERROR', res.error, 500);
    }
  }

  async close(): Promise<void> {
    this.clearPingTimer();
    for (const [, pending] of this.pendingExecutions) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error('Helper kernel closed'));
    }
    this.pendingExecutions.clear();
    for (const task of this.executionQueue.splice(0)) {
      task.reject(new Error('Helper kernel closed'));
    }
    if (this.ws) {
      safeCloseWebSocket(this.ws, 'close');
      this.ws = null;
    }
    const sessId = this.jupyterSessionId;
    const id = this.kernelId;
    this.jupyterSessionId = null;
    this.kernelId = null;
    if (sessId) {
      await fetch(`${this.baseUrl}/api/sessions/${encodeURIComponent(sessId)}`, {
        method: 'DELETE',
        headers: this.headers(),
      }).catch(() => undefined);
    } else if (id) {
      await fetch(`${this.baseUrl}/api/kernels/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: this.headers(),
      }).catch(() => undefined);
    }
  }
}

export class HelperKernelManager {
  private readonly sessions = new Map<string, HelperKernelSession>();

  getOrCreate(runtimeId: string, baseUrl: string, proxyToken: string): HelperKernelSession {
    const existing = this.sessions.get(runtimeId);
    if (existing) {
      const changed = existing.syncAuth(baseUrl, proxyToken);
      if (changed && existing.isIdleOpen()) {
        void existing.updateProxyToken(proxyToken, baseUrl).catch(() => undefined);
      }
      return existing;
    }
    const session = new HelperKernelSession({ runtimeId, baseUrl, proxyToken });
    this.sessions.set(runtimeId, session);
    return session;
  }

  get(runtimeId: string): HelperKernelSession | undefined {
    return this.sessions.get(runtimeId);
  }

  async updateProxyToken(runtimeId: string, newToken: string, newBaseUrl?: string): Promise<void> {
    const existing = this.sessions.get(runtimeId);
    if (existing) {
      await existing.updateProxyToken(newToken, newBaseUrl);
    }
  }

  async close(runtimeId: string): Promise<void> {
    const existing = this.sessions.get(runtimeId);
    if (existing) {
      this.sessions.delete(runtimeId);
      await existing.close();
    }
  }

  async closeAll(): Promise<void> {
    for (const id of Array.from(this.sessions.keys())) {
      await this.close(id);
    }
  }
}
