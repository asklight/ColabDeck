import type { DriveCredentialManager } from '../auth/drive-credentials.js';
import type { DriveMountMethod, DriveMountTimings } from '@colab-deck/shared';
import { RCLONE_COMMON, RCLONE_FLUSH } from './rclone-mount.js';
import crypto from 'node:crypto';
import path from 'node:path';
import {
  REFERENCE_CCU_RATES,
  type AcceleratorModel,
  type BackgroundExecResult,
  type CcuInfo,
  type DriveChannel,
  type DriveEntry,
  type RuntimeInstance,
  type RuntimeOwnership,
  type RuntimeShape,
  type RuntimeSpecInfo,
  type RuntimeVariant,
  type SubscriptionTier,
  type TelemetrySnapshot,
} from '@colab-deck/shared';
import type { AccountManager } from '../auth/manager.js';
import { COLAB_RUNTIME_SCOPE } from '../auth/oauth.js';
import type { ColabDeckDb } from '../db/sqlite.js';
import { ColabApiError } from './errors.js';
import {
  type EphemeralAuthType,
  type HelperKernelManager,
  PERSISTENT_WORKSPACE_SETUP_PY,
} from './helper-kernel.js';
import { assertDeletablePath, assertMutablePath, assertSafeRemotePath, assertValidEntryName } from './path-guard.js';
import { ContentsDeleteError, ContentsHttpError, type RuntimeProxyClient } from './runtime-proxy.js';
import {
  createJupyterTerminalUpstream,
  createLiveColabTtyUpstream,
  type OpenTerminalUpstreamOptions,
  type TerminalUpstreamHandle,
} from './terminal-bridge.js';
import type { ColabV1Client } from './v1-client.js';
import type { ColabRuntimeRecord, ColabV2Client } from './v2-client.js';

export interface DiscoveredRuntimeRecord extends ColabRuntimeRecord {
  ownershipHint?: RuntimeOwnership;
}

export interface DriveMountCallbacks {
  onAuthRequired: (
    consentUrl: string,
    meta?: { fallbackFromRclone?: boolean; fallbackReason?: string },
  ) => void;
  onMounted: (method?: DriveMountMethod, durationMs?: number, timings?: DriveMountTimings) => void;
  onCancelled: () => void;
  onError: (message: string) => void;
}

export interface ColabBackendAdapter {
  readonly isMock: boolean;

  getUserInfo(accountId: string, activeAccelerators: AcceleratorModel[]): Promise<CcuInfo>;
  getSubscription?(accountId: string): Promise<SubscriptionTier>;
  listRuntimeSpecs(accountId: string): Promise<RuntimeSpecInfo[]>;
  listRuntimes(accountId: string): Promise<DiscoveredRuntimeRecord[]>;
  assignRuntime(
    accountId: string,
    params: {
      variant: RuntimeVariant;
      accelerator: AcceleratorModel;
      shape: RuntimeShape;
      requestId?: string;
    },
  ): Promise<ColabRuntimeRecord>;
  refreshRuntimeConnection(accountId: string, runtimeId: string): Promise<ColabRuntimeRecord>;
  deleteRuntime(
    accountId: string,
    runtimeId: string,
    proxyContext?: { baseUrl: string; proxyToken: string },
  ): Promise<void>;

  onRuntimeConnected?(runtime: RuntimeInstance, proxyToken: string): Promise<void>;
  onRuntimeTokenRefreshed?(runtimeId: string, baseUrl: string, proxyToken: string): Promise<void>;
  onRuntimeDisconnected?(runtimeId: string): Promise<void>;
  beforeManualRelease?(runtimeId: string): Promise<void>;

  getTelemetry(runtimeId: string, mode: 'baseline' | 'deep'): Promise<TelemetrySnapshot>;
  killProcess(runtimeId: string, pid: number, signal: 'SIGTERM' | 'SIGKILL'): Promise<void>;
  touchKeepAlive?(runtimeId: string): Promise<void>;

  mountDrive(runtimeId: string, callbacks: DriveMountCallbacks): Promise<'mounted' | 'auth_required'>;
  continueDriveAuth(runtimeId: string,options?:{silent?:boolean}): Promise<void>;
  cancelDriveAuth(runtimeId: string): Promise<void>;
  flushDrive?(runtimeId:string):Promise<void>;
  verifyWorkspace(runtimeId: string): Promise<{ driveMounted: boolean; workspaceReady: boolean }>;

  listFiles(params: {
    channel: DriveChannel;
    runtimeId: string;
    dirPath: string;
    query?: string;
  }): Promise<DriveEntry[]>;
  readFile(params: {
    channel: DriveChannel;
    runtimeId: string;
    filePath: string;
  }): Promise<{ buffer: Buffer; mimeType: string }>;
  readFileStream?(params:{runtimeId:string;channel:DriveChannel;filePath:string;signal?:AbortSignal}):AsyncIterable<Buffer>;
  writeFile(params: {
    channel: DriveChannel;
    runtimeId: string;
    filePath: string;
    content: Buffer;
  }): Promise<void>;
  writeFileStream(params: {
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
  }): Promise<void>;
  extractArchive(params: {
    channel: DriveChannel;
    runtimeId: string;
    archivePath: string;
    targetDir: string;
    signal?: AbortSignal;
  }): Promise<{ extractedFiles: number }>;
  deletePath(params: {
    channel: DriveChannel;
    runtimeId: string;
    targetPath: string;
  }): Promise<void>;
  renamePath(params: {
    channel: DriveChannel;
    runtimeId: string;
    oldPath: string;
    newPath: string;
  }): Promise<void>;
  createDirectory(params: {
    channel: DriveChannel;
    runtimeId: string;
    dirPath: string;
  }): Promise<void>;

