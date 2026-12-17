import { UpdateSettingsSchema } from '@colab-deck/shared';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';

export function registerSettingsRoutes(fastify: FastifyInstance, ctx: AppContext): void {
  fastify.get('/api/settings', async () => {
    return { settings: ctx.db.getSettings() };
  });

  fastify.put('/api/settings', async (req) => {
    const patch = UpdateSettingsSchema.parse(req.body ?? {});
    const prev = ctx.db.getSettings();
    const settings = ctx.db.updateSettings(patch);

    if (patch.ccuPollIntervalSec && patch.ccuPollIntervalSec !== prev.ccuPollIntervalSec) {
      ctx.ccuPoller.restart();
    }
    if (patch.telemetryIntervalSec && patch.telemetryIntervalSec !== prev.telemetryIntervalSec) {
      ctx.telemetryService.restart();
    }
    if (
      (patch.colabOAuthClientId !== undefined || patch.colabOAuthClientSecret !== undefined) &&
      settings.colabOAuthConfigured
    ) {
      void ctx.ccuPoller.refreshAllNow().catch(() => undefined);
    }

    return { settings };
  });
}
