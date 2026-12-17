import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  ArtifactManifestSchema,
  type ArtifactManifest,
  type ResearchRun,
} from "@colab-deck/shared";
import type { ColabBackendAdapter } from "../colab/adapter.js";
import type { RunLifecycleService } from "./run-lifecycle.js";
import type { ProjectService } from "./projects.js";
import { projectRoot } from "./project-sync.js";
import { assertLocalPath, hashLocal, relativeFile } from "./project-files.js";
import type { RuntimeService } from "./runtimes.js";
import { ARTIFACT_HELPER_PY } from "../colab/artifact-helper.js";
import { runWrapper } from "../colab/run-wrapper.js";
import { RELEASE_PROCESS_PROBE_PY } from "../colab/release-processes.js";

const sha = (data: Buffer | string) =>
  crypto.createHash("sha256").update(data).digest("hex");

export class ResearchRuns {
  private timer?: NodeJS.Timeout;
  private polling = false;
  private pollDone?: () => void;
  private readonly starting = new Set<string>();
  constructor(
    private readonly lifecycle: RunLifecycleService,
    private readonly projects: ProjectService,
    private readonly runtimes: RuntimeService,
    private readonly adapter: () => ColabBackendAdapter,
  ) {
    lifecycle.setDeliveryVerifier((run) => this.verifyDelivery(run));
    lifecycle.setBeforeRelease(async run=>{
      const adapter=this.adapter();if(!adapter.flushDrive)throw new Error('Adapter cannot confirm Drive flush');
      const current=this.lifecycle.get(run.id);
      if(current.driveFlushed?.runtimeId===run.runtimeId&&current.driveFlushed.manifestHash===run.delivery?.manifestHash)return;
      await adapter.flushDrive(run.runtimeId);this.runtimes.setDriveMounted(run.runtimeId,false,false);
      current.driveFlushed={runtimeId:run.runtimeId,manifestHash:run.delivery!.manifestHash,verifiedAt:new Date().toISOString()};this.lifecycle.save(current);
    });
    lifecycle.setReleaseGuard(async (run) => {
      if (
        projects.jobs
          .list()
          .some(
            (j) =>
              j.runtimeId === run.runtimeId &&
              j.status === "running" &&
              !(j.kind === "finalize" && j.runId === run.id),
          )
      )
        throw new Error("A workspace operation is still active");
      const rt = runtimes.getRuntime(run.runtimeId);
      if (!rt || rt.ownership !== "managed")
        throw new Error("Release requires an existing managed runtime");
      const telemetry = await this.adapter().getTelemetry(
        run.runtimeId,
        "deep",
      );
      if (telemetry.processes.some((p) => !p.protected))
        throw new Error("Unfinished processes remain on the runtime");
      if (!this.adapter().isMock) {
        const interactive = await this.projects.sync.files.python<
          Array<{ pid: number; name: string }>
        >(
          run.runtimeId,
          RELEASE_PROCESS_PROBE_PY,
        );
        if (interactive.length)
          throw new Error("Interactive tasks still exist on the runtime");
      }
    });
  }