  openTerminalUpstream(
    runtimeId: string,
    handlers: { onOutput: (data: string) => void; onClose: () => void },
    options?: OpenTerminalUpstreamOptions,
  ): Promise<TerminalUpstreamHandle>;

  executeCommand(
    runtimeId: string,
    params: { command: string; cwd?: string; timeoutMs?: number },
  ): Promise<BackgroundExecResult>;

  archiveRemoteDir(params: {
    channel: DriveChannel;
    runtimeId: string;
    dirPath: string;
  }): Promise<Buffer>;
}

interface PendingLiveDriveMount {
  accountId: string;
  endpoint: string;
  colabMsgId: number;
  authType: EphemeralAuthType;
  callbacks: DriveMountCallbacks;
  completionPromise: Promise<void>;
}

function isFallbackDeletableError(err: unknown): boolean {
  if (
    !(err instanceof ContentsDeleteError) &&
    !(err instanceof Error && err.name === 'ContentsDeleteError')
  ) {
    return false;
  }
  const status = (err as { status?: unknown }).status;
  return status === 400 || status === 500;
}

function isFallbackContentsError(err: unknown): boolean {
  if (!(err instanceof ContentsHttpError) && !(err instanceof Error && 'status' in err)) {
    return false;
  }
  const status = (err as { status?: unknown }).status;
  return status === 400 || status === 403 || status === 404 || status === 405 || status === 500;
}

function isPublicRuntimeQuotaError(err: unknown): boolean {
  return err instanceof ColabApiError &&
    err.code === 'INTERNAL_ERROR' &&
    /Application Default Credentials|quota project/i.test(err.message);
}

function isPublicRuntimeLookupError(err: unknown): boolean {
  if (isPublicRuntimeQuotaError(err)) return true;
  if (!(err instanceof ColabApiError)) return false;
  const status = typeof err.details?.status === 'number' ? err.details.status : err.httpStatus;
  return status === 400 || status === 404;
}

export class LiveColabAdapter implements ColabBackendAdapter {
  readonly isMock = false;
  private readonly db: ColabDeckDb;
  private readonly accounts: AccountManager;
  private readonly v1: ColabV1Client;
  private readonly v2: ColabV2Client;
  private readonly proxy: RuntimeProxyClient;
  private readonly kernels: HelperKernelManager;
  private readonly driveCredentials?: DriveCredentialManager;
  private readonly rcloneSessions = new Set<string>();
  private readonly pendingDriveMounts = new Map<string, PendingLiveDriveMount>();
  private runtimeAuthResolver?: (runtimeId: string) => {
    accountId: string;
    endpoint: string;
    baseUrl: string;
    proxyToken: string;
  } | null;

  constructor(deps: {
    db: ColabDeckDb;
    accounts: AccountManager;
    v1: ColabV1Client;
    v2: ColabV2Client;
    proxy: RuntimeProxyClient;
    kernels: HelperKernelManager;
    driveCredentials?: DriveCredentialManager;
  }) {
    this.db = deps.db;
    this.accounts = deps.accounts;
    this.v1 = deps.v1;
    this.v2 = deps.v2;
    this.proxy = deps.proxy;
    this.kernels = deps.kernels;
    this.driveCredentials = deps.driveCredentials;
  }

  setRuntimeAuthResolver(
    resolver: (runtimeId: string) => {
      accountId: string;
      endpoint: string;
      baseUrl: string;
      proxyToken: string;
    } | null,
  ): void {
    this.runtimeAuthResolver = resolver;
  }

  private getRuntimeProxyAuth(runtimeId: string): {
    accountId: string;
    endpoint: string;
    baseUrl: string;
    proxyToken: string;
  } {
    const resolved = this.runtimeAuthResolver?.(runtimeId);
    if (resolved) {
      return resolved;
    }
    const row = this.db.getManagedRuntimeRow(runtimeId);
    const proxyToken = this.db.getRuntimeProxyToken(runtimeId);
    if (!row || !proxyToken) {
      throw new ColabApiError('RUNTIME_NOT_FOUND', `Runtime ${runtimeId} not found`, 404);
    }
    return {
      accountId: row.account_id,
      endpoint: row.endpoint,
      baseUrl: row.base_url,
      proxyToken,
    };
  }

  private async getRuntimeAccessToken(accountId: string): Promise<string> {
    const account = this.accounts.getAccount(accountId);
    if (account && account.scopes.length > 0 && !account.scopes.includes(COLAB_RUNTIME_SCOPE)) {
      const message = '此账号需要重新授权 Colab Runtime 权限（cloud-platform scope），请重新登录 Google 账号';
      this.accounts.requireReauthentication(accountId, message);
      throw new ColabApiError('REAUTH_REQUIRED', message, 401, { accountId });
    }
    return this.accounts.getValidAccessToken(accountId);
  }

  async getUserInfo(accountId: string, activeAccelerators: AcceleratorModel[]): Promise<CcuInfo> {
    const token = await this.accounts.getValidAccessToken(accountId);
    try {
      return await this.v1.getUserInfo(token, activeAccelerators);
    } catch (err) {
      if (!(err instanceof ColabApiError) || err.code !== 'REAUTH_REQUIRED') throw err;
      const refreshed = await this.accounts.getValidAccessToken(accountId, true);
      return this.v1.getUserInfo(refreshed, activeAccelerators);
    }
  }

  async getSubscription(accountId: string): Promise<SubscriptionTier> {
    const token = await this.getRuntimeAccessToken(accountId);
    try {
      return await this.v1.getSubscription(token);
    } catch (legacyClientError) {
      // Keep the Public API fallback for accounts whose OAuth client is
      // allowlisted for colaboratory.googleapis.com.
      try {
        return await this.v2.getSubscription(token);
      } catch {
        throw legacyClientError;
      }
    }
  }

