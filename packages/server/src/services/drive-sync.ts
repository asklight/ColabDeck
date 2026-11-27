import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DriveChannel, DriveEntry, TransferTask } from '@colab-deck/shared';
import type { ColabBackendAdapter } from '../colab/adapter.js';
import { assertDeletablePath, assertMutablePath, assertSafeRemotePath, assertValidEntryName } from '../colab/path-guard.js';
import { DEFAULT_UPLOAD_CHUNK_BYTES } from '../colab/runtime-proxy.js';
import type { EventBus } from './event-bus.js';
import type { RuntimeService } from './runtimes.js';
import { type TarEntryInput, writeTarGzFile } from './tar-archive.js';

export { assertDeletablePath };

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError');
}

function isTerminalStatus(status: TransferTask['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

export class DriveSyncService {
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
    Promise<{ status: 'mounted' | 'auth_required'; consentUrl?: string }>
  >();
  private readonly pendingConsentUrls = new Map<string, string>();

  constructor(deps: {
    getAdapter: () => ColabBackendAdapter;
    runtimeService: RuntimeService;
    eventBus: EventBus;
    onWorkspaceReady?: (runtimeId: string) => void;
  }) {
    this.getAdapter = deps.getAdapter;
    this.runtimeService = deps.runtimeService;
    this.eventBus = deps.eventBus;
    this.onWorkspaceReady = deps.onWorkspaceReady;
  }

  private emitTransfer(task: TransferTask): void {
    this.eventBus.emit({
      type: 'transfer.updated',
      task: { ...task },
    });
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

  async mountDrive(runtimeId: string): Promise<{ status: 'mounted' | 'auth_required'; consentUrl?: string }> {
    const rt = this.runtimeService.getRuntime(runtimeId);
    if (rt?.driveMounted) {
      return { status: 'mounted' };
    }

    const cachedConsent = this.pendingConsentUrls.get(runtimeId);
    if (cachedConsent) {
      this.eventBus.emit({
        type: 'drive.auth_required',
        runtimeId,
        consentUrl: cachedConsent,
      });
      return { status: 'auth_required', consentUrl: cachedConsent };
    }

    const existing = this.inFlightMounts.get(runtimeId);
    if (existing) {
      return existing;
    }

    this.eventBus.emit({
      type: 'drive.mount_status',
      runtimeId,
      mounted: false,
      status: 'mounting',
    });

    const flight = (async () => {
      let consentUrl: string | undefined;
      const result = await this.getAdapter().mountDrive(runtimeId, {
        onAuthRequired: (url) => {
          consentUrl = url;
          this.pendingConsentUrls.set(runtimeId, url);
          this.eventBus.emit({
            type: 'drive.auth_required',
            runtimeId,
            consentUrl: url,
          });
        },
        onMounted: () => {
          this.pendingConsentUrls.delete(runtimeId);
          this.runtimeService.setDriveMounted(runtimeId, true, true);
          this.eventBus.emit({
            type: 'drive.mount_status',
            runtimeId,
            mounted: true,
            status: 'mounted',
          });
          this.onWorkspaceReady?.(runtimeId);
        },
        onCancelled: () => {
          this.pendingConsentUrls.delete(runtimeId);
          this.eventBus.emit({
            type: 'drive.mount_status',
            runtimeId,
            mounted: false,
            status: 'cancelled',
          });
        },
        onError: (msg) => {
          this.pendingConsentUrls.delete(runtimeId);
          this.eventBus.emit({
            type: 'drive.mount_status',
            runtimeId,
            mounted: false,
            status: 'error',
            message: msg,
          });
        },
      });

      return { status: result, consentUrl };
    })().finally(() => {
      if (this.inFlightMounts.get(runtimeId) === flight) {
        this.inFlightMounts.delete(runtimeId);
      }
    });

    this.inFlightMounts.set(runtimeId, flight);
    return flight;
  }

  async autoMountWorkspace(runtimeId: string): Promise<void> {
    await this.mountDrive(runtimeId).catch(() => undefined);
  }

  async continueDriveAuth(runtimeId: string): Promise<void> {
    await this.getAdapter().continueDriveAuth(runtimeId);
  }

  async cancelDriveAuth(runtimeId: string): Promise<void> {
    this.pendingConsentUrls.delete(runtimeId);
    await this.getAdapter().cancelDriveAuth(runtimeId);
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
    await this.getAdapter().writeFile(params);
  }

  async uploadFileStream(params: {
    transferId?: string;
    channel: DriveChannel;
    runtimeId: string;
    filePath: string;
    stream: AsyncIterable<Buffer>;
    totalBytes?: number;
  }): Promise<{ path: string; transferId: string }> {
    const id = params.transferId || crypto.randomUUID();
    const now = new Date().toISOString();
    const totalBytes = Math.max(0, params.totalBytes ?? 0);
    const initialChunks =
      totalBytes > 0 ? Math.max(1, Math.ceil(totalBytes / DEFAULT_UPLOAD_CHUNK_BYTES)) : 1;

    const abortController = new AbortController();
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
          if (abortController.signal.aborted || task.status === 'cancelled') return;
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
  }): Promise<{ targetDir: string; fileCount: number; transferId: string; archiveBytes: number }> {
    const id = params.transferId || crypto.randomUUID();
    const now = new Date().toISOString();
    const rawTotal = params.entries.reduce((sum, item) => sum + item.size, 0);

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
      const { archiveBytes } = await writeTarGzFile(params.entries, localArchivePath, {
        signal: abortController.signal,
        onFilePacked: (bytesPacked) => {
          if (abortController.signal.aborted || task.status === 'cancelled') return;
          task.bytesTransferred = bytesPacked;
          const nowMs = Date.now();
          if (nowMs - lastPackEmitMs >= 200) {
            lastPackEmitMs = nowMs;
            task.updatedAt = new Date().toISOString();
            this.emitTransfer(task);
          }
        },
      });

      if (abortController.signal.aborted) {
        const err = new Error('Transfer aborted');
        err.name = 'AbortError';
        throw err;
      }

      const chunksTotal = Math.max(1, Math.ceil(archiveBytes / DEFAULT_UPLOAD_CHUNK_BYTES));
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
          onProgress: ({ bytesTransferred, chunksCompleted, chunksTotal: reportedChunks }) => {
            if (abortController.signal.aborted || task.status === 'cancelled') return;
            const elapsedSec = Math.max(0.05, (Date.now() - uploadStartMs) / 1000);
            task.bytesTransferred = bytesTransferred;
            task.chunksCompleted = chunksCompleted;
            task.chunksTotal = Math.max(task.chunksTotal, reportedChunks);
            task.speedBytesPerSec = Math.round(bytesTransferred / elapsedSec);
            task.updatedAt = new Date().toISOString();

            const nowMs = Date.now();
            if (chunksCompleted > lastChunkEmitted || nowMs - lastUploadEmitMs >= 200) {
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
      await fs.promises.rm(params.stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async deletePath(params: {
    channel: DriveChannel;
    runtimeId: string;
    targetPath: string;
  }): Promise<void> {
    const targetPath = assertDeletablePath(params.targetPath);
    await this.getAdapter().deletePath({ ...params, targetPath });
  }

  async renamePath(params: {
    channel: DriveChannel;
    runtimeId: string;
    oldPath: string;
    newPath: string;
  }): Promise<void> {
    const oldPath = assertMutablePath(params.oldPath, '不允许重命名系统根目录或工作区根目录');
    const newPath = assertSafeRemotePath(params.newPath, '非法的目标路径');
    assertValidEntryName(path.posix.basename(newPath));
    await this.getAdapter().renamePath({ ...params, oldPath, newPath });
  }

  async createDirectory(params: {
    channel: DriveChannel;
    runtimeId: string;
    dirPath: string;
  }): Promise<void> {
    const dirPath = assertMutablePath(params.dirPath, '无效的目录路径');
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
