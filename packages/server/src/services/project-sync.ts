import crypto from "node:crypto";
import type { ProjectRecord, SyncReport } from "@colab-deck/shared";
import type { WorkbenchStore } from "../db/workbench-store.js";
import {
  assertLocalPath,
  hashLocal,
  projectManifest,
} from "./project-files.js";
import { RemoteProjectFiles } from "./remote-project-files.js";

export const projectRoot = (project: ProjectRecord) =>
  "/content/drive/MyDrive/" + project.drivePath;

export const assetsRoot = (project: ProjectRecord) =>
  "/content/drive/MyDrive/" +
  (project.assetsPath ?? project.drivePath + "/assets");

export class ProjectSyncService {
  constructor(
    private readonly store: WorkbenchStore,
    readonly files: RemoteProjectFiles,
  ) {}

  async preview(
    project: ProjectRecord,
    runtimeId: string,
  ): Promise<SyncReport> {
    await this.files.ensureDrive(runtimeId);
    const local = await projectManifest(project);
    const baseline = this.store
      .list<SyncReport>("sync")
      .find((r) => r.projectId === project.id && r.verified);
    const old = new Map(
      baseline?.items
        .filter((i) => i.action !== "missing")
        .map((i) => [i.path, i.sha256]) ?? [],
    );
    const paths = [...new Set([...local.map((f) => f.path), ...old.keys()])];
    const remote = await this.files.inspect(
      runtimeId,
      assetsRoot(project),
      paths,
    );
    const items = local.map((file) => {
      const target = remote[file.path];
      const remoteSha256 = target?.sha256;
      const action = !target
        ? "new"
        : target.sha256 === file.sha256
          ? "reuse"
          : target.sha256 === old.get(file.path)
            ? "update"
            : "conflict";
      return { ...file, action, remoteSha256 } as SyncReport["items"][number];
    });
    for (const [file, sha256] of old)
      if (!local.some((f) => f.path === file))
        items.push({
          path: file,
          sha256,
          size: remote[file]?.size ?? 0,
          action: "missing",
          remoteSha256: remote[file]?.sha256,
          reason: "Absent locally; remote content retained",
        });
    return this.store.put("sync", {
      id: crypto.randomUUID(),
      projectId: project.id,
      runtimeId,
      projectRevision: project.revision,
      status: "preview",
      items,
      added: items.filter((f) => f.action === "new").length,
      updated: items.filter((f) => f.action === "update").length,
      reused: items.filter((f) => f.action === "reuse").length,
      conflicts: items.filter((f) => f.action === "conflict").length,
      transferredBytes: 0,
      elapsedMs: 0,
      verified: false,
      createdAt: new Date().toISOString(),
    } satisfies SyncReport);
  }

  async apply(
    project: ProjectRecord,
    reportId: string,
    signal?: AbortSignal,
  ): Promise<SyncReport> {
    const callerSignal = signal;
    signal = AbortSignal.any([
      ...(signal ? [signal] : []),
      AbortSignal.timeout(project.transferTimeoutSeconds * 1000),
    ]);
    const report = this.store.get<SyncReport>("sync", reportId);
    if (
      !report ||
      report.projectId !== project.id ||
      report.projectRevision !== project.revision
    )
      throw new Error(
        "Sync preview is missing or project configuration changed",
      );
    if (report.conflicts)
      throw new Error("Resolve synchronization conflicts before applying");
    if (report.verified) return report;
    await this.files.ensureDrive(report.runtimeId);
    const started = Date.now();
    report.status = "running";
    this.store.put("sync", report);
    try {
      for (const item of report.items) {
        signal?.throwIfAborted();
        if (item.action === "missing") continue;
        const local = await assertLocalPath(project.localRoot, item.path);
        const actual = await hashLocal(local);
        if (actual.sha256 !== item.sha256)
          throw new Error("Local source changed after preview: " + item.path);
        const current = (
          await this.files.inspect(report.runtimeId, assetsRoot(project), [
            item.path,
          ])
        )[item.path];
        if (current?.sha256 === item.sha256) continue;
        if ((current?.sha256 ?? "") !== (item.remoteSha256 ?? ""))
          throw new Error("Cloud source changed after preview: " + item.path);
        report.transferredBytes += await this.files.upload(
          report.runtimeId,
          assetsRoot(project),
          item,
          local,
          item.remoteSha256,
          signal,
        );
        this.store.put("sync", report);
      }
      const expected = report.items.filter((i) => i.action !== "missing");
      const actual = await this.files.inspect(
        report.runtimeId,
        assetsRoot(project),
        expected.map((i) => i.path),
      );
      for (const item of expected)
        if (actual[item.path]?.sha256 !== item.sha256)
          throw new Error("Final sync hash mismatch: " + item.path);
      await this.files.ensureDrive(report.runtimeId);
      report.status = "completed";
      report.verified = true;
    } catch (error) {
      report.status = callerSignal?.aborted ? "cancelled" : "failed";
      report.error = String(error);
      throw error;
    } finally {
      report.elapsedMs += Date.now() - started;
      this.store.put("sync", report);
    }
    return report;
  }
}