  async listRuntimeSpecs(accountId: string): Promise<RuntimeSpecInfo[]> {
    const token = await this.getRuntimeAccessToken(accountId);
    try {
      return await this.v2.listRuntimeSpecs(token);
    } catch (err) {
      if (!isPublicRuntimeQuotaError(err)) throw err;
      // The tunnel API has no separate specs endpoint. The CCU response still
      // provides the account's eligible accelerator list for the UI.
      const eligible = this.accounts.getAccount(accountId)?.ccu?.eligibleAccelerators ?? ['CPU'];
      const labels: Record<AcceleratorModel, string> = {
        A100: 'NVIDIA A100-SXM4 (40GB)',
        L4: 'NVIDIA L4 (24GB)',
        T4: 'NVIDIA Tesla T4 (16GB)',
        V5E1: 'Google Cloud TPU v5e-1',
        V28: 'Google Cloud TPU v2-8',
        CPU: 'Standard CPU Runtime',
      };
      const vram: Record<AcceleratorModel, number> = { A100: 40, L4: 24, T4: 16, V5E1: 16, V28: 64, CPU: 0 };
      return eligible.map((accelerator) => ({
        variant: accelerator === 'CPU' ? 'DEFAULT' : accelerator === 'V5E1' || accelerator === 'V28' ? 'TPU' : 'GPU',
        accelerator,
        availableShapes: ['SHAPE_STANDARD'],
        estimatedCcuPerHour: REFERENCE_CCU_RATES[accelerator],
        vramGb: vram[accelerator],
        label: labels[accelerator],
      }));
    }
  }

  async listRuntimes(accountId: string): Promise<DiscoveredRuntimeRecord[]> {
    const token = await this.getRuntimeAccessToken(accountId);
    try {
      return await this.v2.listRuntimes(token);
    } catch (err) {
      if (!isPublicRuntimeQuotaError(err)) throw err;
      return this.v2.listRuntimesViaTunnel(token);
    }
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
    const token = await this.getRuntimeAccessToken(accountId);
    try {
      return await this.v2.assignRuntime(token, params);
    } catch (err) {
      if (!isPublicRuntimeQuotaError(err)) throw err;
      return this.v2.assignRuntimeViaTunnel(token, params);
    }
  }

  async refreshRuntimeConnection(
    accountId: string,
    runtimeId: string,
  ): Promise<ColabRuntimeRecord> {
    const token = await this.getRuntimeAccessToken(accountId);
    try {
      return await this.v2.getRuntime(token, runtimeId);
    } catch (err) {
      if (!isPublicRuntimeLookupError(err)) throw err;
      const endpoint = this.db.getManagedRuntimeRow(runtimeId)?.endpoint || runtimeId;
      return this.v2.refreshRuntimeViaTunnel(token, endpoint);
    }
  }

  async deleteRuntime(
    accountId: string,
    runtimeId: string,
    proxyContext?: { baseUrl: string; proxyToken: string },
  ): Promise<void> {
    const token = await this.getRuntimeAccessToken(accountId);
    this.rcloneSessions.delete(runtimeId);
    await this.kernels.close(runtimeId);
    const endpoint = this.db.getManagedRuntimeRow(runtimeId)?.endpoint
      || this.runtimeAuthResolver?.(runtimeId)?.endpoint;
    // Tunnel assignments use the endpoint as the ID. A public allowMissing
    // delete can acknowledge an unknown ID without releasing that assignment.
    if (endpoint === runtimeId) {
      await this.v2.deleteRuntimeViaTunnel(token, endpoint);
      return;
    }
    try {
      await this.v2.deleteRuntime(token, runtimeId, proxyContext);
    } catch (err) {
      if (!isPublicRuntimeLookupError(err)) throw err;
      await this.v2.deleteRuntimeViaTunnel(token, endpoint || runtimeId);
    }
  }

  async onRuntimeConnected(runtime: RuntimeInstance, proxyToken: string): Promise<void> {
    const session = this.kernels.getOrCreate(runtime.id, runtime.baseUrl, proxyToken);
    await session.ensureConnected().catch(() => undefined);
    if (!session.isBusy?.()) void session.disableTmuxStatusBar().catch(() => undefined);
  }

  async onRuntimeTokenRefreshed(
    runtimeId: string,
    baseUrl: string,
    proxyToken: string,
  ): Promise<void> {
    await this.kernels.updateProxyToken(runtimeId, proxyToken, baseUrl);
  }

  async onRuntimeDisconnected(runtimeId: string): Promise<void> {
    this.pendingDriveMounts.delete(runtimeId);
    await this.kernels.close(runtimeId);
  }

  async getTelemetry(runtimeId: string, mode: 'baseline' | 'deep'): Promise<TelemetrySnapshot> {
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(runtimeId);
    const baseline = await this.proxy.getResources(baseUrl, proxyToken);

    let gpus = baseline.gpuName
      ? [
          {
            index: 0,
            name: baseline.gpuName,
            uuid: `gpu-${runtimeId}-0`,
            utilizationGpuPct: baseline.gpuUtilizationPct ?? 0,
            memoryUsedMb: baseline.gpuMemoryUsedMb ?? 0,
            memoryTotalMb: baseline.gpuMemoryTotalMb ?? 0,
            temperatureC: 0,
            powerDrawW: 0,
            powerLimitW: 0,
            clockSmMhz: 0,
          },
        ]
      : [];
    let processes: TelemetrySnapshot['processes'] = [];
    let resolvedMode: TelemetrySnapshot['source'] = 'baseline';
    let hasActiveWorkload = Boolean(
      baseline.gpuUtilizationPct !== undefined && baseline.gpuUtilizationPct > 5,
    );

    if (mode === 'deep' && !this.kernels.get?.(runtimeId)?.isBusy?.()) {
      try {
        const kernel = this.kernels.getOrCreate(runtimeId, baseUrl, proxyToken);
        if (!kernel.isBusy?.()) {
          const deep = await kernel.collectDeepTelemetry();
          if (deep.gpus.length > 0) {
            gpus = deep.gpus;
          }
          processes = deep.processes;
          hasActiveWorkload = deep.hasActiveWorkload;
          resolvedMode = 'deep';
        }
      } catch {
        // Fall back gracefully to baseline
      }
    }

    return {
      runtimeId,
      timestamp: new Date().toISOString(),
      ramUsedMb: baseline.ramUsedMb,
      ramTotalMb: baseline.ramTotalMb,
      diskUsedGb: baseline.diskUsedGb,
      diskTotalGb: baseline.diskTotalGb,
      gpus,
      processes,
      source: resolvedMode,
      hasActiveWorkload,
    };
  }

