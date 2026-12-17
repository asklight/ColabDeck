import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  DriveChannel,
  DriveMountMethod,
  DriveMountTimings,
  DriveEntry,
  TransferTask,
} from '@colab-deck/shared';
import type { ColabBackendAdapter } from '../colab/adapter.js';
import {
  assertDeletablePath,
  assertMutablePath,
  assertSafeRemotePath,
  assertValidEntryName,
} from '../colab/path-guard.js';
import { DEFAULT_UPLOAD_CHUNK_BYTES } from '../colab/runtime-proxy.js';
import { ColabApiError } from '../colab/errors.js';
import type { EventBus } from './event-bus.js';
import type { RuntimeService } from './runtimes.js';
import { type TarEntryInput, writeTarGzFile } from './tar-archive.js';

export { assertDeletablePath };

function isAbortError(err: unknown): boolean {
  return Boolean(
    err &&
    typeof err === 'object' &&
    (err as { name?: string }).name === 'AbortError',
  );
}

function isTerminalStatus(status: TransferTask['status']): boolean {
  return (
    status === 'completed' || status === 'failed' || status === 'cancelled'
  );
}

interface MountDetails {
  method?: DriveMountMethod;
  durationMs?: number;
  timings?: DriveMountTimings;
  fallbackFromRclone?: boolean;
  fallbackReason?: string;
}
type MountResult = MountDetails & { status: 'mounted' | 'auth_required'; consentUrl?: string };

export class DriveSyncService {
  private readonly mountDetails = new Map<string, MountDetails>();
  private readonly getAdapter: () => ColabBackendAdapter;
  private readonly runtimeService: RuntimeService;
  private readonly eventBus: EventBus;
  private readonly onWorkspaceReady?: (runtimeId: string) => void;
  private readonly transfers = new Map<
    string,
    { task: TransferTask; abortController: AbortController }
  >();
  private readonly inFlightMounts = new Map<
    string,
    Promise<MountResult>
  >();
  private readonly pendingConsentUrls = new Map<string, string>();
  private readonly mountGeneration = new Map<string, number>();
  private authCheck?: Promise<void>;
  private stopped = false;
  private readonly mountTimeoutMs: number;

  constructor(deps: {
    getAdapter: () => ColabBackendAdapter;
    runtimeService: RuntimeService;
    eventBus: EventBus;
    onWorkspaceReady?: (runtimeId: string) => void;
    mountTimeoutMs?: number;
  }) {
    this.getAdapter = deps.getAdapter;
    this.runtimeService = deps.runtimeService;
    this.eventBus = deps.eventBus;
    this.onWorkspaceReady = deps.onWorkspaceReady;
    this.mountTimeoutMs = deps.mountTimeoutMs ?? 340000;
    this.eventBus.subscribe((event) => {
      if (event.type === 'runtime.preempted') {
        this.mountGeneration.set(
          event.notice.runtimeId,
          (this.mountGeneration.get(event.notice.runtimeId) ?? 0) + 1,
        );
        this.mountDetails.delete(event.notice.runtimeId);
        this.pendingConsentUrls.delete(event.notice.runtimeId);
        this.inFlightMounts.delete(event.notice.runtimeId);
      }
    });
  }

  private emitTransfer(task: TransferTask): void {
    this.eventBus.emit({
      type: 'transfer.updated',
      task: { ...task },
    });
  }

  private assertWritable(runtimeId:string,targetPath:string,channel:DriveChannel):void {
    const rt=this.runtimeService.getRuntime(runtimeId);
    if(rt?.status!=='connected')throw new Error('Runtime is unavailable or releasing');
    if((channel==='runtime_drive'||targetPath.startsWith('/content/drive/'))&&!rt.driveMounted)throw new Error('Drive must be verified before writing');
  }

  private pruneTransfers(): void {
    if (this.transfers.size <= 30) return;
    for (const [id, entry] of this.transfers.entries()) {
      if (this.transfers.size <= 30) break;
      if (isTerminalStatus(entry.task.status)) {
        this.transfers.delete(id);
      }
    }
  }

  listTransfers(runtimeId?: string): TransferTask[] {
    const items = Array.from(this.transfers.values())
      .map((entry) => ({ ...entry.task }))
      .reverse();
    return runtimeId ? items.filter((t) => t.runtimeId === runtimeId) : items;
  }
  listPendingAuthorizations(): Array<{
    runtimeId: string;
    consentUrl: string;
  }> {
    return [...this.pendingConsentUrls].map(([runtimeId, consentUrl]) => ({
      runtimeId,
      consentUrl,
      ...this.mountDetails.get(runtimeId),
    }));
  }

