import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DriveChannel } from '@colab-deck/shared';
import type { ColabBackendAdapter } from '../colab/adapter.js';
import { ColabApiError } from '../colab/errors.js';
import type { DriveSyncService } from './drive-sync.js';
import { extractTarGzBuffer, sanitizeRelativePath, type TarEntryInput } from './tar-archive.js';

export const DEFAULT_EXCLUDES = [
  '.git',
  '.colabdeck',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  '.conda',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.idea',
  '.vscode',
  'dist',
  'build',
  '.DS_Store',
  '*.pyc',
  '*.pyo',
  '.env',
  '.env.*',
  '.ssh',
  '.aws',
  '.cache',
  '.ipynb_checkpoints',
  'master.key',
  'colab-deck.db*',
  '*.pem',
  '*.p12',
  '*.pfx',
  'id_rsa',
  'id_ed25519',
  '*credentials*.json',
  '*token*.json',
];

function matchExcludePattern(relPosix: string, baseName: string, pattern: string): boolean {
  const clean = pattern.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!clean) return false;
  if (clean.includes('*')) {
    const regexStr =
      '^' +
      clean
        .split('*')
        .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*') +
      '$';
    const re = new RegExp(regexStr, 'i');
    return re.test(baseName) || re.test(relPosix);
  }
  return baseName === clean || relPosix === clean || relPosix.startsWith(`${clean}/`);
}

function shouldExclude(relPosix: string, baseName: string, patterns: string[]): boolean {
  return patterns.some((p) => matchExcludePattern(relPosix, baseName, p));
}

export interface LocalUploadResult {
  mode: 'file' | 'directory';
  localPath: string;
  remotePath: string;
  fileCount: number;
  bytes: number;
  transferId: string | null;
}

export interface LocalDownloadResult {
  mode: 'file' | 'directory';
  remotePath: string;
  localPath: string;
  fileCount: number;
  bytes: number;
}

export class LocalFileSyncService {
  private readonly getAdapter: () => ColabBackendAdapter;
  private readonly driveSync: DriveSyncService;

  constructor(deps: {
    getAdapter: () => ColabBackendAdapter;
    driveSync: DriveSyncService;
  }) {
    this.getAdapter = deps.getAdapter;
    this.driveSync = deps.driveSync;
  }

  private async collectEntries(
    rootDir: string,
    patterns: string[],
  ): Promise<{ entries: TarEntryInput[]; totalRawBytes: number }> {
    const entries: TarEntryInput[] = [];
    let totalRawBytes = 0;

    const walk = async (absDir: string, relDir: string): Promise<void> => {
      const dirents = await fs.promises.readdir(absDir, { withFileTypes: true });
      dirents.sort((a, b) => a.name.localeCompare(b.name));

      for (const dirent of dirents) {
        const relPosix = relDir ? `${relDir}/${dirent.name}` : dirent.name;
        if (shouldExclude(relPosix, dirent.name, patterns)) {
          continue;
        }
        const fullPath = path.join(absDir, dirent.name);
        if (dirent.isDirectory()) {
          await walk(fullPath, relPosix);
        } else if (dirent.isFile()) {
          const stat = await fs.promises.stat(fullPath);
          const safeRel = sanitizeRelativePath(relPosix);
          entries.push({
            filePath: fullPath,
            relativePath: safeRel,
            size: stat.size,
            mtime: stat.mtime,
          });
          totalRawBytes += stat.size;
        }
      }
    };

    await walk(rootDir, '');
    return { entries, totalRawBytes };
  }

