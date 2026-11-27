import type {
  TelemetrySnapshot,
  TrainingWatchResult,
  TrainingWatchStatus,
} from '@colab-deck/shared';
import { ColabApiError } from '../colab/errors.js';
import type { TerminalBridge } from '../colab/terminal-bridge.js';
import { extractTrainingMetrics } from '../utils/terminal-cleaner.js';
import type { AccountManager } from '../auth/manager.js';
import type { EventBus } from './event-bus.js';
import type { RuntimeService } from './runtimes.js';
import type { TelemetryService } from './telemetry.js';

export interface WatchTrainingParams {
  runtimeId: string;
  sinceSeq?: number;
  waitSec?: number;
  completionPatterns?: string[];
  errorPatterns?: string[];
  idleGpuAlertSec?: number;
  detectShellIdle?: boolean;
}

const DEFAULT_ERROR_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'CUDA out of memory', regex: /CUDA out of memory/i },
  { label: 'OutOfMemoryError', regex: /\b(?:torch\.)?OutOfMemoryError\b/i },
  { label: 'Python Traceback', regex: /Traceback \(most recent call last\):/ },
  { label: 'RuntimeError', regex: /\bRuntimeError:/ },
  { label: 'NCCL error', regex: /\bNCCL error\b/i },
  { label: 'Segmentation fault', regex: /Segmentation fault/i },
  { label: 'Process Killed (OOM/SIGKILL)', regex: /(?:^|\n)\s*Killed\s*(?:\n|$)/ },
  { label: 'Loss NaN', regex: /\b(?:train_)?(?:val_)?loss\s*[:=]\s*nan\b/i },
];