  async touchKeepAlive(runtimeId: string): Promise<void> {
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(runtimeId);
    const kernel = this.kernels.getOrCreate(runtimeId, baseUrl, proxyToken);
    await kernel.touchKeepAlive();
  }

  async killProcess(
    runtimeId: string,
    pid: number,
    signal: 'SIGTERM' | 'SIGKILL',
  ): Promise<void> {
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(runtimeId);
    const kernel = this.kernels.getOrCreate(runtimeId, baseUrl, proxyToken);
    await kernel.killProcess(pid, signal);
  }

  async mountDrive(
    runtimeId: string,
    callbacks: DriveMountCallbacks,
  ): Promise<'mounted' | 'auth_required'> {
    const { accountId, endpoint, baseUrl, proxyToken } = this.getRuntimeProxyAuth(runtimeId);
    const kernel = this.kernels.getOrCreate(runtimeId, baseUrl, proxyToken);
    const started = Date.now();
    const unlock = kernel.acquirePriorityLock?.() ?? (() => {});
    let fallbackReason: string | undefined;
    try {
      // Only instances provisioned by this installation may receive a reusable token.
      const row = this.db.getManagedRuntimeRow(runtimeId);
      if (this.driveCredentials && row && row.account_id === accountId) {
        const [resolved] = await Promise.all([
          this.driveCredentials.resolveForMount(accountId).catch(() => {
            fallbackReason = '云盘凭据不可用，请检查绑定或重新授权';
            return null;
          }),
          kernel.ensureConnected?.(),
        ]);
        if (resolved) {
          if (this.db.getManagedRuntimeRow(runtimeId)?.account_id !== accountId) {
            throw new Error('Runtime ownership changed during mount');
          }
          const binding = this.db.resolveDriveCredentialForAccount(accountId);
          if (!binding || binding.summary.id !== resolved.credentialId || binding.payload.rcloneSectionIni !== resolved.rcloneIni) {
            throw new Error('Drive binding changed during mount');
          }
          this.rcloneSessions.add(runtimeId);
          const result = await kernel.mountDriveWithRclone(resolved.rcloneIni, resolved.credentialId);
          if (result.ok) {
            const totalMs = Date.now() - started;
            const timings = { ...result.timingsMs, totalMs, kernelMs: Math.max(0, totalMs - result.timingsMs.totalMs) };
            callbacks.onMounted(result.method, totalMs, timings);
            return 'mounted';
          }
          if (result.blocked) throw new Error('无法安全切换挂载方式，已保留工作区和实例。' + result.code);
          this.rcloneSessions.delete(runtimeId);
          fallbackReason = 'rclone 挂载失败（' + result.code + '），已切换至官方授权';
          if (result.code === 'INVALID_GRANT') {
            this.driveCredentials.markCredentialError(resolved.credentialId, fallbackReason);
          }
        }
      }
    } finally {
      unlock();
    }

    const authMeta = fallbackReason ? { fallbackFromRclone: true, fallbackReason } : undefined;
    const mountScript = [
      'import os',
      'from google.colab import drive',
      'if os.path.ismount("/content/drive/MyDrive"): raise RuntimeError("Another Drive is mounted")',
      'drive.mount("/content/drive", force_remount=False, timeout_ms=180000)',
      PERSISTENT_WORKSPACE_SETUP_PY,
      'print("WS_READY" if _colabdeck_setup_workspace() else "WS_SKIP")',
    ].join('\n');

    return new Promise<'mounted' | 'auth_required'>((resolve, reject) => {
      let settled = false;
      let resolveCompletion!: () => void;
      let rejectCompletion!: (err: Error) => void;
      const completionPromise = new Promise<void>((res, rej) => {
        resolveCompletion = res;
        rejectCompletion = rej;
      });
      completionPromise.catch(() => undefined);

      kernel
        .executePython(mountScript, {
          timeoutMs: 210_000,
          onColabAuthRequest: async (colabMsgId, authType) => {
            try {
              const accessToken = await this.accounts.getValidAccessToken(accountId);
              const prop = await this.v1.enableCredentialPropagation({
                accessToken,
                endpoint,
                authType,
                dryRun: true,
              });

              if (!prop.consentRequired) {
                const propagated = await this.v1.enableCredentialPropagation({
                  accessToken,
                  endpoint,
                  authType,
                  dryRun: false,
                });
                if (propagated.consentRequired) {
                  this.pendingDriveMounts.set(runtimeId, {
                    accountId,
                    endpoint,
                    colabMsgId,
                    authType,
                    callbacks,
                    completionPromise,
                  });
                  callbacks.onAuthRequired(propagated.consentUrl || '', authMeta);
                  if (!settled) {
                    settled = true;
                    resolve('auth_required');
                  }
                  return;
                }
                kernel.sendColabInputReply(colabMsgId);
                return;
              }

              this.pendingDriveMounts.set(runtimeId, {
                accountId,
                endpoint,
                colabMsgId,
                authType,
                callbacks,
                completionPromise,
              });
              callbacks.onAuthRequired(prop.consentUrl || '', authMeta);
              if (!settled) {
                settled = true;
                resolve('auth_required');
              }
            } catch (err) {
              const errorObj = err instanceof Error ? err : new Error(String(err));
              try {
                kernel.sendColabInputReply(colabMsgId, { error: errorObj.message });
              } catch {
                // Ignore if kernel socket closed
              }
              callbacks.onError(errorObj.message);
              rejectCompletion(errorObj);
              if (!settled) {
                settled = true;
                reject(errorObj);
              }
            }
          },
        })
        .then((res) => {
          this.pendingDriveMounts.delete(runtimeId);
          if (res.error) {
            const detail = res.stderr.trim()
              ? `${res.error} (${res.stderr.trim().slice(0, 300)})`
              : res.error;
            const err = new Error(detail);
            callbacks.onError(detail);
            rejectCompletion(err);
            if (!settled) {
              settled = true;
              reject(err);
            }
            return;
          }
          if (this.db.getManagedRuntimeRow(runtimeId)) {
            this.db.updateRuntimeDriveMounted(runtimeId, true);
          }
          const totalMs = Date.now() - started;
          callbacks.onMounted('dfs_ephemeral', totalMs, {totalMs});
          resolveCompletion();
          if (!settled) {
            settled = true;
            resolve('mounted');
          }
        })
        .catch((err) => {
          this.pendingDriveMounts.delete(runtimeId);
          const errorObj = err instanceof Error ? err : new Error(String(err));
          callbacks.onError(errorObj.message);
          rejectCompletion(errorObj);
          if (!settled) {
            settled = true;
            reject(errorObj);
          }
        });
    });
  }

