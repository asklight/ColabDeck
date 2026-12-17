import type { DriveCredentialManager } from '../auth/drive-credentials.js';
import type { DriveMountMethod } from '@colab-deck/shared';
import crypto from 'node:crypto';
import path from 'node:path';
import {
  type AcceleratorModel,
  type BackgroundExecResult,
  type CcuInfo,
  type CudaProcessInfo,
  type DriveChannel,
  type DriveEntry,
  type GpuDeviceMetrics,
  REFERENCE_CCU_RATES,
  type RuntimeInstance,
  type RuntimeOwnership,
  type RuntimeShape,
  type RuntimeSpecInfo,
  type RuntimeVariant,
  type TelemetrySnapshot,
} from '@colab-deck/shared';
import type { AccountManager } from '../auth/manager.js';
import type { ColabDeckDb } from '../db/sqlite.js';
import { buildTarGzBuffer, extractTarGzBuffer } from '../services/tar-archive.js';
import type {
  ColabBackendAdapter,
  DiscoveredRuntimeRecord,
  DriveMountCallbacks,
} from './adapter.js';
import { ColabApiError } from './errors.js';
import { assertMutablePath, assertSafeRemotePath, assertValidEntryName } from './path-guard.js';
import { DEFAULT_UPLOAD_CHUNK_BYTES } from './runtime-proxy.js';
import type { OpenTerminalUpstreamOptions, TerminalUpstreamHandle } from './terminal-bridge.js';
import type { ColabRuntimeRecord } from './v2-client.js';

interface MockVfsEntry {
  path: string;
  type: 'file' | 'directory';
  content: Buffer;
  modifiedAt: string;
  mimeType: string;
}

interface MockRuntimeState {
  record: ColabRuntimeRecord;
  accountId: string;
  ownership: RuntimeOwnership;
  createdAtMs: number;
  lastBilledAtMs: number;
  gpuUtilizationOverride: number | null;
  processes: CudaProcessInfo[];
  driveMounted: boolean;
  driveConsentGranted: boolean;
  pendingAuthCallbacks: DriveMountCallbacks | null;
  ssdFiles: Map<string, MockVfsEntry>;
}

const GPU_SPEC_TABLE: Record<
  AcceleratorModel,
  { name: string; vramGb: number; powerLimitW: number; clockSmMhz: number; label: string }
> = {
  A100: {
    name: 'NVIDIA A100-SXM4-40GB',
    vramGb: 40,
    powerLimitW: 400,
    clockSmMhz: 1410,
    label: 'NVIDIA A100-SXM4 (40GB)',
  },
  L4: {
    name: 'NVIDIA L4',
    vramGb: 24,
    powerLimitW: 72,
    clockSmMhz: 2040,
    label: 'NVIDIA L4 (24GB)',
  },
  T4: {
    name: 'Tesla T4',
    vramGb: 16,
    powerLimitW: 70,
    clockSmMhz: 1590,
    label: 'NVIDIA Tesla T4 (16GB)',
  },
  V5E1: {
    name: 'Google Cloud TPU v5e-1',
    vramGb: 16,
    powerLimitW: 150,
    clockSmMhz: 1200,
    label: 'Google Cloud TPU v5e-1',
  },
  V28: {
    name: 'Google Cloud TPU v2-8',
    vramGb: 64,
    powerLimitW: 250,
    clockSmMhz: 1000,
    label: 'Google Cloud TPU v2-8',
  },
  CPU: {
    name: 'Intel Xeon CPU',
    vramGb: 0,
    powerLimitW: 0,
    clockSmMhz: 0,
    label: 'Standard CPU Runtime',
  },
};

