import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
  type DriveChannel,
  DriveMutationSchema,
  ImportDriveRcloneSchema,
  StartDriveOAuthSchema,
  UpdateDriveCredentialSchema,
} from '@colab-deck/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ColabApiError } from '../colab/errors.js';
import { assertSafeRemotePath } from '../colab/path-guard.js';
import type { AppContext } from '../context.js';
import { sanitizeRelativePath, type TarEntryInput } from '../services/tar-archive.js';

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError');
}

const ChannelSchema = z.enum(['runtime_ssd', 'runtime_drive']);

const ListFilesQuerySchema = z.object({
  channel: ChannelSchema,
  runtimeId: z.string().min(1),
  path: z.string().default('/'),
  query: z.string().optional(),
});

const FilePathQuerySchema = z.object({
  channel: ChannelSchema,
  runtimeId: z.string().min(1),
  path: z.string().min(1),
});

const JsonUploadSchema = z.object({
  channel: ChannelSchema,
  runtimeId: z.string().min(1),
  path: z.string().min(1),
  contentBase64: z.string().optional(),
  textContent: z.string().optional(),
});

export function registerDriveRoutes(fastify: FastifyInstance, ctx: AppContext): void {
  fastify.get('/api/drive/credentials', async () => {
    return ctx.driveCredentials.getConfigStatus();
  });

  fastify.post('/api/drive/credentials/oauth/start', async (req) => {
    const body = StartDriveOAuthSchema.parse(req.body ?? {});
    return ctx.driveCredentials.startDriveOAuth(body);
  });

  fastify.get<{ Params: { state: string } }>(
    '/api/drive/credentials/oauth/status/:state',
    async (req) => {
      const status = ctx.driveCredentials.getDriveOAuthStatus(req.params.state);
      if (!status) {
        throw new ColabApiError('VALIDATION_ERROR', 'Drive OAuth login state not found', 404);
      }
      return status;
    },
  );

  fastify.post('/api/drive/credentials/import-rclone', async (req) => {
    const body = ImportDriveRcloneSchema.parse(req.body ?? {});
    const credential = ctx.driveCredentials.importRcloneConfig(body);
    return { credential };
  });

  fastify.patch<{ Params: { id: string } }>('/api/drive/credentials/:id', async (req) => {
    const body = UpdateDriveCredentialSchema.parse(req.body ?? {});
    const credential = ctx.driveCredentials.updateCredential(req.params.id, body);
    return { credential };
  });

  fastify.delete<{ Params: { id: string } }>('/api/drive/credentials/:id', async (req) => {
    ctx.driveCredentials.deleteCredential(req.params.id);
    return { ok: true };
  });

  fastify.get<{ Params: { id: string } }>('/api/runtimes/:id/workspace', async (req) => {
    const rt = ctx.runtimeService.getRuntime(req.params.id);
    return { runtimeId: req.params.id, phase: rt?.workspacePhase ?? 'connected', driveMounted: rt?.driveMounted ?? false, workspaceReady: rt?.workspaceReady ?? false, error: rt?.workspaceError };
  });
  fastify.post<{ Params: { id: string } }>('/api/runtimes/:id/drive/mount', async (req) => {
    return ctx.driveSync.mountDrive(req.params.id);
  });

  fastify.post<{ Params: { id: string } }>(
    '/api/runtimes/:id/drive/auth-continue',
    async (req) => {
      await ctx.driveSync.continueDriveAuth(req.params.id);
      return { ok: true, mounted: true };
    },
  );

  fastify.post<{ Params: { id: string } }>(
    '/api/runtimes/:id/drive/auth-cancel',
    async (req) => {
      await ctx.driveSync.cancelDriveAuth(req.params.id);
      return { ok: true };
    },
  );

  fastify.get('/api/drive/files', async (req, reply) => {
    const q = ListFilesQuerySchema.parse(req.query);
    const entries = await ctx.driveSync.listFiles({
      channel: q.channel,
      runtimeId: q.runtimeId,
      dirPath: q.path,
      query: q.query,
    });
    reply.header('Cache-Control', 'no-store, no-cache, must-revalidate');
    reply.header('Pragma', 'no-cache');
    return { entries };
  });

  fastify.get('/api/drive/preview', async (req) => {
    const q = FilePathQuerySchema.parse(req.query);
    const { buffer, mimeType } = await ctx.driveSync.readFile({
      channel: q.channel,
      runtimeId: q.runtimeId,
      filePath: q.path,
    });

    const maxPreviewBytes = 2 * 1024 * 1024;
    const truncated = buffer.length > maxPreviewBytes;
    const slice = truncated ? buffer.subarray(0, maxPreviewBytes) : buffer;
    const isImage = mimeType.startsWith('image/');
    const isText =
      !isImage &&
      (mimeType.startsWith('text/') ||
        mimeType === 'application/json' ||
        /\.(py|ts|tsx|js|json|yaml|yml|md|txt|log|csv|sh|ipynb)$/i.test(q.path));

    return {
      path: q.path,
      mimeType,
      size: buffer.length,
      truncated,
      isText,
      isImage,
      textContent: isText ? slice.toString('utf8') : undefined,
      base64: !isText ? slice.toString('base64') : undefined,
    };
  });

  fastify.get('/api/drive/download', async (req, reply) => {
    const q = FilePathQuerySchema.parse(req.query);
    const { buffer, mimeType } = await ctx.driveSync.readFile({
      channel: q.channel,
      runtimeId: q.runtimeId,
      filePath: q.path,
    });
    const fileName = path.posix.basename(q.path) || 'download.bin';
    reply.header('Content-Type', mimeType || 'application/octet-stream');
    reply.header('Content-Disposition', `attachment; filename="${encodeURIComponent(fileName)}"`);
    return reply.send(buffer);
  });

  fastify.get('/api/drive/download-dir', async (req, reply) => {
    const q = FilePathQuerySchema.parse(req.query);
    const safePath = assertSafeRemotePath(q.path, '非法的目录路径');
    const archiveBuffer = await ctx.driveSync.archiveRemoteDir({
      channel: q.channel,
      runtimeId: q.runtimeId,
      dirPath: safePath,
    });
    const dirName = path.posix.basename(safePath) || 'archive';
    reply.header('Content-Type', 'application/gzip');
    reply.header(
      'Content-Disposition',
      `attachment; filename="${encodeURIComponent(`${dirName}.tar.gz`)}"`,
    );
    return reply.send(archiveBuffer);
  });

  fastify.post('/api/drive/upload', async (req, reply) => {
    if (req.isMultipart()) {
      const data = await req.file();
      if (!data) {
        throw new ColabApiError('VALIDATION_ERROR', 'No file part uploaded', 400);
      }

      const fields = data.fields as Record<string, { value?: unknown } | undefined>;
      try {
        const channel = ChannelSchema.parse(String(fields.channel?.value || 'runtime_ssd'));
        const runtimeId = fields.runtimeId?.value ? String(fields.runtimeId.value) : '';
        if (!runtimeId) {
          throw new ColabApiError('VALIDATION_ERROR', 'runtimeId is required for upload', 400);
        }
        const dirPath = String(fields.dirPath?.value || '/content');
        const explicitPath = fields.path?.value ? String(fields.path.value) : undefined;
        const safeName = path.posix.basename((data.filename || 'upload.bin').replace(/\\/g, '/'));
        const targetPath = explicitPath || `${dirPath.replace(/\/+$/, '')}/${safeName}`;
        const transferId = fields.transferId?.value ? String(fields.transferId.value) : undefined;
        const parsedTotal =
          fields.totalBytes?.value !== undefined ? Number(fields.totalBytes.value) : undefined;
        const totalBytes =
          parsedTotal !== undefined && Number.isFinite(parsedTotal) && parsedTotal >= 0
            ? parsedTotal
            : undefined;

        const result = await ctx.driveSync.uploadFileStream({
          transferId,
          channel,
          runtimeId,
          filePath: targetPath,
          stream: data.file,
          totalBytes,
        });
        return { ok: true, path: result.path, transferId: result.transferId };
      } catch (err) {
        data.file.resume();
        if (isAbortError(err)) {
          return reply.code(499).send({
            error: 'Transfer cancelled',
            code: 'VALIDATION_ERROR',
          });
        }
        throw err;
      }
    }

    const parsed = JsonUploadSchema.parse(req.body);
    const content =
      parsed.contentBase64 !== undefined
        ? Buffer.from(parsed.contentBase64, 'base64')
        : Buffer.from(parsed.textContent ?? '', 'utf8');
    await ctx.driveSync.writeFile({
      channel: parsed.channel as DriveChannel,
      runtimeId: parsed.runtimeId,
      filePath: parsed.path,
      content,
    });
    return { ok: true, path: parsed.path };
  });

  fastify.post('/api/drive/upload-bundle', async (req, reply) => {
    if (!req.isMultipart()) {
      throw new ColabApiError('VALIDATION_ERROR', 'Expected multipart/form-data', 400);
    }

    const stagingDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'colabdeck-bundle-'));
    let transferId: string | undefined;
    let channelRaw = 'runtime_ssd';
    let runtimeId = '';
    let dirPathRaw = '';
    let bundleNameRaw = '';
    let manifestList: string[] | null = null;
    let fileIndex = 0;
    const entries: TarEntryInput[] = [];

    try {
      for await (const part of req.parts()) {
        if (part.type === 'field') {
          const val = String(part.value ?? '');
          switch (part.fieldname) {
            case 'transferId':
              transferId = val || undefined;
              break;
            case 'channel':
              channelRaw = val;
              break;
            case 'runtimeId':
              runtimeId = val;
              break;
            case 'dirPath':
              dirPathRaw = val;
              break;
            case 'bundleName':
              bundleNameRaw = val;
              break;
            case 'manifest': {
              const parsed = JSON.parse(val) as unknown;
              if (!Array.isArray(parsed) || !parsed.every((p) => typeof p === 'string')) {
                throw new ColabApiError('VALIDATION_ERROR', 'Invalid manifest JSON array', 400);
              }
              manifestList = parsed;
              break;
            }
          }
          continue;
        }

        try {
          const rawRel = manifestList?.[fileIndex] ?? part.filename ?? `file_${fileIndex}`;
          fileIndex += 1;
          const relPath = sanitizeRelativePath(rawRel);
          const localFilePath = path.join(stagingDir, ...relPath.split('/'));
          await fs.promises.mkdir(path.dirname(localFilePath), { recursive: true });
          await pipeline(part.file, fs.createWriteStream(localFilePath));
          const st = await fs.promises.stat(localFilePath);
          entries.push({
            relativePath: relPath,
            filePath: localFilePath,
            size: st.size,
          });
        } catch (err) {
          part.file.resume();
          throw err;
        }
      }

      const channel = ChannelSchema.parse(channelRaw || 'runtime_ssd');
      if (!runtimeId) {
        throw new ColabApiError('VALIDATION_ERROR', 'runtimeId is required for bundle upload', 400);
      }
      if (entries.length === 0) {
        throw new ColabApiError('VALIDATION_ERROR', 'No files included in bundle upload', 400);
      }
      const dirPath =
        dirPathRaw || (channel === 'runtime_drive' ? '/content/drive/MyDrive' : '/content');
      const bundleName = bundleNameRaw || `${entries.length} 个文件`;

      const result = await ctx.driveSync.uploadBundle({
        transferId,
        channel,
        runtimeId,
        dirPath,
        bundleName,
        entries,
        stagingDir,
      });
      return { ok: true, ...result };
    } catch (err) {
      await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      if (isAbortError(err)) {
        return reply.code(499).send({
          error: 'Transfer cancelled',
          code: 'VALIDATION_ERROR',
        });
      }
      throw err;
    }
  });

  fastify.get<{ Querystring: { runtimeId?: string } }>('/api/drive/transfers', async (req) => {
    const runtimeId = req.query.runtimeId?.trim() || undefined;
    return { transfers: ctx.driveSync.listTransfers(runtimeId) };
  });

  fastify.post<{ Params: { id: string } }>('/api/drive/transfers/:id/cancel', async (req) => {
    const cancelled = ctx.driveSync.cancelTransfer(req.params.id);
    return { ok: true, cancelled };
  });

  fastify.post('/api/drive/rename', async (req) => {
    const body = DriveMutationSchema.parse(req.body);
    if (!body.newPath) {
      throw new ColabApiError('VALIDATION_ERROR', 'newPath is required for rename', 400);
    }
    await ctx.driveSync.renamePath({
      channel: body.channel,
      runtimeId: body.runtimeId,
      oldPath: body.path,
      newPath: body.newPath,
    });
    return { ok: true };
  });

  fastify.post('/api/drive/mkdir', async (req) => {
    const body = DriveMutationSchema.parse(req.body);
    await ctx.driveSync.createDirectory({
      channel: body.channel,
      runtimeId: body.runtimeId,
      dirPath: body.path,
    });
    return { ok: true, path: body.path };
  });

  fastify.delete('/api/drive/files', async (req) => {
    const raw = (req.body && typeof req.body === 'object' ? req.body : req.query) as Record<
      string,
      unknown
    >;
    const body = DriveMutationSchema.parse(raw);
    await ctx.driveSync.deletePath({
      channel: body.channel,
      runtimeId: body.runtimeId,
      targetPath: body.path,
    });
    return { ok: true };
  });
}
