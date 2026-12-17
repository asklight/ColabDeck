import {
  BackgroundExecSchema,
  CodexSyncSchema,
  LocalSyncDownloadSchema,
  LocalSyncUploadSchema,
  TerminalReadQuerySchema,
  TerminalSendSchema,
  TrainingWatchSchema,
} from '@colab-deck/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ColabApiError } from '../colab/errors.js';
import type { AppContext } from '../context.js';

const OpenExternalSchema = z.object({
  url: z.string().url(),
});

export function registerAutomationRoutes(fastify: FastifyInstance, ctx: AppContext): void {
  fastify.post<{ Params: { id: string } }>(
    '/api/runtimes/:id/terminal/send',
    async (req) => {
      const runtime = ctx.runtimeService.getRuntime(req.params.id);
      if (!runtime) {
        throw new ColabApiError('RUNTIME_NOT_FOUND', `Runtime ${req.params.id} not found`, 404);
      }
      const body = TerminalSendSchema.parse(req.body ?? {});
      if(runtime.status!=='connected')throw new ColabApiError('VALIDATION_ERROR','Runtime is releasing or unavailable',409);
      let payload = '';
      if (body.interrupt) {
        payload = '\x03';
      } else if (body.rawKeys !== undefined) {
        payload = body.rawKeys;
      } else if (body.command !== undefined) {
        payload =
          body.command.endsWith('\r') || body.command.endsWith('\n')
            ? body.command
            : `${body.command}\r`;
      } else {
        throw new ColabApiError(
          'VALIDATION_ERROR',
          'Provide one of command, rawKeys, or interrupt=true',
          400,
        );
      }

      const { seq } = await ctx.terminalBridge.sendInput(req.params.id, payload);
      if (body.waitMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, body.waitMs));
      }

      const snapshot = ctx.terminalBridge.readOutput(req.params.id, {
        sinceSeq: seq,
        tailLines: body.tailLines,
        stripAnsi: true,
        collapseProgressBars: true,
      });

      return {
        ok: true,
        runtimeId: req.params.id,
        startSeq: seq,
        ...snapshot,
      };
    },
  );

  fastify.get<{ Params: { id: string } }>(
    '/api/runtimes/:id/terminal/output',
    async (req) => {
      const runtime = ctx.runtimeService.getRuntime(req.params.id);
      if (!runtime) {
        throw new ColabApiError('RUNTIME_NOT_FOUND', `Runtime ${req.params.id} not found`, 404);
      }
      const q = TerminalReadQuerySchema.parse(req.query ?? {});
      const result = ctx.terminalBridge.readOutput(req.params.id, q);
      return {
        runtimeId: req.params.id,
        ...result,
      };
    },
  );

  fastify.post<{ Params: { id: string } }>(
    '/api/runtimes/:id/exec',
    async (req) => {
      const runtime = ctx.runtimeService.getRuntime(req.params.id);
      if (!runtime) {
        throw new ColabApiError('RUNTIME_NOT_FOUND', `Runtime ${req.params.id} not found`, 404);
      }
      const body = BackgroundExecSchema.parse(req.body ?? {});
      if(runtime.status!=='connected')throw new ColabApiError('VALIDATION_ERROR','Runtime is releasing or unavailable',409);
      return ctx.getAdapter().executeCommand(req.params.id, body);
    },
  );

  fastify.post<{ Params: { id: string } }>(
    '/api/runtimes/:id/training/watch',
    async (req) => {
      const body = TrainingWatchSchema.parse(req.body ?? {});
      return ctx.trainingMonitor.watchTraining({
        runtimeId: req.params.id,
        ...body,
      });
    },
  );

  fastify.post('/api/sync/upload-local', async (req) => {
    const body = LocalSyncUploadSchema.parse(req.body ?? {});
    return ctx.localFileSync.uploadLocalPath(body);
  });

  fastify.post('/api/sync/download-local', async (req) => {
    const body = LocalSyncDownloadSchema.parse(req.body ?? {});
    return ctx.localFileSync.downloadToLocalPath(body);
  });

  fastify.get('/api/codex/status', async () => {
    return { status: ctx.codexIntegration.getStatus() };
  });

  fastify.post('/api/codex/sync', async (req) => {
    const body = CodexSyncSchema.parse(req.body ?? {});
    const status = ctx.codexIntegration.syncConfig(body);
    return { status };
  });

  fastify.post('/api/desktop/focus', async () => {
    ctx.desktopHooks?.onFocusWindow?.();
    return { ok: true };
  });

  fastify.post('/api/desktop/open-external', async (req) => {
    const { url } = OpenExternalSchema.parse(req.body ?? {});
    if (!url.startsWith('https://') && !url.startsWith('http://')) {
      throw new ColabApiError('VALIDATION_ERROR', 'Only http/https URLs are permitted', 400);
    }
    ctx.desktopHooks?.onOpenExternal?.(url);
    return { ok: true };
  });
}
