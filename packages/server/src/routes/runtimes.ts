import {
  AcceleratorSchema,
  ConnectRuntimeSchema,
  KillProcessSchema,
} from '@colab-deck/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ColabApiError } from '../colab/errors.js';
import type { AppContext } from '../context.js';

const MockExternalSchema = z.object({
  accountId: z.string().min(1).optional(),
  accelerator: AcceleratorSchema.default('T4'),
});

export function registerRuntimeRoutes(fastify: FastifyInstance, ctx: AppContext): void {
  fastify.get<{ Querystring: { accountId?: string } }>('/api/runtimes/specs', async (req) => {
    const specs = await ctx.runtimeService.listRuntimeSpecs(req.query.accountId);
    return { specs };
  });

  fastify.get<{ Querystring: { accountId?: string } }>('/api/runtimes', async (req) => {
    const runtimes = await ctx.runtimeService.reconcileRuntimes(req.query.accountId);
    return { runtimes };
  });

  fastify.post('/api/runtimes/connect', async (req) => {
    const input = ConnectRuntimeSchema.parse(req.body ?? {});
    const runtime = await ctx.runtimeService.connectRuntime(input);
    const mount = input.waitForDriveMount && ctx.driveCredentials.hasCredentialForAccount(runtime.accountId)
      ? await ctx.driveSync.waitForAutoMount(runtime.id, input.driveMountWaitTimeoutMs)
      : undefined;
    return { runtime: ctx.runtimeService.getRuntime(runtime.id) ?? runtime, mount };
  });

  fastify.post<{ Params: { id: string } }>(
    '/api/runtimes/preempted/:id/dismiss',
    async (req) => {
      ctx.runtimeService.dismissPreempted(req.params.id);
      return { ok: true };
    },
  );

  fastify.post('/api/runtimes/mock/external', async (req) => {
    if (!ctx.db.getSettings().mockMode) {
      throw new ColabApiError(
        'VALIDATION_ERROR',
        'Mock external runtime helper is only available in Mock mode',
        400,
      );
    }
    const parsed = MockExternalSchema.parse(req.body ?? {});
    const accountId = parsed.accountId || ctx.accounts.getActiveAccount()?.id;
    if (!accountId) {
      throw new ColabApiError('VALIDATION_ERROR', 'No active account', 400);
    }
    ctx.mockAdapter.addExternalRuntime(accountId, parsed.accelerator);
    const runtimes = await ctx.runtimeService.reconcileRuntimes(accountId);
    return { runtimes };
  });

  fastify.delete<{ Params: { id: string }; Querystring: { reason?: string } }>(
    '/api/runtimes/:id',
    async (req) => {
      await ctx.runtimeService.disconnectRuntime(req.params.id, req.query.reason || 'manual_release');
      return { ok: true };
    },
  );

  fastify.post<{ Params: { id: string } }>('/api/runtimes/:id/refresh', async (req) => {
    const runtime = await ctx.runtimeService.refreshRuntimeConnection(req.params.id);
    return { runtime };
  });

  fastify.get<{
    Params: { id: string };
    Querystring: { fresh?: string; mode?: 'baseline' | 'deep' };
  }>('/api/runtimes/:id/telemetry', async (req) => {
    const forceFresh = req.query.fresh === '1' || !ctx.telemetryService.getLatest(req.params.id);
    const latest = forceFresh
      ? await ctx.telemetryService.fetchNow(req.params.id, req.query.mode ?? (ctx.driveSync.isMounting(req.params.id) ? 'baseline' : 'deep'))
      : ctx.telemetryService.getLatest(req.params.id)!;
    const history = ctx.telemetryService.getHistory(req.params.id);
    return { latest, history };
  });

  fastify.post<{ Params: { id: string; pid: string } }>(
    '/api/runtimes/:id/processes/:pid/kill',
    async (req) => {
      const pid = Number(req.params.pid);
      if (!Number.isInteger(pid)) {
        throw new ColabApiError('VALIDATION_ERROR', 'Invalid PID parameter', 400);
      }
      const body = KillProcessSchema.parse(req.body ?? {});
      const telemetry = await ctx.telemetryService.killProcess(req.params.id, pid, body.signal);
      return { ok: true, telemetry };
    },
  );
}
