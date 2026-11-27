import { REFERENCE_CCU_RATES } from '@colab-deck/shared';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';

export function registerLedgerRoutes(fastify: FastifyInstance, ctx: AppContext): void {
  fastify.get<{ Querystring: { limit?: string } }>('/api/ledger/sessions', async (req) => {
    const limit = req.query.limit ? Number(req.query.limit) : 200;
    return {
      sessions: ctx.ledger.listSessions(Number.isFinite(limit) && limit > 0 ? limit : 200),
    };
  });

  fastify.get<{ Querystring: { month?: string } }>('/api/ledger/summary', async (req) => {
    const activeBurn = ctx.runtimeService
      .getAllRuntimes()
      .reduce((sum, r) => sum + (REFERENCE_CCU_RATES[r.accelerator] ?? 0), 0);
    return {
      summary: ctx.ledger.getSummary(req.query.month, activeBurn),
    };
  });

  fastify.get<{ Querystring: { format?: string } }>('/api/ledger/export', async (req, reply) => {
    const format = req.query.format === 'json' ? 'json' : 'csv';
    const content = ctx.ledger.exportSessions(format);
    if (format === 'json') {
      reply.header('Content-Type', 'application/json; charset=utf-8');
      reply.header('Content-Disposition', 'attachment; filename="colab-deck-ledger.json"');
    } else {
      reply.header('Content-Type', 'text/csv; charset=utf-8');
      reply.header('Content-Disposition', 'attachment; filename="colab-deck-ledger.csv"');
    }
    return reply.send(content);
  });
}
