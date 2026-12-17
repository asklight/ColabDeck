import crypto from "node:crypto";
import {
  ConnectRuntimeSchema,
  ArtifactManifestSchema,
  ProjectSchema,
  type ResearchRun,
  type ProjectRecord,
  type SyncReport,
  type WorkflowJob,
} from "@colab-deck/shared";
import type { AccountManager } from "../auth/manager.js";
import type { WorkbenchStore } from "../db/workbench-store.js";
import type { RuntimeService } from "./runtimes.js";
import type { DriveSyncService } from "./drive-sync.js";
import { assertLocalPath } from "./project-files.js";
import { ProjectSyncService, projectRoot, assetsRoot } from "./project-sync.js";
import type { WorkflowJobs } from "./workflow-jobs.js";
import type { RunLifecycleService } from "./run-lifecycle.js";

export class ProjectService {
  constructor(
    private readonly store: WorkbenchStore,
    private readonly accounts: AccountManager,
    private readonly runtimes: RuntimeService,
    private readonly drive: DriveSyncService,
    readonly sync: ProjectSyncService,
    readonly jobs: WorkflowJobs,
    private readonly lifecycle: RunLifecycleService,
  ) {}

  list(): ProjectRecord[] {
    return this.store
      .list<ProjectRecord>("project")
      .map((p) => this.hydrate(p));
  }
  get(id: string): ProjectRecord {
    const p = this.store.get<ProjectRecord>("project", id);
    if (!p) throw new Error("Project not found");
    return this.hydrate(p);
  }
  private hydrate(project: ProjectRecord): ProjectRecord {
    return { ...project, ...ProjectSchema.strip().parse(project) };
  }

  async save(input: unknown): Promise<ProjectRecord> {
    const config = ProjectSchema.parse(input);
    if (!this.accounts.getAccount(config.accountId))
      throw new Error("Google account not found");
    await assertLocalPath(config.localRoot);
    if (
      this.jobs
        .list()
        .some((j) => j.projectId === config.id && j.status === "running")
    )
      throw new Error("Project operation is active");
    if (
      this.lifecycle
        .list()
        .some(
          (r) =>
            r.projectId === config.id &&
            ["queued", "running"].includes(r.status),
        )
    )
      throw new Error(
        "Finish or stop active runs before changing project configuration",
      );
    const roots = [
      config.drivePath,
      ...(config.assetsPath ? [config.assetsPath] : []),
    ];
    for (const p of this.list()) {
      if (p.id === config.id || p.accountId !== config.accountId) continue;
      const other = [p.drivePath, ...(p.assetsPath ? [p.assetsPath] : [])];
      if (
        roots.some((root) =>
          other.some(
            (target) =>
              root === target ||
              root.startsWith(target + "/") ||
              target.startsWith(root + "/"),
          ),
        )
      )
        throw new Error("Project Drive roots must not overlap");
    }
    const old = this.store.get<ProjectRecord>("project", config.id);
    return this.store.put("project", {
      ...config,
      revision: (old?.revision ?? 0) + 1,
      updatedAt: new Date().toISOString(),
    });
  }

