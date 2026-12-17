import type {
  AccountSummary,
  DriveCredentialSummary,
  DriveMountMethod,
  DriveMountTimings,
  LedgerSummary,
  PreemptedRuntimeNotice,
  RuntimeInstance,
  RuntimeQueueState,
  TelemetrySnapshot,
  TransferTask,
} from './types.js';

export type ServerEvent =
  | {
      type: 'accounts.updated';
      accounts: AccountSummary[];
    }
  | {
      type: 'runtimes.updated';
      runtimes: RuntimeInstance[];
    }
  | {
      type: 'runtime.queue_progress';
      requestId: string;
      accountId: string;
      state: RuntimeQueueState;
    }
  | {
      type: 'telemetry.tick';
      snapshot: TelemetrySnapshot;
    }
  | {
      type: 'drive.auth_required';
      runtimeId: string;
      consentUrl: string;
      isNewRequest?: boolean;
      fallbackFromRclone?: boolean;
      fallbackReason?: string;
    }
  | {
      type: 'drive.mount_status';
      runtimeId: string;
      mounted: boolean;
      status: 'mounting' | 'mounted' | 'cancelled' | 'error';
      method?: DriveMountMethod;
      durationMs?: number;
      timings?: DriveMountTimings;
      fallbackFromRclone?: boolean;
      fallbackReason?: string;
      message?: string;
    }
  | { type: 'drive.credentials_updated'; credentials: DriveCredentialSummary[] }
  | {
      type: 'transfer.updated';
      task: TransferTask;
    }
  | {
      type: 'ledger.updated';
      summary: LedgerSummary;
    }
  | {
      type: 'runtime.preempted';
      notice: PreemptedRuntimeNotice;
    }
  | {
      type: 'training.alert';
      runtimeId: string;
      level: 'info' | 'success' | 'warning' | 'error';
      title: string;
      message: string;
    }
  | {
      type: 'codex.activity';
      timestamp: string;
      toolName: string;
    };
