import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ConnectRuntimeSchema } from "@colab-deck/shared";
import { buildServerApp, type ColabDeckApp } from "../src/app.js";
import { registerProjectTools } from "../../desktop/src/project-tools.js";
import http from "node:http";
import { RuntimeProxyClient } from "../src/colab/runtime-proxy.js";

const dirs: string[] = [];
let app: ColabDeckApp | undefined;
function temp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "colabdeck-protocol-"));
  dirs.push(d);
  return d;
}
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  if (app) await app.close();
  app = undefined;
  for (const d of dirs.splice(0))
    fs.rmSync(d, { recursive: true, force: true });
});

describe("Workflow protocol and concurrency", () => {
  it("streams a Jupyter raw download through the runtime proxy", async () => {
    const server = http.createServer((req, res) => {
      expect(req.url).toBe("/files/content/result.bin?download=1");
      expect(req.headers["x-colab-runtime-proxy-token"]).toBe("synthetic");
      res.setHeader("content-type", "application/octet-stream");
      res.write(Buffer.from("first"));
      res.end(Buffer.from("second"));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const address = server.address() as { port: number };
      const chunks: Buffer[] = [];
      for await (const chunk of new RuntimeProxyClient().readFileStream(
        "http://127.0.0.1:" + address.port,
        "synthetic",
        "content/result.bin",
      ))
        chunks.push(chunk);
      expect(Buffer.concat(chunks).toString()).toBe("firstsecond");
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      );
    }
  });
  it("registers project MCP tools with validated parameters, task IDs and API errors", async () => {
    app = await buildServerApp({
      configOverrides: { dataDir: temp(), initialMockMode: true },
      startBackground: false,
    });
    const active = app;
    const registered = new Map<
      string,
      {
        shape: z.ZodRawShape;
        handler: (
          input: never,
        ) => Promise<{ isError?: boolean; content: { text: string }[] }>;
      }
    >();
    const server = {
      registerTool: (
        name: string,
        config: { inputSchema: z.ZodRawShape },
        handler: never,
      ) => registered.set(name, { shape: config.inputSchema, handler }),
    };
    registerProjectTools(
      server as unknown as Parameters<typeof registerProjectTools>[0],
      async (_name, url, init) => {
        const response = await active.fastify.inject({
          method: (init?.method ?? "GET") as "GET" | "POST",
          url,
          payload: init?.body as string | undefined,
          headers: { "content-type": "application/json" },
        });
        if (response.statusCode >= 400) throw new Error(response.json().error);
        return response.json();
      },
    );
    expect(registered.size).toBe(14);
    expect(() =>
      z
        .object(registered.get("prepare_project")!.shape)
        .parse({ projectId: "" }),
    ).toThrow();
    const invoke = async (name: string, input: unknown) => {
      const t = registered.get(name)!;
      return t.handler(z.object(t.shape).parse(input) as never);
    };
    const list = await invoke("list_projects", {});
    expect(JSON.parse(list.content[0].text).projects).toEqual([]);
    const bad = await invoke("get_project_status", { projectId: "absent" });
    expect(bad.isError).toBe(true);
    const root = temp();
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src", "train.py"), "pass", "utf8");
    const saved = await invoke("save_project", {
      project: {
        id: "mcp",
        name: "MCP",
        localRoot: root,
        accountId: active.accounts.getActiveAccount()!.id,
        drivePath: "ColabDeck/projects/mcp",
        include: ["src/**"],
      },
    });
    expect(saved.isError).toBeUndefined();
    const prepared = await invoke("prepare_project", {
      projectId: "mcp",
      allowAllocate: false,
    });
    const id = JSON.parse(prepared.content[0].text).job.id;
    expect(id).toBeTruthy();
    await vi.waitFor(() =>
      expect(active.workflowJobs.get(id).status).toBe("failed"),
    );
    expect(active.workflowJobs.get(id).error).toContain(
      "requires allowAllocate",
    );
  });

  it("keeps project operations isolated and cancels before committing the next file", async () => {
    app = await buildServerApp({
      configOverrides: { dataDir: temp(), initialMockMode: true },
      startBackground: false,
    });
    const rt = await app.runtimeService.connectRuntime(
      ConnectRuntimeSchema.parse({ accelerator: "T4" }),
    );
    await app.driveSync.mountDrive(rt.id);
    await app.driveSync.continueDriveAuth(rt.id);
    const root = temp();
    fs.writeFileSync(path.join(root, "a"), "a", "utf8");
    fs.writeFileSync(path.join(root, "b"), "b", "utf8");
    const p = await app.projects.save({
      id: "cancel",
      name: "Cancel",
      localRoot: root,
      accountId: rt.accountId,
      drivePath: "ColabDeck/projects/cancel",
      include: ["**"],
    });
    const preview = await app.projects.sync.preview(p, rt.id),
      controller = new AbortController();
    const original = app.projects.sync.files.upload.bind(
      app.projects.sync.files,
    );
    vi.spyOn(app.projects.sync.files, "upload").mockImplementation(
      async (...args) => {
        const bytes = await original(...args);
        controller.abort();
        return bytes;
      },
    );
    await expect(
      app.projects.sync.apply(p, preview.id, controller.signal),
    ).rejects.toThrow();
    const retry = await app.projects.sync.preview(p, rt.id);
    expect(retry.reused).toBe(1);
    expect(retry.added).toBe(1);
    vi.restoreAllMocks();
    expect((await app.projects.sync.apply(p, retry.id)).verified).toBe(true);
  });

  it("restores interrupted job records without allocating resources on restart", async () => {
    const data = temp();
    app = await buildServerApp({
      configOverrides: { dataDir: data, initialMockMode: true },
      startBackground: false,
    });
    app.workbenchStore.put("job", {
      id: "crash",
      projectId: "demo",
      kind: "prepare",
      phase: "syncing",
      status: "running",
      progress: 40,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await app.close();
    app = undefined;
    app = await buildServerApp({
      configOverrides: { dataDir: data, initialMockMode: true },
      startBackground: false,
    });
    expect(app.workflowJobs.get("crash").status).toBe("interrupted");
    expect(app.runtimeService.getAllRuntimes()).toHaveLength(0);
  });
});
