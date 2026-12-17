export type SubscriptionTier = 'NONE' | 'PRO' | 'PRO_PLUS' | 'PAY_AS_YOU_GO';

export type AcceleratorModel = 'T4' | 'L4' | 'A100' | 'V5E1' | 'V28' | 'CPU';

export type RuntimeVariant = 'GPU' | 'TPU' | 'DEFAULT';

export type RuntimeShape = 'SHAPE_STANDARD' | 'SHAPE_HIGHMEM';

export type AccountStatus = 'active' | 'reauth_required' | 'error';

export interface FreeCcuQuotaInfo {
  remainingTokens?: number;
  nextRefillTimestampSec?: number;
}

export interface CcuInfo {
  subscriptionTier: SubscriptionTier | null;
  paidComputeUnitsBalance: number;
  consumptionRateHourly: number;
  rateSource: 'live' | 'estimated';
  estimatedHoursRemaining: number | null;
  assignmentsCount: number;
  eligibleAccelerators: AcceleratorModel[];
  freeCcuQuotaInfo?: FreeCcuQuotaInfo;
  fetchedAt: string;
}

export interface AccountSummary {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
  scopes: string[];
  status: AccountStatus;
  statusMessage?: string | null;
  isActive: boolean;
  ccu: CcuInfo | null;
  updatedAt: string;
}

export interface RuntimeSpecInfo {
  variant: RuntimeVariant;
  accelerator: AcceleratorModel;
  availableShapes: RuntimeShape[];
  estimatedCcuPerHour: number;
  vramGb: number;
  label: string;
}

export type RuntimeOwnership = 'managed' | 'external';

export type RuntimeStatus =
  | 'allocating'
  | 'queued'
  | 'connected'
  | 'unreachable'
  | 'releasing'
  | 'terminated';

export interface RuntimeQueueState {
  attempt: number;
  activeCandidate: AcceleratorModel;
  fallbackChain: AcceleratorModel[];
  nextRetryAt: string | null;
  lastError?: string;
}

export interface RuntimeInstance {
  id: string;
  accountId: string;
  accountEmail: string;
  label: string;
  ownership: RuntimeOwnership;
  status: RuntimeStatus;
  variant: RuntimeVariant;
  accelerator: AcceleratorModel;
  shape: RuntimeShape;
  endpoint: string;
  baseUrl: string;
  tokenExpiresAt: string;
  driveMounted: boolean;
  driveMountMethod?: DriveMountMethod;
  driveMountTimings?: DriveMountTimings;
  workspaceReady?: boolean;
  workspacePhase?: 'connected' | 'mounting' | 'auth_required' | 'restoring' | 'verifying' | 'ready' | 'failed' | 'cancelled';
  workspaceError?: string;
  createdAt: string;
  queueState?: RuntimeQueueState;
}

export interface PreemptedRuntimeNotice {
  runtimeId: string;
  accountId: string;
  accountEmail: string;
  label: string;
  variant: RuntimeVariant;
  accelerator: AcceleratorModel;
  shape: RuntimeShape;
  preemptedAt: string;
  reason: string;
}

export interface GpuDeviceMetrics {
  index: number;
  name: string;
  uuid: string;
  utilizationGpuPct: number;
  memoryUsedMb: number;
  memoryTotalMb: number;
  temperatureC: number;
  powerDrawW: number;
  powerLimitW: number;
  clockSmMhz: number;
}

export interface CudaProcessInfo {
  pid: number;
  processName: string;
  command: string;
  usedMemoryMb: number;
  protected: boolean;
}

export interface TelemetrySnapshot {
  runtimeId: string;
  timestamp: string;
  ramUsedMb: number;
  ramTotalMb: number;
  diskUsedGb: number;
  diskTotalGb: number;
  gpus: GpuDeviceMetrics[];
  processes: CudaProcessInfo[];
  source: 'baseline' | 'deep';
  hasActiveWorkload?: boolean;
  keepAliveActive?: boolean;
}

export type DriveChannel = 'runtime_ssd' | 'runtime_drive';

export type DriveCredentialSource = 'oauth' | 'rclone_import';

export type DriveMountMethod = 'rclone' | 'dfs_ephemeral' | 'existing';

