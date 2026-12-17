# ColabDeck 1.1.0 项目工作区

## 基线与原有问题

原系统由 Electron 桌面进程运行 Fastify 服务，React 通过 HTTP 和 WebSocket 交互，SQLite 保存账号与运行时。Live/Mock adapter 提供算力、Drive、文件、终端和遥测能力。已有 DriveSyncService 负责传输进度，LocalFileSyncService 负责本机文件传输。

发现并处理的主要问题包括同名冲突后删除原工作区、重启后信任数据库挂载标志、挂载异常缺少准备状态、授权事件在界面重连时遗漏，以及完成后缺少与交付绑定的释放策略。

## 功能与架构

| 模块 | 实现 |
| --- | --- |
| workspace-scripts.ts | 真实 DriveFS 与读写探测、SHA-256、写入中检测、拒绝符号链接、安全迁移 |
| WorkbenchStore | 使用现有 SQLite 连接保存项目、运行、任务、同步报告和分阶段成本 |
| WorkflowJobs | 可查询及取消的任务 ID，同项目操作互斥，授权后续跑，重启记录 interrupted |
| ProjectService | 账号及目录配置、实例准备、冻结输入、工作区恢复 |
| ProjectSyncService | 清单预览、三方哈希比较、增量上传、最终校验 |
| RemoteProjectFiles | 远端哈希、暂存、验证、提交、历史版本保留与恢复 |
| RunLifecycleService | 完成状态、交付、归属、并发占用及延迟释放门禁 |
| ResearchRuns | 命令执行、进程身份、退出码、日志、checkpoint、结果交付、恢复和预算 |
| ActivityCosts | 准备、传输、计算、恢复、空闲等阶段的参考费率估算 |
| ProjectsPanel | 项目配置、准备进度、同步报告、运行状态、日志及恢复操作 |

项目配置独立于运行时。新实例根据项目账号、算力及队列配置准备。项目文件在 `MyDrive/ColabDeck/projects/<project-id>/` 下组织，用户可以选择其他明确的项目目录。不同项目的 Drive 根目录禁止相互覆盖或嵌套。

默认布局包含 assets、manifests、workspaces、checkpoints 和 results。原 `MyDrive/ColabDeck/workspace/` 继续由旧挂载入口使用。升级不会主动搬迁已有科研资产。
配置 assetsPath 可以直接关联已有 Drive 资产目录。同步按该目录的真实文件哈希复用，结果及 checkpoint 仍写入项目持久目录。

Drive 模式的每次运行使用项目 Drive 中独立的 workspaces 目录。SSD 模式使用 `/content/colabdeck-runs/<project-id>/<run-id>/`，从 Drive 恢复输入，执行后持久化产物。更新资产时保留旧内容及其哈希，恢复旧运行时可以读取对应的历史内容。

## 数据安全与挂载

迁移先比较内容哈希。同名内容不同会报告冲突并保留两端。复制及验证全部成功后，原本地工作区改名为带 UUID 的备份，再建立工作区链接。建立链接失败时恢复原目录。升级代码不递归删除原工作区。

挂载成功需要实际 DriveFS 挂载与读写探测。driveMounted 与 workspaceReady 分开维护。桌面重启后重新核验远端，项目输入恢复及校验通过后才发布就绪状态。

挂载请求合并并发调用，具有有限等待时间及可重试状态。Google 要求授权时正常展示授权页面。完成授权后继续原准备任务，界面重新连接时重放待授权事件。授权取消、超时和失败均保留状态及错误。手动挂载 API 与原 MCP 工具继续可用。

## 增量同步

每个文件记录相对路径、大小和 SHA-256。预览区分新增、更新、复用、缺失和冲突，比较本地内容、当前云端内容及上次已验证清单。文件大小相同仍会比较哈希。

本地和云端独立修改同一文件时，执行阶段拒绝覆盖。云端额外文件保留。更新前保留旧内容，在项目内暂存并验证上传内容，再提交到目标位置。中断后可重新预览，已验证文件会复用。取消在传输和文件边界生效。