  async continueDriveAuth(runtimeId: string,options?:{silent?:boolean}): Promise<void> {
    const pending = this.pendingDriveMounts.get(runtimeId);
    if (!pending) {
      throw new ColabApiError('VALIDATION_ERROR', 'No pending Drive consent for this runtime', 400);
    }
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(runtimeId);
    const kernel = this.kernels.getOrCreate(runtimeId, baseUrl, proxyToken);
    const accessToken = await this.accounts.getValidAccessToken(pending.accountId);
    const res = await this.v1.enableCredentialPropagation({
      accessToken,
      endpoint: pending.endpoint,
      authType: pending.authType,
      dryRun: false,
    });
    if (res.consentRequired) {
      if(!options?.silent)pending.callbacks.onAuthRequired(res.consentUrl || '');
      throw new ColabApiError(
        'DRIVE_CONSENT_REQUIRED',
        'Google Drive 授权尚未完成，请先在浏览器中点击“允许”后再继续',
        400,
      );
    }
    kernel.sendColabInputReply(pending.colabMsgId);
    await pending.completionPromise;
  }

  async verifyWorkspace(runtimeId: string): Promise<{ driveMounted: boolean; workspaceReady: boolean }> {
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(runtimeId);
    const kernel = this.kernels.getOrCreate(runtimeId, baseUrl, proxyToken);
    const result = await kernel.executePython(`${PERSISTENT_WORKSPACE_SETUP_PY}
root = _cd_drive_probe()
target = os.path.join(root, 'ColabDeck', 'workspace')
print(json.dumps({'driveMounted': True, 'workspaceReady': os.path.islink('/content/workspace') and os.path.realpath('/content/workspace') == os.path.realpath(target)}))`, { timeoutMs: 30000 });
    if (result.error) throw new Error(result.error);
    const line = result.stdout.trim().split(/\r?\n/).at(-1);
    const state = JSON.parse(line || '{}');
    if (state.driveMounted !== true) throw new Error('Drive verification failed');
    return { driveMounted: true, workspaceReady: state.workspaceReady === true };
  }

  async flushDrive(runtimeId: string, rcloneOnly = false): Promise<void> {
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(runtimeId);
    const kernel = this.kernels.getOrCreate(runtimeId, baseUrl, proxyToken);
    const script = RCLONE_COMMON + RCLONE_FLUSH + '\n_flush_managed_mount(' + (rcloneOnly ? 'True' : 'False') + ')';
    const result = await kernel.executePython(script, { timeoutMs: 180_000 });
    if (result.error || !result.stdout.includes('COLABDECK_DRIVE_FLUSHED')) {
      throw new Error('Drive 写回未确认，已阻止释放实例。请检查上传队列和缓存后重试。');
    }
    this.rcloneSessions.delete(runtimeId);
    this.db.updateRuntimeDriveMounted(runtimeId, false);
  }

  async beforeManualRelease(runtimeId: string): Promise<void> {
    if (this.rcloneSessions.has(runtimeId) || this.db.getManagedRuntimeRow(runtimeId)?.drive_mounted) {
      await this.flushDrive(runtimeId, true);
    }
  }

  async cancelDriveAuth(runtimeId: string): Promise<void> {
    const pending = this.pendingDriveMounts.get(runtimeId);
    if (!pending) return;
    this.pendingDriveMounts.delete(runtimeId);
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(runtimeId);
    const kernel = this.kernels.getOrCreate(runtimeId, baseUrl, proxyToken);
    try {
      kernel.sendColabInputReply(pending.colabMsgId, { error: 'cancelled' });
    } catch {
      // Ignore if kernel WebSocket closed
    }
    pending.callbacks.onCancelled();
  }

  private normalizeContentsPath(_channel: DriveChannel, p: string): string {
    return p.replace(/^\/+/, '');
  }