  prepare(
    id: string,
    input: { runtimeId?: string; allowAllocate?: boolean; runId?: string } = {},
  ): WorkflowJob {
    const p = this.get(id);
    return this.jobs.start(
      id,
      "prepare",
      async (job, signal) => {
        const requestedRuntimeId = input.runtimeId ?? job.runtimeId;
        let rt = requestedRuntimeId
          ? this.runtimes.getRuntime(requestedRuntimeId)
          : null;
        let owns = false;
        if (requestedRuntimeId && !rt)
          throw new Error("Requested runtime is unavailable");
        if (!rt) {
          if (!input.allowAllocate)
            throw new Error(
              "No runtime selected; allocation requires allowAllocate",
            );
          job.phase = "connecting";
          this.jobs.save(job);
          signal.throwIfAborted();
          rt = await this.runtimes.connectRuntime(
            ConnectRuntimeSchema.parse({
              accountId: p.accountId,
              label: p.name,
              accelerator: p.accelerator,
              variant:
                p.accelerator === "CPU"
                  ? "DEFAULT"
                  : p.accelerator.startsWith("V")
                    ? "TPU"
                    : "GPU",
              fallbackAccelerators: p.fallbackAccelerators,
              retryOnUnavailable: p.queueAttempts > 1,
              maxRetryAttempts: p.queueAttempts,
            }),
          );
          owns = true;
        }
        job.runtimeId = rt.id;
        this.jobs.save(job);
        if (rt.accountId !== p.accountId || rt.status !== "connected")
          throw new Error(
            "Runtime must be connected under the configured account",
          );
        const requestedRunId = input.runId ?? job.runId;
        const previous = requestedRunId
          ? this.lifecycle.get(requestedRunId)
          : this.lifecycle
              .list()
              .find(
                (r) =>
                  r.projectId === id &&
                  r.runtimeId === rt!.id &&
                  r.status === "queued",
              );
        if (
          previous &&
          (previous.projectId !== id ||
            !["queued", "failed", "blocked"].includes(previous.status))
        )
          throw new Error(
            "Only a queued or interrupted run of this project can be prepared",
          );
        if (
          previous &&
          previous.runtimeId !== rt.id &&
          this.runtimes.getRuntime(previous.runtimeId)
        )
          throw new Error(
            "Previous runtime still exists; recovery would duplicate the task",
          );
        if (
          previous &&
          previous.projectRevision !== undefined &&
          previous.projectRevision !== p.revision
        )
          throw new Error("Recovery requires the original project revision");
        const originalHash = previous?.sourceManifestHash;
        const run =
          previous ??
          this.lifecycle.create({
            projectId: id,
            runtimeId: rt.id,
            ownsRuntime: owns,
            release: p.release,
          });
        if (previous && previous.runtimeId !== rt.id) {
          previous.runtimeId = rt.id;
          previous.ownsRuntime = owns;
          previous.environmentReady = false;
          previous.environmentSnapshot = undefined;
          previous.pid = undefined;
          previous.pidStartedAt = undefined;
        }
        job.runId = run.id;
        run.status = "queued";
        run.automaticBlocked = false;
        run.error = undefined;
        run.projectRevision = p.revision;
        this.lifecycle.save(run);
        signal.throwIfAborted();
        job.phase = "mounting_drive";
        job.progress = 15;
        this.jobs.save(job);
        const mount = await this.drive.mountDrive(rt.id);
        if (mount.status === "auth_required") {
          job.status = "auth_required";
          job.phase = "auth_required";
          this.jobs.save(job);
          return { runId: run.id, ...mount };
        }
        signal.throwIfAborted();
        job.phase = "sync_preview";
        job.progress = 35;
        this.jobs.save(job);
        this.runtimes.setDriveMounted(rt.id, true, false);
        this.runtimes.setWorkspacePhase(rt.id, "restoring");
        let report: SyncReport | undefined;
        if (!originalHash) {
          const preview = await this.sync.preview(p, rt.id);
          if (preview.conflicts)
            throw new Error(
              "Cloud/local conflicts require resolution; sync report " +
                preview.id,
            );
          report = await this.sync.apply(p, preview.id, signal);
          run.inputs = report.items
            .filter((i) => i.action !== "missing")
            .map(({ path, size, sha256 }) => ({ path, size, sha256 }));
          run.sourceManifestHash = crypto
            .createHash("sha256")
            .update(JSON.stringify(run.inputs))
            .digest("hex");
          await this.sync.files.writeJson(
            rt.id,
            projectRoot(p) + "/manifests/" + run.sourceManifestHash,
            "inputs.json",
            { files: run.inputs, hash: run.sourceManifestHash },
          );
        }
        if (!run.inputs || !run.sourceManifestHash)
          throw new Error("Frozen input manifest is missing");
        signal.throwIfAborted();
        job.phase = "restoring_workspace";
        job.progress = 65;
        this.jobs.save(job);
        const target =
          p.mode === "ssd"
            ? "/content/colabdeck-runs/" + p.id + "/" + run.id
            : projectRoot(p) + "/workspaces/" + run.id;
        await this.sync.files.restoreInputs(
          rt.id,
          assetsRoot(p),
          target,
          run.inputs,
        );
        run.workspacePath = target;
        if (originalHash) await this.discoverCheckpoint(p, run);
        if (run.checkpoint)
          await this.sync.files.copy(
            rt.id,
            run.checkpoint.root,
            target,
            run.checkpoint.manifest.files,
          );
        job.phase = "verifying_workspace";
        job.progress = 90;
        this.jobs.save(job);
        const verified = await this.sync.files.inspect(
          rt.id,
          target,
          run.inputs.map((f) => f.path),
        );
        for (const file of run.inputs)
          if (verified[file.path]?.sha256 !== file.sha256)
            throw new Error(
              "Workspace input verification failed: " + file.path,
            );
        signal.throwIfAborted();
        run.environmentSnapshot = await this.sync.files.environment(rt.id);
        this.runtimes.setDriveMounted(rt.id, true, true);
        this.runtimes.setWorkspacePhase(rt.id, "ready");
        this.lifecycle.save(run);
        p.lastSyncId = report?.id ?? p.lastSyncId;
        p.lastJobId = job.id;
        this.store.put("project", p);
        return {
          runId: run.id,
          workspacePath: run.workspacePath,
          sync: report,
        };
      },
      input.runtimeId,
    );
  }

