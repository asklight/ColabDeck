import React from "react";
import type { AccountSummary, ProjectConfig } from "@colab-deck/shared";

const field =
  "w-full rounded border border-slate-300 bg-white px-2 py-1.5 text-sm";
const button =
  "rounded border border-slate-300 bg-white px-3 py-1.5 text-sm hover:border-blue-500 disabled:opacity-40";

export function ProjectSettingsForm({
  draft,
  accounts,
  busy,
  locked,
  onChange,
  onSave,
}: {
  draft: ProjectConfig;
  accounts: AccountSummary[];
  busy: boolean;
  locked: boolean;
  onChange: (draft: ProjectConfig) => void;
  onSave: () => void;
}) {
  const change = <K extends keyof ProjectConfig>(
    key: K,
    value: ProjectConfig[K],
  ) => onChange({ ...draft, [key]: value });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSave();
      }}
      className="grid grid-cols-2 gap-3"
    >
      <label className="text-sm">
        项目 ID
        <input
          required
          disabled={locked}
          className={field}
          value={draft.id}
          onChange={(e) => change("id", e.target.value)}
        />
      </label>
      <label className="text-sm">
        名称
        <input
          required
          className={field}
          value={draft.name}
          onChange={(e) => change("name", e.target.value)}
        />
      </label>
      <label className="col-span-2 text-sm">
        本地项目目录
        <input
          required
          className={field}
          value={draft.localRoot}
          onChange={(e) => change("localRoot", e.target.value)}
        />
      </label>
      <label className="text-sm">
        Google 账号
        <select
          className={field}
          value={draft.accountId}
          onChange={(e) => change("accountId", e.target.value)}
        >
          {accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
      </label>
      <label className="text-sm">
        Drive 路径（MyDrive 内）
        <input
          required
          className={field}
          value={draft.drivePath}
          onChange={(e) => change("drivePath", e.target.value)}
        />
      </label>
      <label className="text-sm">
        工作区模式
        <select
          className={field}
          value={draft.mode}
          onChange={(e) =>
            change("mode", e.target.value as ProjectConfig["mode"])
          }
        >
          <option value="drive">Drive 直连</option>
          <option value="ssd">SSD 计算 + Drive 持久化</option>
        </select>
      </label>
      <label className="text-sm">
        默认算力
        <select
          className={field}
          value={draft.accelerator}
          onChange={(e) =>
            change(
              "accelerator",
              e.target.value as ProjectConfig["accelerator"],
            )
          }
        >
          {["T4", "L4", "A100", "CPU", "V5E1"].map((a) => (
            <option key={a}>{a}</option>
          ))}
        </select>
      </label>
      <label className="text-sm">
        同步范围（每行一个）
        <textarea
          className={field}
          value={draft.include.join("\n")}
          onChange={(e) =>
            change("include", e.target.value.split("\n").filter(Boolean))
          }
        />
      </label>
      <label className="text-sm">
        排除范围（每行一个）
        <textarea
          className={field}
          value={draft.exclude.join("\n")}
          onChange={(e) =>
            change("exclude", e.target.value.split("\n").filter(Boolean))
          }
        />
      </label>
      <label className="text-sm">
        释放策略
        <select
          className={field}
          value={draft.release.mode}
          onChange={(e) =>
            change("release", {
              ...draft.release,
              mode: e.target.value as ProjectConfig["release"]["mode"],
            })
          }
        >
          <option value="manual">手动释放</option>
          <option value="after_verified">交付核验后释放</option>
          <option value="delayed">交付核验后延迟释放</option>
        </select>
      </label>
      <label className="text-sm">
        释放宽限时间（秒）
        <input
          type="number"
          min="0"
          className={field}
          value={draft.release.graceSeconds}
          onChange={(e) =>
            change("release", {
              ...draft.release,
              graceSeconds: Number(e.target.value),
            })
          }
        />
      </label>
      <label className="col-span-2 flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={draft.release.authorized}
          onChange={(e) =>
            change("release", {
              ...draft.release,
              authorized: e.target.checked,
            })
          }
        />
        授权按此策略释放本项目自行申请且已完成交付的实例
      </label>
      <details className="col-span-2 text-sm">
        <summary className="cursor-pointer">环境、产物及预算</summary>
        <div className="mt-3 grid grid-cols-2 gap-3">
          <label className="col-span-2">
            现有资产目录（可选，MyDrive 内）
            <input
              className={field}
              value={draft.assetsPath ?? ""}
              onChange={(e) =>
                change("assetsPath", e.target.value || undefined)
              }
              placeholder="ColabDeck/workspace/my-project"
            />
          </label>
          <label>
            降级算力（逗号分隔）
            <input
              className={field}
              value={draft.fallbackAccelerators.join(",")}
              onChange={(e) =>
                change(
                  "fallbackAccelerators",
                  e.target.value
                    .split(",")
                    .map((v) => v.trim())
                    .filter(Boolean) as ProjectConfig["fallbackAccelerators"],
                )
              }
            />
          </label>
          <label>
            排队尝试次数
            <input
              type="number"
              min="1"
              max="60"
              className={field}
              value={draft.queueAttempts}
              onChange={(e) => change("queueAttempts", Number(e.target.value))}
            />
          </label>
          <label>
            单文件上限（MiB）
            <input
              type="number"
              className={field}
              value={draft.maxFileBytes / 1024 ** 2}
              onChange={(e) =>
                change(
                  "maxFileBytes",
                  Math.round(Number(e.target.value) * 1024 ** 2),
                )
              }
            />
          </label>
          <label>
            同步总量上限（MiB）
            <input
              type="number"
              className={field}
              value={draft.maxTotalBytes / 1024 ** 2}
              onChange={(e) =>
                change(
                  "maxTotalBytes",
                  Math.round(Number(e.target.value) * 1024 ** 2),
                )
              }
            />
          </label>
          <label>
            有限重试次数
            <input
              type="number"
              min="0"
              max="5"
              className={field}
              value={draft.retryLimit}
              onChange={(e) => change("retryLimit", Number(e.target.value))}
            />
          </label>
          <label>
            Checkpoint 恢复命令
            <input
              className={field}
              value={draft.resumeCommand}
              onChange={(e) => change("resumeCommand", e.target.value)}
            />
          </label>
          <label>
            环境准备命令
            <textarea
              className={field}
              value={draft.environment.command}
              onChange={(e) =>
                change("environment", {
                  ...draft.environment,
                  command: e.target.value,
                })
              }
            />
          </label>
          <label>
            交付文件（相对路径，每行一个）
            <textarea
              className={field}
              value={draft.artifacts.join("\n")}
              onChange={(e) =>
                change("artifacts", e.target.value.split("\n").filter(Boolean))
              }
            />
          </label>
          <label>
            运行时间预算（秒）
            <input
              type="number"
              className={field}
              value={draft.maxRunSeconds}
              onChange={(e) => change("maxRunSeconds", Number(e.target.value))}
            />
          </label>
          <label>
            CCU 预算
            <input
              type="number"
              className={field}
              value={draft.maxCcu}
              onChange={(e) => change("maxCcu", Number(e.target.value))}
            />
          </label>
          <label>
            Checkpoint 检查间隔（秒）
            <input
              type="number"
              className={field}
              value={draft.checkpointSeconds}
              onChange={(e) =>
                change("checkpointSeconds", Number(e.target.value))
              }
            />
          </label>
        </div>
      </details>
      <div className="col-span-2">
        <button type="submit" className={button} disabled={busy}>
          保存配置
        </button>
      </div>
    </form>
  );
}
