import { MockAccountCreateSchema } from '@colab-deck/shared';
import type { FastifyInstance } from 'fastify';
import { ColabApiError } from '../colab/errors.js';
import type { AppContext } from '../context.js';

export function registerAuthRoutes(fastify: FastifyInstance, ctx: AppContext): void {
  const refreshedLogins = new Set<string>();
  fastify.get('/api/accounts', async () => {
    return { accounts: ctx.accounts.listAccounts() };
  });

  fastify.post('/api/accounts/oauth/start', async () => {
    const address = fastify.server.address();
    const host = address && typeof address === 'object' && address.family === 'IPv6' ? '[::1]' : '127.0.0.1';
    const workbenchUrl = address && typeof address === 'object' ? `http://${host}:${address.port}/` : undefined;
    return ctx.accounts.startOAuthLogin(workbenchUrl);
  });

  fastify.post<{ Params: { id: string } }>('/api/accounts/:id/subscription/oauth/start', async (req) => {
    const address = fastify.server.address();
    const host = address && typeof address === 'object' && address.family === 'IPv6' ? '[::1]' : '127.0.0.1';
    const workbenchUrl = address && typeof address === 'object' ? `http://${host}:${address.port}/` : undefined;
    return ctx.accounts.startSubscriptionOAuthLogin(req.params.id, workbenchUrl);
  });

  fastify.get<{ Params: { state: string } }>(
    '/api/accounts/oauth/status/:state',
    async (req) => {
      const status = ctx.accounts.getOAuthLoginStatus(req.params.state);
      if (!status) {
        throw new ColabApiError('VALIDATION_ERROR', 'OAuth login state not found', 404);
      }
      if (status.status === 'completed' && status.account && !refreshedLogins.has(status.state)) {
        refreshedLogins.add(status.state);
        if (refreshedLogins.size > 100) refreshedLogins.delete(refreshedLogins.values().next().value!);
        void ctx.ccuPoller.refreshAccountNow(status.account.id).catch(() => undefined);
      }
      return status;
    },
  );

  fastify.post('/api/accounts/mock', async (req) => {
    const input = MockAccountCreateSchema.parse(req.body);
    const account = ctx.accounts.createMockAccount(input);
    return { account, accounts: ctx.accounts.listAccounts() };
  });

  fastify.post<{ Params: { id: string } }>('/api/accounts/:id/activate', async (req) => {
    const accounts = ctx.accounts.setActiveAccount(req.params.id);
    return { accounts };
  });

  fastify.delete<{ Params: { id: string } }>('/api/accounts/:id', async (req) => {
    const accounts = ctx.accounts.removeAccount(req.params.id);
    return { accounts };
  });

  fastify.post('/api/accounts/refresh-ccu', async () => {
    const accounts = await ctx.ccuPoller.refreshAllNow();
    return { accounts };
  });
}