  async uploadLocalPath(params: {
    runtimeId: string;
    channel: DriveChannel;
    localPath: string;
    remotePath: string;
    excludePatterns?: string[];
  }): Promise<LocalUploadResult> {
    const resolvedLocal = path.resolve(params.localPath);
    if (!fs.existsSync(resolvedLocal)) {
      throw new ColabApiError('VALIDATION_ERROR', `Local path not found: ${resolvedLocal}`, 404);
    }

    const stat = await fs.promises.stat(resolvedLocal);
    if (stat.isFile()) {
      const cleanRemote = params.remotePath.replace(/\\/g, '/');
      const isKnownDir =
        cleanRemote.endsWith('/') ||
        cleanRemote === '/content' ||
        cleanRemote === '/content/workspace' ||
        cleanRemote === '/content/drive' ||
        cleanRemote === '/content/drive/MyDrive';
      const targetFile = isKnownDir
        ? path.posix.join(cleanRemote.replace(/\/+$/, '') || '/', path.basename(resolvedLocal))
        : cleanRemote;

      const stream = fs.createReadStream(resolvedLocal);
      const res = await this.driveSync.uploadFileStream({
        channel: params.channel,
        runtimeId: params.runtimeId,
        filePath: targetFile,
        stream,
        totalBytes: stat.size,
      });
      return {
        mode: 'file',
        localPath: resolvedLocal,
        remotePath: res.path,
        fileCount: 1,
        bytes: stat.size,
        transferId: res.transferId,
      };
    }

    if (!stat.isDirectory()) {
      throw new ColabApiError('VALIDATION_ERROR', `Unsupported local path type: ${resolvedLocal}`, 400);
    }

    const patterns = [...DEFAULT_EXCLUDES, ...(params.excludePatterns ?? [])];
    const { entries, totalRawBytes } = await this.collectEntries(resolvedLocal, patterns);
    const targetDir = params.remotePath.replace(/\\/g, '/').replace(/\/+$/, '') || '/content/workspace';

    if (entries.length === 0) {
      return {
        mode: 'directory',
        localPath: resolvedLocal,
        remotePath: targetDir,
        fileCount: 0,
        bytes: 0,
        transferId: null,
      };
    }

    const stagingDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'colabdeck-local-sync-'));
    const bundleName = path.basename(resolvedLocal) || 'workspace-sync';
    const res = await this.driveSync.uploadBundle({
      channel: params.channel,
      runtimeId: params.runtimeId,
      dirPath: targetDir,
      bundleName,
      entries,
      stagingDir,
    });

    return {
      mode: 'directory',
      localPath: resolvedLocal,
      remotePath: res.targetDir,
      fileCount: res.fileCount,
      bytes: totalRawBytes,
      transferId: res.transferId,
    };
  }

  private async detectRemoteType(params: {
    runtimeId: string;
    channel: DriveChannel;
    remotePath: string;
  }): Promise<'file' | 'directory' | 'unknown'> {
    const clean = params.remotePath.replace(/\\/g, '/');
    if (clean === '/' || clean.endsWith('/')) {
      return 'directory';
    }
    const parent = path.posix.dirname(clean);
    const base = path.posix.basename(clean);
    try {
      const entries = await this.driveSync.listFiles({
        channel: params.channel,
        runtimeId: params.runtimeId,
        dirPath: parent,
      });
      const match = entries.find((e) => e.name === base || e.path === clean);
      if (match) {
        return match.type;
      }
    } catch {
      // Fallback below
    }
    return 'unknown';
  }

  async downloadToLocalPath(params: {
    runtimeId: string;
    channel: DriveChannel;
    remotePath: string;
    localPath: string;
  }): Promise<LocalDownloadResult> {
    const cleanRemote =
      params.remotePath.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
    const resolvedLocal = path.resolve(params.localPath);
    const detected = await this.detectRemoteType({
      runtimeId: params.runtimeId,
      channel: params.channel,
      remotePath: params.remotePath,
    });

    const downloadAsFile = async (): Promise<LocalDownloadResult> => {
      const { buffer } = await this.driveSync.readFile({
        channel: params.channel,
        runtimeId: params.runtimeId,
        filePath: cleanRemote,
      });
      let destFile = resolvedLocal;
      const endsWithSep =
        params.localPath.endsWith('/') || params.localPath.endsWith('\\');
      if (endsWithSep || (fs.existsSync(resolvedLocal) && fs.statSync(resolvedLocal).isDirectory())) {
        destFile = path.join(resolvedLocal, path.posix.basename(cleanRemote) || 'download.bin');
      }
      await fs.promises.mkdir(path.dirname(destFile), { recursive: true });
      await fs.promises.writeFile(destFile, buffer);
      return {
        mode: 'file',
        remotePath: cleanRemote,
        localPath: destFile,
        fileCount: 1,
        bytes: buffer.length,
      };
    };

    const downloadAsDirectory = async (): Promise<LocalDownloadResult> => {
      const archiveBuffer = await this.getAdapter().archiveRemoteDir({
        channel: params.channel,
        runtimeId: params.runtimeId,
        dirPath: cleanRemote,
      });
      const entries = extractTarGzBuffer(archiveBuffer);
      await fs.promises.mkdir(resolvedLocal, { recursive: true });
      const realRoot = path.resolve(resolvedLocal);
      let totalBytes = 0;

      for (const entry of entries) {
        const safeRel = sanitizeRelativePath(entry.relativePath);
        const dest = path.resolve(realRoot, safeRel);
        if (dest !== realRoot && !dest.startsWith(`${realRoot}${path.sep}`)) {
          throw new ColabApiError('VALIDATION_ERROR', `Blocked unsafe relative path: ${safeRel}`, 400);
        }
        await fs.promises.mkdir(path.dirname(dest), { recursive: true });
        await fs.promises.writeFile(dest, entry.content);
        totalBytes += entry.content.length;
      }

      return {
        mode: 'directory',
        remotePath: cleanRemote,
        localPath: resolvedLocal,
        fileCount: entries.length,
        bytes: totalBytes,
      };
    };

    if (detected === 'directory') {
      return downloadAsDirectory();
    }
    if (detected === 'file') {
      return downloadAsFile();
    }

    try {
      return await downloadAsFile();
    } catch {
      return await downloadAsDirectory();
    }
  }
}