function normalizeVfsPath(raw: string): string {
  const replaced = raw.replace(/\\/g, '/').replace(/\/+/g, '/');
  const trimmed = replaced.length > 1 ? replaced.replace(/\/+$/, '') : replaced;
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

function guessMimeType(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.py')) return 'text/x-python';
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'text/yaml';
  if (lower.endsWith('.md')) return 'text/markdown';
  if (lower.endsWith('.txt') || lower.endsWith('.log') || lower.endsWith('.csv')) return 'text/plain';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  return 'application/octet-stream';
}

export class MockColabAdapter implements ColabBackendAdapter {
  readonly isMock = true;

  private readonly db: ColabDeckDb;
  private readonly accounts: AccountManager;
  private readonly runtimes = new Map<string, MockRuntimeState>();
  private readonly driveStores = new Map<string, Map<string, MockVfsEntry>>();
  private readonly consentedAccountIds = new Set<string>();
  private readonly unavailableAccelerators = new Set<AcceleratorModel>();

  private readonly driveCredentials?: DriveCredentialManager;

  constructor(deps: { db: ColabDeckDb; accounts: AccountManager; driveCredentials?: DriveCredentialManager }) {
    this.driveCredentials = deps.driveCredentials;
    this.db = deps.db;
    this.accounts = deps.accounts;
    this.rehydrateManagedRuntimesFromDb();
  }

  private rehydrateManagedRuntimesFromDb(): void {
    for (const row of this.db.listManagedRuntimeRows()) {
      if (!row.endpoint.startsWith('mock-') && !row.base_url.includes('.mock.colab')) {
        continue;
      }
      const accelerator = (row.accelerator || 'L4') as AcceleratorModel;
      const state = this.createRuntimeState({
        accountId: row.account_id,
        endpoint: row.endpoint,
        variant: (row.variant || 'GPU') as RuntimeVariant,
        accelerator,
        shape: (row.shape || 'SHAPE_STANDARD') as RuntimeShape,
        baseUrl: row.base_url,
        proxyToken: this.db.getRuntimeProxyToken(row.runtime_id) || `mock-proxy-${row.runtime_id}`,
        tokenExpiresAt: row.token_expiry,
        ownership: 'managed',
        driveMounted: row.drive_mounted === 1,
      });
      this.runtimes.set(row.runtime_id, state);
    }
  }

  setSimulatedUnavailable(accelerators: AcceleratorModel[]): void {
    this.unavailableAccelerators.clear();
    for (const acc of accelerators) {
      this.unavailableAccelerators.add(acc);
    }
  }

  setMockGpuUtilization(runtimeId: string, utilizationPct: number | null): void {
    const state = this.runtimes.get(runtimeId);
    if (state) {
      state.gpuUtilizationOverride = utilizationPct;
    }
  }

  addExternalRuntime(
    accountId: string,
    accelerator: AcceleratorModel = 'T4',
  ): DiscoveredRuntimeRecord {
    const endpoint = `mock-ext-${crypto.randomUUID().slice(0, 8)}`;
    const state = this.createRuntimeState({
      accountId,
      endpoint,
      variant: accelerator === 'CPU' ? 'DEFAULT' : 'GPU',
      accelerator,
      shape: 'SHAPE_STANDARD',
      baseUrl: `https://${endpoint}.mock.colab.local`,
      proxyToken: `mock-proxy-${endpoint}`,
      tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      ownership: 'external',
      driveMounted: false,
    });
    this.runtimes.set(endpoint, state);
    return { ...state.record, ownershipHint: 'external' };
  }

  private ensureAccountDriveStore(accountId: string): Map<string, MockVfsEntry> {
    let store = this.driveStores.get(accountId);
    if (store) return store;

    store = new Map<string, MockVfsEntry>();
    const now = new Date().toISOString();
    const putDir = (p: string) => {
      store!.set(p, {
        path: p,
        type: 'directory',
        content: Buffer.alloc(0),
        modifiedAt: now,
        mimeType: 'inode/directory',
      });
    };
    const putFile = (p: string, text: string) => {
      store!.set(p, {
        path: p,
        type: 'file',
        content: Buffer.from(text, 'utf8'),
        modifiedAt: now,
        mimeType: guessMimeType(p),
      });
    };

    putDir('/MyDrive');
    putDir('/MyDrive/ColabDeck');
    putDir('/MyDrive/ColabDeck/workspace');
    putDir('/MyDrive/datasets');
    putDir('/MyDrive/datasets/demo');
    putDir('/MyDrive/colab-deck-checkpoints');
    putDir('/MyDrive/notebooks');
    putDir('/MyDrive/models');

    putFile(
      '/MyDrive/datasets/demo/train.jsonl',
      [
        '{"prompt":"Explain LoRA fine-tuning","completion":"LoRA adds low-rank adapter matrices..."}',
        '{"prompt":"What is FlashAttention?","completion":"IO-aware exact attention algorithm..."}',
        '{"prompt":"How does bfloat16 help?","completion":"Wider dynamic range than fp16..."}',
      ].join('\n'),
    );
    putFile(
      '/MyDrive/datasets/demo/config.yaml',
      'model_name: Qwen/Qwen2.5-7B-Instruct\nlora_r: 16\nlora_alpha: 32\nbatch_size: 8\nlr: 2e-4\n',
    );
    putFile(
      '/MyDrive/notebooks/finetune_lora.ipynb',
      JSON.stringify({ nbformat: 4, nbformat_minor: 5, cells: [] }, null, 2),
    );
    putFile(
      '/MyDrive/models/tokenizer.json',
      JSON.stringify({ version: '1.0', vocab_size: 151936 }, null, 2),
    );
    putFile(
      '/MyDrive/colab-deck-checkpoints/README.md',
      '# ColabDeck Checkpoints\nAutomatic pre-shutdown & periodic snapshots are stored here.\n',
    );

    this.driveStores.set(accountId, store);
    return store;
  }

  private createInitialSsdFiles(): Map<string, MockVfsEntry> {
    const store = new Map<string, MockVfsEntry>();
    const now = new Date().toISOString();
    const putDir = (p: string) => {
      store.set(p, {
        path: p,
        type: 'directory',
        content: Buffer.alloc(0),
        modifiedAt: now,
        mimeType: 'inode/directory',
      });
    };
    const putFile = (p: string, text: string) => {
      store.set(p, {
        path: p,
        type: 'file',
        content: Buffer.from(text, 'utf8'),
        modifiedAt: now,
        mimeType: guessMimeType(p),
      });
    };

    putDir('/content');
    putDir('/content/workspace');
    putDir('/content/outputs');
    putFile(
      '/content/workspace/train.py',
      `import time\nimport torch\n\nprint("CUDA available:", torch.cuda.is_available())\nfor step in range(1, 101):\n    time.sleep(0.2)\n`,
    );
    putFile('/content/workspace/requirements.txt', 'torch>=2.4.0\ntransformers>=4.48.0\naccelerate>=1.2.0\n');
    putFile(
      '/content/outputs/metrics.json',
      JSON.stringify({ step: 100, loss: 0.418, lr: 0.00018, tokensPerSec: 1842 }, null, 2),
    );
    putFile(
      '/content/outputs/train.log',
      '[step 50] loss=0.591 vram=11.8GB\n[step 100] loss=0.418 vram=12.1GB\n',
    );
    return store;
  }

  private createRuntimeState(params: {
    accountId: string;
    endpoint: string;
    variant: RuntimeVariant;
    accelerator: AcceleratorModel;
    shape: RuntimeShape;
    baseUrl: string;
    proxyToken: string;
    tokenExpiresAt: string;
    ownership: RuntimeOwnership;
    driveMounted: boolean;
  }): MockRuntimeState {
    const hasGpu = params.accelerator !== 'CPU';
    const processes: CudaProcessInfo[] = [
      {
        pid: 1,
        processName: 'systemd',
        command: '/sbin/init',
        usedMemoryMb: 0,
        protected: true,
      },
      {
        pid: 102,
        processName: 'python3',
        command: 'python3 -m ipykernel_launcher --colab-helper-kernel',
        usedMemoryMb: hasGpu ? 180 : 0,
        protected: true,
      },
    ];

    if (hasGpu) {
      processes.push(
        {
          pid: 2401,
          processName: 'python3',
          command: 'python3 /content/workspace/train.py --epochs 50 --bf16',
          usedMemoryMb: params.accelerator === 'A100' ? 18400 : params.accelerator === 'L4' ? 9600 : 6200,
          protected: false,
        },
        {
          pid: 2588,
          processName: 'python3',
          command: 'python3 -m vllm.entrypoints.openai.api_server --port 8000',
          usedMemoryMb: params.accelerator === 'A100' ? 9200 : 3400,
          protected: false,
        },
      );
    }

    const nowMs = Date.now();
    return {
      record: {
        id: params.endpoint,
        name: `projects/colab-mock/locations/global/runtimes/${params.endpoint}`,
        endpoint: params.endpoint,
        variant: params.variant,
        accelerator: params.accelerator,
        shape: params.shape,
        baseUrl: params.baseUrl,
        proxyToken: params.proxyToken,
        tokenExpiresAt: params.tokenExpiresAt,
        state: 'RUNNING',
      },
      accountId: params.accountId,
      ownership: params.ownership,
      createdAtMs: nowMs,
      lastBilledAtMs: nowMs,
      gpuUtilizationOverride: null,
      processes,
      driveMounted: params.driveMounted,
      driveConsentGranted: params.driveMounted,
      pendingAuthCallbacks: null,
      ssdFiles: this.createInitialSsdFiles(),
    };
  }

  async getUserInfo(
    accountId: string,
    activeAccelerators: AcceleratorModel[],
  ): Promise<CcuInfo> {
    const account = this.accounts.getAccount(accountId);
    if (!account) {
      throw new ColabApiError('VALIDATION_ERROR', `Account not found: ${accountId}`, 404);
    }

    const activeAccountRuntimes = Array.from(this.runtimes.values()).filter(
      (r) => r.accountId === accountId,
    );

    const accList =
      activeAccountRuntimes.length > 0
        ? activeAccountRuntimes.map((r) => r.record.accelerator)
        : activeAccelerators;

    const rate = Number(
      accList.reduce((sum, acc) => sum + REFERENCE_CCU_RATES[acc], 0).toFixed(2),
    );

    let balance = account.ccu?.paidComputeUnitsBalance ?? 120;
    const nowMs = Date.now();
    for (const rt of activeAccountRuntimes) {
      const elapsedHours = Math.max(0, (nowMs - rt.lastBilledAtMs) / 3600_000);
      rt.lastBilledAtMs = nowMs;
      const burn = elapsedHours * REFERENCE_CCU_RATES[rt.record.accelerator];
      balance = Math.max(0, balance - burn);
    }
    balance = Number(balance.toFixed(2));

    const tier = account.ccu?.subscriptionTier ?? 'PRO';
    const eligible =
      account.ccu?.eligibleAccelerators ??
      (tier === 'NONE' ? ['T4', 'CPU'] : ['A100', 'L4', 'T4', 'V5E1', 'CPU']);

    return {
      subscriptionTier: tier,
      paidComputeUnitsBalance: balance,
      consumptionRateHourly: rate,
      rateSource: 'live',
      estimatedHoursRemaining:
        rate > 0 && balance > 0 ? Number((balance / rate).toFixed(2)) : null,
      assignmentsCount: activeAccountRuntimes.length,
      eligibleAccelerators: eligible,
      freeCcuQuotaInfo: account.ccu?.freeCcuQuotaInfo,
      fetchedAt: new Date().toISOString(),
    };
  }

  async listRuntimeSpecs(accountId: string): Promise<RuntimeSpecInfo[]> {
    const account = this.accounts.getAccount(accountId);
    const eligible = new Set<AcceleratorModel>(
      account?.ccu?.eligibleAccelerators ?? ['A100', 'L4', 'T4', 'V5E1', 'CPU'],
    );
    const ordered: AcceleratorModel[] = ['A100', 'L4', 'T4', 'V5E1', 'V28', 'CPU'];

    return ordered
      .filter((acc) => eligible.has(acc))
      .map((acc) => ({
        variant: acc === 'CPU' ? 'DEFAULT' : acc === 'V5E1' || acc === 'V28' ? 'TPU' : 'GPU',
        accelerator: acc,
        availableShapes:
          acc === 'CPU'
            ? ['SHAPE_STANDARD', 'SHAPE_HIGHMEM']
            : ['SHAPE_STANDARD', 'SHAPE_HIGHMEM'],
        estimatedCcuPerHour: REFERENCE_CCU_RATES[acc],
        vramGb: GPU_SPEC_TABLE[acc].vramGb,
        label: GPU_SPEC_TABLE[acc].label,
      }));
  }

  async listRuntimes(accountId: string): Promise<DiscoveredRuntimeRecord[]> {
    const result: DiscoveredRuntimeRecord[] = [];
    for (const state of this.runtimes.values()) {
      if (state.accountId === accountId) {
        result.push({ ...state.record, ownershipHint: state.ownership });
      }
    }
    return result;
  }

  async assignRuntime(
    accountId: string,
    params: {
      variant: RuntimeVariant;
      accelerator: AcceleratorModel;
      shape: RuntimeShape;
      requestId?: string;
    },
  ): Promise<ColabRuntimeRecord> {
    const account = this.accounts.getAccount(accountId);
    if (!account) {
      throw new ColabApiError('VALIDATION_ERROR', `Account not found: ${accountId}`, 404);
    }
    if (this.unavailableAccelerators.has(params.accelerator)) {
      throw new ColabApiError(
        'ACCELERATOR_UNAVAILABLE',
        `Accelerator ${params.accelerator} is currently out of stock (simulated)`,
        503,
      );
    }

    const activeCount = Array.from(this.runtimes.values()).filter(
      (r) => r.accountId === accountId,
    ).length;
    const maxAllowed = account.ccu?.subscriptionTier === 'PRO_PLUS' ? 5 : 3;
    if (activeCount >= maxAllowed) {
      throw new ColabApiError(
        'TOO_MANY_ACTIVE_RUNTIMES',
        `Account ${account.email} already has ${activeCount} active runtimes`,
        409,
      );
    }

    const endpoint = `mock-${params.accelerator.toLowerCase()}-${crypto.randomUUID().slice(0, 8)}`;
    const state = this.createRuntimeState({
      accountId,
      endpoint,
      variant: params.variant,
      accelerator: params.accelerator,
      shape: params.shape,
      baseUrl: `https://${endpoint}.mock.colab.local`,
      proxyToken: `mock-proxy-${crypto.randomBytes(12).toString('hex')}`,
      tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      ownership: 'managed',
      driveMounted: false,
    });
    this.runtimes.set(endpoint, state);
    return { ...state.record };
  }

  async refreshRuntimeConnection(
    _accountId: string,
    runtimeId: string,
  ): Promise<ColabRuntimeRecord> {
    const state = this.runtimes.get(runtimeId);
    if (!state) {
      throw new ColabApiError('RUNTIME_NOT_FOUND', `Runtime ${runtimeId} not found`, 404);
    }
    state.record.proxyToken = `mock-proxy-${crypto.randomBytes(12).toString('hex')}`;
    state.record.tokenExpiresAt = new Date(Date.now() + 3600_000).toISOString();
    return { ...state.record };
  }

  async deleteRuntime(_accountId: string, runtimeId: string): Promise<void> {
    this.runtimes.delete(runtimeId);
  }

  async onRuntimeConnected(runtime: RuntimeInstance): Promise<void> {
    this.ensureAccountDriveStore(runtime.accountId);
  }

  async getTelemetry(runtimeId: string, mode: 'baseline' | 'deep'): Promise<TelemetrySnapshot> {
    const state = this.runtimes.get(runtimeId);
    if (!state) {
      throw new ColabApiError('RUNTIME_NOT_FOUND', `Runtime ${runtimeId} not found`, 404);
    }

    const spec = GPU_SPEC_TABLE[state.record.accelerator];
    const hasActiveUserProc = state.processes.some((p) => !p.protected);
    const wave = Math.sin(Date.now() / 4500);
    const gpuUtil =
      state.gpuUtilizationOverride !== null
        ? state.gpuUtilizationOverride
        : state.record.accelerator === 'CPU'
          ? 0
          : hasActiveUserProc
            ? Math.round(72 + wave * 12)
            : 0;

    const totalVramMb = spec.vramGb * 1024;
    const usedVramMb = Math.min(
      totalVramMb,
      state.processes.reduce((sum, p) => sum + p.usedMemoryMb, 0),
    );

    const gpus: GpuDeviceMetrics[] =
      state.record.accelerator === 'CPU'
        ? []
        : [
            {
              index: 0,
              name: spec.name,
              uuid: `GPU-MOCK-${runtimeId.slice(-8).toUpperCase()}`,
              utilizationGpuPct: Math.max(0, Math.min(100, gpuUtil)),
              memoryUsedMb: usedVramMb,
              memoryTotalMb: totalVramMb,
              temperatureC: gpuUtil > 0 ? Math.round(58 + (gpuUtil / 100) * 16) : 36,
              powerDrawW:
                gpuUtil > 0
                  ? Math.round(spec.powerLimitW * (0.35 + (gpuUtil / 100) * 0.55))
                  : Math.round(spec.powerLimitW * 0.14),
              powerLimitW: spec.powerLimitW,
              clockSmMhz: gpuUtil > 0 ? spec.clockSmMhz : Math.round(spec.clockSmMhz * 0.3),
            },
          ];

    const isHighMem = state.record.shape === 'SHAPE_HIGHMEM';
    const ramTotalMb = isHighMem ? 52480 : 16384;
    const ramUsedMb = hasActiveUserProc ? Math.round(ramTotalMb * 0.44) : Math.round(ramTotalMb * 0.12);

    return {
      runtimeId,
      timestamp: new Date().toISOString(),
      ramUsedMb,
      ramTotalMb,
      diskUsedGb: 28.4,
      diskTotalGb: state.record.accelerator === 'A100' ? 201.2 : 112.6,
      gpus,
      processes: mode === 'deep' ? state.processes.map((p) => ({ ...p })) : [],
      source: mode,
      hasActiveWorkload: hasActiveUserProc,
    };
  }

  async touchKeepAlive(runtimeId: string): Promise<void> {
    const state = this.runtimes.get(runtimeId);
    if (!state) {
      throw new ColabApiError('RUNTIME_NOT_FOUND', `Runtime ${runtimeId} not found`, 404);
    }
  }

  async killProcess(
    runtimeId: string,
    pid: number,
    _signal: 'SIGTERM' | 'SIGKILL',
  ): Promise<void> {
    const state = this.runtimes.get(runtimeId);
    if (!state) {
      throw new ColabApiError('RUNTIME_NOT_FOUND', `Runtime ${runtimeId} not found`, 404);
    }
    const target = state.processes.find((p) => p.pid === pid);
    if (!target) {
      throw new ColabApiError('VALIDATION_ERROR', `Process PID ${pid} not found`, 404);
    }
    if (target.protected || pid <= 1) {
      throw new ColabApiError(
        'VALIDATION_ERROR',
        `Process PID ${pid} (${target.processName}) is protected and cannot be killed`,
        400,
      );
    }
    state.processes = state.processes.filter((p) => p.pid !== pid);
  }

  async mountDrive(
    runtimeId: string,
    callbacks: DriveMountCallbacks,
  ): Promise<'mounted' | 'auth_required'> {
    const state = this.runtimes.get(runtimeId);
    if (!state) {
      throw new ColabApiError('RUNTIME_NOT_FOUND', `Runtime ${runtimeId} not found`, 404);
    }


    let fallbackFromRclone = false;
    let fallbackReason: string | undefined;

    if (!state.driveMounted && this.driveCredentials && this.db.getManagedRuntimeRow(runtimeId)) {
      try {
        const resolved = await this.driveCredentials.resolveForMount(state.accountId);
        if (resolved) {
          state.driveConsentGranted = true;
          state.driveMounted = true;
          this.migrateWorkspaceToDrive(state);
          this.db.updateRuntimeDriveMounted(runtimeId, true);
          callbacks.onMounted('rclone', 1, { totalMs: 1 });
          return 'mounted';
        }
      } catch (err) {
        fallbackFromRclone = true;
        fallbackReason = err instanceof Error ? err.message : String(err);
      }
    }

    if (
      state.driveMounted ||
      state.driveConsentGranted ||
      this.consentedAccountIds.has(state.accountId)
    ) {
      const method: DriveMountMethod = state.driveMounted ? 'existing' : 'dfs_ephemeral';
      state.driveConsentGranted = true;
      state.driveMounted = true;
      this.migrateWorkspaceToDrive(state);
      this.db.updateRuntimeDriveMounted(runtimeId, true);
      callbacks.onMounted(method);
      return 'mounted';
    }

    state.pendingAuthCallbacks = callbacks;
    const consentUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=colab-dfs-ephemeral&scope=drive&state=${encodeURIComponent(runtimeId)}`;
    callbacks.onAuthRequired(
      consentUrl,
      fallbackFromRclone ? { fallbackFromRclone, fallbackReason } : undefined,
    );
    return 'auth_required';
  }

  async continueDriveAuth(runtimeId: string): Promise<void> {
    const state = this.runtimes.get(runtimeId);
    if (!state) {
      throw new ColabApiError('RUNTIME_NOT_FOUND', `Runtime ${runtimeId} not found`, 404);
    }
    state.driveConsentGranted = true;
    state.driveMounted = true;
    this.consentedAccountIds.add(state.accountId);
    this.migrateWorkspaceToDrive(state);
    this.db.updateRuntimeDriveMounted(runtimeId, true);
    const cb = state.pendingAuthCallbacks;
    state.pendingAuthCallbacks = null;
    cb?.onMounted('dfs_ephemeral');
  }

  async verifyWorkspace(runtimeId: string): Promise<{ driveMounted: boolean; workspaceReady: boolean }> {
    const state = this.runtimes.get(runtimeId);
    if (!state) throw new ColabApiError('RUNTIME_NOT_FOUND', 'Runtime not found', 404);
    return { driveMounted: state.driveMounted, workspaceReady: state.driveMounted };
  }
  async flushDrive(runtimeId:string):Promise<void> {
    const state=this.runtimes.get(runtimeId);
    if(!state)throw new ColabApiError('RUNTIME_NOT_FOUND','Runtime not found',404);
    state.driveMounted=false;
  }

  async *readFileStream(params:{runtimeId:string;channel:DriveChannel;filePath:string;signal?:AbortSignal}):AsyncIterable<Buffer> {
    params.signal?.throwIfAborted();yield (await this.readFile(params)).buffer;
  }

  async cancelDriveAuth(runtimeId: string): Promise<void> {
    const state = this.runtimes.get(runtimeId);
    if (!state) return;
    const cb = state.pendingAuthCallbacks;
    state.pendingAuthCallbacks = null;
    cb?.onCancelled();
  }

  readAccountDriveFileForTest(accountId: string, drivePath: string): Buffer {
    const store = this.ensureAccountDriveStore(accountId);
    const entry = store.get(normalizeVfsPath(drivePath));
    if (!entry || entry.type !== 'file') {
      throw new ColabApiError('RUNTIME_NOT_FOUND', `Mock drive file not found: ${drivePath}`, 404);
    }
    return Buffer.from(entry.content);
  }

  private migrateWorkspaceToDrive(state: MockRuntimeState): void {
    const driveStore = this.ensureAccountDriveStore(state.accountId);
    this.ensureParentDirs(driveStore, '/MyDrive/ColabDeck/workspace/placeholder');
    if (!driveStore.has('/MyDrive/ColabDeck/workspace')) {
      driveStore.set('/MyDrive/ColabDeck/workspace', {
        path: '/MyDrive/ColabDeck/workspace',
        type: 'directory',
        content: Buffer.alloc(0),
        modifiedAt: new Date().toISOString(),
        mimeType: 'inode/directory',
      });
    }

      for (const [key, entry] of state.ssdFiles.entries()) {
        if (key.startsWith('/content/workspace/')) {
          const mapped = `/MyDrive/ColabDeck/workspace${key.slice('/content/workspace'.length)}`;
          const existing = driveStore.get(mapped);
          if (existing && (existing.type !== entry.type || !existing.content.equals(entry.content))) {
            throw new Error('Workspace conflict; original files preserved: ' + key);
          }
        }
      }
      for (const [key, entry] of Array.from(state.ssdFiles.entries())) {
      if (key.startsWith('/content/workspace/')) {
        const mapped = `/MyDrive/ColabDeck/workspace${key.slice('/content/workspace'.length)}`;
        if (!driveStore.has(mapped)) {
          this.ensureParentDirs(driveStore, mapped);
          driveStore.set(mapped, {
            ...entry,
            path: mapped,
          });
        }
        state.ssdFiles.delete(key);
      }
    }
  }

  private resolveVfs(params: {
    channel: DriveChannel;
    runtimeId: string;
    targetPath?: string;
  }): {
    store: Map<string, MockVfsEntry>;
    normalizePath: (p: string) => string;
    toPublicPath: (internalPath: string) => string;
  } {
    if (params.channel === 'runtime_ssd') {
      const state = this.runtimes.get(params.runtimeId);
      if (!state) {
        throw new ColabApiError('RUNTIME_NOT_FOUND', `Runtime ${params.runtimeId} not found`, 404);
      }
      const reqNorm = normalizeVfsPath(params.targetPath || '/content');
        if (reqNorm.startsWith('/content/drive/')) {
          if (!state.driveMounted) throw new ColabApiError('VALIDATION_ERROR', 'Drive not mounted', 409);
          return {
            store: this.ensureAccountDriveStore(state.accountId),
            normalizePath: (p) => normalizeVfsPath(p.replace(/^\/content\/drive/, '')),
            toPublicPath: (p) => '/content/drive' + p,
          };
        }
      if (
        state.driveMounted &&
        (reqNorm === '/content/workspace' || reqNorm.startsWith('/content/workspace/'))
      ) {
        return {
          store: this.ensureAccountDriveStore(state.accountId),
          normalizePath: (p) => {
            const clean = normalizeVfsPath(p || '/content/workspace');
            if (clean === '/content/workspace') return '/MyDrive/ColabDeck/workspace';
            if (clean.startsWith('/content/workspace/')) {
              return `/MyDrive/ColabDeck/workspace${clean.slice('/content/workspace'.length)}`;
            }
            return clean;
          },
          toPublicPath: (internalPath) =>
            internalPath.startsWith('/MyDrive/ColabDeck/workspace')
              ? `/content/workspace${internalPath.slice('/MyDrive/ColabDeck/workspace'.length)}`
              : internalPath,
        };
      }
      return {
        store: state.ssdFiles,
        normalizePath: (p) => normalizeVfsPath(p || '/content'),
        toPublicPath: (internalPath) => internalPath,
      };
    }

    const state = this.runtimes.get(params.runtimeId);
    if (!state) {
      throw new ColabApiError('RUNTIME_NOT_FOUND', `Runtime ${params.runtimeId} not found`, 404);
    }
    if (!state.driveMounted) {
      throw new ColabApiError(
        'DRIVE_CONSENT_REQUIRED',
        'Google Drive is not mounted on this runtime yet',
        400,
      );
    }

    return {
      store: this.ensureAccountDriveStore(state.accountId),
      normalizePath: (p) => {
        const clean = normalizeVfsPath(p || '/MyDrive');
        if (clean === '/content/drive') return '/MyDrive';
        if (clean.startsWith('/content/drive/')) {
          return clean.slice('/content/drive'.length);
        }
        return clean === '/' ? '/MyDrive' : clean;
      },
      toPublicPath: (internalPath) => `/content/drive${internalPath}`,
    };
  }

  private ensureParentDirs(store: Map<string, MockVfsEntry>, fullPath: string): void {
    const segments = fullPath.split('/').filter(Boolean);
    let current = '';
    for (let i = 0; i < segments.length - 1; i++) {
      current += `/${segments[i]}`;
      if (!store.has(current)) {
        store.set(current, {
          path: current,
          type: 'directory',
          content: Buffer.alloc(0),
          modifiedAt: new Date().toISOString(),
          mimeType: 'inode/directory',
        });
      }
    }
  }

  async listFiles(params: {
    channel: DriveChannel;
    runtimeId: string;
    dirPath: string;
    query?: string;
  }): Promise<DriveEntry[]> {
    const { store, normalizePath, toPublicPath } = this.resolveVfs({
      channel: params.channel,
      runtimeId: params.runtimeId,
      targetPath: params.dirPath,
    });
    const targetDir = normalizePath(params.dirPath);
    const prefix = targetDir === '/' ? '/' : `${targetDir}/`;

    if (params.query && params.query.trim()) {
      const q = params.query.trim().toLowerCase();
      return Array.from(store.values())
        .filter((entry) => entry.path.startsWith(prefix) && entry.path.toLowerCase().includes(q))
        .map((entry) => ({
          name: entry.path.split('/').pop() || entry.path,
          path: toPublicPath(entry.path),
          type: entry.type,
          size: entry.content.length,
          modifiedAt: entry.modifiedAt,
          mimeType: entry.mimeType,
        }))
        .sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
    }

    const entries: DriveEntry[] = [];
    for (const entry of store.values()) {
      if (!entry.path.startsWith(prefix)) continue;
      const rest = entry.path.slice(prefix.length);
      if (!rest || rest.includes('/')) continue;
      entries.push({
        name: rest,
        path: toPublicPath(entry.path),
        type: entry.type,
        size: entry.content.length,
        modifiedAt: entry.modifiedAt,
        mimeType: entry.mimeType,
      });
    }

    return entries.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }

  async readFile(params: {
    channel: DriveChannel;
    runtimeId: string;
    filePath: string;
  }): Promise<{ buffer: Buffer; mimeType: string }> {
    const { store, normalizePath } = this.resolveVfs({
      channel: params.channel,
      runtimeId: params.runtimeId,
      targetPath: params.filePath,
    });
    const p = normalizePath(params.filePath);
    const entry = store.get(p);
    if (!entry || entry.type !== 'file') {
      throw new ColabApiError('RUNTIME_NOT_FOUND', `File not found: ${params.filePath}`, 404);
    }
    return {
      buffer: Buffer.from(entry.content),
      mimeType: entry.mimeType,
    };
  }

  async writeFile(params: {
    channel: DriveChannel;
    runtimeId: string;
    filePath: string;
    content: Buffer;
  }): Promise<void> {
    const { store, normalizePath } = this.resolveVfs({
      channel: params.channel,
      runtimeId: params.runtimeId,
      targetPath: params.filePath,
    });
    const p = normalizePath(params.filePath);
    this.ensureParentDirs(store, p);
    store.set(p, {
      path: p,
      type: 'file',
      content: Buffer.from(params.content),
      modifiedAt: new Date().toISOString(),
      mimeType: guessMimeType(p),
    });
  }

  async writeFileStream(params: {
    channel: DriveChannel;
    runtimeId: string;
    filePath: string;
    stream: AsyncIterable<Buffer>;
    totalBytes?: number;
    chunkBytes?: number;
    signal?: AbortSignal;
    onProgress?: (info: {
      bytesTransferred: number;
      chunksCompleted: number;
      chunksTotal: number;
    }) => void;
  }): Promise<void> {
    this.resolveVfs({
      channel: params.channel,
      runtimeId: params.runtimeId,
      targetPath: params.filePath,
    });
    const chunkBytes = Math.max(1, params.chunkBytes ?? DEFAULT_UPLOAD_CHUNK_BYTES);
    const estimatedChunks =
      params.totalBytes && params.totalBytes > 0
        ? Math.max(1, Math.ceil(params.totalBytes / chunkBytes))
        : 0;

    const chunks: Buffer[] = [];
    let bytesTransferred = 0;
    let chunksCompleted = 0;
    let pendingBytes = 0;

    for await (const rawPiece of params.stream) {
      if (params.signal?.aborted) {
        const err = new Error('Transfer aborted');
        err.name = 'AbortError';
        throw err;
      }
      const piece = Buffer.isBuffer(rawPiece) ? rawPiece : Buffer.from(rawPiece);
      if (piece.length === 0) continue;
      chunks.push(piece);
      bytesTransferred += piece.length;
      pendingBytes += piece.length;
      while (pendingBytes >= chunkBytes) {
        pendingBytes -= chunkBytes;
        chunksCompleted += 1;
        params.onProgress?.({
          bytesTransferred: Math.min(bytesTransferred, chunksCompleted * chunkBytes),
          chunksCompleted,
          chunksTotal: Math.max(estimatedChunks, chunksCompleted),
        });
      }
    }

    if (params.signal?.aborted) {
      const err = new Error('Transfer aborted');
      err.name = 'AbortError';
      throw err;
    }

    await this.writeFile({
      channel: params.channel,
      runtimeId: params.runtimeId,
      filePath: params.filePath,
      content: Buffer.concat(chunks),
    });

    if (pendingBytes > 0 || chunksCompleted === 0) {
      chunksCompleted += 1;
    }
    params.onProgress?.({
      bytesTransferred,
      chunksCompleted,
      chunksTotal: Math.max(estimatedChunks, chunksCompleted),
    });
  }

  async extractArchive(params: {
    channel: DriveChannel;
    runtimeId: string;
    archivePath: string;
    targetDir: string;
    signal?: AbortSignal;
  }): Promise<{ extractedFiles: number }> {
    if (params.signal?.aborted) {
      const err = new Error('Transfer aborted');
      err.name = 'AbortError';
      throw err;
    }
    const archive = await this.readFile({
      channel: params.channel,
      runtimeId: params.runtimeId,
      filePath: params.archivePath,
    });
    const entries = extractTarGzBuffer(archive.buffer);
    for (const entry of entries) {
      if (params.signal?.aborted) {
        const err = new Error('Transfer aborted');
        err.name = 'AbortError';
        throw err;
      }
      const destPath = path.posix.join(params.targetDir, entry.relativePath);
      await this.writeFile({
        channel: params.channel,
        runtimeId: params.runtimeId,
        filePath: destPath,
        content: entry.content,
      });
    }
    await this.deletePath({
      channel: params.channel,
      runtimeId: params.runtimeId,
      targetPath: params.archivePath,
    });
    return { extractedFiles: entries.length };
  }

  async deletePath(params: {
    channel: DriveChannel;
    runtimeId: string;
    targetPath: string;
  }): Promise<void> {
    const { store, normalizePath } = this.resolveVfs({
      channel: params.channel,
      runtimeId: params.runtimeId,
      targetPath: params.targetPath,
    });
    const p = normalizePath(params.targetPath);
    const prefix = `${p}/`;
    for (const key of Array.from(store.keys())) {
      if (key === p || key.startsWith(prefix)) {
        store.delete(key);
      }
    }
  }

  async renamePath(params: {
    channel: DriveChannel;
    runtimeId: string;
    oldPath: string;
    newPath: string;
  }): Promise<void> {
    const safeOld = assertMutablePath(params.oldPath, '不允许重命名系统根目录或工作区根目录');
    const safeNew = assertSafeRemotePath(params.newPath, '非法的目标路径');
    assertValidEntryName(path.posix.basename(safeNew));

    const { store, normalizePath } = this.resolveVfs({
      channel: params.channel,
      runtimeId: params.runtimeId,
      targetPath: safeOld,
    });
    const src = normalizePath(safeOld);
    const dst = normalizePath(safeNew);
    const entry = store.get(src);
    if (!entry) {
      throw new ColabApiError('RUNTIME_NOT_FOUND', `Path not found: ${params.oldPath}`, 404);
    }
    if (src === dst) {
      return;
    }
    if (store.has(dst)) {
      throw new ColabApiError('VALIDATION_ERROR', '目标名称已存在', 409);
    }
    this.ensureParentDirs(store, dst);
    const nowIso = new Date().toISOString();
    store.delete(src);
    store.set(dst, {
      ...entry,
      path: dst,
      modifiedAt: nowIso,
      mimeType: entry.type === 'file' ? guessMimeType(dst) : 'inode/directory',
    });

    if (entry.type === 'directory') {
      const prefix = `${src}/`;
      for (const [key, child] of Array.from(store.entries())) {
        if (!key.startsWith(prefix)) continue;
        const nextChildPath = `${dst}/${key.slice(prefix.length)}`;
        store.delete(key);
        store.set(nextChildPath, {
          ...child,
          path: nextChildPath,
        });
      }
    }
  }

  async createDirectory(params: {
    channel: DriveChannel;
    runtimeId: string;
    dirPath: string;
  }): Promise<void> {
    const safePath = assertMutablePath(params.dirPath, '无效的目录路径');
    assertValidEntryName(path.posix.basename(safePath));
    const { store, normalizePath } = this.resolveVfs({
      channel: params.channel,
      runtimeId: params.runtimeId,
      targetPath: safePath,
    });
    const p = normalizePath(safePath);
    if (store.has(p)) {
      throw new ColabApiError('VALIDATION_ERROR', '同名文件或文件夹已存在', 409);
    }
    this.ensureParentDirs(store, p);
    store.set(p, {
      path: p,
      type: 'directory',
      content: Buffer.alloc(0),
      modifiedAt: new Date().toISOString(),
      mimeType: 'inode/directory',
    });
  }

  async openTerminalUpstream(
    runtimeId: string,
    handlers: { onOutput: (data: string) => void; onClose: () => void },
    options?: OpenTerminalUpstreamOptions,
  ): Promise<TerminalUpstreamHandle> {
    const state = this.runtimes.get(runtimeId);
    if (!state) {
      throw new ColabApiError('RUNTIME_NOT_FOUND', `Runtime ${runtimeId} not found`, 404);
    }

    let cwd = options?.initialCwd ?? '/content/workspace';
    let lineBuf = '';
    const prompt = () => `\x1b[32mroot@${state.record.endpoint}\x1b[0m:\x1b[34m${cwd}\x1b[0m# `;

    setTimeout(() => {
      handlers.onOutput(
        `\x1b[36mColabDeck Interactive Terminal (${state.record.accelerator} · Mock Runtime)\x1b[0m\r\n` +
          `Type 'help', 'nvidia-smi', 'ls', 'ps aux', or 'df -h'.\r\n` +
          prompt(),
      );
    }, 10);

    const runLine = (rawCmd: string) => {
      const cmd = rawCmd.trim();
      if (!cmd) {
        handlers.onOutput(prompt());
        return;
      }
      if (cmd === 'clear') {
        handlers.onOutput('\x1b[2J\x1b[H' + prompt());
        return;
      }
      if (cmd === 'pwd') {
        handlers.onOutput(`${cwd}\r\n${prompt()}`);
        return;
      }
      if (cmd === 'help') {
        handlers.onOutput(
          'Available mock commands: pwd, ls, nvidia-smi, df -h, ps aux, echo <text>, cat <file>, clear\r\n' +
            prompt(),
        );
        return;
      }
      if (cmd === 'nvidia-smi') {
        const spec = GPU_SPEC_TABLE[state.record.accelerator];
        const used = state.processes.reduce((s, p) => s + p.usedMemoryMb, 0);
        handlers.onOutput(
          `+-----------------------------------------------------------------------------+\r\n` +
            `| GPU 0: ${spec.name.padEnd(36)} | Mem: ${used}MiB / ${spec.vramGb * 1024}MiB |\r\n` +
            `+-----------------------------------------------------------------------------+\r\n` +
            prompt(),
        );
        return;
      }
      if (cmd === 'df -h') {
        handlers.onOutput(
          'Filesystem      Size  Used Avail Use% Mounted on\r\n' +
            `/dev/sda1       113G   28G   85G  25% /content\r\n` +
            (state.driveMounted ? 'drive           100G   14G   86G  14% /content/drive\r\n' : '') +
            prompt(),
        );
        return;
      }
      if (cmd === 'ps aux') {
        const lines = state.processes
          .map((p) => `root     ${String(p.pid).padEnd(6)} ${p.usedMemoryMb}MB  ${p.command}`)
          .join('\r\n');
        handlers.onOutput(`${lines}\r\n${prompt()}`);
        return;
      }
      if (cmd.startsWith('ls')) {
        const prefix = cwd === '/' ? '/' : `${cwd}/`;
        const names = Array.from(state.ssdFiles.keys())
          .filter((k) => k.startsWith(prefix))
          .map((k) => k.slice(prefix.length).split('/')[0])
          .filter((v, idx, arr) => v && arr.indexOf(v) === idx);
        handlers.onOutput(`${names.join('  ')}\r\n${prompt()}`);
        return;
      }
      if (cmd.startsWith('echo ')) {
        handlers.onOutput(`${cmd.slice(5)}\r\n${prompt()}`);
        return;
      }
      if (cmd.startsWith('cat ')) {
        const target = cmd.slice(4).trim();
        const full = target.startsWith('/') ? target : `${cwd}/${target}`;
        const file = state.ssdFiles.get(normalizeVfsPath(full));
        if (!file || file.type !== 'file') {
          handlers.onOutput(`cat: ${target}: No such file\r\n${prompt()}`);
        } else {
          handlers.onOutput(`${file.content.toString('utf8').replace(/\n/g, '\r\n')}\r\n${prompt()}`);
        }
        return;
      }
      if (cmd.startsWith('cd ')) {
        const next = cmd.slice(3).trim();
        cwd = next.startsWith('/') ? normalizeVfsPath(next) : normalizeVfsPath(`${cwd}/${next}`);
        handlers.onOutput(prompt());
        return;
      }

      handlers.onOutput(`[mock-bash] executed: ${cmd}\r\n${prompt()}`);
    };

    return {
      write: (data: string) => {
        for (const ch of data) {
          if (ch === '\r' || ch === '\n') {
            handlers.onOutput('\r\n');
            const cmd = lineBuf;
            lineBuf = '';
            runLine(cmd);
          } else if (ch === '\x03') {
            lineBuf = '';
            handlers.onOutput('^C\r\n' + prompt());
          } else if (ch === '\x7f' || ch === '\b') {
            if (lineBuf.length > 0) {
              lineBuf = lineBuf.slice(0, -1);
              handlers.onOutput('\b \b');
            }
          } else {
            lineBuf += ch;
            handlers.onOutput(ch);
          }
        }
      },
      resize: () => undefined,
      close: () => undefined,
    };
  }

  async executeCommand(
    runtimeId: string,
    params: { command: string; cwd?: string; timeoutMs?: number },
  ): Promise<BackgroundExecResult> {
    const state = this.runtimes.get(runtimeId);
    if (!state) {
      throw new ColabApiError('RUNTIME_NOT_FOUND', `Runtime ${runtimeId} not found`, 404);
    }
    const startedMs = Date.now();
    const cwd = normalizeVfsPath(params.cwd || '/content/workspace');
    const cmd = params.command.trim();

    let stdout = '';
    let stderr = '';
    let exitCode = 0;

    if (cmd === 'pwd') {
      stdout = `${cwd}\n`;
    } else if (cmd === 'nvidia-smi') {
      const spec = GPU_SPEC_TABLE[state.record.accelerator];
      const used = state.processes.reduce((s, p) => s + p.usedMemoryMb, 0);
      stdout =
        `+-----------------------------------------------------------------------------+\n` +
        `| GPU 0: ${spec.name.padEnd(36)} | Mem: ${used}MiB / ${spec.vramGb * 1024}MiB |\n` +
        `+-----------------------------------------------------------------------------+\n`;
    } else if (cmd === 'ps aux') {
      stdout =
        state.processes
          .map((p) => `root     ${String(p.pid).padEnd(6)} ${p.usedMemoryMb}MB  ${p.command}`)
          .join('\n') + '\n';
    } else if (cmd === 'df -h') {
      stdout =
        'Filesystem      Size  Used Avail Use% Mounted on\n' +
        '/dev/sda1       113G   28G   85G  25% /content\n' +
        (state.driveMounted ? 'drive           100G   14G   86G  14% /content/drive\n' : '');
    } else if (cmd.startsWith('ls')) {
      const arg = cmd.slice(2).trim().split(/\s+/).filter((a) => a && !a.startsWith('-'))[0];
      const targetDir = arg
        ? arg.startsWith('/')
          ? normalizeVfsPath(arg)
          : normalizeVfsPath(`${cwd}/${arg}`)
        : cwd;
      const entries = await this.listFiles({
        channel: targetDir.startsWith('/content/drive') ? 'runtime_drive' : 'runtime_ssd',
        runtimeId,
        dirPath: targetDir,
      });
      stdout = entries.map((e) => e.name).join('\n') + (entries.length ? '\n' : '');
    } else if (cmd.startsWith('cat ')) {
      const target = cmd.slice(4).trim();
      const full = target.startsWith('/')
        ? normalizeVfsPath(target)
        : normalizeVfsPath(`${cwd}/${target}`);
      try {
        const res = await this.readFile({
          channel: full.startsWith('/content/drive') ? 'runtime_drive' : 'runtime_ssd',
          runtimeId,
          filePath: full,
        });
        stdout = res.buffer.toString('utf8');
      } catch (err) {
        stderr = err instanceof Error ? err.message : `cat: ${target}: No such file\n`;
        exitCode = 1;
      }
    } else if (cmd.startsWith('echo ')) {
      stdout = `${cmd.slice(5)}\n`;
    } else if (cmd.startsWith('mkdir ')) {
      const target = cmd.replace(/^mkdir\s+(-p\s+)?/, '').trim();
      if (target) {
        const full = target.startsWith('/')
          ? normalizeVfsPath(target)
          : normalizeVfsPath(`${cwd}/${target}`);
        const { store, normalizePath } = this.resolveVfs({
          channel: full.startsWith('/content/drive') ? 'runtime_drive' : 'runtime_ssd',
          runtimeId,
          targetPath: full,
        });
        const norm = normalizePath(full);
        this.ensureParentDirs(store, `${norm}/placeholder`);
      }
    } else {
      stdout = `[mock-bash] executed: ${cmd}\n`;
    }

    return {
      runtimeId,
      command: params.command,
      cwd,
      exitCode,
      stdout,
      stderr,
      durationMs: Date.now() - startedMs,
    };
  }

  async archiveRemoteDir(params: {
    channel: DriveChannel;
    runtimeId: string;
    dirPath: string;
  }): Promise<Buffer> {
    const { store, normalizePath } = this.resolveVfs({
      channel: params.channel,
      runtimeId: params.runtimeId,
      targetPath: params.dirPath,
    });
    const normDir = normalizePath(params.dirPath);
    const prefix = normDir === '/' ? '/' : `${normDir}/`;
    const entries: Array<{ relativePath: string; content: Buffer }> = [];

    for (const [key, entry] of store.entries()) {
      if (entry.type === 'file' && key.startsWith(prefix)) {
        const rel = key.slice(prefix.length);
        if (rel) {
          entries.push({ relativePath: rel, content: entry.content });
        }
      }
    }

    entries.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    return buildTarGzBuffer(entries);
  }

  async stop(): Promise<void> {}
}