  cancelTransfer(transferId: string): boolean {
    const entry = this.transfers.get(transferId);
    if (!entry || isTerminalStatus(entry.task.status)) {
      return false;
    }
    entry.abortController.abort();
    entry.task.status = 'cancelled';
    entry.task.speedBytesPerSec = 0;
    entry.task.message = '已取消';
    entry.task.updatedAt = new Date().toISOString();
    this.emitTransfer(entry.task);
    return true;
  }

  async mountDrive(
    runtimeId: string,
  ): Promise<MountResult> {
    const rt = this.runtimeService.getRuntime(runtimeId);
    if (!rt) throw new Error('Runtime not found');
    if (rt.status !== 'connected') throw new Error('Runtime is unavailable or releasing');
    const existing = this.inFlightMounts.get(runtimeId);
    if (existing) return existing;
    if (rt.driveMounted && rt.workspaceReady) {
      try {
        await this.verifyReady(runtimeId);
        return { status: 'mounted', ...this.mountDetails.get(runtimeId) };
      } catch {
        this.runtimeService.setDriveMounted(runtimeId, false, false);
      }
    }

    const cachedConsent = this.pendingConsentUrls.get(runtimeId);
    if (cachedConsent) {
      this.eventBus.emit({
        type: 'drive.auth_required',
        runtimeId,
        consentUrl: cachedConsent,
        ...this.mountDetails.get(runtimeId),
      });
      return { status: 'auth_required', consentUrl: cachedConsent, ...this.mountDetails.get(runtimeId) };
    }

    const details: MountDetails = {};
    this.mountDetails.set(runtimeId, details);
    this.runtimeService.setWorkspacePhase(runtimeId, 'mounting');
    const generation = (this.mountGeneration.get(runtimeId) ?? 0) + 1;
    this.mountGeneration.set(runtimeId, generation);
    const current = () =>
      this.mountGeneration.get(runtimeId) === generation &&
      this.runtimeService.getRuntime(runtimeId)?.status === 'connected';
    this.eventBus.emit({
      type: 'drive.mount_status',
      runtimeId,
      mounted: false,
      status: 'mounting',
    });

    const flight = (async () => {
      let consentUrl: string | undefined;
      const result = await this.withMountDeadline(
        runtimeId,
        this.getAdapter().mountDrive(runtimeId, {
          onAuthRequired: (url, meta) => {
            if (!current()) return;
            this.runtimeService.setWorkspacePhase(runtimeId, 'auth_required');
            Object.assign(details, meta);
            const isNewRequest = !consentUrl && Boolean(url);
            consentUrl = url;
            this.pendingConsentUrls.set(runtimeId, url);
            this.eventBus.emit({
              type: 'drive.auth_required',
              runtimeId,
              consentUrl: url,
              isNewRequest,
              ...details,
            });
          },
          onMounted: (method, durationMs, timings) => {
            if (!current()) return;
            this.pendingConsentUrls.delete(runtimeId);
            Object.assign(details, { method, durationMs, timings });
            this.runtimeService.setDriveMounted(runtimeId, true, false, method, timings);
            this.runtimeService.setWorkspacePhase(runtimeId, 'verifying');
          },
          onCancelled: () => {
            if (!current()) return;
            this.runtimeService.setWorkspacePhase(runtimeId, 'cancelled');
            this.pendingConsentUrls.delete(runtimeId);
            this.eventBus.emit({
              type: 'drive.mount_status',
              runtimeId,
              mounted: false,
              status: 'cancelled',
            });
          },
          onError: (msg) => {
            if (!current()) return;
            this.runtimeService.setWorkspacePhase(runtimeId, 'failed', msg);
            this.runtimeService.setDriveMounted(runtimeId, false, false);
            this.pendingConsentUrls.delete(runtimeId);
            this.eventBus.emit({
              type: 'drive.mount_status',
              runtimeId,
              mounted: false,
              status: 'error',
              message: msg,
            });
          },
        }),
      );
      if (!current()) throw new Error('Workspace preparation cancelled');
      if (result === 'mounted') await this.verifyReady(runtimeId);
      return { status: result, consentUrl, ...details };
    })()
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        this.runtimeService.setDriveMounted(runtimeId, false, false);
        this.runtimeService.setWorkspacePhase(runtimeId, 'failed', message);
        this.eventBus.emit({
          type: 'drive.mount_status',
          runtimeId,
          mounted: false,
          status: 'error',
          message,
        });
        throw error;
      })
      .finally(() => {
        if (this.inFlightMounts.get(runtimeId) === flight) {
          this.inFlightMounts.delete(runtimeId);
        }
      });

    this.inFlightMounts.set(runtimeId, flight);
    return flight;
  }

  isMounting(runtimeId: string): boolean {
    return this.inFlightMounts.has(runtimeId);
  }

  assertReleaseReady(runtimeId: string): void {
    if (this.isMounting(runtimeId)) throw new Error('Drive 挂载尚未结束，请稍后重试释放');
    if (this.listTransfers(runtimeId).some(task => !isTerminalStatus(task.status))) {
      throw new Error('仍有文件正在传输，请先等待或取消传输');
    }
  }

  async clearRuntime(runtimeId: string): Promise<void> {
    this.mountGeneration.set(runtimeId, (this.mountGeneration.get(runtimeId) ?? 0) + 1);
    this.mountDetails.delete(runtimeId);
    if (this.pendingConsentUrls.delete(runtimeId)) {
      await this.getAdapter().cancelDriveAuth(runtimeId);
      this.eventBus.emit({ type: 'drive.mount_status', runtimeId, status: 'cancelled', mounted: false });
    }
  }

  async waitForAutoMount(runtimeId: string, timeoutMs = 45_000) {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.mountDrive(runtimeId),
        new Promise<{ status: 'timeout' }>(resolve => {
          timer = setTimeout(() => resolve({ status: 'timeout' }), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } catch {
      // Allocation succeeded even when the mount failed. Return the instance for recovery.
      return { status: 'failed' as const };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async autoMountWorkspace(runtimeId: string): Promise<void> {
    try {
      await this.mountDrive(runtimeId);
    } catch (error) {
      this.eventBus.emit({
        type: 'training.alert',
        runtimeId,
        level: 'error',
        title: '工作区准备失败',
        message: String(error),
      });
    }
  }

  private async verifyReady(runtimeId: string): Promise<void> {
    const generation = this.mountGeneration.get(runtimeId);
    const result = await this.getAdapter().verifyWorkspace(runtimeId);
    if (
      generation !== this.mountGeneration.get(runtimeId) ||
      !this.runtimeService.getRuntime(runtimeId)
    )
      throw new Error('Workspace verification was cancelled');
    this.runtimeService.setDriveMounted(
      runtimeId,
      result.driveMounted,
      result.workspaceReady,
    );
    if (!result.driveMounted || !result.workspaceReady)
      throw new Error('Drive/workspace verification failed');
    this.runtimeService.setWorkspacePhase(runtimeId, 'ready');
    this.eventBus.emit({
      type: 'drive.mount_status',
      runtimeId,
      mounted: true,
      status: 'mounted',
      ...this.mountDetails.get(runtimeId),
    });
    this.onWorkspaceReady?.(runtimeId);
  }

  private async withMountDeadline<T>(
    runtimeId: string,
    operation: Promise<T>,
  ): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            this.mountGeneration.set(
              runtimeId,
              (this.mountGeneration.get(runtimeId) ?? 0) + 1,
            );
            this.pendingConsentUrls.delete(runtimeId);
            void this.getAdapter()
              .cancelDriveAuth(runtimeId)
              .catch(() => undefined);
            reject(
              new Error(
                'Drive mount timed out; the preparation can be retried',
              ),
            );
          }, this.mountTimeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async continueDriveAuth(runtimeId: string): Promise<void> {
    if (this.runtimeService.getRuntime(runtimeId)?.status !== 'connected') throw new Error('Runtime is unavailable or releasing');
    await this.getAdapter().continueDriveAuth(runtimeId);
    await this.verifyReady(runtimeId);
  }

  retryPendingAuthorizations(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.authCheck) return this.authCheck;
    const check = (async () => {
      for (const runtimeId of this.pendingConsentUrls.keys()) {
        if (this.runtimeService.getRuntime(runtimeId)?.status !== 'connected') continue;
        try {
          await this.getAdapter().continueDriveAuth(runtimeId, {
            silent: true,
          });
          if (!this.stopped) await this.verifyReady(runtimeId);
        } catch (error) {
          if (
            error instanceof ColabApiError &&
            error.code === 'DRIVE_CONSENT_REQUIRED'
          )
            continue;
          this.pendingConsentUrls.delete(runtimeId);
          this.runtimeService.setWorkspacePhase(
            runtimeId,
            'failed',
            String(error),
          );
          this.eventBus.emit({
            type: 'drive.mount_status',
            runtimeId,
            mounted: false,
            status: 'error',
            message: String(error),
          });
        }
      }
    })().finally(() => {
      this.authCheck = undefined;
    });
    this.authCheck = check;
    return check;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.authCheck;
  }

  async cancelDriveAuth(runtimeId: string): Promise<void> {
    this.pendingConsentUrls.delete(runtimeId);
    await this.getAdapter().cancelDriveAuth(runtimeId);
    this.mountGeneration.set(
      runtimeId,
      (this.mountGeneration.get(runtimeId) ?? 0) + 1,
    );
    this.runtimeService.setWorkspacePhase(runtimeId, 'cancelled');
  }

  async listFiles(params: {
    channel: DriveChannel;
    runtimeId: string;
    dirPath: string;
    query?: string;
  }): Promise<DriveEntry[]> {
    return this.getAdapter().listFiles(params);
  }

  async readFile(params: {
    channel: DriveChannel;
    runtimeId: string;
    filePath: string;
  }): Promise<{ buffer: Buffer; mimeType: string }> {
    return this.getAdapter().readFile(params);
  }

  async writeFile(params: {
    channel: DriveChannel;
    runtimeId: string;
    filePath: string;
    content: Buffer;
  }): Promise<void> {
    this.assertWritable(params.runtimeId,params.filePath,params.channel);
    await this.getAdapter().writeFile(params);
  }

  async uploadFileStream(params: {
    transferId?: string;
    channel: DriveChannel;
    runtimeId: string;
    filePath: string;
    stream: AsyncIterable<Buffer>;
    totalBytes?: number;
    signal?: AbortSignal;
  }): Promise<{ path: string; transferId: string }> {
    const id = params.transferId || crypto.randomUUID();
    const now = new Date().toISOString();
    const totalBytes = Math.max(0, params.totalBytes ?? 0);
    this.assertWritable(params.runtimeId,params.filePath,params.channel);
    const initialChunks =
      totalBytes > 0
        ? Math.max(1, Math.ceil(totalBytes / DEFAULT_UPLOAD_CHUNK_BYTES))
        : 1;

    const abortController = new AbortController();
    params.signal?.throwIfAborted();
    const cancelFromCaller = () => abortController.abort();
    params.signal?.addEventListener('abort', cancelFromCaller, { once: true });
    const task: TransferTask = {
      id,
      runtimeId: params.runtimeId,
      channel: params.channel,
      name: path.posix.basename(params.filePath) || params.filePath,
      targetPath: params.filePath,
      mode: 'single_chunked',
      fileCount: 1,
      bytesTotal: totalBytes,
      bytesTransferred: 0,
      chunksTotal: initialChunks,
      chunksCompleted: 0,
      speedBytesPerSec: 0,
      status: 'uploading',
      startedAt: now,
      updatedAt: now,
    };

    this.transfers.set(id, { task, abortController });
    this.emitTransfer(task);

    const startedMs = Date.now();
    let lastEmitMs = 0;
    let lastChunkEmitted = 0;

    try {
      await this.getAdapter().writeFileStream({
        channel: params.channel,
        runtimeId: params.runtimeId,
        filePath: params.filePath,
        stream: params.stream,
        totalBytes: params.totalBytes,
        signal: abortController.signal,
        onProgress: ({ bytesTransferred, chunksCompleted, chunksTotal }) => {
          if (abortController.signal.aborted || task.status === 'cancelled')
            return;
          const elapsedSec = Math.max(0.05, (Date.now() - startedMs) / 1000);
          task.bytesTransferred = bytesTransferred;
          task.chunksCompleted = chunksCompleted;
          task.chunksTotal = Math.max(task.chunksTotal, chunksTotal);
          task.speedBytesPerSec = Math.round(bytesTransferred / elapsedSec);
          task.updatedAt = new Date().toISOString();

          const nowMs = Date.now();
          if (chunksCompleted > lastChunkEmitted || nowMs - lastEmitMs >= 200) {
            lastChunkEmitted = chunksCompleted;
            lastEmitMs = nowMs;
            this.emitTransfer(task);
          }
        },
      });

      if (abortController.signal.aborted) {
        const err = new Error('Transfer aborted');
        err.name = 'AbortError';
        throw err;
      }

      task.status = 'completed';
      task.bytesTotal = task.bytesTotal || task.bytesTransferred;
      task.bytesTransferred = task.bytesTotal;
      task.chunksCompleted = Math.max(1, task.chunksTotal);
      task.speedBytesPerSec = 0;
      task.updatedAt = new Date().toISOString();
      this.emitTransfer(task);
      return { path: params.filePath, transferId: id };
    } catch (err) {
      if (isAbortError(err) || abortController.signal.aborted) {
        task.status = 'cancelled';
        task.speedBytesPerSec = 0;
        task.message = '已取消';
        task.updatedAt = new Date().toISOString();
        this.emitTransfer(task);
      } else {
        task.status = 'failed';
        task.speedBytesPerSec = 0;
        task.message = err instanceof Error ? err.message : String(err);
        task.updatedAt = new Date().toISOString();
        this.emitTransfer(task);
      }
      throw err;
    } finally {
      params.signal?.removeEventListener('abort', cancelFromCaller);
      this.pruneTransfers();
    }
  }

  async uploadBundle(params: {
    transferId?: string;
    channel: DriveChannel;
    runtimeId: string;
    dirPath: string;
    bundleName: string;
    entries: TarEntryInput[];
    stagingDir: string;
  }): Promise<{
    targetDir: string;
    fileCount: number;
    transferId: string;
    archiveBytes: number;
  }> {
    const id = params.transferId || crypto.randomUUID();
    const now = new Date().toISOString();
    const rawTotal = params.entries.reduce((sum, item) => sum + item.size, 0);
    this.assertWritable(params.runtimeId,params.dirPath,params.channel);

    const abortController = new AbortController();
    const task: TransferTask = {
      id,
      runtimeId: params.runtimeId,
      channel: params.channel,
      name: params.bundleName,
      targetPath: params.dirPath,
      mode: 'archive_bundle',
      fileCount: params.entries.length,
      bytesTotal: rawTotal,
      bytesTransferred: 0,
      chunksTotal: 1,
      chunksCompleted: 0,
      speedBytesPerSec: 0,
      status: 'packing',
      startedAt: now,
      updatedAt: now,
    };

    this.transfers.set(id, { task, abortController });
    this.emitTransfer(task);

    const localArchivePath = path.join(params.stagingDir, '.bundle.tar.gz');
    const cleanId = id.replace(/[^a-zA-Z0-9_-]/g, '') || 'bundle';
    const archiveRemotePath = `${params.dirPath.replace(/\/+$/, '')}/.colabdeck_upload_${cleanId}.tar.gz`;
    let uploadStarted = false;

    try {
      let lastPackEmitMs = 0;
      const { archiveBytes } = await writeTarGzFile(
        params.entries,
        localArchivePath,
        {
          signal: abortController.signal,
          onFilePacked: (bytesPacked) => {
            if (abortController.signal.aborted || task.status === 'cancelled')
              return;
            task.bytesTransferred = bytesPacked;
            const nowMs = Date.now();
            if (nowMs - lastPackEmitMs >= 200) {
              lastPackEmitMs = nowMs;
              task.updatedAt = new Date().toISOString();
              this.emitTransfer(task);
            }
          },
        },
      );

      if (abortController.signal.aborted) {
        const err = new Error('Transfer aborted');
        err.name = 'AbortError';
        throw err;
      }

      const chunksTotal = Math.max(
        1,
        Math.ceil(archiveBytes / DEFAULT_UPLOAD_CHUNK_BYTES),
      );
      task.status = 'uploading';
      task.bytesTotal = archiveBytes;
      task.bytesTransferred = 0;
      task.chunksTotal = chunksTotal;
      task.chunksCompleted = 0;
      task.speedBytesPerSec = 0;
      task.updatedAt = new Date().toISOString();
      this.emitTransfer(task);

      uploadStarted = true;
      const uploadStartMs = Date.now();
      let lastUploadEmitMs = 0;
      let lastChunkEmitted = 0;

      const rs = fs.createReadStream(localArchivePath);
      try {
        await this.getAdapter().writeFileStream({
          channel: params.channel,
          runtimeId: params.runtimeId,
          filePath: archiveRemotePath,
          stream: rs,
          totalBytes: archiveBytes,
          signal: abortController.signal,
          onProgress: ({
            bytesTransferred,
            chunksCompleted,
            chunksTotal: reportedChunks,
          }) => {
            if (abortController.signal.aborted || task.status === 'cancelled')
              return;
            const elapsedSec = Math.max(
              0.05,
              (Date.now() - uploadStartMs) / 1000,
            );
            task.bytesTransferred = bytesTransferred;
            task.chunksCompleted = chunksCompleted;
            task.chunksTotal = Math.max(task.chunksTotal, reportedChunks);
            task.speedBytesPerSec = Math.round(bytesTransferred / elapsedSec);
            task.updatedAt = new Date().toISOString();

            const nowMs = Date.now();
            if (
              chunksCompleted > lastChunkEmitted ||
              nowMs - lastUploadEmitMs >= 200
            ) {
              lastChunkEmitted = chunksCompleted;
              lastUploadEmitMs = nowMs;
              this.emitTransfer(task);
            }
          },
        });
      } finally {
        rs.destroy();
      }

      if (abortController.signal.aborted) {
        const err = new Error('Transfer aborted');
        err.name = 'AbortError';
        throw err;
      }

      task.status = 'extracting';
      task.bytesTransferred = archiveBytes;
      task.chunksCompleted = task.chunksTotal;
      task.speedBytesPerSec = 0;
      task.updatedAt = new Date().toISOString();
      this.emitTransfer(task);

      const { extractedFiles } = await this.getAdapter().extractArchive({
        channel: params.channel,
        runtimeId: params.runtimeId,
        archivePath: archiveRemotePath,
        targetDir: params.dirPath,
        signal: abortController.signal,
      });

      task.status = 'completed';
      task.message = `已解压 ${extractedFiles} 个文件`;
      task.updatedAt = new Date().toISOString();
      this.emitTransfer(task);

      return {
        targetDir: params.dirPath,
        fileCount: extractedFiles,
        transferId: id,
        archiveBytes,
      };
    } catch (err) {
      if (uploadStarted) {
        await this.getAdapter()
          .deletePath({
            channel: params.channel,
            runtimeId: params.runtimeId,
            targetPath: archiveRemotePath,
          })
          .catch(() => undefined);
      }
      if (isAbortError(err) || abortController.signal.aborted) {
        task.status = 'cancelled';
        task.speedBytesPerSec = 0;
        task.message = '已取消';
        task.updatedAt = new Date().toISOString();
        this.emitTransfer(task);
      } else {
        task.status = 'failed';
        task.speedBytesPerSec = 0;
        task.message = err instanceof Error ? err.message : String(err);
        task.updatedAt = new Date().toISOString();
        this.emitTransfer(task);
      }
      throw err;
    } finally {
      this.pruneTransfers();
      await fs.promises
        .rm(params.stagingDir, { recursive: true, force: true })
        .catch(() => undefined);
    }
  }

  async deletePath(params: {
    channel: DriveChannel;
    runtimeId: string;
    targetPath: string;
  }): Promise<void> {
    const targetPath = assertDeletablePath(params.targetPath);
    this.assertWritable(params.runtimeId,targetPath,params.channel);
    await this.getAdapter().deletePath({ ...params, targetPath });
  }

  async renamePath(params: {
    channel: DriveChannel;
    runtimeId: string;
    oldPath: string;
    newPath: string;
  }): Promise<void> {
    const oldPath = assertMutablePath(
      params.oldPath,
      '不允许重命名系统根目录或工作区根目录',
    );
    const newPath = assertSafeRemotePath(params.newPath, '非法的目标路径');
    assertValidEntryName(path.posix.basename(newPath));
    this.assertWritable(params.runtimeId,oldPath,params.channel);
    await this.getAdapter().renamePath({ ...params, oldPath, newPath });
  }

  async createDirectory(params: {
    channel: DriveChannel;
    runtimeId: string;
    dirPath: string;
  }): Promise<void> {
    const dirPath = assertMutablePath(params.dirPath, '无效的目录路径');
    this.assertWritable(params.runtimeId,dirPath,params.channel);
    assertValidEntryName(path.posix.basename(dirPath));
    await this.getAdapter().createDirectory({ ...params, dirPath });
  }

  async archiveRemoteDir(params: {
    channel: DriveChannel;
    runtimeId: string;
    dirPath: string;
  }): Promise<Buffer> {
    const dirPath = assertSafeRemotePath(params.dirPath, '非法的目录路径');
    return this.getAdapter().archiveRemoteDir({ ...params, dirPath });
  }
}
