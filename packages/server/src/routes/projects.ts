import { z } from "zod";
import {ReleasePolicySchema} from '@colab-deck/shared';
import type { FastifyInstance } from "fastify";
import type { AppContext } from "../context.js";

const Prepare = z
  .object({
    runtimeId: z.string().min(1).optional(),
    runId: z.string().min(1).optional(),
    allowAllocate: z.boolean().default(false),
  })
  .strict();
const Sync = z
  .object({
    runtimeId: z.string().min(1),
    previewId: z.string().min(1).optional(),
  })
  .strict();
export function registerProjectRoutes(
  api: FastifyInstance,
  ctx: AppContext,
): void {
  api.get("/api/runs", async () => ({ runs: ctx.runLifecycle.list() }));
  api.post<{Params:{id:string}}>('/api/runs/:id/release-policy',async req=>({run:ctx.runLifecycle.setReleasePolicy(req.params.id,ReleasePolicySchema.parse(req.body))}));
  api.post<{ Params: { id: string } }>("/api/runs/:id/stop", async (req) => ({
    run: await ctx.researchRuns.stopRun(req.params.id),
  }));
  api.get<{ Params: { id: string } }>("/api/runs/:id/logs", async (req) => {
    const query = z
      .object({
        tailBytes: z.coerce.number().int().min(512).max(65536).default(16000),
      })
      .parse(req.query ?? {});
    return ctx.researchRuns.logs(req.params.id, query.tailBytes);
  });
  api.get("/api/ledger/activities", async () => ({
    activities: ctx.activityCosts.list(),
  }));
  api.post<{ Params: { id: string } }>("/api/runs/:id/start", async (req) => {
    const body = z
      .object({ command: z.string().min(1).max(16384) })
      .strict()
      .parse(req.body);
    const run = ctx.runLifecycle.get(req.params.id);
    return {
      job: ctx.workflowJobs.start(
        run.projectId,
        "start",
        async (job) => {
          job.runId = run.id;
          ctx.workflowJobs.save(job);
          return ctx.researchRuns.start(run.id, body.command);
        },
        run.runtimeId,
      ),
    };
  });
  api.post<{ Params: { id: string } }>(
    "/api/runs/:id/refresh",
    async (req) => ({ run: await ctx.researchRuns.refresh(req.params.id) }),
  );
  api.post<{ Params: { id: string } }>("/api/runs/:id/persist", async (req) => {
    const body = z
      .object({
        kind: z.enum(["checkpoint", "final"]).default("final"),
        manifestPath: z.string().min(1).optional(),
      })
      .strict()
      .parse(req.body ?? {});
    return {
      job: ctx.researchRuns.persist(
        req.params.id,
        body.kind,
        body.manifestPath,
      ),
    };
  });
  api.post<{ Params: { id: string } }>(
    "/api/runs/:id/finalize",
    async (req) => {
      const run = ctx.runLifecycle.get(req.params.id);
      const job = ctx.workflowJobs.start(
        run.projectId,
        "finalize",
        async (job) => {
          job.runId = run.id;
          ctx.workflowJobs.save(job);
          return ctx.runLifecycle.finalize(run.id);
        },
        run.status === "released" ? undefined : run.runtimeId,
      );
      return { job };
    },
  );
  api.get("/api/projects", async () => ({ projects: ctx.projects.list() }));
  api.post("/api/projects", async (req) => ({
    project: await ctx.projects.save(req.body),
  }));
  api.get<{ Params: { id: string } }>("/api/projects/:id", async (req) =>
    ctx.projects.status(req.params.id),
  );
  api.post<{ Params: { id: string } }>(
    "/api/projects/:id/prepare",
    async (req) => ({
      job: ctx.projects.prepare(req.params.id, Prepare.parse(req.body ?? {})),
    }),
  );
  api.post<{ Params: { id: string } }>(
    "/api/projects/:id/sync",
    async (req) => {
      const body = Sync.parse(req.body);
      return {
        job: ctx.projects.synchronize(
          req.params.id,
          body.runtimeId,
          body.previewId,
        ),
      };
    },
  );
  api.get("/api/jobs", async () => ({ jobs: ctx.workflowJobs.list() }));
  api.get<{ Params: { id: string } }>("/api/jobs/:id", async (req) => ({
    job: ctx.workflowJobs.get(req.params.id),
  }));
  api.post<{ Params: { id: string } }>("/api/jobs/:id/cancel", async (req) => ({
    job: ctx.workflowJobs.cancel(req.params.id),
  }));
}
