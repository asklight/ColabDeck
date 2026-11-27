import crypto from 'node:crypto';
import {
  type LedgerSummary,
  REFERENCE_CCU_RATES,
  type RuntimeInstance,
  type UsageSession,
} from '@colab-deck/shared';
import type { ColabDeckDb } from '../db/sqlite.js';
import type { EventBus } from './event-bus.js';

export class LedgerService {
  private readonly db: ColabDeckDb;
  private readonly eventBus: EventBus;
  private readonly monthlyQuotaTargetCcu: number;

  constructor(deps: {
    db: ColabDeckDb;
    eventBus: EventBus;
    monthlyQuotaTargetCcu?: number;
  }) {
    this.db = deps.db;
    this.eventBus = deps.eventBus;
    this.monthlyQuotaTargetCcu = deps.monthlyQuotaTargetCcu ?? 200;
  }

  startSession(params: {
    runtime: RuntimeInstance;
    startCcu: number;
  }): UsageSession {
    const session: UsageSession = {
      id: `sess-${crypto.randomUUID().slice(0, 10)}`,
      accountId: params.runtime.accountId,
      accountEmail: params.runtime.accountEmail,
      runtimeId: params.runtime.id,
      accelerator: params.runtime.accelerator,
      shape: params.runtime.shape,
      startedAt: new Date().toISOString(),
      endedAt: null,
      startCcu: params.startCcu,
      endCcu: null,
      consumedCcu: 0,
      stopReason: null,
    };
    this.db.insertUsageSession(session);
    this.eventBus.emit({ type: 'ledger.updated', summary: this.getSummary() });
    return session;
  }

  endSession(params: {
    runtimeId: string;
    endCcu: number | null;
    stopReason: string;
  }): void {
    const active = this.db.getActiveSessionForRuntime(params.runtimeId);
    if (!active) return;

    const endedAt = new Date().toISOString();
    const elapsedHours = Math.max(
      0,
      (Date.parse(endedAt) - Date.parse(active.startedAt)) / 3600_000,
    );
    const rate = REFERENCE_CCU_RATES[active.accelerator] ?? 1.0;

    let consumed = elapsedHours * rate;
    if (params.endCcu !== null && active.startCcu > params.endCcu) {
      const delta = active.startCcu - params.endCcu;
      if (delta > 0.005) {
        consumed = delta;
      }
    }

    this.db.closeUsageSession({
      runtimeId: params.runtimeId,
      endedAt,
      endCcu: params.endCcu,
      consumedCcu: Number(consumed.toFixed(4)),
      stopReason: params.stopReason,
    });
    this.eventBus.emit({ type: 'ledger.updated', summary: this.getSummary() });
  }

  listSessions(limit = 200): UsageSession[] {
    return this.db.listUsageSessions(limit);
  }

  getSummary(month?: string, activeBurnRateHourly = 0): LedgerSummary {
    const targetMonth = month || new Date().toISOString().slice(0, 7);
    const sessions = this.db.listUsageSessions(1000);
    const inMonth = sessions.filter((s) => s.startedAt.startsWith(targetMonth));

    let totalConsumedCcu = 0;
    const byAccelerator: LedgerSummary['byAccelerator'] = {};
    const dailyMap = new Map<string, { ccu: number; hours: number }>();

    for (const sess of inMonth) {
      const endMs = sess.endedAt ? Date.parse(sess.endedAt) : Date.now();
      const hours = Math.max(0, (endMs - Date.parse(sess.startedAt)) / 3600_000);
      const ccu =
        sess.endedAt !== null
          ? sess.consumedCcu
          : Number((hours * (REFERENCE_CCU_RATES[sess.accelerator] ?? 1.0)).toFixed(4));

      totalConsumedCcu += ccu;

      const accStats = byAccelerator[sess.accelerator] ?? { hours: 0, ccu: 0, sessions: 0 };
      accStats.hours = Number((accStats.hours + hours).toFixed(2));
      accStats.ccu = Number((accStats.ccu + ccu).toFixed(2));
      accStats.sessions += 1;
      byAccelerator[sess.accelerator] = accStats;

      const dateKey = sess.startedAt.slice(0, 10);
      const dayStats = dailyMap.get(dateKey) ?? { ccu: 0, hours: 0 };
      dayStats.ccu = Number((dayStats.ccu + ccu).toFixed(2));
      dayStats.hours = Number((dayStats.hours + hours).toFixed(2));
      dailyMap.set(dateKey, dayStats);
    }

    const dailySeries = Array.from(dailyMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, stats]) => ({ date, ccu: stats.ccu, hours: stats.hours }));

    const roundedTotal = Number(totalConsumedCcu.toFixed(2));
    return {
      month: targetMonth,
      monthlyQuotaTargetCcu: this.monthlyQuotaTargetCcu,
      totalConsumedCcu: roundedTotal,
      remainingQuotaCcu: Number(Math.max(0, this.monthlyQuotaTargetCcu - roundedTotal).toFixed(2)),
      activeBurnRateHourly: Number(activeBurnRateHourly.toFixed(2)),
      byAccelerator,
      dailySeries,
    };
  }

  exportSessions(format: 'csv' | 'json'): string {
    const sessions = this.listSessions(1000);
    if (format === 'json') {
      return JSON.stringify(sessions, null, 2);
    }

    const headers = [
      'id',
      'accountId',
      'accountEmail',
      'runtimeId',
      'accelerator',
      'shape',
      'startedAt',
      'endedAt',
      'startCcu',
      'endCcu',
      'consumedCcu',
      'stopReason',
    ];
    const escapeCsv = (val: unknown) => {
      const str = val === null || val === undefined ? '' : String(val);
      return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
    };
    const rows = sessions.map((s) =>
      [
        s.id,
        s.accountId,
        s.accountEmail,
        s.runtimeId,
        s.accelerator,
        s.shape,
        s.startedAt,
        s.endedAt ?? '',
        s.startCcu,
        s.endCcu ?? '',
        s.consumedCcu,
        s.stopReason ?? '',
      ]
        .map(escapeCsv)
        .join(','),
    );
    return [headers.join(','), ...rows].join('\n');
  }
}
