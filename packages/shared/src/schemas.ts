import { z } from 'zod';

export const AcceleratorSchema = z.enum(['T4', 'L4', 'A100', 'V5E1', 'V28', 'CPU']);
export const VariantSchema = z.enum(['GPU', 'TPU', 'DEFAULT']);
export const ShapeSchema = z.enum(['SHAPE_STANDARD', 'SHAPE_HIGHMEM']);

export const ConnectRuntimeSchema = z.object({
  accountId: z.string().min(1).optional(),
  label: z.string().min(1).max(120).optional(),
  variant: VariantSchema.default('GPU'),
  accelerator: AcceleratorSchema.default('L4'),
  fallbackAccelerators: z.array(AcceleratorSchema).default([]),
  highMem: z.boolean().default(false),
  retryOnUnavailable: z.boolean().default(false),
  retryIntervalSec: z.number().int().min(3).max(300).default(10),
  maxRetryAttempts: z.number().int().min(1).max(60).default(6),
  waitForDriveMount: z.boolean().optional(),
  driveMountWaitTimeoutMs: z.number().int().min(3000).max(120000).optional(),
});

export const KillProcessSchema = z.object({
  signal: z.enum(['SIGTERM', 'SIGKILL']).default('SIGTERM'),
});

export const UpdateSettingsSchema = z.object({
  mockMode: z.boolean().optional(),
  colabOAuthClientId: z.string().max(256).optional(),
  colabOAuthClientSecret: z.string().max(256).optional(),
  driveOAuthClientId: z.string().max(256).optional(),
  driveOAuthClientSecret: z.string().max(256).optional(),
  ccuPollIntervalSec: z.number().int().min(15).max(600).optional(),
  telemetryIntervalSec: z.number().int().min(2).max(60).optional(),
});

export const StartDriveOAuthSchema = z.object({
  accountId: z.string().min(1).nullable().optional(),
  label: z.string().min(1).max(80).optional(),
  isDefault: z.boolean().optional(),
  clientId: z.string().max(256).optional(),
  clientSecret: z.string().max(256).optional(),
});

export const ImportDriveRcloneSchema = z.object({
  accountId: z.string().min(1).nullable().optional(),
  label: z.string().min(1).max(80).optional(),
  remoteName: z.string().min(1).max(80).optional(),
  configText: z.string().min(1).max(65536),
  isDefault: z.boolean().optional(),
  clientId: z.string().max(256).optional(),
  clientSecret: z.string().max(256).optional(),
  driveEmail: z.string().email().optional(),
});

export const UpdateDriveCredentialSchema = z.object({
  label: z.string().min(1).max(80).optional(),
  isDefault: z.boolean().optional(),
  accountId: z.string().min(1).nullable().optional(),
});

export const MockAccountCreateSchema = z.object({
  email: z.string().email(),
  name: z.string().min(1).max(80),
  subscriptionTier: z.enum(['NONE', 'PRO', 'PRO_PLUS', 'PAY_AS_YOU_GO']).default('PRO'),
  balance: z.number().min(0).max(5000).default(180),
});

export const DriveMutationSchema = z.object({
  runtimeId: z.string().min(1),
  channel: z.enum(['runtime_ssd', 'runtime_drive']),
  path: z.string().min(1).max(1024),
  newPath: z.string().min(1).max(1024).optional(),
});

export const TerminalSendSchema = z.object({
  command: z.string().max(32768).optional(),
  rawKeys: z.string().max(32768).optional(),
  interrupt: z.boolean().default(false),
  waitMs: z.number().int().min(0).max(15000).default(1500),
  tailLines: z.number().int().min(1).max(1000).default(120),
});

export const TerminalReadQuerySchema = z.object({
  sinceSeq: z.coerce.number().int().min(0).optional(),
  tailLines: z.coerce.number().int().min(1).max(2000).default(200),
  stripAnsi: z
    .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
    .optional()
    .transform((v) => v === undefined || v === true || v === 'true' || v === '1'),
  collapseProgressBars: z
    .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
    .optional()
    .transform((v) => v === undefined || v === true || v === 'true' || v === '1'),
});

export const BackgroundExecSchema = z.object({
  command: z.string().min(1).max(32768),
  cwd: z.string().min(1).max(1024).default('/content/workspace'),
  timeoutMs: z.number().int().min(1000).max(300000).default(30000),
});

export const TrainingWatchSchema = z.object({
  sinceSeq: z.number().int().min(0).optional(),
  waitSec: z.number().int().min(1).max(300).default(30),
  completionPatterns: z.array(z.string().min(1).max(256)).default([]),
  errorPatterns: z.array(z.string().min(1).max(256)).default([]),
  idleGpuAlertSec: z.number().int().min(5).max(3600).optional(),
  detectShellIdle: z.boolean().default(false),
});

export const LocalSyncUploadSchema = z.object({
  runtimeId: z.string().min(1),
  channel: z.enum(['runtime_ssd', 'runtime_drive']).default('runtime_ssd'),
  localPath: z.string().min(1).max(2048),
  remotePath: z.string().min(1).max(1024).default('/content/workspace'),
  excludePatterns: z.array(z.string().min(1).max(256)).default([]),
});

export const LocalSyncDownloadSchema = z.object({
  runtimeId: z.string().min(1),
  channel: z.enum(['runtime_ssd', 'runtime_drive']).default('runtime_ssd'),
  remotePath: z.string().min(1).max(1024),
  localPath: z.string().min(1).max(2048),
});

export const CodexSyncSchema = z.object({
  exePath: z.string().min(1).max(2048).optional(),
  bridgePath: z.string().min(1).max(2048).optional(),
  nodeCommand: z.string().min(1).max(2048).optional(),
});