默认排除 Git 历史、虚拟环境、缓存、凭据、密钥、OAuth 文件和 ColabDeck 用户数据库。项目必须提供 include 范围，并设置单文件及总量上限。清单处理拒绝目录穿越、符号链接及 Windows junction。

同步报告可通过项目状态及任务结果读取，包含各类文件数量、传输文件有效负载字节数、耗时、错误及哈希验证结果。网络协议开销和底层重传开销不计入有效负载字节数。

## 运行、Checkpoint 与释放

受管命令由远端监督进程在独立进程组中执行，记录运行 ID、PID、进程创建时间、退出码和分次尝试的日志。进程停止前核验身份。状态文件和退出码决定完成状态。监督进程独立执行计算时限，桌面或网络中断后仍会停止超时命令。排队但未执行的任务也可以取消，以便继续修改项目配置。

任务在写完并关闭 checkpoint 后，先原子重命名正式文件，再调用工作区内的提交辅助脚本。例如下面的命令提交已经完成的 checkpoint。

```text
python .colabdeck/commit_artifacts.py .colabdeck/checkpoint.json checkpoint.pt
```

最终交付同样提交清单，文件必须包含项目配置中的必要产物。

```text
python .colabdeck/commit_artifacts.py .colabdeck/final.json result.json
```

清单绑定 runId、输入清单哈希和项目版本。提交脚本直接将完整文件写入 Drive 持久目录，验证成功后才提交 commit.json 及 checkpoint latest.json 指针；其执行不依赖桌面轮询。服务可再次复核及复用相同内容，JSON 排版差异不会制造冲突。恢复时可以发现桌面尚未记录的云端 checkpoint，核验指针、提交标记、输入身份和所有文件哈希后恢复。最终交付同时保存受管运行日志、环境和冻结输入身份，并下载必要文件。本地下载使用暂存文件、哈希验证及独占提交，遇到已有不同内容会阻塞。

环境变量提供 COLABDECK_RUN_ID、COLABDECK_INPUT_HASH、COLABDECK_PROJECT_REVISION、COLABDECK_CHECKPOINT_DIR、COLABDECK_PERSIST_ROOT、COLABDECK_CHECKPOINT_MANIFEST 和 COLABDECK_MAX_ARTIFACT_BYTES。显式配置 resumeCommand 和 retryLimit 后，失败运行可在已提交 checkpoint 基础上有限重试。失败日志会尝试保存到 results 下，超出预算或无法确认身份时记录阻塞。新实例会清除旧实例的 environmentReady 和进程身份，重新准备依赖并记录 Python、平台和包版本。

释放策略支持 manual、after_verified 和 delayed。新建项目默认 manual，用户可以在配置中授权自动释放。

自动释放同时检查完成或正常停止状态、必要产物、云端与本地校验、实例归属、其他运行任务、准备任务、活动传输和剩余工作进程。进入 releasing 状态后阻止新任务、挂载和写入，正常调用 Google Drive 的 flush_and_unmount() 后释放，并重新查询分配列表。flush 失败不删除实例。unassign 失败会保留本地运行时、计费会话及与交付清单绑定的 flush 证明，以便安全重试。再次挂载会使旧 flush 证明失效。

延迟释放的到期时间持久化保存。set_run_release_policy 可以在宽限期撤销授权或改为手动，释放前再次核验策略。交付超过有限重试次数会显示阻塞，实例保留以保护尚未保存的数据；界面和任务记录明确报告原因。

分阶段 CCU 是参考费率估算，maxCcu 用于计算监督时限，不是 Google 账号扣费硬上限。账号余额和原有账本继续提供真实账号级扣费信息。

## 数据库与兼容

数据库仅新增 workbench_records 表，采用 kind 和 id 联合主键。原 accounts、managed_runtimes、usage_sessions 和 settings 保留。账号令牌仍由原 CredentialVault 加密保存。

