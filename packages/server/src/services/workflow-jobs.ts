import crypto from "node:crypto";
import type { WorkflowJob } from "@colab-deck/shared";
import type { WorkbenchStore } from "../db/workbench-store.js";
type JobWork = (job: WorkflowJob, signal: AbortSignal) => Promise<unknown>;

export class WorkflowJobs {
  private readonly pending = new Set<Promise<unknown>>();
  private readonly active = new Map<string, AbortController>();
  private readonly resumable = new Map<string, JobWork>();
  constructor(
    private readonly store: WorkbenchStore,
    private readonly onChange?: (job: WorkflowJob) => void,
    private readonly validateRuntime?:(runtimeId:string)=>void,
  ) {
    for (const job of this.list())
      if (job.status === "running" || job.status === "auth_required") {
        job.status = "interrupted";
        job.error =
          "Desktop restarted; retry with the recorded project and runtime";
        this.save(job);
      }
  }
  list(): WorkflowJob[] {
    return this.store.list<WorkflowJob>("job");
  }
  get(id: string): WorkflowJob {
    const job = this.store.get<WorkflowJob>("job", id);
    if (!job) throw new Error("Job not found");
    return job;
  }
  save(job: WorkflowJob): WorkflowJob {
    job.updatedAt = new Date().toISOString();
    this.store.put("job", job);
    this.onChange?.(job);
    return job;
  }
  start(
    projectId: string,
    kind: WorkflowJob["kind"],
    work: (job: WorkflowJob, signal: AbortSignal) => Promise<unknown>,
    runtimeId?: string,
  ): WorkflowJob {
    const existing = this.list().find(
      (j) => j.projectId === projectId && this.active.has(j.id),
    );
    if (existing)
      throw new Error("Another operation for this project is still active");
    const job: WorkflowJob = {
      id: crypto.randomUUID(),
      projectId,
      kind,
      runtimeId,
      phase: "queued",
      status: "running",
      progress: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    return this.launch(job, work);
  }
  resume(id: string): WorkflowJob {
    const job = this.get(id),
      work = this.resumable.get(id);
    if (this.active.has(id)) return job;
    if (job.status !== "auth_required" || !work)
      throw new Error("Job cannot be resumed");
    if (
      this.list().some(
        (j) => j.projectId === job.projectId && this.active.has(j.id),
      )
    )
      throw new Error("Another project operation is active");
    job.status = "running";
    job.error = undefined;
    return this.launch(job, work);
  }
  private launch(job: WorkflowJob, work: JobWork): WorkflowJob {
    if(job.runtimeId)this.validateRuntime?.(job.runtimeId);
    const controller = new AbortController();
    this.active.set(job.id, controller);
    this.save(job);
    const flight = Promise.resolve()
      .then(() => work(job, controller.signal))
      .then((result) => {
        controller.signal.throwIfAborted();
        job.result = result;
        if (job.status === "auth_required") this.resumable.set(job.id, work);
        else this.resumable.delete(job.id);
        if (job.status !== "auth_required") {
          job.status = "completed";
          job.phase = "completed";
          job.progress = 100;
        }
      })
      .catch((error) => {
        job.status = controller.signal.aborted ? "cancelled" : "failed";
        job.error = String(error);
      })
      .finally(() => {
        this.save(job);
        this.active.delete(job.id);
      });
    this.pending.add(flight);
    void flight.then(
      () => this.pending.delete(flight),
      () => this.pending.delete(flight),
    );
    return job;
  }
  cancel(id: string): WorkflowJob {
    const job = this.get(id);
    if(!['running','auth_required'].includes(job.status))return job;
    this.active.get(id)?.abort();
    job.status = "cancelled";
    return this.save(job);
  }
  async stop(): Promise<void> {
    for (const controller of this.active.values()) controller.abort();
    await Promise.allSettled([...this.pending]);
  }
}
