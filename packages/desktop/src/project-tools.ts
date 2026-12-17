import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ProjectSchema,ReleasePolicySchema } from "@colab-deck/shared";

type Api = (tool: string, url: string, init?: RequestInit) => Promise<unknown>;
export function registerProjectTools(server: McpServer, api: Api): void {
  const call = async (name: string, url: string, body?: unknown) => {
    try {
      const value = await api(
        name,
        url,
        body === undefined
          ? undefined
          : { method: "POST", body: JSON.stringify(body) },
      );
      return {
        content: [{ type: "text" as const, text: JSON.stringify(value) }],
      };
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: error instanceof Error ? error.message : String(error),
          },
        ],
      };
    }
  };
  const id = z.string().min(1);
  server.registerTool('set_run_release_policy',{description:'显式更新某次运行的释放策略，允许在延迟窗口暂停自动释放。自动释放授权由用户决定。',inputSchema:{runId:id,policy:ReleasePolicySchema}},({runId,policy})=>call('set_run_release_policy','/api/runs/'+encodeURIComponent(runId)+'/release-policy',policy));
  server.registerTool(
    "stop_run",
    {
      description:
        "停止指定受管运行的已核验进程组，保存停止状态和诊断日志；交付仍需完整性核验。",
      inputSchema: { runId: id },
    },
    ({ runId }) =>
      call("stop_run", "/api/runs/" + encodeURIComponent(runId) + "/stop", {}),
  );
  server.registerTool(
    "read_run_logs",
    {
      description:
        "读取受管运行的 stdout/stderr 尾部，释放后从已核验的本地交付读取。",
      inputSchema: {
        runId: id,
        tailBytes: z.number().int().min(512).max(65536).default(16000),
      },
    },
    ({ runId, tailBytes }) =>
      call(
        "read_run_logs",
        "/api/runs/" +
          encodeURIComponent(runId) +
          "/logs?tailBytes=" +
          tailBytes,
      ),
  );
  server.registerTool(
    "list_projects",
    { description: "查询持久化项目配置及最近同步入口。", inputSchema: {} },
    () => call("list_projects", "/api/projects"),
  );
  server.registerTool(
    "save_project",
    {
      description:
        "创建或更新通用科研项目配置。自动释放须在 release 中明确授权。",
      inputSchema: { project: ProjectSchema },
    },
    ({ project }) => call("save_project", "/api/projects", project),
  );
  server.registerTool(
    "get_project_status",
    {
      description: "查询项目、运行、同步报告和准备任务状态。",
      inputSchema: { projectId: id },
    },
    ({ projectId }) =>
      call(
        "get_project_status",
        "/api/projects/" + encodeURIComponent(projectId),
      ),
  );
  server.registerTool(
    "prepare_project",
    {
      description:
        "异步准备项目。返回 job ID，按需申请算力、挂载及同步恢复；默认不申请新卡。授权阻塞时查询任务、完成 Drive 授权后按原 runId 重试。",
      inputSchema: {
        projectId: id,
        runtimeId: id.optional(),
        runId: id.optional(),
        allowAllocate: z.boolean().default(false),
      },
    },
    ({ projectId, ...input }) =>
      call(
        "prepare_project",
        "/api/projects/" + encodeURIComponent(projectId) + "/prepare",
        input,
      ),
  );
  server.registerTool(
    "sync_project",
    {
      description:
        "生成增量同步预览；传 previewId 后执行已预览的清单。默认保留云端额外文件，冲突阻止覆盖。",
      inputSchema: { projectId: id, runtimeId: id, previewId: id.optional() },
    },
    ({ projectId, ...input }) =>
      call(
        "sync_project",
        "/api/projects/" + encodeURIComponent(projectId) + "/sync",
        input,
      ),
  );
  server.registerTool(
    "get_workflow_job",
    {
      description: "查询异步工作流进度、授权状态、错误和结果。",
      inputSchema: { jobId: id },
    },
    ({ jobId }) =>
      call("get_workflow_job", "/api/jobs/" + encodeURIComponent(jobId)),
  );
  server.registerTool(
    "cancel_workflow_job",
    {
      description: "取消指定准备或同步任务，保留已经验证的文件。",
      inputSchema: { jobId: id },
    },
    ({ jobId }) =>
      call(
        "cancel_workflow_job",
        "/api/jobs/" + encodeURIComponent(jobId) + "/cancel",
        {},
      ),
  );
  server.registerTool(
    "start_run",
    {
      description:
        "在已核验的项目工作区启动命令，记录退出码和日志，后台监控已提交 checkpoint 清单。",
      inputSchema: { runId: id, command: z.string().min(1).max(16384) },
    },
    ({ runId, ...input }) =>
      call(
        "start_run",
        "/api/runs/" + encodeURIComponent(runId) + "/start",
        input,
      ),
  );
  server.registerTool(
    "refresh_run",
    {
      description: "根据运行状态文件和退出码更新任务状态。",
      inputSchema: { runId: id },
    },
    ({ runId }) =>
      call(
        "refresh_run",
        "/api/runs/" + encodeURIComponent(runId) + "/refresh",
        {},
      ),
  );
  server.registerTool(
    "persist_run",
    {
      description:
        "按已提交的产物 manifest 验证哈希，持久化 checkpoint 或最终交付；最终交付同时下载至本地。返回 job ID。",
      inputSchema: {
        runId: id,
        kind: z.enum(["checkpoint", "final"]).default("final"),
        manifestPath: id.optional(),
      },
    },
    ({ runId, ...input }) =>
      call(
        "persist_run",
        "/api/runs/" + encodeURIComponent(runId) + "/persist",
        input,
      ),
  );
  server.registerTool(
    "finalize_run",
    {
      description:
        "重新核验交付和所有占用，按项目授权的手动、核验后释放或延迟释放策略处理实例。返回 job ID。",
      inputSchema: { runId: id },
    },
    ({ runId }) =>
      call(
        "finalize_run",
        "/api/runs/" + encodeURIComponent(runId) + "/finalize",
        {},
      ),
  );
}
