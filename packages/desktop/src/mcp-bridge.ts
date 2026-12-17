import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { readDaemonDiscoveryFile } from '@colab-deck/server/daemon-discovery';
import { registerProjectTools } from './project-tools.js';

const DEFAULT_DATA_DIR =
  process.env.COLAB_DECK_DATA_DIR ||
  path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share'),
    'colab-deck',
  );
const DEFAULT_PORT = Number(process.env.COLAB_DECK_PORT || 3845);

interface HealthResponse {
  ok: boolean;
  app?: string;
  pid?: number;
  mockMode?: boolean;
  timestamp?: string;
}

async function probeHealth(baseUrl: string): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    const res = await fetch(`${baseUrl}/api/health`, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return false;
    const data = (await res.json()) as HealthResponse;
    return data.ok === true && data.app === 'colab-deck';
  } catch {
    return false;
  }
}

async function findRunningDaemon(): Promise<string | null> {
  const discovery = readDaemonDiscoveryFile(DEFAULT_DATA_DIR);
  if (discovery?.url && (await probeHealth(discovery.url))) {
    return discovery.url;
  }
  const fallbackUrl = `http://127.0.0.1:${Number.isFinite(DEFAULT_PORT) ? DEFAULT_PORT : 3845}`;
  if (await probeHealth(fallbackUrl)) {
    return fallbackUrl;
  }
  return null;
}

function resolveLaunchExecutable(): { command: string; args: string[] } {
  const envExe = process.env.COLAB_DECK_EXE_PATH;
  if (envExe && fs.existsSync(envExe)) {
    const lower = envExe.toLowerCase();
    if (lower.endsWith('electron.exe') || lower.endsWith('node.exe')) {
      const devMain = path.resolve(__dirname, 'main.cjs');
      if (fs.existsSync(devMain)) {
        return { command: envExe, args: [devMain, '--hidden'] };
      }
    }
    return { command: envExe, args: ['--hidden'] };
  }

  // When running via `ColabDeck.exe` with ELECTRON_RUN_AS_NODE=1, process.execPath is ColabDeck.exe
  const execLower = process.execPath.toLowerCase();
  if (!execLower.endsWith('node.exe')) {
    return { command: process.execPath, args: ['--hidden'] };
  }

  throw new Error(
    'COLAB_DECK_EXE_PATH is not set or does not exist; cannot launch ColabDeck desktop daemon.',
  );
}

let cachedBaseUrl: string | null = null;
let ensurePromise: Promise<string> | null = null;

async function ensureColabDeckDaemon(): Promise<string> {
  if (cachedBaseUrl && (await probeHealth(cachedBaseUrl))) {
    return cachedBaseUrl;
  }
  if (ensurePromise) {
    return ensurePromise;
  }

  ensurePromise = (async () => {
    const alreadyRunning = await findRunningDaemon();
    if (alreadyRunning) {
      cachedBaseUrl = alreadyRunning;
      return alreadyRunning;
    }

    const { command, args } = resolveLaunchExecutable();
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    // Crucial: MCP host launches bridge with ELECTRON_RUN_AS_NODE=1; delete it so child launches as GUI+Tray Electron app
    delete childEnv.ELECTRON_RUN_AS_NODE;

    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      env: childEnv,
      windowsHide: false,
    });
    child.unref();

    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const url = await findRunningDaemon();
      if (url) {
        cachedBaseUrl = url;
        return url;
      }
      await new Promise((resolve) => setTimeout(resolve, 350));
    }

    throw new Error(
      `Timed out waiting for ColabDeck desktop daemon to start (tried ${command} ${args.join(' ')})`,
    );
  })().finally(() => {
    ensurePromise = null;
  });

  return ensurePromise;
}

