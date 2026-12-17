import crypto from "node:crypto";
import type { WorkbenchStore } from "../db/workbench-store.js";
import type { RuntimeService } from "./runtimes.js";
import type { DriveSyncService } from "./drive-sync.js";
import { ReleasePolicySchema,type ResearchRun,type ReleasePolicy } from "@colab-deck/shared";
export type { ResearchRun, ReleasePolicy } from "@colab-deck/shared";

export class RunLifecycleService {
  private readonly finalizing = new Map<string, Promise<ResearchRun>>();
  private verifyDelivery?: (run: ResearchRun) => Promise<void>;
  private releaseGuard?: (run: ResearchRun) => Promise<void>;
  private beforeRelease?: (run:ResearchRun)=>Promise<void>;

  constructor(
    private readonly store: WorkbenchStore,
    private readonly runtimes: RuntimeService,
    private readonly drive: DriveSyncService,
  ) {}

  setDeliveryVerifier(verify: (run: ResearchRun) => Promise<void>): void {
    this.verifyDelivery = verify;
  }
  setReleaseGuard(guard: (run: ResearchRun) => Promise<void>): void {
    this.releaseGuard = guard;
  }
  setBeforeRelease(action:(run:ResearchRun)=>Promise<void>):void {this.beforeRelease=action;}

  create(
    input: Pick<
      ResearchRun,
      "projectId" | "runtimeId" | "release" | "ownsRuntime"
    >,
  ): ResearchRun {
    const rt = this.runtimes.getRuntime(input.runtimeId);
    if (!rt || rt.status !== "connected")
      throw new Error("A connected runtime is required");
    if (this.finalizing.has(input.runtimeId))
      throw new Error("Runtime is finalizing");
    return this.save({
      ...input,
      id: crypto.randomUUID(),
      status: "queued",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  }

  get(id: string): ResearchRun {
    const run = this.store.get<ResearchRun>("run", id);
    if (!run) throw new Error("Run not found");
    return run;
  }

  list(): ResearchRun[] {
    return this.store.list<ResearchRun>("run");
  }
  setReleasePolicy(id:string,input:unknown):ResearchRun {
    const run=this.get(id);
    if(run.status==='released')return run;
    if(this.runtimes.getRuntime(run.runtimeId)?.status==='releasing')throw new Error('Runtime release is already in progress');
    run.release=ReleasePolicySchema.parse(input);run.releaseAfter=undefined;run.automaticBlocked=false;run.error=undefined;return this.save(run);
  }
  invalidateDriveFlush(runtimeId:string):void {
    for(const run of this.list())if(run.runtimeId===runtimeId&&run.status!=='released'&&run.driveFlushed){run.driveFlushed=undefined;this.save(run);}
  }

  save(run: ResearchRun): ResearchRun {
    run.updatedAt = new Date().toISOString();
    return this.store.put("run", run);
  }

  finalize(id: string): Promise<ResearchRun> {
    const run = this.get(id);
    const pending = this.finalizing.get(run.runtimeId);
    if (pending) return pending.then(() => this.get(id));
    const flight = this.finish(run).finally(() =>
      this.finalizing.delete(run.runtimeId),
    );
    this.finalizing.set(run.runtimeId, flight);
    return flight;
  }

  private async finish(run: ResearchRun): Promise<ResearchRun> {
    if (run.status === "released") return run;
    if (
      run.status === "delivered" &&
      run.release.mode === "delayed" &&
      run.releaseAfter &&
      Date.now() < Date.parse(run.releaseAfter)
    )
      return run;
    if (!["completed", "stopped", "delivered"].includes(run.status))
      throw new Error("Run has not explicitly completed or stopped");
    if (!run.delivery || !run.delivery.localVerified || !this.verifyDelivery)
      throw new Error("Verified delivery is required");
    await this.verifyDelivery(run);
    run = this.get(run.id);
    run.status = "delivered";
    this.save(run);
    if (run.release.mode === "manual") return run;
    if (!run.release.authorized || !run.ownsRuntime)
      throw new Error(
        "Automatic release requires an owned runtime and explicit authorization",
      );
    if (
      this.list().some(
        (r) =>
          r.runtimeId === run.runtimeId &&
          r.id !== run.id &&
          !["delivered", "released"].includes(r.status),
      )
    )
      throw new Error("Another task still owns work on this runtime");
    if (
      this.drive
        .listTransfers(run.runtimeId)
        .some((t) => !["completed", "failed", "cancelled"].includes(t.status))
    )
      throw new Error("A transfer is still active");
    if (run.release.mode === "delayed") {
      run.releaseAfter ??= new Date(
        Date.now() + run.release.graceSeconds * 1000,
      ).toISOString();
      this.save(run);
      if (Date.now() < Date.parse(run.releaseAfter)) return run;
    }
    try {
      await this.releaseGuard?.(run);
      if (
        this.drive
          .listTransfers(run.runtimeId)
          .some((t) => !["completed", "failed", "cancelled"].includes(t.status))
      )
        throw new Error("Transfer started while finalizing");
      const latest=this.get(run.id);
      if(JSON.stringify(latest.release)!==JSON.stringify(run.release))return latest;
      await this.runtimes.disconnectRuntime(
        run.runtimeId,
        "verified_task_delivery",
        ()=>this.beforeRelease?.(run)??Promise.resolve(),
      );
      run=this.get(run.id);
      run.status = "released";
      run.error = undefined;
    } catch (error) {
      const current=this.get(run.id);current.error=String(error);this.save(current);
      throw error;
    }
    return this.save(run);
  }
}
