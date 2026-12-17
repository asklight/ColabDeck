import { z } from "zod";
import { AcceleratorSchema } from "./schemas.js";

export const ReleasePolicySchema = z.object({
  mode: z.enum(["manual", "after_verified", "delayed"]).default("manual"),
  authorized: z.boolean().default(false),
  graceSeconds: z.number().int().min(0).max(86400).default(300),
});
export type ReleasePolicy = z.infer<typeof ReleasePolicySchema>;

const RelativePath = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (s) =>
      !s.includes("\\") &&
      !s.startsWith("/") &&
      !s.split("/").some((p) => p === ".." || p === "." || !p) &&
      !s.includes(":") &&
      !s.includes("\0"),
    "Use a safe relative path",
  );
export const ProjectSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
    name: z.string().min(1).max(120),
    localRoot: z.string().min(1).max(2048),
    accountId: z.string().min(1),
    drivePath: RelativePath,
    assetsPath: RelativePath.optional(),
    mode: z.enum(["drive", "ssd"]).default("drive"),
    accelerator: AcceleratorSchema.default("T4"),
    fallbackAccelerators: z.array(AcceleratorSchema).default([]),
    queueAttempts: z.number().int().min(1).max(60).default(3),
    include: z.array(z.string().min(1).max(256)).min(1),
    exclude: z.array(z.string().min(1).max(256)).default([]),
    maxFileBytes: z
      .number()
      .int()
      .positive()
      .max(100 * 1024 ** 3)
      .default(512 * 1024 ** 2),
    maxTotalBytes: z
      .number()
      .int()
      .positive()
      .max(1000 * 1024 ** 3)
      .default(2 * 1024 ** 3),
    transferTimeoutSeconds: z.number().int().min(10).max(3600).default(900),
    environment: z
      .object({
        command: z.string().max(16384).default(""),
        timeoutMs: z.number().int().min(1000).max(300000).default(120000),
      })
      .default({}),
    artifacts: z.array(RelativePath).default([]),
    checkpointSeconds: z.number().int().min(15).max(86400).default(300),
    checkpointManifest: RelativePath.default(".colabdeck/checkpoint.json"),
    finalManifest: RelativePath.default(".colabdeck/final.json"),
    release: ReleasePolicySchema.default({}),
    maxRunSeconds: z.number().int().min(60).max(604800).default(86400),
    maxCcu: z.number().positive().max(10000).default(20),
    retryLimit: z.number().int().min(0).max(5).default(0),
    resumeCommand: z.string().max(16384).default(""),
  })
  .strict();
export type ProjectConfig = z.infer<typeof ProjectSchema>;
export interface ProjectRecord extends ProjectConfig {
  revision: number;
  updatedAt: string;
  lastJobId?: string;
  lastSyncId?: string;
}
export interface FileIdentity {
  path: string;
  size: number;
  sha256: string;
}
export interface SyncItem extends FileIdentity {
  action: "new" | "update" | "reuse" | "conflict" | "missing";
  remoteSha256?: string;
  reason?: string;
}
export interface SyncReport {
  id: string;
  projectId: string;
  runtimeId: string;
  projectRevision: number;
  status: "preview" | "running" | "completed" | "failed" | "cancelled";
  items: SyncItem[];
  added: number;
  updated: number;
  reused: number;
  conflicts: number;
  transferredBytes: number;
  elapsedMs: number;
  verified: boolean;
  error?: string;
  createdAt: string;
}
export interface WorkflowJob {
  id: string;
  projectId: string;
  runtimeId?: string;
  runId?: string;
  kind: "prepare" | "sync" | "persist" | "finalize" | "start";
  phase: string;
  status:
    | "running"
    | "auth_required"
    | "completed"
    | "failed"
    | "cancelled"
    | "interrupted";
  progress: number;
  error?: string;
  result?: unknown;
  createdAt: string;
  updatedAt: string;
}
export interface ResearchRun {
  id: string;
  projectId: string;
  runtimeId: string;
  ownsRuntime: boolean;
  status:
    | "queued"
    | "running"
    | "completed"
    | "failed"
    | "stopped"
    | "delivered"
    | "released"
    | "blocked";
  release: ReleasePolicy;
  createdAt: string;
  updatedAt: string;
  releaseAfter?: string;
  error?: string;
  delivery?: {
    verifiedAt: string;
    manifestHash: string;
    localVerified: boolean;
  };
  workspacePath?: string;
  command?: string;
  exitCode?: number;
  sourceManifestHash?: string;
  projectRevision?: number;
  attempts?: number;
  persistedAt?: string;
  costs?: Array<{
    phase: string;
    startedAt: string;
    endedAt: string;
    estimatedCcu: number;
  }>;
  inputs?: FileIdentity[];
  environmentReady?: boolean;
  driveFlushed?:{runtimeId:string;manifestHash:string;verifiedAt:string};
  environmentSnapshot?: {
    python: string;
    platform: string;
    packages: Record<string, string>;
  };
  pid?: number;
  pidStartedAt?: number;
  startedAt?: string;
  firstStartedAt?: string;
  failureSavedAttempt?: number;
  failureEvidence?: string;
  diagnosticAttempts?: number;
  monitorFailures?: number;
  lastCheckpointAt?: string;
  finalizationAttempts?: number;
  deliveryAttempts?: number;
  deliveryJobId?: string;
  automaticBlocked?: boolean;
  receipt?: {
    root: string;
    manifest: ArtifactManifest;
    hash: string;
    localRoot?: string;
  };
  checkpoint?: { root: string; manifest: ArtifactManifest; hash: string };
}

export const ArtifactManifestSchema = z
  .object({
    schema: z.literal("colabdeck-artifacts-v1"),
    runId: z.string().min(1),
    sourceManifestHash: z.string().regex(/^[a-f0-9]{64}$/),
    projectRevision: z.number().int().positive(),
    committed: z.literal(true),
    files: z
      .array(
        z
          .object({
            path: RelativePath,
            size: z.number().int().nonnegative(),
            sha256: z.string().regex(/^[a-f0-9]{64}$/),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();
export type ArtifactManifest = z.infer<typeof ArtifactManifestSchema>;