async function apiFetch<T>(
  toolName: string,
  apiPath: string,
  init: RequestInit = {},
): Promise<T> {
  const baseUrl = await ensureColabDeckDaemon();
  const headers: Record<string, string> = {
    'x-colabdeck-mcp-tool': toolName,
    ...(init.headers as Record<string, string> | undefined),
  };
  if (init.body !== undefined && !headers['content-type']) {
    headers['content-type'] = 'application/json';
  }

  const res = await fetch(`${baseUrl}${apiPath}`, {
    ...init,
    headers,
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }

  if (!res.ok) {
    const errPayload =
      parsed && typeof parsed === 'object' ? (parsed as { error?: string; code?: string }) : null;
    throw new Error(
      errPayload?.error
        ? `[${errPayload.code || res.status}] ${errPayload.error}`
        : `HTTP ${res.status}: ${text}`,
    );
  }
  return parsed as T;
}

interface RuntimeSummary {
  id: string;
  label: string;
  accelerator: string;
  status: string;
  endpoint: string;
  driveMounted: boolean;
  accountEmail: string;
}

async function resolveRuntimeId(toolName: string, provided?: string): Promise<string> {
  if (provided && provided.trim()) {
    return provided.trim();
  }
  const data = await apiFetch<{ runtimes: RuntimeSummary[] }>(toolName, '/api/runtimes');
  const connected = data.runtimes.filter((r) => r.status === 'connected');
  if (connected.length === 1) {
    return connected[0].id;
  }
  if (data.runtimes.length === 1) {
    return data.runtimes[0].id;
  }
  if (data.runtimes.length === 0) {
    throw new Error(
      '当前没有已连接的 Colab 运行时实例。请先调用 connect_runtime 申请 GPU/CPU 实例。',
    );
  }
  const choices = data.runtimes
    .map((r) => `- ${r.id} (${r.accelerator} · ${r.label} · ${r.status})`)
    .join('\n');
  throw new Error(`当前存在多个运行时实例，请传入明确的 runtimeId：\n${choices}`);
}

function textResult(data: unknown, prefixText?: string) {
  const json = JSON.stringify(data, null, 2);
  return {
    content: [
      {
        type: 'text' as const,
        text: prefixText ? `${prefixText}\n\n${json}` : json,
      },
    ],
  };
}

function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: 'text' as const, text: `ColabDeck Error: ${message}` }],
  };
}

const server = new McpServer({
  name: 'colab-deck',
  version: '1.2.0',
});

registerProjectTools(server,apiFetch);