  private async discoverCheckpoint(project: ProjectRecord, run: ResearchRun): Promise<void> {
    const parent = projectRoot(project) + "/checkpoints/" + run.id;
    const pointer = await this.sync.files.readJson(run.runtimeId, parent, "latest.json");
    if (!pointer) return;
    const value = pointer.value as { hash?: unknown; manifest?: unknown };
    const manifest = ArtifactManifestSchema.parse(value?.manifest);
    const hash = crypto.createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
    if (value.hash !== hash || manifest.runId !== run.id ||
        manifest.sourceManifestHash !== run.sourceManifestHash || manifest.projectRevision !== run.projectRevision)
      throw new Error("Recovery checkpoint identity mismatch");
    if (new Set(manifest.files.map(f => f.path)).size !== manifest.files.length ||
        manifest.files.reduce((n, f) => n + f.size, 0) > project.maxTotalBytes ||
        manifest.files.some(f => /(?:^|\/)(?:\.env(?:\.|$)|master\.key$|credentials\.json$)/i.test(f.path)))
      throw new Error("Invalid recovery checkpoint files");
    const root = parent + "/" + hash;
    const commit = await this.sync.files.readJson(run.runtimeId, root, "commit.json");
    if (!commit || crypto.createHash("sha256").update(JSON.stringify(ArtifactManifestSchema.parse(commit.value))).digest("hex") !== hash)
      throw new Error("Recovery checkpoint commit mismatch");
    const actual = await this.sync.files.inspect(run.runtimeId, root, manifest.files.map(f => f.path));
    for (const item of manifest.files)
      if (actual[item.path]?.sha256 !== item.sha256 || actual[item.path]?.size !== item.size)
        throw new Error("Persistent checkpoint hash mismatch: " + item.path);
    run.checkpoint = { root, hash, manifest };
  }

  synchronize(id: string, runtimeId: string, previewId?: string): WorkflowJob {
    const p = this.get(id);
    const rt = this.runtimes.getRuntime(runtimeId);
    if (
      !rt ||
      rt.accountId !== p.accountId ||
      rt.status !== "connected" ||
      !rt.driveMounted
    )
      throw new Error(
        "A mounted runtime under this project account is required",
      );
    return this.jobs.start(
      id,
      "sync",
      async (job, signal) => {
        job.phase = previewId ? "syncing" : "previewing";
        this.jobs.save(job);
        const report = previewId
          ? await this.sync.apply(p, previewId, signal)
          : await this.sync.preview(p, runtimeId);
        p.lastSyncId = report.id;
        p.lastJobId = job.id;
        this.store.put("project", p);
        return report;
      },
      runtimeId,
    );
  }

  resumeAuthorizedWorkspaces(runtimeId: string): void {
    for (const job of this.jobs
      .list()
      .filter(
        (j) =>
          j.kind === "prepare" &&
          j.runtimeId === runtimeId &&
          j.status === "auth_required",
      )) {
      try {
        this.jobs.resume(job.id);
      } catch (error) {
        job.error = String(error);
        this.jobs.save(job);
      }
    }
  }

  status(id: string): unknown {
    const project = this.get(id);
    return {
      project,
      activities: this.store
        .list<{
          id: string;
          projectId?: string;
          phase: string;
          estimatedCcu: number;
        }>("cost")
        .filter((c) => c.projectId === id),
      jobs: this.jobs.list().filter((j) => j.projectId === id),
      runs: this.lifecycle.list().filter((r) => r.projectId === id),
      syncs: this.store
        .list<SyncReport>("sync")
        .filter((s) => s.projectId === id)
        .slice(0, 20),
    };
  }
}