const SHELL_PROMPT_TAIL_REGEX = /(?:^|\n)(?:\([^)\n]+\)\s*)?[\w.-]+@[\w.-]+:[^\n]*[#\$]\s*$/;

function compileCustomPattern(pattern: string): { label: string; regex: RegExp } {
  try {
    return { label: pattern, regex: new RegExp(pattern, 'i') };
  } catch {
    const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return { label: pattern, regex: new RegExp(escaped, 'i') };
  }
}

export class TrainingMonitorService {
  private readonly terminalBridge: TerminalBridge;
  private readonly runtimeService: RuntimeService;
  private readonly telemetryService: TelemetryService;
  private readonly eventBus: EventBus;
  private readonly accounts: AccountManager;
  private readonly gpuIdleSinceByRuntime = new Map<string, number>();

  constructor(deps: {
    terminalBridge: TerminalBridge;
    runtimeService: RuntimeService;
    telemetryService: TelemetryService;
    eventBus: EventBus;
    accounts: AccountManager;
  }) {
    this.terminalBridge = deps.terminalBridge;
    this.runtimeService = deps.runtimeService;
    this.telemetryService = deps.telemetryService;
    this.eventBus = deps.eventBus;
    this.accounts = deps.accounts;
  }

  private getAccountBalance(accountId: string | undefined): number | null {
    if (!accountId) return null;
    const acc = this.accounts.getAccount(accountId);
    return acc?.ccu?.paidComputeUnitsBalance ?? null;
  }

  private matchPatterns(
    text: string,
    patterns: Array<{ label: string; regex: RegExp }>,
  ): string | null {
    if (!text) return null;
    for (const p of patterns) {
      if (p.regex.test(text)) {
        return p.label;
      }
    }
    return null;
  }

  private checkGpuIdleDuration(snapshot: TelemetrySnapshot | null): number {
    if (!snapshot) return 0;
    const maxGpuUtil =
      snapshot.gpus.length > 0
        ? Math.max(...snapshot.gpus.map((g) => g.utilizationGpuPct))
        : 0;
    const isIdle =
      snapshot.gpus.length > 0 &&
      maxGpuUtil <= 1 &&
      snapshot.processes.length === 0 &&
      !snapshot.hasActiveWorkload;

    if (!isIdle) {
      this.gpuIdleSinceByRuntime.delete(snapshot.runtimeId);
      return 0;
    }

    const now = Date.now();
    const firstIdle = this.gpuIdleSinceByRuntime.get(snapshot.runtimeId) ?? now;
    this.gpuIdleSinceByRuntime.set(snapshot.runtimeId, firstIdle);
    return Math.floor((now - firstIdle) / 1000);
  }

  async watchTraining(params: WatchTrainingParams): Promise<TrainingWatchResult> {
    const startedMs = Date.now();
    const { runtimeId } = params;
    const waitSec = Math.max(1, Math.min(300, params.waitSec ?? 30));
    const startSeq = params.sinceSeq ?? this.terminalBridge.getNextSeq(runtimeId);

    const existingPreempted = this.runtimeService
      .getRecentPreempted()
      .find((n) => n.runtimeId === runtimeId);
    const runtime = this.runtimeService.getRuntime(runtimeId);

    if (!runtime) {
      if (existingPreempted) {
        const readRes = this.terminalBridge.readOutput(runtimeId, {
          sinceSeq: startSeq,
          stripAnsi: true,
          collapseProgressBars: true,
          tailLines: 200,
        });
        return {
          runtimeId,
          status: 'preempted',
          reason: existingPreempted.reason,
          newOutput: readRes.output,
          nextSeq: readRes.nextSeq,
          activeTerminalClients: readRes.activeClients,
          extractedMetrics: extractTrainingMetrics(readRes.output),
          telemetry: null,
          accountCcuBalance: this.getAccountBalance(existingPreempted.accountId),
          waitedMs: Date.now() - startedMs,
        };
      }
      throw new ColabApiError('RUNTIME_NOT_FOUND', `Runtime ${runtimeId} not found`, 404);
    }

    await this.terminalBridge.ensureSession(runtimeId).catch(() => undefined);

    const errorRegexes = [
      ...DEFAULT_ERROR_PATTERNS,
      ...(params.errorPatterns ?? []).map(compileCustomPattern),
    ];
    const completionRegexes = (params.completionPatterns ?? []).map(compileCustomPattern);

    interface WatchOutcome {
      status: TrainingWatchStatus;
      reason: string;
      matchedPattern?: string;
    }

    const initialRead = this.terminalBridge.readOutput(runtimeId, {
      sinceSeq: startSeq,
      stripAnsi: true,
      collapseProgressBars: true,
      tailLines: 240,
    });

    let outcome: WatchOutcome | null = null;
    const initialErr = this.matchPatterns(initialRead.output, errorRegexes);
    if (initialErr) {
      outcome = {
        status: 'error_detected',
        reason: `终端输出检测到异常关键字: ${initialErr}`,
        matchedPattern: initialErr,
      };
    } else {
      const initialDone = this.matchPatterns(initialRead.output, completionRegexes);
      if (initialDone) {
        outcome = {
          status: 'completed',
          reason: `终端输出命中完成关键字: ${initialDone}`,
          matchedPattern: initialDone,
        };
      }
    }

    if (!outcome) {
      outcome = await new Promise<WatchOutcome>((resolve) => {
        let done = false;
        let errorTailTimer: NodeJS.Timeout | null = null;
        let idlePollTimer: NodeJS.Timeout | null = null;
        let deadlineTimer: NodeJS.Timeout | null = null;
        let unsubTerm: (() => void) | null = null;
        let unsubBus: (() => void) | null = null;

        const finish = (status: TrainingWatchStatus, reason: string, pattern?: string) => {
          if (done) return;
          done = true;
          if (errorTailTimer) clearTimeout(errorTailTimer);
          if (idlePollTimer) clearInterval(idlePollTimer);
          if (deadlineTimer) clearTimeout(deadlineTimer);
          unsubTerm?.();
          unsubBus?.();
          resolve({ status, reason, matchedPattern: pattern });
        };

        const evaluateOutput = () => {
          if (done) return;
          const snap = this.terminalBridge.readOutput(runtimeId, {
            sinceSeq: startSeq,
            stripAnsi: true,
            collapseProgressBars: true,
            tailLines: 240,
          });

          const errMatch = this.matchPatterns(snap.output, errorRegexes);
          if (errMatch) {
            if (!errorTailTimer) {
              errorTailTimer = setTimeout(() => {
                finish(
                  'error_detected',
                  `终端输出检测到异常关键字: ${errMatch}`,
                  errMatch,
                );
              }, 300);
              errorTailTimer.unref?.();
            }
            return;
          }

          const doneMatch = this.matchPatterns(snap.output, completionRegexes);
          if (doneMatch) {
            finish('completed', `终端输出命中完成关键字: ${doneMatch}`, doneMatch);
            return;
          }

          if (
            params.detectShellIdle &&
            snap.output.trim().length > 0 &&
            SHELL_PROMPT_TAIL_REGEX.test(snap.output)
          ) {
            void this.telemetryService
              .fetchNow(runtimeId, 'deep')
              .then((tel) => {
                if (tel.processes.length === 0 && !tel.hasActiveWorkload) {
                  finish(
                    'completed',
                    '命令执行结束，终端已返回 shell 提示符且无活跃 GPU 训练进程',
                  );
                }
              })
              .catch(() => undefined);
          }
        };

        unsubTerm = this.terminalBridge.subscribeOutput(runtimeId, () => {
          evaluateOutput();
        });

        unsubBus = this.eventBus.subscribe((ev) => {
          if (ev.type === 'runtime.preempted' && ev.notice.runtimeId === runtimeId) {
            finish('preempted', ev.notice.reason);
          } else if (
            ev.type === 'runtimes.updated' &&
            !ev.runtimes.some((r) => r.id === runtimeId)
          ) {
            finish('preempted', '实例已从活跃列表移除（可能被抢占或释放）');
          } else if (ev.type === 'telemetry.tick' && ev.snapshot.runtimeId === runtimeId) {
            const idleSec = this.checkGpuIdleDuration(ev.snapshot);
            if (params.idleGpuAlertSec && idleSec >= params.idleGpuAlertSec) {
              finish(
                'gpu_idle',
                `GPU 利用率持续低于 1% 且无 CUDA 进程已达 ${idleSec}s`,
              );
            }
          }
        });

        if (params.idleGpuAlertSec) {
          idlePollTimer = setInterval(() => {
            void this.telemetryService
              .fetchNow(runtimeId, 'deep')
              .then((tel) => {
                const idleSec = this.checkGpuIdleDuration(tel);
                if (params.idleGpuAlertSec && idleSec >= params.idleGpuAlertSec) {
                  finish(
                    'gpu_idle',
                    `GPU 利用率持续低于 1% 且无 CUDA 进程已达 ${idleSec}s`,
                  );
                }
              })
              .catch(() => undefined);
          }, 5000);
          idlePollTimer.unref?.();
        }

        deadlineTimer = setTimeout(() => {
          finish('running', `已值守 ${waitSec}s，训练仍在正常推进`);
        }, waitSec * 1000);
        deadlineTimer.unref?.();
      });
    }

    const finalStatus = outcome.status;
    const settledReason = outcome.reason;
    const matchedPattern = outcome.matchedPattern;
    const finalRead = this.terminalBridge.readOutput(runtimeId, {
      sinceSeq: startSeq,
      stripAnsi: true,
      collapseProgressBars: true,
      tailLines: 240,
    });
    const historyRead = this.terminalBridge.readOutput(runtimeId, {
      sinceSeq: 0,
      stripAnsi: true,
      collapseProgressBars: true,
      tailLines: 160,
    });

    if (finalStatus === 'error_detected') {
      this.eventBus.emit({
        type: 'training.alert',
        runtimeId,
        level: 'error',
        title: `ColabDeck 训练告警 (${runtime.accelerator})`,
        message: settledReason,
      });
    } else if (finalStatus === 'completed') {
      this.eventBus.emit({
        type: 'training.alert',
        runtimeId,
        level: 'success',
        title: `ColabDeck 训练完成 (${runtime.accelerator})`,
        message: settledReason,
      });
    } else if (finalStatus === 'preempted') {
      this.eventBus.emit({
        type: 'training.alert',
        runtimeId,
        level: 'warning',
        title: `ColabDeck 实例中断 (${runtime.accelerator})`,
        message: settledReason,
      });
    } else if (finalStatus === 'gpu_idle') {
      this.eventBus.emit({
        type: 'training.alert',
        runtimeId,
        level: 'warning',
        title: `ColabDeck GPU 闲置告警 (${runtime.accelerator})`,
        message: settledReason,
      });
    }

    let telemetry: TelemetrySnapshot | null = this.telemetryService.getLatest(runtimeId);
    if (finalStatus !== 'preempted' && this.runtimeService.getRuntime(runtimeId)) {
      telemetry = await this.telemetryService
        .fetchNow(runtimeId, 'deep')
        .catch(() => telemetry);
    }

    const metrics = extractTrainingMetrics(
      finalRead.output.trim() ? finalRead.output : historyRead.output,
    );

    return {
      runtimeId,
      status: finalStatus,
      reason: settledReason,
      matchedPattern,
      newOutput: finalRead.output,
      nextSeq: finalRead.nextSeq,
      activeTerminalClients: finalRead.activeClients,
      extractedMetrics: metrics,
      telemetry,
      accountCcuBalance: this.getAccountBalance(runtime.accountId),
      waitedMs: Date.now() - startedMs,
    };
  }
}