  async listFiles(params: {
    channel: DriveChannel;
    runtimeId: string;
    dirPath: string;
    query?: string;
  }): Promise<DriveEntry[]> {
    if (!params.runtimeId) {
      throw new ColabApiError('VALIDATION_ERROR', 'runtimeId is required for runtime file listing', 400);
    }
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(params.runtimeId);
    const items = await this.proxy.listContents(
      baseUrl,
      proxyToken,
      this.normalizeContentsPath(params.channel, params.dirPath),
    );
    if (!params.query) return items;
    const lower = params.query.toLowerCase();
    return items.filter((item) => item.name.toLowerCase().includes(lower));
  }

  async readFile(params: {
    channel: DriveChannel;
    runtimeId: string;
    filePath: string;
  }): Promise<{ buffer: Buffer; mimeType: string }> {
    if (!params.runtimeId) {
      throw new ColabApiError('VALIDATION_ERROR', 'runtimeId is required', 400);
    }
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(params.runtimeId);
    return this.proxy.readFile(
      baseUrl,
      proxyToken,
      this.normalizeContentsPath(params.channel, params.filePath),
    );
  }

  async writeFile(params: {
    channel: DriveChannel;
    runtimeId: string;
    filePath: string;
    content: Buffer;
  }): Promise<void> {
    if (!params.runtimeId) {
      throw new ColabApiError('VALIDATION_ERROR', 'runtimeId is required', 400);
    }
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(params.runtimeId);
    await this.proxy.writeFile(
      baseUrl,
      proxyToken,
      this.normalizeContentsPath(params.channel, params.filePath),
      params.content,
    );
  }

  async *readFileStream(params:{runtimeId:string;channel:DriveChannel;filePath:string;signal?:AbortSignal}):AsyncIterable<Buffer> {
    const {baseUrl,proxyToken}=this.getRuntimeProxyAuth(params.runtimeId);
    yield* this.proxy.readFileStream(baseUrl,proxyToken,this.normalizeContentsPath(params.channel,params.filePath),params.signal);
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
    if (!params.runtimeId) {
      throw new ColabApiError('VALIDATION_ERROR', 'runtimeId is required', 400);
    }
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(params.runtimeId);
    const targetAbsPath = assertSafeRemotePath(params.filePath);
    const contentsPath = this.normalizeContentsPath(params.channel, targetAbsPath);
    await this.proxy.writeFileStream(
      baseUrl,
      proxyToken,
      contentsPath,
      params.stream,
      {
        totalBytes: params.totalBytes,
        chunkBytes: params.chunkBytes,
        signal: params.signal,
        onProgress: params.onProgress,
        stagingFallback: {
          getTempPath: () => `/tmp/.colabdeck_put_${crypto.randomUUID()}.part`,
          finalize: async (tempPath, targetPath) => {
            const kernel = this.kernels.getOrCreate(params.runtimeId, baseUrl, proxyToken);
            const resolvedDst = targetPath.startsWith('/content/')
              ? targetPath
              : targetAbsPath;
            await kernel.moveFile({ srcPath: tempPath, dstPath: resolvedDst });
          },
          cleanup: async (tempPath) => {
            await this.proxy.deletePath(baseUrl, proxyToken, tempPath.replace(/^\/+/, ''));
          },
        },
      },
    );
  }

  async extractArchive(params: {
    channel: DriveChannel;
    runtimeId: string;
    archivePath: string;
    targetDir: string;
    signal?: AbortSignal;
  }): Promise<{ extractedFiles: number }> {
    if (!params.runtimeId) {
      throw new ColabApiError('VALIDATION_ERROR', 'runtimeId is required', 400);
    }
    if (params.signal?.aborted) {
      const err = new Error('Transfer aborted');
      err.name = 'AbortError';
      throw err;
    }
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(params.runtimeId);
    const contentsPath = this.normalizeContentsPath(params.channel, params.archivePath);
    const archiveName = path.posix.basename(params.archivePath);
    const archiveCandidates = Array.from(
      new Set([
        params.archivePath,
        `/${contentsPath}`,
        `/content/${contentsPath}`,
        path.posix.join(params.targetDir, archiveName),
      ]),
    );
    const kernel = this.kernels.getOrCreate(params.runtimeId, baseUrl, proxyToken);
    try {
      return await kernel.extractTarGzArchive({
        archiveCandidates,
        targetDir: params.targetDir,
        timeoutMs: 300_000,
      });
    } catch (err) {
      await this.proxy.deletePath(baseUrl, proxyToken, contentsPath).catch(() => undefined);
      throw err;
    }
  }

  async deletePath(params: {
    channel: DriveChannel;
    runtimeId: string;
    targetPath: string;
  }): Promise<void> {
    if (!params.runtimeId) {
      throw new ColabApiError('VALIDATION_ERROR', 'runtimeId is required', 400);
    }
    const safeTarget = assertDeletablePath(params.targetPath);
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(params.runtimeId);
    const contentsPath = this.normalizeContentsPath(params.channel, safeTarget);
    try {
      await this.proxy.deletePath(baseUrl, proxyToken, contentsPath);
    } catch (err) {
      if (isFallbackDeletableError(err)) {
        const fallbackCandidates = Array.from(
          new Set([
            safeTarget,
            `/${contentsPath}`,
            ...(contentsPath.startsWith('content/') ? [] : [`/content/${contentsPath}`]),
          ]),
        );
        const kernel = this.kernels.getOrCreate(params.runtimeId, baseUrl, proxyToken);
        await kernel.deletePathRecursive({
          targetPath: safeTarget,
          fallbackCandidates,
          timeoutMs: 60_000,
        });
        return;
      }
      throw err;
    }
  }