server.registerTool(
  'get_workbench_status',
  {
    description:
      '获取 ColabDeck 全局状态：已登录 Google 账号与 CCU 余额、所有已连接的 Colab 运行时实例（GPU/TPU/CPU）、近期账单汇总和活动文件传输。若桌面端未启动会自动静默拉起。',
    inputSchema: {},
  },
  async () => {
    try {
      const [accounts, runtimes, ledger, transfers, settings, driveCreds] = await Promise.all([
        apiFetch<{ accounts: unknown[] }>('get_workbench_status', '/api/accounts'),
        apiFetch<{ runtimes: unknown[] }>('get_workbench_status', '/api/runtimes'),
        apiFetch<{ summary: unknown }>('get_workbench_status', '/api/ledger/summary'),
        apiFetch<{ transfers: unknown[] }>('get_workbench_status', '/api/drive/transfers'),
        apiFetch<{ settings: unknown }>('get_workbench_status', '/api/settings'),
        apiFetch<{
          driveOAuthConfigured?: boolean;
          credentials?: unknown[];
        }>('get_workbench_status', '/api/drive/credentials').catch(() => ({
          driveOAuthConfigured: false,
          credentials: [],
        })),
      ]);
      return textResult({
        settings: settings.settings,
        accounts: accounts.accounts,
        runtimes: runtimes.runtimes,
        driveOAuthConfigured: driveCreds.driveOAuthConfigured ?? false,
        driveCredentials: driveCreds.credentials ?? [],
        ledgerSummary: ledger.summary,
        transfers: transfers.transfers,
      });
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  'list_accounts_and_specs',
  {
    description:
      '刷新并查询所有已登录 Google 账号的 CCU 算力额度与可用 GPU/TPU 规格列表（含参考每小时 CCU 费率）。',
    inputSchema: {
      accountId: z.string().optional().describe('可选，指定账号 ID 查询可用算力规格'),
      refreshCcu: z.boolean().optional().describe('是否立即向 Google 刷新最新 CCU 余额，默认 true'),
    },
  },
  async (args) => {
    try {
      const accountsRes =
        args.refreshCcu === false
          ? await apiFetch<{ accounts: unknown[] }>('list_accounts_and_specs', '/api/accounts')
          : await apiFetch<{ accounts: unknown[] }>(
              'list_accounts_and_specs',
              '/api/accounts/refresh-ccu',
              { method: 'POST', body: '{}' },
            );
      const specsQuery = args.accountId ? `?accountId=${encodeURIComponent(args.accountId)}` : '';
      const specsRes = await apiFetch<{ specs: unknown[] }>(
        'list_accounts_and_specs',
        `/api/runtimes/specs${specsQuery}`,
      );
      return textResult({
        accounts: accountsRes.accounts,
        specs: specsRes.specs,
      });
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  'activate_account',
  {
    description: '切换当前激活使用的 Google 账号（后续连接算力卡时默认使用该账号）。',
    inputSchema: {
      accountId: z.string().min(1).describe('目标 Google 账号 ID'),
    },
  },
  async (args) => {
    try {
      const res = await apiFetch<{ accounts: unknown[] }>(
        'activate_account',
        `/api/accounts/${encodeURIComponent(args.accountId)}/activate`,
        { method: 'POST', body: '{}' },
      );
      return textResult(res, `已切换当前激活账号为 ${args.accountId}`);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  'start_google_login',
  {
    description:
      '发起 Google OAuth 登录流程并在系统默认浏览器打开授权页；可设置 waitSec 等待用户完成浏览器授权。',
    inputSchema: {
      waitSec: z
        .number()
        .int()
        .min(0)
        .max(120)
        .optional()
        .describe('可选，轮询等待用户在浏览器完成登录的秒数（默认 0，立即返回授权链接）'),
    },
  },
  async (args) => {
    try {
      const started = await apiFetch<{ state: string; authUrl: string }>(
        'start_google_login',
        '/api/accounts/oauth/start',
        { method: 'POST', body: '{}' },
      );
      await apiFetch(
        'start_google_login',
        '/api/desktop/open-external',
        { method: 'POST', body: JSON.stringify({ url: started.authUrl }) },
      ).catch(() => undefined);

      const waitSec = args.waitSec ?? 0;
      if (waitSec > 0) {
        const deadline = Date.now() + waitSec * 1000;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 1500));
          const st = await apiFetch<{
            status: 'pending' | 'completed' | 'failed';
            account?: unknown;
            error?: string;
          }>('start_google_login', `/api/accounts/oauth/status/${encodeURIComponent(started.state)}`);
          if (st.status !== 'pending') {
            return textResult(st);
          }
        }
      }

      return textResult(
        started,
        '已在系统浏览器打开 Google 登录授权页面，请完成授权后告知我或调用 get_workbench_status 确认。',
      );
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  'connect_runtime',
  {
    description:
      '申请并连接一台 Google Colab 算力实例（A100 / L4 / T4 / CPU / TPU），支持显存降级链与缺卡自动排队重试。',
    inputSchema: {
      accountId: z.string().optional().describe('可选，指定使用的 Google 账号 ID，默认使用当前激活账号'),
      label: z.string().optional().describe('可选，自定义实例标签'),
      accelerator: z
        .enum(['T4', 'L4', 'A100', 'V5E1', 'V28', 'CPU'])
        .default('L4')
        .describe('目标算力卡型号，默认 L4'),
      variant: z
        .enum(['GPU', 'TPU', 'DEFAULT'])
        .optional()
        .describe('运行时类型（GPU / TPU / DEFAULT）'),
      fallbackAccelerators: z
        .array(z.enum(['T4', 'L4', 'A100', 'V5E1', 'V28', 'CPU']))
        .optional()
        .describe('可选降级候选列表，例如 ["L4", "T4"]'),
      highMem: z.boolean().optional().describe('是否申请 High-MEM 大内存形态'),
      retryOnUnavailable: z.boolean().optional().describe('缺卡时是否自动排队重试'),
      retryIntervalSec: z.number().int().min(3).max(300).optional(),
      maxRetryAttempts: z.number().int().min(1).max(60).optional(),
      waitForDriveMount: z.boolean().optional().describe('已绑定云盘时等待工作区验证，默认开启'),
      driveMountWaitTimeoutMs: z.number().int().min(3000).max(120000).optional().describe('等待挂载的时间，默认 45000 毫秒'),
    },
  },
  async (args) => {
    try {
      const variant =
        args.variant ??
        (args.accelerator === 'CPU'
          ? 'DEFAULT'
          : args.accelerator === 'V5E1' || args.accelerator === 'V28'
            ? 'TPU'
            : 'GPU');
      const res = await apiFetch<{
        runtime: { driveMounted?: boolean; workspaceReady?: boolean; driveMountMethod?: string };
        mount?: { status: string };
      }>(
        'connect_runtime',
        '/api/runtimes/connect',
        {
          method: 'POST',
          body: JSON.stringify({
            accountId: args.accountId,
            label: args.label,
            variant,
            accelerator: args.accelerator,
            fallbackAccelerators: args.fallbackAccelerators ?? [],
            highMem: args.highMem ?? args.accelerator === 'A100',
            retryOnUnavailable: args.retryOnUnavailable ?? false,
            retryIntervalSec: args.retryIntervalSec ?? 10,
            maxRetryAttempts: args.maxRetryAttempts ?? 6,
            waitForDriveMount: args.waitForDriveMount ?? true,
            driveMountWaitTimeoutMs: args.driveMountWaitTimeoutMs,
          }),
        },
      );
      const readiness = res.runtime.driveMounted && res.runtime.workspaceReady
        ? '工作区已核验（' + (res.runtime.driveMountMethod ?? 'Drive') + '）'
        : res.mount?.status === 'failed' ? '挂载失败，请检查当前实例，无需重复申请算力'
        : res.mount?.status === 'auth_required' ? '等待 Google Drive 授权'
        : '工作区尚未确认就绪，请通过 get_workbench_status 查询';
      return textResult(res, '已连接 Colab 算力实例，' + readiness);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  'disconnect_runtime',
  {
    description:
      '断开并释放指定的 Colab 运行时实例，同时自动结算 CCU 账单。',
    inputSchema: {
      runtimeId: z.string().optional().describe('实例 ID；若仅有一个实例可省略'),
      reason: z.string().optional().describe('释放原因备注，例如 training_completed 或 manual_release'),
    },
  },
  async (args) => {
    try {
      const runtimeId = await resolveRuntimeId('disconnect_runtime', args.runtimeId);
      const reason = args.reason || 'codex_release';
      const res = await apiFetch<{ ok: boolean }>(
        'disconnect_runtime',
        `/api/runtimes/${encodeURIComponent(runtimeId)}?reason=${encodeURIComponent(reason)}`,
        { method: 'DELETE' },
      );
      return textResult({ ...res, runtimeId, reason }, `已释放实例 ${runtimeId}`);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  'terminal_send',
  {
    description:
      '向 ColabDeck 桌面端实时同屏主终端发送命令或按键（例如启动训练脚本、发送 Ctrl+C 中断）。桌面窗口内的终端 Tab 会实时同步显示命令与滚动输出，且返回本次输出的 startSeq/nextSeq 与去噪文本。',
    inputSchema: {
      runtimeId: z.string().optional().describe('实例 ID；若仅有一个实例可省略'),
      command: z.string().optional().describe('要输入并回车的 Shell 命令，例如 "python train.py --epochs 10"'),
      rawKeys: z.string().optional().describe('原始按键序列（不自动追加回车）'),
      interrupt: z.boolean().optional().describe('设为 true 时发送 Ctrl+C (\\x03) 中断当前前台进程'),
      waitMs: z
        .number()
        .int()
        .min(0)
        .max(15000)
        .optional()
        .describe('发送后等待回显的毫秒数，默认 1500'),
      tailLines: z.number().int().min(1).max(1000).optional().describe('返回最近多少行清洗后输出，默认 120'),
    },
  },
  async (args) => {
    try {
      const runtimeId = await resolveRuntimeId('terminal_send', args.runtimeId);
      const res = await apiFetch(
        'terminal_send',
        `/api/runtimes/${encodeURIComponent(runtimeId)}/terminal/send`,
        {
          method: 'POST',
          body: JSON.stringify({
            command: args.command,
            rawKeys: args.rawKeys,
            interrupt: args.interrupt ?? false,
            waitMs: args.waitMs ?? 1500,
            tailLines: args.tailLines ?? 120,
          }),
        },
      );
      return textResult(res);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  'terminal_read',
  {
    description:
      '读取实时同屏主终端的增量或尾部输出（默认自动折叠 tqdm 进度条 \\r 刷屏并剥离 ANSI 颜色码）。',
    inputSchema: {
      runtimeId: z.string().optional().describe('实例 ID；若仅有一个实例可省略'),
      sinceSeq: z.number().int().min(0).optional().describe('仅读取从该序号之后的新增输出'),
      tailLines: z.number().int().min(1).max(2000).optional().describe('截取尾部行数，默认 200'),
      stripAnsi: z.boolean().optional().describe('是否剥离 ANSI 控制序列，默认 true'),
      collapseProgressBars: z.boolean().optional().describe('是否折叠 \\r 进度条刷屏，默认 true'),
    },
  },
  async (args) => {
    try {
      const runtimeId = await resolveRuntimeId('terminal_read', args.runtimeId);
      const params = new URLSearchParams();
      if (args.sinceSeq !== undefined) params.set('sinceSeq', String(args.sinceSeq));
      if (args.tailLines !== undefined) params.set('tailLines', String(args.tailLines));
      if (args.stripAnsi !== undefined) params.set('stripAnsi', String(args.stripAnsi));
      if (args.collapseProgressBars !== undefined) {
        params.set('collapseProgressBars', String(args.collapseProgressBars));
      }
      const qs = params.toString();
      const res = await apiFetch(
        'terminal_read',
        `/api/runtimes/${encodeURIComponent(runtimeId)}/terminal/output${qs ? `?${qs}` : ''}`,
      );
      return textResult(res);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  'exec_background',
  {
    description:
      '在后台辅助通道（Jupyter Helper Kernel）执行一次性 Shell 命令并等待结构化结果 (exitCode / stdout / stderr)。完全不打断正在前台主终端运行的训练任务，适合查日志、检查显存、查看文件或修改配置。',
    inputSchema: {
      runtimeId: z.string().optional().describe('实例 ID；若仅有一个实例可省略'),
      command: z.string().min(1).describe('要执行的 bash 命令'),
      cwd: z.string().optional().describe('工作目录，默认 /content/workspace'),
      timeoutMs: z.number().int().min(1000).max(300000).optional().describe('超时毫秒数，默认 30000'),
    },
  },
  async (args) => {
    try {
      const runtimeId = await resolveRuntimeId('exec_background', args.runtimeId);
      const res = await apiFetch(
        'exec_background',
        `/api/runtimes/${encodeURIComponent(runtimeId)}/exec`,
        {
          method: 'POST',
          body: JSON.stringify({
            command: args.command,
            cwd: args.cwd ?? '/content/workspace',
            timeoutMs: args.timeoutMs ?? 30000,
          }),
        },
      );
      return textResult(res);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  'watch_training',
  {
    description:
      '阻塞式主动值守监控正在进行的训练：实时监听同屏终端输出、GPU 遥测与实例状态。若检测到 CUDA OOM / Traceback / NaN / 实例被抢占 / 完成关键字，会立即唤醒返回并触发系统桌面通知；否则在等待 waitSec 秒后返回去噪增量日志、提取的 loss/epoch 指标、GPU 显存与 CCU 余额。',
    inputSchema: {
      runtimeId: z.string().optional().describe('实例 ID；若仅有一个实例可省略'),
      sinceSeq: z.number().int().min(0).optional().describe('上次返回的 nextSeq（用于增量读取避免重复）'),
      waitSec: z.number().int().min(1).max(300).optional().describe('单次值守最长等待秒数，默认 30'),
      completionPatterns: z
        .array(z.string())
        .optional()
        .describe('可选，自定义判定训练完成的正则或关键字，例如 ["Training finished", "Saved checkpoint"]'),
      errorPatterns: z.array(z.string()).optional().describe('可选，追加自定义异常关键字'),
      idleGpuAlertSec: z
        .number()
        .int()
        .min(5)
        .max(3600)
        .optional()
        .describe('可选，GPU 利用率连续为 0% 且无 CUDA 进程超过多少秒触发闲置告警'),
      detectShellIdle: z
        .boolean()
        .optional()
        .describe('当终端回到 shell 提示符且无活跃 GPU 进程时判定任务结束，默认 false'),
    },
  },
  async (args) => {
    try {
      const runtimeId = await resolveRuntimeId('watch_training', args.runtimeId);
      const res = await apiFetch(
        'watch_training',
        `/api/runtimes/${encodeURIComponent(runtimeId)}/training/watch`,
        {
          method: 'POST',
          body: JSON.stringify({
            sinceSeq: args.sinceSeq,
            waitSec: args.waitSec ?? 30,
            completionPatterns: args.completionPatterns ?? [],
            errorPatterns: args.errorPatterns ?? [],
            idleGpuAlertSec: args.idleGpuAlertSec,
            detectShellIdle: args.detectShellIdle ?? false,
          }),
        },
      );
      return textResult(res);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  'get_telemetry',
  {
    description: '获取指定实例的 GPU 显存/温度/功耗/利用率、系统内存、磁盘与 CUDA 训练进程列表。',
    inputSchema: {
      runtimeId: z.string().optional().describe('实例 ID；若仅有一个实例可省略'),
      fresh: z.boolean().optional().describe('是否立即采集最新快照，默认 true'),
      mode: z.enum(['baseline', 'deep']).optional().describe('采集深度，默认 deep'),
    },
  },
  async (args) => {
    try {
      const runtimeId = await resolveRuntimeId('get_telemetry', args.runtimeId);
      const fresh = args.fresh === false ? '0' : '1';
      const mode = args.mode ?? 'deep';
      const res = await apiFetch(
        'get_telemetry',
        `/api/runtimes/${encodeURIComponent(runtimeId)}/telemetry?fresh=${fresh}&mode=${mode}`,
      );
      return textResult(res);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  'kill_process',
  {
    description: '终止远端运行时上的指定进程（例如卡死或占满显存的训练 PID）。',
    inputSchema: {
      runtimeId: z.string().optional().describe('实例 ID；若仅有一个实例可省略'),
      pid: z.number().int().positive().describe('目标进程 PID'),
      signal: z.enum(['SIGTERM', 'SIGKILL']).optional().describe('信号类型，默认 SIGTERM'),
    },
  },
  async (args) => {
    try {
      const runtimeId = await resolveRuntimeId('kill_process', args.runtimeId);
      const res = await apiFetch(
        'kill_process',
        `/api/runtimes/${encodeURIComponent(runtimeId)}/processes/${args.pid}/kill`,
        {
          method: 'POST',
          body: JSON.stringify({ signal: args.signal ?? 'SIGTERM' }),
        },
      );
      return textResult(res);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  'mount_drive',
  {
    description:
      '为指定实例挂载 Drive。优先使用已绑定的云盘，失败时回退到 Google 官方授权，完成后核验工作区。',
    inputSchema: {
      runtimeId: z.string().optional().describe('实例 ID；若仅有一个实例可省略'),
    },
  },
  async (args) => {
    try {
      const runtimeId = await resolveRuntimeId('mount_drive', args.runtimeId);
      const res = await apiFetch<{
        status: 'mounted' | 'auth_required';
        consentUrl?: string;
        method?: string;
        fallbackReason?: string;
      }>(
        'mount_drive',
        `/api/runtimes/${encodeURIComponent(runtimeId)}/drive/mount`,
        { method: 'POST', body: '{}' },
      );
      if (res.status === 'auth_required' && res.consentUrl) {
        return textResult(
          { ...res, runtimeId },
          (res.fallbackReason ? res.fallbackReason + '。' : '') + 'ColabDeck 会为新的 Google Drive 授权请求打开默认浏览器。完成 Google 授权后可自动续接挂载，也可调用 continue_drive_auth。',
        );
      }
      return textResult({ ...res, runtimeId });
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  'continue_drive_auth',
  {
    description: '用户在浏览器点击“允许”Google Drive 挂载授权后，调用此工具完成最终挂载。',
    inputSchema: {
      runtimeId: z.string().optional().describe('实例 ID；若仅有一个实例可省略'),
    },
  },
  async (args) => {
    try {
      const runtimeId = await resolveRuntimeId('continue_drive_auth', args.runtimeId);
      const res = await apiFetch(
        'continue_drive_auth',
        `/api/runtimes/${encodeURIComponent(runtimeId)}/drive/auth-continue`,
        { method: 'POST', body: '{}' },
      );
      return textResult(res, 'Google Drive 挂载完成');
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  'upload_local_path',
  {
    description:
      '将本机 Windows 上的单个文件或整个项目目录上传到远端 Colab 目录。上传目录时会自动排除 .git、node_modules、__pycache__、.venv、dist、build 等冗余文件并打包秒传解压，同时在桌面端传输栏显示进度。',
    inputSchema: {
      runtimeId: z.string().optional().describe('实例 ID；若仅有一个实例可省略'),
      localPath: z.string().min(1).describe('本机文件或文件夹的绝对路径'),
      remotePath: z
        .string()
        .optional()
        .describe('远端目标路径（默认 /content/workspace；上传项目目录时建议传 /content/workspace/<项目名>）'),
      channel: z.enum(['runtime_ssd', 'runtime_drive']).optional().describe('目标存储通道，默认 runtime_ssd'),
      excludePatterns: z.array(z.string()).optional().describe('额外需要忽略的文件/目录模式'),
    },
  },
  async (args) => {
    try {
      const runtimeId = await resolveRuntimeId('upload_local_path', args.runtimeId);
      const res = await apiFetch('upload_local_path', '/api/sync/upload-local', {
        method: 'POST',
        body: JSON.stringify({
          runtimeId,
          channel: args.channel ?? 'runtime_ssd',
          localPath: args.localPath,
          remotePath: args.remotePath ?? '/content/workspace',
          excludePatterns: args.excludePatterns ?? [],
        }),
      });
      return textResult(res);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  'download_to_local_path',
  {
    description:
      '将远端 Colab 上的单个文件（如权重 .pt、日志、图表）或整个输出目录直接下载并解压到本机 Windows 路径。',
    inputSchema: {
      runtimeId: z.string().optional().describe('实例 ID；若仅有一个实例可省略'),
      remotePath: z.string().min(1).describe('远端文件或目录路径'),
      localPath: z.string().min(1).describe('本机目标保存路径'),
      channel: z.enum(['runtime_ssd', 'runtime_drive']).optional().describe('远端存储通道，默认 runtime_ssd'),
    },
  },
  async (args) => {
    try {
      const runtimeId = await resolveRuntimeId('download_to_local_path', args.runtimeId);
      const res = await apiFetch('download_to_local_path', '/api/sync/download-local', {
        method: 'POST',
        body: JSON.stringify({
          runtimeId,
          channel: args.channel ?? 'runtime_ssd',
          remotePath: args.remotePath,
          localPath: args.localPath,
        }),
      });
      return textResult(res);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  'list_remote_files',
  {
    description: '列出远端 Colab 运行时 SSD 或已挂载 Google Drive 指定目录下的文件与子目录。',
    inputSchema: {
      runtimeId: z.string().optional().describe('实例 ID；若仅有一个实例可省略'),
      dirPath: z.string().optional().describe('目录路径，默认 /content/workspace'),
      channel: z.enum(['runtime_ssd', 'runtime_drive']).optional().describe('存储通道，默认 runtime_ssd'),
      query: z.string().optional().describe('可选文件名关键词过滤'),
    },
  },
  async (args) => {
    try {
      const runtimeId = await resolveRuntimeId('list_remote_files', args.runtimeId);
      const params = new URLSearchParams({
        runtimeId,
        channel: args.channel ?? 'runtime_ssd',
        path: args.dirPath ?? '/content/workspace',
      });
      if (args.query) params.set('query', args.query);
      const res = await apiFetch('list_remote_files', `/api/drive/files?${params.toString()}`);
      return textResult(res);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  'read_remote_file',
  {
    description: '读取远端文本文件或配置文件预览内容（适合快速查看代码、YAML、训练日志片段）。',
    inputSchema: {
      runtimeId: z.string().optional().describe('实例 ID；若仅有一个实例可省略'),
      filePath: z.string().min(1).describe('远端文件完整路径'),
      channel: z.enum(['runtime_ssd', 'runtime_drive']).optional().describe('存储通道，默认 runtime_ssd'),
    },
  },
  async (args) => {
    try {
      const runtimeId = await resolveRuntimeId('read_remote_file', args.runtimeId);
      const params = new URLSearchParams({
        runtimeId,
        channel: args.channel ?? 'runtime_ssd',
        path: args.filePath,
      });
      const res = await apiFetch('read_remote_file', `/api/drive/preview?${params.toString()}`);
      return textResult(res);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  'write_remote_file',
  {
    description: '直接向远端写入或更新文本文件（例如修改配置、修复训练脚本中的 Bug）。',
    inputSchema: {
      runtimeId: z.string().optional().describe('实例 ID；若仅有一个实例可省略'),
      filePath: z.string().min(1).describe('远端文件完整路径'),
      textContent: z.string().describe('要写入的完整文本内容'),
      channel: z.enum(['runtime_ssd', 'runtime_drive']).optional().describe('存储通道，默认 runtime_ssd'),
    },
  },
  async (args) => {
    try {
      const runtimeId = await resolveRuntimeId('write_remote_file', args.runtimeId);
      const res = await apiFetch('write_remote_file', '/api/drive/upload', {
        method: 'POST',
        body: JSON.stringify({
          runtimeId,
          channel: args.channel ?? 'runtime_ssd',
          path: args.filePath,
          textContent: args.textContent,
        }),
      });
      return textResult(res);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  'mutate_remote_path',
  {
    description: '重命名、移动或删除远端 Colab SSD 或 Google Drive 上的文件/目录。',
    inputSchema: {
      runtimeId: z.string().optional().describe('实例 ID；若仅有一个实例可省略'),
      action: z.enum(['rename', 'delete']).describe('操作类型：rename 或 delete'),
      path: z.string().min(1).describe('目标文件或目录路径'),
      newPath: z.string().optional().describe('action 为 rename 时必填的新路径'),
      channel: z.enum(['runtime_ssd', 'runtime_drive']).optional().describe('存储通道，默认 runtime_ssd'),
    },
  },
  async (args) => {
    try {
      const runtimeId = await resolveRuntimeId('mutate_remote_path', args.runtimeId);
      const channel = args.channel ?? 'runtime_ssd';
      if (args.action === 'rename') {
        if (!args.newPath) {
          throw new Error('newPath is required when action is "rename"');
        }
        const res = await apiFetch('mutate_remote_path', '/api/drive/rename', {
          method: 'POST',
          body: JSON.stringify({
            runtimeId,
            channel,
            path: args.path,
            newPath: args.newPath,
          }),
        });
        return textResult(res);
      }

      const res = await apiFetch('mutate_remote_path', '/api/drive/files', {
        method: 'DELETE',
        body: JSON.stringify({
          runtimeId,
          channel,
          path: args.path,
        }),
      });
      return textResult(res);
    } catch (err) {
      return errorResult(err);
    }
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('[ColabDeck MCP] Fatal startup error:', err);
  process.exit(1);
});