export interface DriveMountTimings {
  kernelMs?: number;
  prepMs?: number;
  rcloneDownloadMs?: number;
  rcloneExtractMs?: number;
  mountMs?: number;
  workspaceMs?: number;
  totalMs: number;
  rcloneSource?: string;
  fuseMethod?: string;
  attempts?: number;
}

export interface DriveCredentialSummary {
  id: string;
  accountId: string | null;
  source: DriveCredentialSource;
  label: string;
  driveEmail: string | null;
  remoteName: string;
  hasCustomClient: boolean;
  isDefault: boolean;
  status: 'active' | 'error';
  statusMessage?: string | null;
  updatedAt: string;
}

export interface DriveEntry {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size: number;
  modifiedAt: string;
  mimeType?: string;
}

export type TransferStatus =
  | 'queued'
  | 'packing'
  | 'uploading'
  | 'extracting'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type TransferMode = 'single_chunked' | 'archive_bundle' | 'direct';

export interface TransferTask {
  id: string;
  runtimeId: string;
  channel: DriveChannel;
  name: string;
  targetPath: string;
  mode: TransferMode;
  fileCount: number;
  bytesTotal: number;
  bytesTransferred: number;
  chunksTotal: number;
  chunksCompleted: number;
  speedBytesPerSec: number;
  status: TransferStatus;
  message?: string;
  startedAt: string;
  updatedAt: string;
}

export interface UsageSession {
  id: string;
  accountId: string;
  accountEmail: string;
  runtimeId: string;
  accelerator: AcceleratorModel;
  shape: RuntimeShape;
  startedAt: string;
  endedAt: string | null;
  startCcu: number;
  endCcu: number | null;
  consumedCcu: number;
  stopReason: string | null;
}

export interface LedgerSummary {
  month: string;
  monthlyQuotaTargetCcu: number;
  totalConsumedCcu: number;
  remainingQuotaCcu: number;
  activeBurnRateHourly: number;
  byAccelerator: Record<string, { hours: number; ccu: number; sessions: number }>;
  dailySeries: Array<{ date: string; ccu: number; hours: number }>;
}

export interface AppSettings {
  mockMode: boolean;
  colabOAuthConfigured: boolean;
  colabOAuthClientIdMask: string;
  driveOAuthConfigured: boolean;
  driveOAuthClientIdMask: string;
  ccuPollIntervalSec: number;
  telemetryIntervalSec: number;
}

export type ColabErrorCode =
  | 'TOO_MANY_ACTIVE_RUNTIMES'
  | 'QUOTA_EXCEEDED_USAGE_TIME'
  | 'DENYLISTED'
  | 'ACCELERATOR_UNAVAILABLE'
  | 'REAUTH_REQUIRED'
  | 'DRIVE_CONSENT_REQUIRED'
  | 'RUNTIME_NOT_FOUND'
  | 'VALIDATION_ERROR'
  | 'INTERNAL_ERROR';

export interface ApiErrorPayload {
  error: string;
  code: ColabErrorCode;
  details?: Record<string, unknown>;
}

export const REFERENCE_CCU_RATES: Record<AcceleratorModel, number> = {
  CPU: 0.07,
  T4: 1.15,
  L4: 2.3,
  V5E1: 2.0,
  V28: 2.2,
  A100: 6.9,
};

export interface CodexIntegrationStatus {
  configured: boolean;
  configPath: string;
  skillPath: string;
  exePath: string;
  bridgePath: string;
  pathValid: boolean;
  skillInstalled: boolean;
  lastMcpCallAt: string | null;
  lastMcpTool: string | null;
}

export interface BackgroundExecResult {
  runtimeId: string;
  command: string;
  cwd: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export type TrainingWatchStatus =
  | 'running'
  | 'completed'
  | 'error_detected'
  | 'preempted'
  | 'gpu_idle';

export interface TrainingWatchResult {
  runtimeId: string;
  status: TrainingWatchStatus;
  reason: string;
  matchedPattern?: string;
  newOutput: string;
  nextSeq: number;
  activeTerminalClients: number;
  extractedMetrics: Record<string, number | string>;
  telemetry: TelemetrySnapshot | null;
  accountCcuBalance: number | null;
  waitedMs: number;
}