  async renamePath(params: {
    channel: DriveChannel;
    runtimeId: string;
    oldPath: string;
    newPath: string;
  }): Promise<void> {
    if (!params.runtimeId) {
      throw new ColabApiError('VALIDATION_ERROR', 'runtimeId is required', 400);
    }
    const safeOld = assertMutablePath(params.oldPath, '不允许重命名系统根目录或工作区根目录');
    const safeNew = assertSafeRemotePath(params.newPath, '非法的目标路径');
    assertValidEntryName(path.posix.basename(safeNew));
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(params.runtimeId);
    const contentsOld = this.normalizeContentsPath(params.channel, safeOld);
    const contentsNew = this.normalizeContentsPath(params.channel, safeNew);
    try {
      await this.proxy.renamePath(baseUrl, proxyToken, contentsOld, contentsNew);
    } catch (err) {
      if (err instanceof ContentsHttpError && err.status === 409) {
        throw new ColabApiError('VALIDATION_ERROR', '目标名称已存在', 409);
      }
      if (isFallbackContentsError(err)) {
        const fallbackOldCandidates = Array.from(
          new Set([
            safeOld,
            `/${contentsOld}`,
            ...(contentsOld.startsWith('content/') ? [] : [`/content/${contentsOld}`]),
          ]),
        );
        const kernel = this.kernels.getOrCreate(params.runtimeId, baseUrl, proxyToken);
        await kernel.renamePath({
          oldPath: safeOld,
          newPath: safeNew,
          fallbackOldCandidates,
          timeoutMs: 30_000,
        });
        return;
      }
      throw err;
    }
  }

  async createDirectory(params: {
    channel: DriveChannel;
    runtimeId: string;
    dirPath: string;
  }): Promise<void> {
    if (!params.runtimeId) {
      throw new ColabApiError('VALIDATION_ERROR', 'runtimeId is required', 400);
    }
    const safePath = assertMutablePath(params.dirPath, '无效的目录路径');
    assertValidEntryName(path.posix.basename(safePath));
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(params.runtimeId);
    const contentsPath = this.normalizeContentsPath(params.channel, safePath);
    try {
      await this.proxy.createDirectory(baseUrl, proxyToken, contentsPath);
    } catch (err) {
      if (err instanceof ContentsHttpError && err.status === 409) {
        throw new ColabApiError('VALIDATION_ERROR', '同名文件或文件夹已存在', 409);
      }
      if (isFallbackContentsError(err)) {
        const kernel = this.kernels.getOrCreate(params.runtimeId, baseUrl, proxyToken);
        await kernel.createDirectory({ targetPath: safePath, timeoutMs: 30_000 });
        return;
      }
      throw err;
    }
  }

