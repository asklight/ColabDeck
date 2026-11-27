import type { AccountManager } from './auth/manager.js';
import type { ColabBackendAdapter, LiveColabAdapter } from './colab/adapter.js';
import type { HelperKernelManager } from './colab/helper-kernel.js';
import type { MockColabAdapter } from './colab/mock-adapter.js';
import type { TerminalBridge } from './colab/terminal-bridge.js';
import type { ServerConfig } from './config.js';
import type { ColabDeckDb } from './db/sqlite.js';
import type { CcuPollerService } from './services/ccu-poller.js';
import type { CodexIntegrationService } from './services/codex-integration.js';
import type { DriveSyncService } from './services/drive-sync.js';
import type { EventBus } from './services/event-bus.js';
import type { LedgerService } from './services/ledger.js';
import type { LocalFileSyncService } from './services/local-file-sync.js';
import type { RuntimeService } from './services/runtimes.js';
import type { TelemetryService } from './services/telemetry.js';
import type { TrainingMonitorService } from './services/training-monitor.js';

export interface DesktopHooks {
  onOpenExternal?: (url: string) => void;
  onFocusWindow?: () => void;
}

export interface AppContext {
  config: ServerConfig;
  db: ColabDeckDb;
  eventBus: EventBus;
  accounts: AccountManager;
  helperKernels: HelperKernelManager;
  liveAdapter: LiveColabAdapter;
  mockAdapter: MockColabAdapter;
  getAdapter: () => ColabBackendAdapter;
  ccuPoller: CcuPollerService;
  ledger: LedgerService;
  runtimeService: RuntimeService;
  telemetryService: TelemetryService;
  driveSync: DriveSyncService;
  terminalBridge: TerminalBridge;
  trainingMonitor: TrainingMonitorService;
  localFileSync: LocalFileSyncService;
  codexIntegration: CodexIntegrationService;
  desktopHooks?: DesktopHooks;
}
