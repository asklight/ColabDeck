import crypto from "node:crypto";
import { REFERENCE_CCU_RATES } from "@colab-deck/shared";
import type { WorkbenchStore } from "../db/workbench-store.js";
import type { RuntimeService } from "./runtimes.js";
import type { WorkflowJobs } from "./workflow-jobs.js";
import type { RunLifecycleService } from "./run-lifecycle.js";

export interface ActivityCost {
  id: string;
  runtimeId: string;
  projectId?: string;
  phase:
    | "preparation"
    | "transfer"
    | "compute"
    | "recovery"
    | "idle"
    | "unclassified";
  startedAt: string;
  endedAt: string;
  estimatedCcu: number;
  rateSource: "reference";
}

export class ActivityCosts {
  private last = Date.now();
  private readonly segments = new Map<string, ActivityCost>();
  constructor(
    private readonly store: WorkbenchStore,
    private readonly runtimes: RuntimeService,
    private readonly jobs: WorkflowJobs,
    private readonly runs: RunLifecycleService,
  ) {}
  list(): ActivityCost[] {
    return this.store.list<ActivityCost>("cost");
  }
  sample(): void {
    const now = Date.now(),
      elapsed = Math.min(now - this.last, 60000);
    this.last = now;
    if (elapsed <= 0) return;
    for (const rt of this.runtimes.getAllRuntimes()) {
      if (rt.status !== "connected") continue;
      const job = this.jobs
        .list()
        .find((j) => j.runtimeId === rt.id && j.status === "running");
      const run = this.runs
        .list()
        .find((r) => r.runtimeId === rt.id && r.status !== "released");
      let phase: ActivityCost["phase"] = "unclassified";
      if (job)
        phase =
          job.kind === "sync" || job.kind === "persist"
            ? "transfer"
            : job.phase.includes("restor")
              ? "recovery"
              : "preparation";
      else if (run)
        phase =
          run.status === "running"
            ? "compute"
            : run.status === "blocked" || run.status === "failed"
              ? "recovery"
              : "idle";
      const projectId = job?.projectId ?? run?.projectId;
      const old = this.segments.get(rt.id);
      const segment: ActivityCost =
        old && old.phase === phase && old.projectId === projectId
          ? old
          : {
              id: crypto.randomUUID(),
              runtimeId: rt.id,
              projectId,
              phase,
              startedAt: new Date(now - elapsed).toISOString(),
              endedAt: new Date(now).toISOString(),
              estimatedCcu: 0,
              rateSource: "reference",
            };
      segment.endedAt = new Date(now).toISOString();
      segment.estimatedCcu +=
        (elapsed / 3600000) * REFERENCE_CCU_RATES[rt.accelerator];
      this.segments.set(rt.id, segment);
      this.store.put("cost", segment);
    }
  }
}
