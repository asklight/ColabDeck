import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ConnectRuntimeSchema,
  ProjectSchema,
  type SyncReport,
} from "@colab-deck/shared";
import { buildServerApp, type ColabDeckApp } from "../src/app.js";
import {
  projectManifest,
  relativeFile,
} from "../src/services/project-files.js";

let app: ColabDeckApp | undefined;
const dirs: string[] = [];
function temp() {
  const p = fs.mkdtempSync(path.join(os.tmpdir(), "colabdeck-project-"));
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
  const data = temp(),
    root = temp();
  app = await buildServerApp({
    configOverrides: { dataDir: data, initialMockMode: true },
    startBackground: false,
  });
  const rt = await app.runtimeService.connectRuntime(
    ConnectRuntimeSchema.parse({ accelerator: "T4" }),
  );
  await app.driveSync.mountDrive(rt.id);
  await app.driveSync.continueDriveAuth(rt.id);
  const p = await app.projects.save({
    id: "demo",
    name: "Demo",
    localRoot: root,
    accountId: rt.accountId,
    drivePath: "ColabDeck/projects/demo",
    include: ["**"],
  });
  return { app, root, rt, p, data };
}

describe("Project incremental synchronization", () => {
  it("reuses an explicitly associated legacy Drive asset directory", async () => {
    const { app, root, rt, p } = await fixture();
    fs.writeFileSync(path.join(root, "same.bin"), "asset", "utf8");
    fs.writeFileSync(path.join(root, "train.py"), "new", "utf8");
    await app.mockAdapter.writeFile({
      runtimeId: rt.id,
      channel: "runtime_ssd",
      filePath: "/content/drive/MyDrive/ColabDeck/workspace/legacy/same.bin",
      content: Buffer.from("asset"),
    });
    const configured = await app.projects.save(
      ProjectSchema.strip().parse({
        ...p,
        assetsPath: "ColabDeck/workspace/legacy",
      }),
    );
    const preview = await app.projects.sync.preview(configured, rt.id);
    expect(preview.reused).toBe(1);
    expect(preview.added).toBe(1);
    const result = await app.projects.sync.apply(configured, preview.id);
    expect(result.transferredBytes).toBe(3);
    expect(
      (
        await app.mockAdapter.readFile({
          runtimeId: rt.id,
          channel: "runtime_ssd",
          filePath:
            "/content/drive/MyDrive/ColabDeck/workspace/legacy/same.bin",
        })
      ).buffer.toString(),
    ).toBe("asset");
  });
  it("uploads only content changes, retains remote-only files, and detects independent edits", async () => {
    const { app, root, rt, p } = await fixture();
    fs.writeFileSync(path.join(root, "train.py"), "first", "utf8");
    fs.writeFileSync(path.join(root, "data.bin"), "asset", "utf8");
    let report = await app.projects.sync.preview(p, rt.id);
    expect(report.added).toBe(2);
    report = await app.projects.sync.apply(p, report.id);
    expect(report.transferredBytes).toBe(10);
    expect(report.verified).toBe(true);
    report = await app.projects.sync.preview(p, rt.id);
    expect(report.reused).toBe(2);
    fs.writeFileSync(path.join(root, "train.py"), "other", "utf8");
    report = await app.projects.sync.preview(p, rt.id);
    expect(report.updated).toBe(1);
    report = await app.projects.sync.apply(p, report.id);
    expect(report.transferredBytes).toBe(5);
    await app.mockAdapter.writeFile({
      runtimeId: rt.id,
      channel: "runtime_ssd",
      filePath:
        "/content/drive/MyDrive/ColabDeck/projects/demo/assets/train.py",
      content: Buffer.from("cloud"),
    });
    fs.writeFileSync(path.join(root, "train.py"), "local", "utf8");
    fs.unlinkSync(path.join(root, "data.bin"));
    report = await app.projects.sync.preview(p, rt.id);
    expect(report.conflicts).toBe(1);
    expect(report.items.find((i) => i.path === "data.bin")?.action).toBe(
      "missing",
    );
    await expect(app.projects.sync.apply(p, report.id)).rejects.toThrow(
      "conflicts",
    );
  });

  it("fails a changed-source upload without committing and safely retries an interrupted sync", async () => {
    const { app, root, rt, p } = await fixture();
    fs.writeFileSync(path.join(root, "file"), "original", "utf8");
    let preview = await app.projects.sync.preview(p, rt.id);
    const write = vi
      .spyOn(app.driveSync, "uploadFileStream")
      .mockRejectedValueOnce(new Error("network interrupted"));
    await expect(app.projects.sync.apply(p, preview.id)).rejects.toThrow(
      "network interrupted",
    );
    write.mockRestore();
    preview = await app.projects.sync.preview(p, rt.id);
    expect((await app.projects.sync.apply(p, preview.id)).verified).toBe(true);
    fs.writeFileSync(path.join(root, "file"), "changed", "utf8");
    preview = await app.projects.sync.preview(p, rt.id);
    fs.writeFileSync(path.join(root, "file"), "changed-again", "utf8");
    await expect(app.projects.sync.apply(p, preview.id)).rejects.toThrow(
      "changed after preview",
    );
  });

  it("excludes credentials and rejects path traversal and junctions", async () => {
    const { root, p } = await fixture();
    fs.writeFileSync(path.join(root, ".env"), "secret", "utf8");
    fs.writeFileSync(path.join(root, "master.key"), "secret", "utf8");
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src", "main.py"), "pass", "utf8");
    expect((await projectManifest(p)).map((f) => f.path)).toEqual([
      "src/main.py",
    ]);
    expect(() => relativeFile("../escape")).toThrow("Unsafe");
    fs.symlinkSync(temp(), path.join(root, "escape"), "junction");
    await expect(projectManifest(p)).rejects.toThrow(/Symlink|junction/);
  });

  it("prepares through job IDs and restores persisted projects after desktop restart", async () => {
    const { app: active, root, rt, p, data } = await fixture();
    fs.writeFileSync(path.join(root, "train.py"), "pass", "utf8");
    const job = active.projects.prepare(p.id, { runtimeId: rt.id });
    await vi.waitFor(() =>
      expect(active.workflowJobs.get(job.id).status).toBe("completed"),
    );
    const done = active.workflowJobs.get(job.id);
    expect(done.runId).toBeTruthy();
    expect((done.result as { sync: SyncReport }).sync.verified).toBe(true);
    await expect(
      active.projects.save({ ...p, id: "other", drivePath: p.drivePath }),
    ).rejects.toThrow();
    await active.close();
    app = undefined;
    app = await buildServerApp({
      configOverrides: { dataDir: data, initialMockMode: true },
      startBackground: false,
    });
    expect(app.projects.get(p.id).localRoot).toBe(root);
    expect(app.workflowJobs.get(job.id).status).toBe("completed");
  });
});