  startPolling(): void {
    if (!this.timer) this.timer = setInterval(() => void this.poll(), 5000);
  }
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.polling)
      await new Promise<void>((resolve) => {
        this.pollDone = resolve;
      });
  }
  private statusPath(run: ResearchRun): string {
    return (
      ".colabdeck/runs/" +
      run.id +
      "/attempt-" +
      (run.attempts ?? 1) +
      "/status.json"
    );
  }

  async start(id: string, command: string): Promise<ResearchRun> {
    if (this.starting.has(id))
      throw new Error("Run launch is already in progress");
    this.starting.add(id);
    try {
      return await this.launch(id, command);
    } finally {
      this.starting.delete(id);
    }
  }

  private async launch(id: string, command: string): Promise<ResearchRun> {
    const run = this.lifecycle.get(id),
      project = this.projects.get(run.projectId);
    if (run.status === "running" && run.command === command) return run;
    if (
      run.status !== "queued" ||
      !run.workspacePath ||
      !run.inputs ||
      !run.sourceManifestHash
    )
      throw new Error("Prepare and verify this run before starting");
    if (run.projectRevision !== project.revision)
      throw new Error("Project configuration changed; prepare a new run");
    if (
      this.projects.jobs
        .list()
        .some(
          (j) =>
            j.projectId === run.projectId &&
            j.status === "running" &&
            j.kind !== "start",
        )
    )
      throw new Error("Project preparation or synchronization is active");
    const remote = await this.projects.sync.files.inspect(
      run.runtimeId,
      run.workspacePath,
      run.inputs.map((f) => f.path),
    );
    for (const item of run.inputs)
      if (remote[item.path]?.sha256 !== item.sha256)
        throw new Error("Input identity changed: " + item.path);
    if (project.environment.command && !run.environmentReady) {
      const result = await this.adapter().executeCommand(run.runtimeId, {
        command: project.environment.command,
        cwd: run.workspacePath,
        timeoutMs: project.environment.timeoutMs,
      });
      if (result.exitCode !== 0)
        throw new Error("Environment preparation failed: " + result.stderr);
      run.environmentReady = true;
    }
    run.environmentSnapshot = await this.projects.sync.files.environment(
      run.runtimeId,
    );
    const afterEnvironment = await this.projects.sync.files.inspect(
      run.runtimeId,
      run.workspacePath,
      run.inputs.map((f) => f.path),
    );
    for (const file of run.inputs)
      if (afterEnvironment[file.path]?.sha256 !== file.sha256)
        throw new Error(
          "Environment preparation changed a frozen input: " + file.path,
        );
    if (this.adapter().isMock)
      throw new Error(
        "Mock execution requires explicit completion fixtures; no synthetic research result is generated",
      );
    const attempt = (run.attempts ?? 0) + 1;
    const status =
      run.workspacePath + "/" + this.statusPath({ ...run, attempts: attempt });
    const controlRoot = path.posix.dirname(status);
    const checkpointDir = run.checkpoint
      ? run.workspacePath + "/.colabdeck/recovery/" + run.checkpoint.hash
      : "";
    if (run.checkpoint)
      await this.projects.sync.files.copy(
        run.runtimeId,
        run.checkpoint.root,
        checkpointDir,
        run.checkpoint.manifest.files,
      );
    const helperIdentity = (
      await this.projects.sync.files.inspect(run.runtimeId, run.workspacePath, [
        ".colabdeck/commit_artifacts.py",
      ])
    )[".colabdeck/commit_artifacts.py"];
    if (helperIdentity && helperIdentity.sha256 !== sha(ARTIFACT_HELPER_PY))
      throw new Error("Artifact helper conflicts with an existing file");
    await this.projects.sync.files.writeContent(run.runtimeId, run.workspacePath,
      ".colabdeck/commit_artifacts.py", Buffer.from(ARTIFACT_HELPER_PY));
    const rate = { CPU: 0.07, T4: 1.15, L4: 2.3, A100: 6.9, V5E1: 2, V28: 2.2 }[this.runtimes.getRuntime(run.runtimeId)!.accelerator];
    const elapsed = run.firstStartedAt ? (Date.now() - Date.parse(run.firstStartedAt)) / 1000 : 0;
    const remaining = Math.floor(Math.min(project.maxRunSeconds, project.maxCcu / rate * 3600) - elapsed);
    if (remaining <= 0) throw new Error("Run budget already exhausted");
    const wrapper = runWrapper({ status, cwd: run.workspacePath, command, runId: run.id, timeoutSeconds: remaining,
      environment: {
        COLABDECK_RUN_ID: run.id, COLABDECK_INPUT_HASH: run.sourceManifestHash,
        COLABDECK_PROJECT_REVISION: String(run.projectRevision), COLABDECK_CHECKPOINT_DIR: checkpointDir,
        COLABDECK_PERSIST_ROOT: projectRoot(project), COLABDECK_CHECKPOINT_MANIFEST: project.checkpointManifest,
        COLABDECK_MAX_ARTIFACT_BYTES: String(project.maxTotalBytes),
      },
    });
    const encoded = Buffer.from(wrapper).toString("base64");
    const launched = await this.projects.sync.files.python<{
      pid: number;
      createdAt: number;
    }>(
      run.runtimeId,
      `import subprocess, psutil
_cd_no_links(${JSON.stringify(controlRoot)})
os.makedirs(${JSON.stringify(controlRoot)},exist_ok=True)
lock=${JSON.stringify(controlRoot + "/launch.lock")}
with open(lock,'x') as f: f.write('launching')
child = subprocess.Popen(['python3','-c',${JSON.stringify("import base64;exec(base64.b64decode('" + encoded + "'))")}],cwd=${JSON.stringify(run.workspacePath)},stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,start_new_session=True)
print(json.dumps({'pid':child.pid,'createdAt':psutil.Process(child.pid).create_time()}))`,
    );
    run.pid = launched.pid;
    run.pidStartedAt = launched.createdAt;
    run.status = "running";
    run.command = command;
    run.startedAt = new Date().toISOString();
    run.firstStartedAt ??= run.startedAt;
    run.attempts = attempt;
    return this.lifecycle.save(run);
  }

  async refresh(id: string): Promise<ResearchRun> {
    const run = this.lifecycle.get(id);
    if (run.status !== "running" && run.status !== "blocked") return run;
    try {
      const file = await this.adapter().readFile({
        runtimeId: run.runtimeId,
        channel: "runtime_ssd",
        filePath: run.workspacePath + "/" + this.statusPath(run),
      });
      const status = JSON.parse(file.buffer.toString("utf8"));
      if (
        status.schema !== "colabdeck-run-status-v1" ||
        status.runId !== run.id
      )
        throw new Error("Run status identity mismatch");
      if (run.pid !== status.pid)
        throw new Error("Run process identity mismatch");
      if (status.state === "completed" || status.state === "failed") {
        if (!Number.isInteger(status.exitCode))
          throw new Error("Exit code missing");
        run.exitCode = status.exitCode;
        run.status = status.exitCode === 0 ? "completed" : "failed";
        run.error =
          status.exitCode === 0
            ? undefined
            : (typeof status.reason === "string" ? status.reason : "Command exited with code " + status.exitCode);
        if (status.exitCode === 124 && status.reason === "Remote compute deadline exceeded") {
          run.status = "blocked";
          run.automaticBlocked = true;
        }
      }
      const p = this.projects.get(run.projectId);
      const hours =
        (Date.now() -
          Date.parse(run.firstStartedAt ?? run.startedAt ?? run.createdAt)) /
        3600000;
      const rt = this.runtimes.getRuntime(run.runtimeId);
      const rate = rt
        ? { CPU: 0.07, T4: 1.15, L4: 2.3, A100: 6.9, V5E1: 2, V28: 2.2 }[
            rt.accelerator
          ]
        : 0;
      if (
        run.status === "running" &&
        (hours * 3600 > p.maxRunSeconds || hours * rate > p.maxCcu)
      ) {
        await this.stopOwnedProcess(run);
        run.status = "blocked";
        run.automaticBlocked = true;
        run.error =
          "Runtime or CCU budget exceeded; task stopped. Inspect saved evidence before starting another run";
      }
      const current = this.lifecycle.get(id);
      if (current.status === "released") return current;
      Object.assign(current, {
        status: run.status,
        exitCode: run.exitCode,
        error: run.error,
        pid: run.pid,
        automaticBlocked: run.automaticBlocked,
        monitorFailures: 0,
      });
      this.lifecycle.save(current);
    } catch (error) {
      const current = this.lifecycle.get(id);
      current.error = String(error);
      current.monitorFailures = (current.monitorFailures ?? 0) + 1;
      if (
        !this.runtimes.getRuntime(current.runtimeId) ||
        current.monitorFailures >
          this.projects.get(current.projectId).retryLimit
      ) {
        current.status = "blocked";
        current.automaticBlocked = true;
      }
      this.lifecycle.save(current);
    }
    return this.lifecycle.get(id);
  }

  private async stopOwnedProcess(run: ResearchRun): Promise<void> {
    if (!run.pid || run.pid < 2)
      throw new Error("Cannot stop a process without a recorded identity");
    if (this.adapter().isMock) return;
    if (!run.pidStartedAt)
      throw new Error(
        "A verified process start time is required to stop this run",
      );
    await this.projects.sync.files.python(
      run.runtimeId,
      `import signal, psutil
pid=${run.pid}
process=psutil.Process(pid)
if abs(process.create_time()-${run.pidStartedAt})>0.001: raise RuntimeError('Process identity changed; stop refused')
with open('/proc/'+str(pid)+'/cmdline','rb') as f: command=f.read()
if b'base64.b64decode' not in command: raise RuntimeError('Process identity changed; stop refused')
process.send_signal(signal.SIGTERM)
try:process.wait(timeout=25)
except psutil.TimeoutExpired:raise RuntimeError('Supervisor did not confirm its child group stopped; inspect before retrying')
print(json.dumps(True))`,
    );
  }

  async stopRun(id: string): Promise<ResearchRun> {
    const run = this.lifecycle.get(id);
    if (run.status === "stopped") return run;
    if (run.status === "queued") {
      if (this.projects.jobs.list().some(j => j.runId === id && j.status === "running"))
        throw new Error("Cancel the active preparation before stopping this queued run");
      run.status = "stopped";
      run.automaticBlocked = true;
      run.error = "Queued task cancelled; no command was started";
      return this.lifecycle.save(run);
    }
    if (!["running", "blocked"].includes(run.status))
      throw new Error("Only an active owned process can be stopped");
    await this.stopOwnedProcess(run);
    run.status = "stopped";
    run.automaticBlocked = false;
    run.error = undefined;
    this.lifecycle.save(run);
    this.captureFailure({ ...run, error: "Task explicitly stopped" });
    return this.lifecycle.get(id);
  }

  persist(id: string, kind: "checkpoint" | "final", manifestPath?: string) {
    const run = this.lifecycle.get(id),
      project = this.projects.get(run.projectId);
    if(run.status==='released'&&run.receipt){
      const finished=this.projects.jobs.list().find(j=>j.runId===id&&j.kind==='persist'&&j.status==='completed');
      if(finished)return finished;
    }
    return this.projects.jobs.start(
      run.projectId,
      "persist",
      async (job, signal) => {
        job.runId = id;
        await this.projects.sync.files.ensureDrive(run.runtimeId);
        job.phase = "verifying_artifacts";
        this.projects.jobs.save(job);
        const marker = relativeFile(
          manifestPath ??
            (kind === "checkpoint"
              ? project.checkpointManifest
              : project.finalManifest),
        );
        if (!run.workspacePath) throw new Error("Run workspace is unavailable");
        signal.throwIfAborted();
        const markerIdentity = (
          await this.projects.sync.files.inspect(
            run.runtimeId,
            run.workspacePath,
            [marker],
          )
        )[marker];
        if (!markerIdentity || markerIdentity.size > 1024 * 1024)
          throw new Error("Committed artifact manifest missing or too large");
        const raw = await this.adapter().readFile({
          runtimeId: run.runtimeId,
          channel: "runtime_ssd",
          filePath: run.workspacePath + "/" + marker,
        });
        if (sha(raw.buffer) !== markerIdentity.sha256)
          throw new Error("Artifact marker changed during read");
        const manifest = ArtifactManifestSchema.parse(
          JSON.parse(raw.buffer.toString("utf8")),
        );
        if (
          manifest.runId !== run.id ||
          manifest.sourceManifestHash !== run.sourceManifestHash ||
          manifest.projectRevision !== run.projectRevision
        )
          throw new Error("Artifact identity does not match this run");
        if (
          new Set(manifest.files.map((f) => f.path)).size !==
          manifest.files.length
        )
          throw new Error("Duplicate artifact paths");
        if (
          manifest.files.some((f) =>
            /(?:^|\/)(?:\.env(?:\.|$)|master\.key$|credentials\.json$)/i.test(
              f.path,
            ),
          )
        )
          throw new Error("Credentials cannot be project artifacts");
        if (
          manifest.files.reduce((n, f) => n + f.size, 0) > project.maxTotalBytes
        )
          throw new Error("Artifact size budget exceeded");
        if (kind === "final") {
          if (
            !["completed", "stopped", "delivered"].includes(
              this.lifecycle.get(id).status,
            )
          )
            throw new Error("Task has not reached an allowed terminal state");
          if (
            !project.artifacts.length ||
            project.artifacts.some(
              (p) => !manifest.files.some((f) => f.path === p),
            )
          )
            throw new Error("Required delivery files are missing");
          if (run.command) {
            const folder = path.posix.dirname(this.statusPath(run));
            const names = ["stdout.log", "stderr.log", "status.json"].map(
              (name) => folder + "/" + name,
            );
            const logs = await this.projects.sync.files.inspect(
              run.runtimeId,
              run.workspacePath,
              names,
            );
            for (const name of names) {
              const file = logs[name];
              if (!file)
                throw new Error("Required run log is missing: " + name);
              if (!manifest.files.some((f) => f.path === name))
                manifest.files.push(file);
            }
          }
        }
        if (kind === "final") {
          const relative =
            path.posix.dirname(this.statusPath(run)) + "/metadata.json";
          const identity = await this.projects.sync.files.writeJson(
            run.runtimeId,
            run.workspacePath,
            relative,
            {
              schema: "colabdeck-run-metadata-v1",
              runId: run.id,
              projectId: run.projectId,
              projectRevision: run.projectRevision,
              sourceManifestHash: run.sourceManifestHash,
              commandSha256: sha(run.command ?? ""),
              inputs: run.inputs,
              environment: run.environmentSnapshot,
            },
          );
          if (!manifest.files.some((f) => f.path === relative))
            manifest.files.push(identity);
        }
        if (
          manifest.files.reduce((n, f) => n + f.size, 0) > project.maxTotalBytes
        )
          throw new Error("Artifact and log size budget exceeded");
        const actual = await this.projects.sync.files.inspect(
          run.runtimeId,
          run.workspacePath,
          manifest.files.map((f) => f.path),
        );
        for (const item of manifest.files)
          if (
            actual[item.path]?.sha256 !== item.sha256 ||
            actual[item.path]?.size !== item.size
          )
            throw new Error(
              "Artifact is incomplete or still changing: " + item.path,
            );
        const hash = sha(JSON.stringify(manifest));
        const root =
          projectRoot(project) +
          (kind === "checkpoint" ? "/checkpoints/" : "/results/") +
          run.id +
          "/" +
          hash;
        job.phase = "persisting";
        job.progress = 30;
        this.projects.jobs.save(job);
        signal.throwIfAborted();
        await this.projects.sync.files.copy(
          run.runtimeId,
          run.workspacePath,
          root,
          manifest.files,
        );
        await this.projects.sync.files.writeJson(
          run.runtimeId,
          root,
          "commit.json",
          manifest,
        );
        signal.throwIfAborted();
        if (kind === "checkpoint") {
          // The checkpoint pointer advances only after its immutable commit.
          const current = this.lifecycle.get(id);
          current.checkpoint = { root, manifest, hash };
          current.lastCheckpointAt = new Date().toISOString();
          this.lifecycle.save(current);
        } else {
          const localRoot = await assertLocalPath(
            project.localRoot,
            ".colabdeck/deliveries/" + run.id + "/" + hash,
          );
          job.phase = "downloading";
          job.progress = 65;
          this.projects.jobs.save(job);
          for (const file of manifest.files) {
            signal.throwIfAborted();
            const target = await assertLocalPath(localRoot, file.path);
            await fs.promises.mkdir(path.dirname(target), { recursive: true });
            if (fs.existsSync(target)) {
              if ((await hashLocal(target)).sha256 !== file.sha256)
                throw new Error("Local delivery conflict");
              continue;
            }
            const adapter = this.adapter();
            if (!adapter.readFileStream)
              throw new Error("Adapter does not support streaming delivery");
            const incoming = adapter.readFileStream({
              runtimeId: run.runtimeId,
              channel: "runtime_ssd",
              filePath: root + "/" + file.path,
              signal: AbortSignal.any([
                signal,
                AbortSignal.timeout(project.transferTimeoutSeconds * 1000),
              ]),
            });
            const staged =
              target + ".colabdeck-" + crypto.randomUUID() + ".partial";
            try {
              const handle = await fs.promises.open(staged, "wx");
              const downloadHash = crypto.createHash("sha256");
              let received = 0;
              try {
                for await (const chunk of incoming) {
                  signal.throwIfAborted();
                  received += chunk.length;
                  if (received > file.size)
                    throw new Error(
                      "Download exceeded the committed file size",
                    );
                  downloadHash.update(chunk);
                  await handle.writeFile(chunk);
                }
                await handle.sync();
              } finally {
                await handle.close();
              }
              if (
                received !== file.size ||
                downloadHash.digest("hex") !== file.sha256
              )
                throw new Error("Downloaded artifact hash mismatch");
              try {
                await fs.promises.link(staged, target);
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "EEXIST")
                  throw error;
              }
            } finally {
              try {
                await fs.promises.unlink(staged);
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                  throw error;
              }
            }
            if ((await hashLocal(target)).sha256 !== file.sha256)
              throw new Error("Local delivery conflict");
          }
          const current = this.lifecycle.get(id);
          current.receipt = { root, manifest, hash, localRoot };
          current.persistedAt = new Date().toISOString();
          current.delivery = {
            verifiedAt: current.persistedAt,
            manifestHash: hash,
            localVerified: true,
          };
          this.lifecycle.save(current);
        }
        return {
          root,
          manifestHash: hash,
          files: manifest.files.length,
          verified: true,
        };
      },
      run.runtimeId,
    );
  }

  async verifyDelivery(run: ResearchRun): Promise<void> {
    const receipt=run.receipt;
    if(!receipt?.localRoot||receipt.hash!==run.delivery?.manifestHash||sha(JSON.stringify(receipt.manifest))!==receipt.hash)throw new Error('Verified receipt is missing');
    const flushed=run.driveFlushed?.runtimeId===run.runtimeId&&run.driveFlushed.manifestHash===receipt.hash;
    if(!flushed){
      await this.projects.sync.files.ensureDrive(run.runtimeId);
      await this.projects.sync.files.inspect(run.runtimeId,receipt.root,['commit.json']);
      const commit=await this.adapter().readFile({runtimeId:run.runtimeId,channel:'runtime_ssd',filePath:receipt.root+'/commit.json'});
      if(sha(JSON.stringify(ArtifactManifestSchema.parse(JSON.parse(commit.buffer.toString('utf8')))))!==receipt.hash)throw new Error('Persistent commit marker identity mismatch');
      const actual=await this.projects.sync.files.inspect(run.runtimeId,receipt.root,receipt.manifest.files.map(f=>f.path));
      for(const file of receipt.manifest.files)if(actual[file.path]?.sha256!==file.sha256)throw new Error('Persistent delivery hash mismatch');
    }
    for(const file of receipt.manifest.files){
      const target=await assertLocalPath(receipt.localRoot,file.path);
      if((await hashLocal(target)).sha256!==file.sha256)throw new Error('Local delivery hash mismatch');
    }
  }

  async logs(
    id: string,
    tailBytes = 16000,
  ): Promise<{ stdout: string; stderr: string }> {
    const run = this.lifecycle.get(id),
      folder = path.posix.dirname(this.statusPath(run));
    if (run.status === "released" && run.receipt?.localRoot) {
      const read = async (name: string) => {
        const filename = await assertLocalPath(
          run.receipt!.localRoot!,
          folder + "/" + name,
        );
        const f = await fs.promises.open(filename, "r");
        try {
          const size = (await f.stat()).size,
            buffer = Buffer.alloc(Math.min(size, tailBytes));
          await f.read(buffer, 0, buffer.length, Math.max(0, size - tailBytes));
          return buffer.toString("utf8");
        } finally {
          await f.close();
        }
      };
      return {
        stdout: await read("stdout.log"),
        stderr: await read("stderr.log"),
      };
    }
    if (!run.workspacePath) throw new Error("Run workspace is not ready");
    if (!this.adapter().isMock)
      return this.projects.sync.files.python(
        run.runtimeId,
        `root, folder, limit = ${JSON.stringify([run.workspacePath, folder, tailBytes])}
result={}
for key in ('stdout','stderr'):
    p=os.path.join(root,folder,key+'.log');_cd_no_links(p)
    if not os.path.isfile(p): result[key]='';continue
    with open(p,'rb') as f:
        f.seek(max(0,os.path.getsize(p)-limit));result[key]=f.read(limit).decode('utf-8',errors='replace')
print(json.dumps(result))`,
      );
    const read = async (name: string) => {
      try {
        return (
          await this.adapter().readFile({
            runtimeId: run.runtimeId,
            channel: "runtime_ssd",
            filePath: run.workspacePath + "/" + folder + "/" + name,
          })
        ).buffer
          .subarray(-tailBytes)
          .toString("utf8");
      } catch (error) {
        if ((error as { httpStatus?: number }).httpStatus !== 404) throw error;
        return "";
      }
    };
    return {
      stdout: await read("stdout.log"),
      stderr: await read("stderr.log"),
    };
  }

  private captureFailure(run: ResearchRun): void {
    const current = this.lifecycle.get(run.id);
    current.diagnosticAttempts = (current.diagnosticAttempts ?? 0) + 1;
    this.lifecycle.save(current);
    this.projects.jobs.start(
      run.projectId,
      "persist",
      async (job) => {
        job.runId = run.id;
        job.phase = "preserving_failure";
        this.projects.jobs.save(job);
        const folder = path.posix.dirname(this.statusPath(run));
        const paths = ["stdout.log", "stderr.log", "status.json"].map(
          (f) => folder + "/" + f,
        );
        const actual = await this.projects.sync.files.inspect(
          run.runtimeId,
          run.workspacePath!,
          paths,
        );
        const files = paths
          .map((p) => actual[p])
          .filter((f): f is NonNullable<typeof f> => Boolean(f));
        if (!files.length) throw new Error("Failure logs are unavailable");
        const root =
          projectRoot(this.projects.get(run.projectId)) +
          "/results/" +
          run.id +
          "/failure-" +
          (run.attempts ?? 1);
        await this.projects.sync.files.copy(
          run.runtimeId,
          run.workspacePath!,
          root,
          files,
        );
        await this.projects.sync.files.writeJson(
          run.runtimeId,
          root,
          "failure.json",
          { runId: run.id, attempt: run.attempts, error: run.error, files },
        );
        const saved = this.lifecycle.get(run.id);
        saved.failureEvidence = root;
        saved.failureSavedAttempt = run.attempts ?? 1;
        this.lifecycle.save(saved);
        return { root, verified: true };
      },
      run.runtimeId,
    );
  }

  async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      for (const record of this.lifecycle.list()) {
        try {
          if (record.automaticBlocked) {
            if (["failed", "blocked"].includes(record.status) && record.workspacePath &&
                this.runtimes.getRuntime(record.runtimeId)?.status === "connected" &&
                record.failureSavedAttempt !== (record.attempts ?? 1) &&
                (record.diagnosticAttempts ?? 0) <= this.projects.get(record.projectId).retryLimit &&
                !this.projects.jobs.list().some(j => j.projectId === record.projectId && j.status === "running"))
              this.captureFailure(record);
            continue;
          }
          if (
            record.status === "failed" &&
            !this.projects.jobs
              .list()
              .some(
                (j) =>
                  j.projectId === record.projectId && j.status === "running",
              )
          ) {
            const p = this.projects.get(record.projectId);
            if (record.failureSavedAttempt !== (record.attempts ?? 1)) {
              if ((record.diagnosticAttempts ?? 0) > p.retryLimit) {
                record.automaticBlocked = true;
                this.lifecycle.save(record);
                continue;
              }
              this.captureFailure(record);
              continue;
            }
            if (
              p.resumeCommand &&
              record.checkpoint &&
              (record.attempts ?? 1) <= p.retryLimit
            ) {
              this.projects.jobs.start(
                record.projectId,
                "start",
                async (job) => {
                  job.runId = record.id;
                  this.projects.jobs.save(job);
                  const retry = this.lifecycle.get(record.id);
                  retry.status = "queued";
                  this.lifecycle.save(retry);
                  return this.start(record.id, p.resumeCommand);
                },
                record.runtimeId,
              );
            }
          }
          if (record.status === "running" || record.status === "blocked") {
            const run = await this.refresh(record.id),
              p = this.projects.get(run.projectId);
            if (
              this.projects.jobs
                .list()
                .some((j) => j.projectId === p.id && j.status === "running")
            )
              continue;
            if (
              run.status === "running" &&
              Date.now() -
                Date.parse(
                  run.lastCheckpointAt ?? run.startedAt ?? run.createdAt,
                ) >=
                p.checkpointSeconds * 1000
            ) {
              run.lastCheckpointAt = new Date().toISOString();
              this.lifecycle.save(run);
              this.persist(run.id, "checkpoint");
            }
          }
          const current = this.lifecycle.get(record.id);
          if (["completed", "stopped"].includes(current.status) && !current.delivery &&
              !this.projects.jobs.list().some(j => j.projectId === current.projectId && j.status === "running")) {
            const previous = current.deliveryJobId ? this.projects.jobs.get(current.deliveryJobId) : undefined;
            if ((current.deliveryAttempts ?? 0) > this.projects.get(current.projectId).retryLimit) {
              current.automaticBlocked = true;
              current.error = "Delivery blocked; runtime retained to preserve unsaved data: " + (previous?.error ?? "Delivery retry budget exhausted");
              this.lifecycle.save(current);
              continue;
            }
            current.deliveryAttempts = (current.deliveryAttempts ?? 0) + 1;
            const job = this.persist(current.id, "final");
            current.deliveryJobId = job.id;
            this.lifecycle.save(current);
          }
          if (
            record.delivery &&
            ["completed", "delivered", "stopped"].includes(record.status) &&
            record.release.mode !== "manual"
          ) {
            try {
              await this.lifecycle.finalize(record.id);
            } catch (error) {
              const run = this.lifecycle.get(record.id);
              run.error = String(error);
              run.finalizationAttempts = (run.finalizationAttempts ?? 0) + 1;
              run.automaticBlocked =
                run.finalizationAttempts >
                this.projects.get(run.projectId).retryLimit;
              this.lifecycle.save(run);
            }
          }
        } catch (error) {
          const run = this.lifecycle.get(record.id);
          run.error = String(error);
          run.automaticBlocked = true;
          this.lifecycle.save(run);
        }
      }
    } finally {
      this.polling = false;
      this.pollDone?.();
      this.pollDone = undefined;
    }
  }
}
