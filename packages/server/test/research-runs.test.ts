import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ConnectRuntimeSchema,
  type ArtifactManifest,
} from "@colab-deck/shared";
import { buildServerApp, type ColabDeckApp } from "../src/app.js";
import { ARTIFACT_HELPER_PY } from "../src/colab/artifact-helper.js";
import { runWrapper } from "../src/colab/run-wrapper.js";
import { RELEASE_PROCESS_PROBE_PY } from "../src/colab/release-processes.js";
import { execFileSync } from "node:child_process";

let app: ColabDeckApp | undefined;
const dirs: string[] = [];
function temp() {
  const p = fs.mkdtempSync(path.join(os.tmpdir(), "colabdeck-runs-"));
  dirs.push(p);
  return p;
}
afterEach(async () => {
  vi.restoreAllMocks();
  if (app) await app.close();
  app = undefined;
  for (const p of dirs.splice(0))
    fs.rmSync(p, { recursive: true, force: true });
});

async function fixture() {
  const local = temp();
  fs.writeFileSync(path.join(local, "train.py"), "print(1)", "utf8");
  app = await buildServerApp({
    configOverrides: { dataDir: temp(), initialMockMode: true },
    startBackground: false,
  });
  const account = app.accounts.getActiveAccount()!;
  const p = await app.projects.save({
    id: "run-demo",
    name: "Run Demo",
    localRoot: local,
    accountId: account.id,
    drivePath: "ColabDeck/projects/run-demo",
    mode: "ssd",
    include: ["*.py"],
    artifacts: ["result.json"],
    release: { mode: "after_verified", authorized: true, graceSeconds: 0 },
  });
  let job = app.projects.prepare(p.id, { allowAllocate: true });
  await vi.waitFor(() =>
    expect(app!.workflowJobs.get(job.id).status).toBe("auth_required"),
  );
  job = app.workflowJobs.get(job.id);
  const id = job.runId!,
    runtimeId = job.runtimeId!;
  await app.driveSync.continueDriveAuth(runtimeId);
  await vi.waitFor(() =>
    expect(app!.workflowJobs.get(job.id).status).toBe("completed"),
  );
  const run = app.runLifecycle.get(id);
  expect(run.workspacePath).toContain("/content/colabdeck-runs/");
  const snapshot = await app.mockAdapter.getTelemetry(runtimeId, "deep");
  vi.spyOn(app.mockAdapter, "getTelemetry").mockResolvedValue({
    ...snapshot,
    processes: [],
    hasActiveWorkload: false,
  });
  return { app, p, run, runtimeId };
}
async function writeManifest(
  active: ColabDeckApp,
  id: string,
  filename = "result.json",
) {
  const run = active.runLifecycle.get(id);
  const content = Buffer.from("verified result");
  const manifest: ArtifactManifest = {
    schema: "colabdeck-artifacts-v1",
    runId: id,
    sourceManifestHash: run.sourceManifestHash!,
    projectRevision: run.projectRevision!,
    committed: true,
    files: [
      {
        path: filename,
        size: content.length,
        sha256: crypto.createHash("sha256").update(content).digest("hex"),
      },
    ],
  };
  await active.mockAdapter.writeFile({
    runtimeId: run.runtimeId,
    channel: "runtime_ssd",
    filePath: run.workspacePath + "/" + filename,
    content,
  });
  await active.mockAdapter.writeFile({
    runtimeId: run.runtimeId,
    channel: "runtime_ssd",
    filePath: run.workspacePath + "/.colabdeck/final.json",
    content: Buffer.from(JSON.stringify(manifest)),
  });
  return manifest;
}
describe("Research run delivery and recovery", () => {
  it("recognizes tmux clients by executable while still blocking a renamed compute process", () => {
    const script = `import psutil,types
psutil.process_iter=lambda *args:[
types.SimpleNamespace(pid=999991,info={'name':'tmux: client'},terminal=lambda:'/dev/pts/0',exe=lambda:'/usr/bin/tmux'),
types.SimpleNamespace(pid=999992,info={'name':'tmux: client'},terminal=lambda:'/dev/pts/1',exe=lambda:'/usr/bin/python3')]
` + RELEASE_PROCESS_PROBE_PY;
    const output = execFileSync("python", ["-X", "utf8", "-c", script], {encoding:"utf8"});
    expect(JSON.parse(output)).toEqual([{pid:999992,name:"tmux: client"}]);
  });
  it("installs the helper when Jupyter rejects writes into missing parent directories", async () => {
    const { app, run, runtimeId } = await fixture();
    const original = app.mockAdapter.writeFile.bind(app.mockAdapter);
    vi.spyOn(app.mockAdapter, "writeFile").mockImplementation(async input => {
      if (input.filePath.endsWith("/.colabdeck/commit_artifacts.py"))
        throw new Error("Contents HTTP 500: parent directory does not exist");
      return original(input);
    });
    await app.projects.sync.files.writeContent(runtimeId, run.workspacePath!, ".colabdeck/commit_artifacts.py", Buffer.from(ARTIFACT_HELPER_PY));
    const installed = await app.mockAdapter.readFile({ runtimeId, channel: "runtime_ssd", filePath: run.workspacePath + "/.colabdeck/commit_artifacts.py" });
    expect(installed.buffer.toString()).toBe(ARTIFACT_HELPER_PY);
  });
  it("can cancel a prepared task without launching a process or blocking project edits", async () => {
    const { app, run, p } = await fixture();
    expect((await app.researchRuns.stopRun(run.id)).status).toBe("stopped");
    const { ProjectSchema } = await import("@colab-deck/shared");
    const changed = await app.projects.save(ProjectSchema.strip().parse({ ...p, name: "Changed after cancellation" }));
    expect(changed.name).toBe("Changed after cancellation");
  });
  it("blocks automatic delivery after the configured retries while preserving the instance", async () => {
    const { app, run, runtimeId } = await fixture();
    run.status = "completed"; app.runLifecycle.save(run);
    await app.researchRuns.poll();
    const id = app.runLifecycle.get(run.id).deliveryJobId!;
    await vi.waitFor(() => expect(app.workflowJobs.get(id).status).toBe("failed"));
    await app.researchRuns.poll();
    expect(app.runLifecycle.get(run.id).automaticBlocked).toBe(true);
    expect(app.runLifecycle.get(run.id).error).toContain("Delivery blocked");
    expect(app.db.getActiveSessionForRuntime(runtimeId)).toBeTruthy();
  });

  it("blocks new mount and file writes once a release has started", async () => {
    const { app, run, runtimeId } = await fixture();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const flight = app.runtimeService.disconnectRuntime(runtimeId, "test", () => held);
    try {
      await expect(app.driveSync.mountDrive(runtimeId)).rejects.toThrow("releasing");
      await expect(app.driveSync.writeFile({runtimeId, channel: "runtime_ssd", filePath: run.workspacePath + "/late", content: Buffer.from("late")})).rejects.toThrow("releasing");
      expect(() => app.projects.prepare(run.projectId, {runtimeId})).toThrow("releasing");
    } finally { release(); await flight; }
  });
  it("reads equivalent immutable JSON and rejects changed metadata", async () => {
    const { app, run, runtimeId } = await fixture();
    const root = run.workspacePath!;
    await app.mockAdapter.writeFile({ runtimeId, channel: "runtime_ssd", filePath: root + "/commit.json", content: Buffer.from('{"x":1}') });
    const result = await app.projects.sync.files.writeJson(runtimeId, root, "commit.json", { x: 1 });
    expect(result.size).toBe(7);
    await expect(app.projects.sync.files.writeJson(runtimeId, root, "commit.json", { x: 2 })).rejects.toThrow("Immutable metadata conflict");
  });

  it("recovers a remote checkpoint even when the desktop has no checkpoint pointer", async () => {
    const { app, run, runtimeId, p } = await fixture();
    const manifest = await writeManifest(app, run.id, "checkpoint.pt");
    const hash = crypto.createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
    const parent = "/content/drive/MyDrive/" + p.drivePath + "/checkpoints/" + run.id;
    await app.projects.sync.files.copy(runtimeId, run.workspacePath!, parent + "/" + hash, manifest.files);
    await app.projects.sync.files.writeJson(runtimeId, parent + "/" + hash, "commit.json", manifest);
    await app.projects.sync.files.writeJson(runtimeId, parent, "latest.json", { hash, manifest });
    await app.mockAdapter.deleteRuntime(p.accountId, runtimeId);
    await app.runtimeService.handleRuntimePreempted(runtimeId);
    const interrupted = app.runLifecycle.get(run.id); interrupted.status = "blocked"; app.runLifecycle.save(interrupted);
    const replacement = await app.runtimeService.connectRuntime(ConnectRuntimeSchema.parse({ accountId: p.accountId, accelerator: "T4" }));
    await app.driveSync.mountDrive(replacement.id);
    const job = app.projects.prepare(p.id, { runtimeId: replacement.id, runId: run.id });
    await vi.waitFor(() => expect(app.workflowJobs.get(job.id).status).toBe("completed"));
    expect(app.runLifecycle.get(run.id).checkpoint?.hash).toBe(hash);
  });

  it("enforces a deadline in the remote Python supervisor without desktop polling", () => {
    const root = temp();
    const status = path.join(root, "control/status.json");
    const command = ["python", "-c", "import time;time.sleep(30)"];
    const wrapper = runWrapper({ status, cwd: root, command, runId: "run-deadline", environment: {}, timeoutSeconds: 0.2 });
    execFileSync("python", ["-X", "utf8", "-c", wrapper], { cwd: root, timeout: 15000 });
    const result = JSON.parse(fs.readFileSync(status, "utf8"));
    expect(result.exitCode).toBe(124); expect(result.reason).toBe("Remote compute deadline exceeded");
  });

  it("persists checkpoint artifacts from Python and preserves conflicting committed content", () => {
    const root = temp(), drive = temp();
    fs.writeFileSync(path.join(root, "checkpoint.pt"), "checkpoint", "utf8");
    const helper = ARTIFACT_HELPER_PY.replace("if __name__=='__main__':", "if False:") +
      '\n_cd_drive_probe=lambda:os.environ["TEST_DRIVE_ROOT"]\ncommit_artifacts(["checkpoint.pt"],".colabdeck/checkpoint.json")\n';
    const env = { ...process.env, TEST_DRIVE_ROOT: drive, COLABDECK_PERSIST_ROOT: path.join(drive, "project"), COLABDECK_RUN_ID: "run-test", COLABDECK_INPUT_HASH: "a".repeat(64), COLABDECK_PROJECT_REVISION: "1" };
    execFileSync("python", ["-X", "utf8", "-c", helper], { cwd: root, env });
    const parent = path.join(drive, "project/checkpoints/run-test");
    const { hash, manifest } = JSON.parse(fs.readFileSync(path.join(parent, "latest.json"), "utf8"));
    expect(hash).toBe(crypto.createHash("sha256").update(JSON.stringify(manifest)).digest("hex"));
    expect(fs.readFileSync(path.join(parent, hash, "checkpoint.pt"), "utf8")).toBe("checkpoint");
    execFileSync("python", ["-X", "utf8", "-c", helper], { cwd: root, env });
    fs.writeFileSync(path.join(parent, hash, "checkpoint.pt"), "conflicting evidence", "utf8");
    expect(() => execFileSync("python", ["-X", "utf8", "-c", helper], { cwd: root, env, stdio: "pipe" })).toThrow();
    expect(fs.readFileSync(path.join(parent, hash, "checkpoint.pt"), "utf8")).toBe("conflicting evidence");
  });
  it('preserves the runtime when Drive flush fails before release',async()=>{
    const {app,run,runtimeId}=await fixture();await writeManifest(app,run.id);run.status='completed';app.runLifecycle.save(run);
    const job=app.researchRuns.persist(run.id,'final');await vi.waitFor(()=>expect(app.workflowJobs.get(job.id).status).toBe('completed'));
    vi.spyOn(app.mockAdapter,'flushDrive').mockRejectedValueOnce(new Error('Drive flush failed'));
    const deletion=vi.spyOn(app.mockAdapter,'deleteRuntime');
    await expect(app.runLifecycle.finalize(run.id)).rejects.toThrow('Drive flush failed');
    expect(deletion).not.toHaveBeenCalled();expect(app.db.getActiveSessionForRuntime(runtimeId)).toBeTruthy();
    expect((await app.runLifecycle.finalize(run.id)).status).toBe('released');
  });

  it('allows a user to revoke automatic release during the grace window',async()=>{
    const {app,run,runtimeId}=await fixture();await writeManifest(app,run.id);run.status='completed';run.release={mode:'delayed',authorized:true,graceSeconds:30};app.runLifecycle.save(run);
    const job=app.researchRuns.persist(run.id,'final');await vi.waitFor(()=>expect(app.workflowJobs.get(job.id).status).toBe('completed'));
    expect((await app.runLifecycle.finalize(run.id)).releaseAfter).toBeTruthy();
    app.runLifecycle.setReleasePolicy(run.id,{mode:'manual',authorized:false,graceSeconds:0});
    vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(Date.now()+40000);
    expect((await app.runLifecycle.finalize(run.id)).status).toBe('delivered');expect(app.runtimeService.getRuntime(runtimeId)).toBeTruthy();vi.useRealTimers();
  });
  it("retries interrupted streaming delivery without exposing a partial local artifact", async () => {
    const { app, run } = await fixture();
    await writeManifest(app, run.id);
    run.status = "completed";
    app.runLifecycle.save(run);
    vi.spyOn(app.mockAdapter, "readFileStream").mockImplementationOnce(
      async function* () {
        yield Buffer.from("ver");
        throw new Error("download interrupted");
      },
    );
    const failed = app.researchRuns.persist(run.id, "final");
    await vi.waitFor(() =>
      expect(app.workflowJobs.get(failed.id).status).toBe("failed"),
    );
    expect(app.runLifecycle.get(run.id).delivery).toBeUndefined();
    const retry = app.researchRuns.persist(run.id, "final");
    await vi.waitFor(() =>
      expect(app.workflowJobs.get(retry.id).status).toBe("completed"),
    );
    const record = app.runLifecycle.get(run.id);
    expect(
      fs.readFileSync(
        path.join(record.receipt!.localRoot!, "result.json"),
        "utf8",
      ),
    ).toBe("verified result");
    expect(
      fs
        .readdirSync(record.receipt!.localRoot!)
        .some((f) => f.endsWith(".partial")),
    ).toBe(false);
  });
  it("requires release authorization and ownership, and observes a persisted grace period", async () => {
    const { app, run, runtimeId } = await fixture();
    await writeManifest(app, run.id);
    run.status = "completed";
    app.runLifecycle.save(run);
    const job = app.researchRuns.persist(run.id, "final");
    await vi.waitFor(() =>
      expect(app.workflowJobs.get(job.id).status).toBe("completed"),
    );
    let current = app.runLifecycle.get(run.id);
    current.release = {
      mode: "after_verified",
      authorized: false,
      graceSeconds: 0,
    };
    app.runLifecycle.save(current);
    await expect(app.runLifecycle.finalize(run.id)).rejects.toThrow(
      "explicit authorization",
    );
    current = app.runLifecycle.get(run.id);
    current.release.authorized = true;
    current.ownsRuntime = false;
    app.runLifecycle.save(current);
    await expect(app.runLifecycle.finalize(run.id)).rejects.toThrow(
      "owned runtime",
    );
    current = app.runLifecycle.get(run.id);
    current.ownsRuntime = true;
    current.release = { mode: "delayed", authorized: true, graceSeconds: 30 };
    app.runLifecycle.save(current);
    expect((await app.runLifecycle.finalize(run.id)).status).toBe("delivered");
    expect(app.runtimeService.getRuntime(runtimeId)).toBeTruthy();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 31000);
    expect((await app.runLifecycle.finalize(run.id)).status).toBe("released");
    expect((await app.runLifecycle.finalize(run.id)).status).toBe("released");
    vi.useRealTimers();
  });

  it("rejects a modified durable commit marker", async () => {
    const { app, run, runtimeId } = await fixture();
    await writeManifest(app, run.id);
    run.status = "completed";
    app.runLifecycle.save(run);
    const job = app.researchRuns.persist(run.id, "final");
    await vi.waitFor(() =>
      expect(app.workflowJobs.get(job.id).status).toBe("completed"),
    );
    const saved = app.runLifecycle.get(run.id);
    await app.mockAdapter.writeFile({
      runtimeId,
      channel: "runtime_ssd",
      filePath: saved.receipt!.root + "/commit.json",
      content: Buffer.from("{}"),
    });
    await expect(app.runLifecycle.finalize(run.id)).rejects.toThrow();
    expect(app.db.getActiveSessionForRuntime(runtimeId)).toBeTruthy();
  });

  it("records a bounded stop when the run budget is exhausted", async () => {
    const { app, run, runtimeId } = await fixture();
    run.status = "running";
    run.pid = 1234;
    run.attempts = 1;
    run.firstStartedAt = new Date(Date.now() - 2 * 86400000).toISOString();
    app.runLifecycle.save(run);
    await app.mockAdapter.writeFile({
      runtimeId,
      channel: "runtime_ssd",
      filePath:
        run.workspacePath +
        "/.colabdeck/runs/" +
        run.id +
        "/attempt-1/status.json",
      content: Buffer.from(
        JSON.stringify({
          schema: "colabdeck-run-status-v1",
          runId: run.id,
          state: "running",
          pid: 1234,
        }),
      ),
    });
    const state = await app.researchRuns.refresh(run.id);
    expect(state.status).toBe("blocked");
    expect(state.error).toContain("budget exceeded");
    expect(state.automaticBlocked).toBe(true);
  });
  it("rejects unfinished checkpoints and releases only after durable and local delivery", async () => {
    const { app, run, runtimeId } = await fixture();
    await writeManifest(app, run.id);
    run.status = "completed";
    app.runLifecycle.save(run);
    await app.mockAdapter.writeFile({
      runtimeId,
      channel: "runtime_ssd",
      filePath: run.workspacePath + "/result.json",
      content: Buffer.from("still writing"),
    });
    const bad = app.researchRuns.persist(run.id, "final");
    await vi.waitFor(() =>
      expect(app.workflowJobs.get(bad.id).status).toBe("failed"),
    );
    expect(app.runLifecycle.get(run.id).delivery).toBeUndefined();
    await writeManifest(app, run.id);
    const good = app.researchRuns.persist(run.id, "final");
    await vi.waitFor(() =>
      expect(app.workflowJobs.get(good.id).status).toBe("completed"),
    );
    const delivered = app.runLifecycle.get(run.id);
    expect(delivered.delivery?.localVerified).toBe(true);
    expect(
      fs.existsSync(path.join(delivered.receipt!.localRoot!, "result.json")),
    ).toBe(true);
    expect((await app.runLifecycle.finalize(run.id)).status).toBe("released");
    expect(app.db.getActiveSessionForRuntime(runtimeId)).toBeNull();
  });

  it("keeps the billing session and reports failed release", async () => {
    const { app, run, runtimeId } = await fixture();
    await writeManifest(app, run.id);
    run.status = "completed";
    app.runLifecycle.save(run);
    const job = app.researchRuns.persist(run.id, "final");
    await vi.waitFor(() =>
      expect(app.workflowJobs.get(job.id).status).toBe("completed"),
    );
    vi.spyOn(app.mockAdapter, "deleteRuntime").mockRejectedValueOnce(
      new Error("release network failure"),
    );
    await expect(app.runLifecycle.finalize(run.id)).rejects.toThrow(
      "network failure",
    );
    expect(app.db.getActiveSessionForRuntime(runtimeId)).toBeTruthy();
    expect(app.runLifecycle.get(run.id).status).toBe("delivered");
    expect((await app.runLifecycle.finalize(run.id)).status).toBe("released");
  });

  it("restores frozen inputs and committed checkpoints on a replacement runtime", async () => {
    const { app, run, runtimeId, p } = await fixture();
    await writeManifest(app, run.id, "checkpoint.pt");
    const job = app.researchRuns.persist(
      run.id,
      "checkpoint",
      ".colabdeck/final.json",
    );
    await vi.waitFor(() =>
      expect(app.workflowJobs.get(job.id).status).toBe("completed"),
    );
    await app.mockAdapter.deleteRuntime(p.accountId, runtimeId);
    await app.runtimeService.handleRuntimePreempted(runtimeId);
    const failed = app.runLifecycle.get(run.id);
    failed.status = "blocked";
    failed.environmentReady = true;
    app.runLifecycle.save(failed);
    const replacement = await app.runtimeService.connectRuntime(
      ConnectRuntimeSchema.parse({ accountId: p.accountId, accelerator: "T4" }),
    );
    await app.driveSync.mountDrive(replacement.id);
    const recover = app.projects.prepare(p.id, {
      runtimeId: replacement.id,
      runId: run.id,
    });
    await vi.waitFor(() =>
      expect(app.workflowJobs.get(recover.id).status).toBe("completed"),
    );
    const restored = app.runLifecycle.get(run.id);
    expect(restored.sourceManifestHash).toBe(run.sourceManifestHash);
    expect(restored.environmentReady).toBe(false);
    const artifact = await app.mockAdapter.readFile({
      runtimeId: replacement.id,
      channel: "runtime_ssd",
      filePath: restored.workspacePath + "/checkpoint.pt",
    });
    expect(artifact.buffer.toString()).toBe("verified result");
  });

  it("writes committed artifact manifests using the real Python helper", () => {
    const root = temp();
    fs.writeFileSync(path.join(root, "result"), "done", "utf8");
    const script =
      ARTIFACT_HELPER_PY.replace("if __name__=='__main__':", "if False:") +
      "\ncommit_artifacts(['result'])\n";
    execFileSync("python", ["-X", "utf8", "-c", script], {
      cwd: root,
      env: {
        ...process.env,
        COLABDECK_RUN_ID: "run-test",
        COLABDECK_INPUT_HASH: "a".repeat(64),
        COLABDECK_PROJECT_REVISION: "1",
      },
    });
    const manifest = JSON.parse(
      fs.readFileSync(path.join(root, ".colabdeck/final.json"), "utf8"),
    );
    expect(manifest.committed).toBe(true);
    expect(manifest.files[0].sha256).toBe(
      crypto.createHash("sha256").update("done").digest("hex"),
    );
  });
});