  async openTerminalUpstream(
    runtimeId: string,
    handlers: { onOutput: (data: string) => void; onClose: () => void },
    options?: OpenTerminalUpstreamOptions,
  ): Promise<TerminalUpstreamHandle> {
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(runtimeId);
    const kernel = this.kernels.getOrCreate(runtimeId, baseUrl, proxyToken);

    if (options?.ephemeral) {
      try {
        return await createJupyterTerminalUpstream({
          baseUrl,
          proxyToken,
          cwd: options.initialCwd,
          handlers,
        });
      } catch {
        // Fallback to /colab/tty with tmux client isolation if Jupyter Terminado is disabled
      }

      const beforeTtys = (await kernel.listTmuxClients().catch(() => [])).map((c) => c.tty);
      let gateOpen = false;
      const bufferedOutput: string[] = [];
      const gatedHandlers = {
        onOutput: (data: string) => {
          if (gateOpen) {
            handlers.onOutput(data);
          } else {
            bufferedOutput.push(data);
          }
        },
        onClose: handlers.onClose,
      };

      const upstream = await createLiveColabTtyUpstream({
        baseUrl,
        proxyToken,
        handlers: gatedHandlers,
      });

      const safeSessionName = `colabdeck_${(options.sessionId ?? Date.now().toString(36))
        .replace(/[^a-zA-Z0-9_-]/g, '_')
        .slice(0, 40)}`;
      let isolated = false;
      try {
        isolated = await Promise.race([
          kernel
            .isolateTmuxClient({
              beforeTtys,
              sessionName: safeSessionName,
              cwd: options.initialCwd,
            })
            .catch(() => false),
          new Promise<boolean>((resolve) => {
            const t = setTimeout(() => resolve(false), 2200);
            t.unref?.();
          }),
        ]);
      } finally {
        if (isolated) {
          bufferedOutput.length = 0;
          gateOpen = true;
        } else {
          gateOpen = true;
          for (const chunk of bufferedOutput.splice(0)) {
            handlers.onOutput(chunk);
          }
        }
        void kernel.disableTmuxStatusBar().catch(() => undefined);
      }

      if (!isolated) {
        return upstream;
      }

      return {
        write: upstream.write,
        resize: upstream.resize,
        close: () => {
          upstream.close();
          void kernel.killTmuxSession(safeSessionName).catch(() => undefined);
        },
      };
    }

    if (!kernel.isBusy?.()) {
      await Promise.race([
        kernel.disableTmuxStatusBar().catch(() => undefined),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 1200);
          t.unref?.();
        }),
      ]);
    }

    const upstream = await createLiveColabTtyUpstream({ baseUrl, proxyToken, handlers });
    const scheduleTmuxCleanup = (delayMs: number, retriesLeft: number) => {
      const timer = setTimeout(() => {
        if (kernel.isBusy?.()) {
          if (retriesLeft > 0) {
            scheduleTmuxCleanup(3000, retriesLeft - 1);
          }
          return;
        }
        void kernel.disableTmuxStatusBar().catch(() => undefined);
      }, delayMs);
      timer.unref?.();
    };
    scheduleTmuxCleanup(kernel.isBusy?.() ? 3500 : 1200, 3);
    return upstream;
  }

  async executeCommand(
    runtimeId: string,
    params: { command: string; cwd?: string; timeoutMs?: number },
  ): Promise<BackgroundExecResult> {
    if (!runtimeId) {
      throw new ColabApiError('VALIDATION_ERROR', 'runtimeId is required', 400);
    }
    const startedMs = Date.now();
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(runtimeId);
    const kernel = this.kernels.getOrCreate(runtimeId, baseUrl, proxyToken);
    const timeoutMs = Math.max(1000, Math.min(300_000, params.timeoutMs ?? 30_000));
    const timeoutSec = Math.max(1, Math.floor(timeoutMs / 1000));
    const requestedCwd = params.cwd || '/content/workspace';
    const marker = '__COLABDECK_EXEC_JSON__:';

    const script = `
import json, os, subprocess

requested_cwd = ${JSON.stringify(requestedCwd)}
cmd = ${JSON.stringify(params.command)}
timeout_sec = ${timeoutSec}
marker = ${JSON.stringify(marker)}

actual_cwd = requested_cwd if os.path.isdir(requested_cwd) else ("/content" if os.path.isdir("/content") else os.getcwd())

try:
    proc = subprocess.run(
        ["bash", "-lc", cmd],
        cwd=actual_cwd,
        capture_output=True,
        text=True,
        timeout=timeout_sec,
        errors="replace",
    )
    payload = {
        "ok": True,
        "cwd": actual_cwd,
        "exitCode": proc.returncode,
        "stdout": proc.stdout,
        "stderr": proc.stderr,
    }
except subprocess.TimeoutExpired as exc:
    def _to_str(val):
        if val is None:
            return ""
        if isinstance(val, bytes):
            return val.decode("utf-8", errors="replace")
        return str(val)
    payload = {
        "ok": True,
        "cwd": actual_cwd,
        "exitCode": 124,
        "stdout": _to_str(exc.stdout),
        "stderr": _to_str(exc.stderr) + f"\\n[ColabDeck] Command timed out after {timeout_sec}s",
    }
except Exception as exc:
    payload = {
        "ok": False,
        "cwd": actual_cwd,
        "exitCode": 1,
        "stdout": "",
        "stderr": str(exc),
    }

print(marker + json.dumps(payload, ensure_ascii=False))
`;

    const res = await kernel.executePython(script, { timeoutMs: timeoutMs + 10_000 });
    const lines = res.stdout.split(/\r?\n/);
    const markerLine = [...lines].reverse().find((l) => l.startsWith(marker));
    if (!markerLine) {
      throw new ColabApiError(
        'INTERNAL_ERROR',
        res.error || res.stderr || 'Background command execution produced no result',
        500,
      );
    }
    const parsed = JSON.parse(markerLine.slice(marker.length)) as {
      ok: boolean;
      cwd: string;
      exitCode: number;
      stdout: string;
      stderr: string;
    };
    return {
      runtimeId,
      command: params.command,
      cwd: parsed.cwd || requestedCwd,
      exitCode: parsed.exitCode,
      stdout: parsed.stdout || '',
      stderr: parsed.stderr || '',
      durationMs: Date.now() - startedMs,
    };
  }

  async archiveRemoteDir(params: {
    channel: DriveChannel;
    runtimeId: string;
    dirPath: string;
  }): Promise<Buffer> {
    if (!params.runtimeId) {
      throw new ColabApiError('VALIDATION_ERROR', 'runtimeId is required', 400);
    }
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(params.runtimeId);
    const kernel = this.kernels.getOrCreate(params.runtimeId, baseUrl, proxyToken);
    const cleanDir =
      params.channel === 'runtime_drive' && !params.dirPath.startsWith('/content/drive')
        ? `/content/drive/${params.dirPath.replace(/^\/+/, '')}`
        : params.dirPath;
    const tmpName = `.colabdeck-dl-${crypto.randomUUID()}.tar.gz`;
    const tmpAbsPath = `/tmp/${tmpName}`;
    const marker = '__COLABDECK_ARCHIVE_JSON__:';

    const script = `
import json, os, tarfile

target_dir = ${JSON.stringify(cleanDir)}
archive_path = ${JSON.stringify(tmpAbsPath)}
marker = ${JSON.stringify(marker)}

if not os.path.isdir(target_dir):
    print(marker + json.dumps({"ok": False, "error": f"Remote directory not found: {target_dir}"}))
else:
    count = 0
    with tarfile.open(archive_path, "w:gz") as tf:
        for root, dirs, files in os.walk(target_dir):
            dirs.sort()
            files.sort()
            for fname in files:
                full = os.path.join(root, fname)
                rel = os.path.relpath(full, target_dir).replace(os.sep, "/")
                tf.add(full, arcname=rel, recursive=False)
                count += 1
    print(marker + json.dumps({"ok": True, "archivePath": archive_path, "files": count}))
`;

    try {
      const res = await kernel.executePython(script, { timeoutMs: 300_000 });
      const markerLine = [...res.stdout.split(/\r?\n/)]
        .reverse()
        .find((l) => l.startsWith(marker));
      if (!markerLine) {
        throw new ColabApiError(
          'INTERNAL_ERROR',
          res.error || res.stderr || 'Failed to archive remote directory',
          500,
        );
      }
      const parsed = JSON.parse(markerLine.slice(marker.length)) as {
        ok: boolean;
        error?: string;
        archivePath?: string;
      };
      if (!parsed.ok) {
        throw new ColabApiError('VALIDATION_ERROR', parsed.error || 'Archive failed', 400);
      }

      const fileRes = await this.proxy.readFile(
        baseUrl,
        proxyToken,
        tmpAbsPath.replace(/^\/+/, ''),
      );
      return fileRes.buffer;
    } finally {
      await kernel
        .executePython(
          `import os\ntry:\n    os.remove(${JSON.stringify(tmpAbsPath)})\nexcept Exception:\n    pass`,
          { timeoutMs: 10_000 },
        )
        .catch(() => undefined);
    }
  }
}
