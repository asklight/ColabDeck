import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildServerApp, type ColabDeckApp } from "../src/app.js";
import { ConnectRuntimeSchema } from "@colab-deck/shared";
import { WORKSPACE_PY } from "../src/colab/workspace-scripts.js";
import { DriveSyncService } from "../src/services/drive-sync.js";

const dirs: string[] = [];
let app: ColabDeckApp | undefined;
function temp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "colabdeck-safety-"));
  dirs.push(d);
  return d;
}
afterEach(async () => {
  vi.restoreAllMocks();
  if (app) await app.close();
  app = undefined;
  for (const dir of dirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("Workspace safety and verified release", () => {
  it("checks the FUSE mount at the Drive parent or MyDrive itself", () => {
    execFileSync("python", ["-c", WORKSPACE_PY + `
root = '/content/drive/MyDrive'
assert _cd_drive_mount(root, [('/content/drive', 'fuse.drivefs')])
assert _cd_drive_mount(root, [(root, 'fuse.rclone')])
assert not _cd_drive_mount(root, [('/content', 'fuse.other')])
assert not _cd_drive_mount(root, [(root + '2', 'fuse.rclone')])
assert not _cd_drive_mount(root, [(root, 'ext4')])
`]);
  });
  it("bounds an unresponsive mount and permits a retry", async () => {
    app = await buildServerApp({
      configOverrides: { dataDir: temp(), initialMockMode: true },
      startBackground: false,
    });
    const rt = await app.runtimeService.connectRuntime(
      ConnectRuntimeSchema.parse({ accelerator: "T4" }),
    );
    const service = new DriveSyncService({
      getAdapter: () => app!.mockAdapter,
      runtimeService: app.runtimeService,
      eventBus: app.eventBus,
      mountTimeoutMs: 15,
    });
    const mount = vi
      .spyOn(app.mockAdapter, "mountDrive")
      .mockImplementationOnce(() => new Promise(() => {}));
    await expect(service.mountDrive(rt.id)).rejects.toThrow("timed out");
    expect(app.runtimeService.getRuntime(rt.id)?.workspacePhase).toBe("failed");
    mount.mockRestore();
    expect((await service.mountDrive(rt.id)).status).toBe("auth_required");
  });
  it("preserves both copies on conflict, preserves originals on failure, and rejects symlink escapes", () => {
    const script =
      WORKSPACE_PY +
      `
import pathlib, unittest.mock
base = pathlib.Path(${JSON.stringify(temp())})
src, dst = base/'source', base/'drive'
src.mkdir(); dst.mkdir()
(src/'value').write_text('local'); (dst/'value').write_text('remote')
try: _colabdeck_setup_workspace(str(src),str(dst)); raise AssertionError('conflict accepted')
except RuntimeError as e: assert 'conflict' in str(e)
assert (src/'value').read_text() == 'local'
assert (dst/'value').read_text() == 'remote'
(dst/'value').write_text('local')
with unittest.mock.patch('os.symlink', side_effect=OSError('injected failure')):
    try: _colabdeck_setup_workspace(str(src),str(dst)); raise AssertionError('failure missed')
    except OSError: pass
assert (src/'value').read_text() == 'local'
with unittest.mock.patch('os.path.islink', side_effect=lambda p: p == str(dst)):
    try: _colabdeck_setup_workspace(str(src),str(dst)); raise AssertionError('link accepted')
    except RuntimeError: pass
print('preservation verified')
`;
    expect(
      execFileSync("python", ["-X", "utf8", "-c", script], {
        encoding: "utf8",
      }),
    ).toContain("preservation verified");
  });

  it("coalesces mounts, continues consent, verifies remote state and reports mounting errors", async () => {
    app = await buildServerApp({
      configOverrides: { dataDir: temp(), initialMockMode: true },
      startBackground: false,
    });
    const rt = await app.runtimeService.connectRuntime(
      ConnectRuntimeSchema.parse({ accelerator: "T4" }),
    );
    const mount = vi.spyOn(app.mockAdapter, "mountDrive");
    const results = await Promise.all([
      app.driveSync.mountDrive(rt.id),
      app.driveSync.mountDrive(rt.id),
    ]);
    expect(results.map((r) => r.status)).toEqual([
      "auth_required",
      "auth_required",
    ]);
    expect(mount).toHaveBeenCalledTimes(1);
    expect(rt.workspaceReady).toBe(false);
    await app.driveSync.continueDriveAuth(rt.id);
    expect(app.runtimeService.getRuntime(rt.id)?.workspacePhase).toBe("ready");
    vi.spyOn(app.mockAdapter, "verifyWorkspace").mockRejectedValue(
      new Error("mount disappeared"),
    );
    mount.mockRejectedValue(new Error("network timeout"));
    await expect(app.driveSync.mountDrive(rt.id)).rejects.toThrow(
      "network timeout",
    );
    expect(app.runtimeService.getRuntime(rt.id)?.workspacePhase).toBe("failed");
    expect(app.runtimeService.getRuntime(rt.id)?.workspaceReady).toBe(false);
  });

  it("refuses idle unfinished tasks and missing delivery, releases only after all tasks are verified", async () => {
    app = await buildServerApp({
      configOverrides: { dataDir: temp(), initialMockMode: true },
      startBackground: false,
    });
    const rt = await app.runtimeService.connectRuntime(
      ConnectRuntimeSchema.parse({ accelerator: "T4" }),
    );
    const service = app.runLifecycle;
    service.setReleaseGuard(async () => {});
    service.setDeliveryVerifier(async () => {});
    const run = service.create({
      projectId: "test",
      runtimeId: rt.id,
      ownsRuntime: true,
      release: { mode: "after_verified", authorized: true, graceSeconds: 0 },
    });
    await expect(service.finalize(run.id)).rejects.toThrow(
      "explicitly completed",
    );
    run.status = "completed";
    service.save(run);
    await expect(service.finalize(run.id)).rejects.toThrow("Verified delivery");
    run.delivery = {
      verifiedAt: new Date().toISOString(),
      manifestHash: "test",
      localVerified: true,
    };
    service.save(run);
    const other = service.create({
      projectId: "other",
      runtimeId: rt.id,
      ownsRuntime: false,
      release: { mode: "manual", authorized: false, graceSeconds: 0 },
    });
    await expect(service.finalize(run.id)).rejects.toThrow("Another task");
    other.status = "delivered";
    service.save(other);
    const deletion = vi.spyOn(app.mockAdapter, "deleteRuntime");
    const flush = vi.spyOn(app.mockAdapter, "flushDrive")
      .mockRejectedValueOnce(new Error("Drive uploads not confirmed"));
    await expect(service.finalize(run.id)).rejects.toThrow("uploads not confirmed");
    expect(deletion).not.toHaveBeenCalled();
    expect(app.runtimeService.getRuntime(rt.id)?.status).toBe("connected");
    expect(app.db.getActiveSessionForRuntime(rt.id)).toBeTruthy();
    expect((await service.finalize(run.id)).status).toBe("released");
    expect(flush).toHaveBeenCalledTimes(2);
    expect(deletion).toHaveBeenCalledTimes(1);
    expect(app.db.getActiveSessionForRuntime(rt.id)).toBeFalsy();
  });
});
