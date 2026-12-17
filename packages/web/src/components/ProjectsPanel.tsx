import React, { useEffect, useState } from "react";
import { X, Plus, FolderOpen } from "lucide-react";
import {
  ProjectSchema,
  type ProjectConfig,
  type ProjectRecord,
} from "@colab-deck/shared";
import { api } from "../api/client";
import { ProjectSettingsForm } from "./ProjectSettingsForm";
import { useColabDeck } from "../api/ColabDeckContext";

const field =
  "w-full rounded border border-slate-300 bg-white px-2 py-1.5 text-sm";
const button =
  "rounded border border-slate-300 bg-white px-3 py-1.5 text-sm hover:border-blue-500 disabled:opacity-40";
export function ProjectsPanel({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { accounts, runtimes, selectedRuntimeId, pushToast } = useColabDeck();
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [draft, setDraft] = useState<ProjectConfig | null>(null);
  const [status, setStatus] = useState<Awaited<
    ReturnType<typeof api.projectStatus>
  > | null>(null);
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [allocate, setAllocate] = useState(false);
  const [runtimeId, setRuntimeId] = useState("");
  const [command, setCommand] = useState("");
  const [runLogs, setRunLogs] = useState<{ id: string; text: string } | null>(
    null,
  );
  useEffect(() => {
    if (open) setRuntimeId(selectedRuntimeId ?? "");
  }, [open, selectedRuntimeId]);
  useEffect(() => {
    if (!open) return;
    let disposed = false;
    const refresh = async () => {
      try {
        const result = await api.listProjects();
        if (!disposed) setProjects(result.projects);
        if (selected) {
          const s = await api.projectStatus(selected);
          if (!disposed) setStatus(s);
        }
      } catch (e) {
        if (!disposed) pushToast("error", String(e));
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 2500);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [open, selected, pushToast]);
  if (!open) return null;
  const perform = async (work: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await work();
      if (selected) setStatus(await api.projectStatus(selected));
    } catch (e) {
      pushToast("error", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const create = () => {
    setSelected("");
    setStatus(null);
    setDraft({
      ...ProjectSchema.parse({
        id: "new-project",
        name: "新项目",
        localRoot: ".",
        accountId: accounts[0]?.id ?? "choose-account",
        drivePath: "ColabDeck/projects/new-project",
        include: [
          "*.py",
          "src/**",
          "configs/**",
          "requirements*.txt",
          "pyproject.toml",
          "environment*.yml",
        ],
      }),
      localRoot: "",
    });
  };
  const report = status?.syncs[0];
  return (
    <div className="fixed inset-0 z-40 flex bg-slate-900/30 p-5">
      <section className="mx-auto flex w-full max-w-6xl flex-col overflow-hidden rounded-lg border border-slate-300 bg-[#f3f5f8] shadow-xl">
        <header className="flex items-center justify-between border-b border-slate-300 bg-white px-5 py-3">
          <h2 className="flex items-center gap-2 font-semibold">
            <FolderOpen size={18} />
            项目工作区
          </h2>
          <button aria-label="关闭项目" onClick={onClose}>
            <X size={20} />
          </button>
        </header>
        <div className="flex min-h-0 flex-1">
          <aside className="w-60 shrink-0 overflow-auto border-r border-slate-300 bg-white p-3">
            <button
              className={
                button + " mb-3 flex w-full items-center justify-center gap-2"
              }
              onClick={create}
            >
              <Plus size={16} />
              关联本地项目
            </button>
            {projects.map((p) => (
              <button
                key={p.id}
                className={
                  "mb-2 w-full rounded border p-3 text-left " +
                  (selected === p.id
                    ? "border-blue-500 bg-blue-50"
                    : "border-slate-200")
                }
                onClick={() => {
                  setSelected(p.id);
                  const {
                    revision,
                    updatedAt,
                    lastJobId,
                    lastSyncId,
                    ...config
                  } = p;
                  setDraft(config);
                }}
              >
                <strong className="block text-sm">{p.name}</strong>
                <span className="break-all text-xs text-slate-500">
                  {p.localRoot}
                </span>
              </button>
            ))}
          </aside>
          <main className="min-w-0 flex-1 overflow-auto p-5">
            {!draft ? (
              <p className="text-sm text-slate-600">
                选择项目，或关联本地项目。
              </p>
            ) : (
              <>
                <ProjectSettingsForm
                  draft={draft}
                  accounts={accounts}
                  busy={busy}
                  locked={!!selected}
                  onChange={setDraft}
                  onSave={() =>
                    void perform(async () => {
                      await api.saveProject(ProjectSchema.parse(draft));
                      setSelected(draft.id);
                      setProjects((await api.listProjects()).projects);
                    })
                  }
                />
                {selected && (
                  <section className="mt-5 border-t border-slate-300 pt-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        className={field + " max-w-sm"}
                        value={runtimeId}
                        onChange={(e) => setRuntimeId(e.target.value)}
                      >
                        <option value="">申请新实例</option>
                        {runtimes.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.label} · {r.accelerator}
                          </option>
                        ))}
                      </select>
                      <label className="text-sm">
                        <input
                          type="checkbox"
                          checked={allocate}
                          onChange={(e) => setAllocate(e.target.checked)}
                        />
                        允许申请算力
                      </label>
                      <button
                        disabled={busy}
                        className={button}
                        onClick={() =>
                          void perform(() =>
                            api.prepareProject(selected, {
                              runtimeId: runtimeId || undefined,
                              allowAllocate: allocate,
                            }),
                          )
                        }
                      >
                        准备工作区
                      </button>
                      <button
                        disabled={busy || !runtimeId}
                        className={button}
                        onClick={() =>
                          void perform(() =>
                            api.syncProject(selected, runtimeId),
                          )
                        }
                      >
                        同步预览
                      </button>
                    </div>
                    {status?.jobs.slice(0, 4).map((j) => (
                      <div
                        key={j.id}
                        className="mt-3 rounded border border-slate-200 bg-white p-3 text-sm"
                      >
                        <div className="flex justify-between">
                          <span>
                            {j.kind} · {j.phase} · {j.status} · {j.progress}%
                          </span>
                          {j.status === "auth_required" && j.runtimeId && (
                            <button
                              className={button}
                              onClick={() =>
                                void perform(() => api.mountDrive(j.runtimeId!))
                              }
                            >
                              授权 Drive
                            </button>
                          )}
                          {j.status === "running" && (
                            <button
                              onClick={() =>
                                void perform(() => api.cancelJob(j.id))
                              }
                            >
                              取消
                            </button>
                          )}
                        </div>
                        {j.error && (
                          <p className="mt-1 break-all text-rose-700">
                            {j.error}
                          </p>
                        )}
                      </div>
                    ))}
                    {report && (
                      <div className="mt-4 text-sm">
                        <div className="flex items-center gap-3">
                          <span>
                            新增 {report.added} · 更新 {report.updated} · 复用{" "}
                            {report.reused} · 冲突 {report.conflicts} · 传输{" "}
                            {report.transferredBytes} 字节
                          </span>
                          {report.status === "preview" && (
                            <button
                              className={button}
                              disabled={busy || report.conflicts > 0}
                              onClick={() =>
                                void perform(() =>
                                  api.syncProject(
                                    selected,
                                    report.runtimeId,
                                    report.id,
                                  ),
                                )
                              }
                            >
                              执行此增量
                            </button>
                          )}
                        </div>
                        <table className="mt-2 w-full bg-white text-left">
                          <thead>
                            <tr>
                              <th className="p-2">文件</th>
                              <th>状态</th>
                              <th>SHA-256</th>
                            </tr>
                          </thead>
                          <tbody>
                            {report.items.slice(0, 200).map((f) => (
                              <tr
                                key={f.path}
                                className="border-t border-slate-100"
                              >
                                <td className="break-all p-2">{f.path}</td>
                                <td>{f.action}</td>
                                <td
                                  title={f.sha256}
                                  className="font-mono text-xs"
                                >
                                  {f.sha256.slice(0, 12)}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                    {!!status?.activities.length && (
                      <div className="mt-3 rounded border border-slate-200 bg-white p-3 text-sm">
                        <p>分阶段估算 CCU</p>
                        <div className="mt-2 flex flex-wrap gap-4">
                          {(
                            [
                              "preparation",
                              "transfer",
                              "compute",
                              "recovery",
                              "idle",
                            ] as const
                          ).map((phase, index) => (
                            <span key={phase}>
                              {["准备", "传输", "计算", "恢复", "空闲"][index]}{" "}
                              {status.activities
                                .filter((c) => c.phase === phase)
                                .reduce((n, c) => n + c.estimatedCcu, 0)
                                .toFixed(4)}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                    {status?.runs.map((r) => (
                      <div
                        className="mt-3 rounded border border-slate-200 bg-white p-3 text-sm"
                        key={r.id}
                      >
                        <p className="font-mono text-xs">{r.id}</p>
                        <p>
                          {r.status} · {r.release.mode}
                        </p>
                        {r.workspacePath && (
                          <p className="break-all text-xs text-slate-500">
                            {r.workspacePath}
                          </p>
                        )}
                        {r.checkpoint && (
                          <p className="text-xs text-emerald-700">
                            Checkpoint 已验证 · {r.lastCheckpointAt}
                          </p>
                        )}
                        {r.delivery && (
                          <p className="text-xs text-emerald-700">
                            交付已验证 · {r.delivery.verifiedAt}
                          </p>
                        )}
                        <div className="mt-2 flex flex-wrap gap-2">
                          {r.workspacePath && (
                            <button
                              className={button}
                              disabled={busy}
                              onClick={() =>
                                void perform(async () => {
                                  const logs = await api.readProjectRunLogs(
                                    r.id,
                                  );
                                  setRunLogs({
                                    id: r.id,
                                    text: logs.stdout + "\n" + logs.stderr,
                                  });
                                })
                              }
                            >
                              查看日志
                            </button>
                          )}
                          {["running", "queued", "blocked"].includes(r.status) && (
                            <button
                              className={button}
                              disabled={busy}
                              onClick={() =>
                                void perform(() => api.stopProjectRun(r.id))
                              }
                            >
                              停止任务
                            </button>
                          )}
                          {r.release.mode!=='manual'&&r.status!=='released'&&<button className={button} disabled={busy} onClick={()=>void perform(()=>api.pauseProjectRunRelease(r.id))}>暂停自动释放</button>}
                          {r.status === "queued" && r.workspacePath && (
                            <>
                              <input
                                aria-label="运行命令"
                                className={field + " max-w-md"}
                                value={command}
                                onChange={(e) => setCommand(e.target.value)}
                                placeholder="python train.py"
                              />
                              <button
                                className={button}
                                disabled={busy || !command}
                                onClick={() =>
                                  void perform(() =>
                                    api.startProjectRun(r.id, command),
                                  )
                                }
                              >
                                运行任务
                              </button>
                            </>
                          )}
                          {["completed", "stopped", "delivered"].includes(
                            r.status,
                          ) && (
                            <>
                              <button
                                className={button}
                                disabled={busy}
                                onClick={() =>
                                  void perform(() =>
                                    api.persistProjectRun(r.id),
                                  )
                                }
                              >
                                持久化并下载
                              </button>
                              <button
                                className={button}
                                disabled={busy || !r.delivery}
                                onClick={() =>
                                  void perform(() =>
                                    api.finalizeProjectRun(r.id),
                                  )
                                }
                              >
                                核验并完成
                              </button>
                            </>
                          )}
                          {["blocked", "failed"].includes(r.status) && (
                            <button
                              className={button}
                              disabled={busy}
                              onClick={() =>
                                void perform(() =>
                                  api.prepareProject(selected, {
                                    runId: r.id,
                                    runtimeId: runtimeId || undefined,
                                    allowAllocate: allocate,
                                  }),
                                )
                              }
                            >
                              恢复此任务
                            </button>
                          )}
                        </div>
                        {runLogs?.id === r.id && (
                          <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap rounded bg-slate-900 p-3 font-mono text-xs text-slate-100">
                            {runLogs.text || "暂无输出"}
                          </pre>
                        )}
                        {r.error && <p className="text-rose-700">{r.error}</p>}
                      </div>
                    ))}
                  </section>
                )}
              </>
            )}
          </main>
        </div>
      </section>
    </div>
  );
}