运行中断后记录仍可查询。桌面重启会将尚未完成的工作流标为 interrupted，并重新核验挂载状态。准备任务重试使用原 runId，冻结输入身份及 checkpoint 哈希必须匹配。运行中的项目配置受保护，避免配置变化影响已冻结任务。

现有 connect_runtime、disconnect_runtime、mount_drive、continue_drive_auth、上传下载、终端、旁路执行、训练监控及遥测接口继续保留。

## 高级 MCP 工具

| 工具 | 用途 |
| --- | --- |
| list_projects / save_project | 查询或保存项目配置 |
| get_project_status | 查询配置、运行、同步报告和阶段成本 |
| prepare_project | 返回准备任务 ID，按配置连接、挂载、同步及恢复 |
| sync_project | 先预览，传 previewId 后执行增量 |
| get_workflow_job / cancel_workflow_job | 查询进度或取消 |
| start_run / refresh_run | 启动受管命令或读取明确状态 |
| read_run_logs / stop_run | 读取日志或停止已核验的进程组 |
| persist_run | 持久化 checkpoint 或最终交付，返回任务 ID |
| finalize_run | 重新核验交付并应用资源策略，返回任务 ID |
| set_run_release_policy | 更新单次运行策略，在宽限期暂停自动释放 |

prepare_project 默认 allowAllocate=false。申请新资源需要显式设置此参数，MCP 不会因一次状态查询自动开卡。自动生成的 Skill 已加入项目优先、清单同步、提交产物和按策略释放流程。

原有 20 个工具继续保留，新工作流工具 14 个，共 34 个。典型调用顺序如下，返回的 job ID 应通过 get_workflow_job 查询；授权完成后会继续原准备任务。

```text
save_project({project:{id:"demo",name:"Demo",localRoot:"C:/projects/demo",
  accountId:"<已登录账号ID>",drivePath:"ColabDeck/projects/demo",
  mode:"ssd",accelerator:"CPU",include:["src/**","data/**","requirements.txt"],
  artifacts:["result.json"],release:{mode:"after_verified",authorized:true,graceSeconds:0}}})
prepare_project({projectId:"demo",runtimeId:"<已有实例ID>"})
get_workflow_job({jobId:"<prepare 返回的ID>"})
start_run({runId:"<prepare 结果中的runId>",command:"python src/train.py"})
refresh_run({runId:"<runId>"})
persist_run({runId:"<runId>",kind:"final"})
finalize_run({runId:"<runId>"})
```

示例中的自动释放授权必须来自用户的项目配置。复用用户选定的已有实例时不会自动取得释放归属；该情形仍需用户通过原有手动释放入口处理。保存配置和状态查询不会申请实例。

## 已知边界

- 科研程序需要在文件关闭后调用提交辅助脚本。尚未提交或哈希不匹配的文件会阻止正式交付。
- Google 授权依赖其正常授权页面和服务可用性。
- 最终交付通过 Jupyter raw file handler 流式下载，受项目大小预算约束。小型 CPU 实机验收通过；大型权重、长时传输和网络抖动仍需专项压力验证。
- 显式终端或外部程序仍应保留自己的任务及产物身份。自动释放针对 ColabDeck 受管任务，已有外部实例不授予自动释放归属。
- 硬件回收可能发生在两次 checkpoint 之间。恢复只承诺已经提交并验证的产物。
- 桌面离线时远端计算时限仍生效，但完整交付、下载及自动释放需要桌面重新在线。计算停止本身不会停止实例计费。
- 传输重试复用已校验完整文件；未完成的单文件重新传输，不提供字节断点续传。
- 启动命令的网络响应丢失时，远端 launch.lock 会拒绝重复启动，需要先查看该 run 的远端状态再处理，不盲目重跑。
- 同项目的变更操作串行执行，不会自动解决内容冲突。
- 阶段成本是估算。共享账号的实际扣费无法完全按单一文件传输或任务拆分。
