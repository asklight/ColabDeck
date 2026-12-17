# Google Drive 自动挂载

ColabDeck 1.2.0 支持为算力账号选择独立的云盘。多账号可以共用一个默认云盘。首次配置前，请确认运行环境和训练代码可信。自动挂载会把含有可复用凭据的 rclone 配置发送到受管实例，同一实例上的代码可能读取凭据。建议为训练使用单独的云盘账号。

## 选择授权方式

打开账号管理，点击目标算力账号的“配置云盘”。选择绑定范围后，使用以下任一方式完成配置。

### 浏览器授权

1. 在 [Google Cloud 控制台](https://console.cloud.google.com/) 选择项目，启用 Google Drive API。若自行配置 Colab 登录，同时启用 Colab API。
2. 在 Google Auth Platform 填写品牌和受众信息。使用测试模式时，添加实际登录的测试用户。按控制台要求设置主页、隐私政策、域名与访问权限。应用申请的 Drive 权限包括完整云盘访问，请在授权前核对账号。
3. 创建桌面应用类型的 OAuth 客户端。在“Google Drive 浏览器授权”页填写 Client ID 和 Client Secret，或通过服务器环境变量 `DRIVE_OAUTH_CLIENT_ID` 和 `DRIVE_OAUTH_CLIENT_SECRET` 配置。Windows 数据目录默认位于 `%LOCALAPPDATA%\colab-deck`，其中的 `.env` 支持 UTF-8 BOM。修改文件后重启应用。
4. 点击“浏览器一键授权 Drive”。完成后检查已保存凭据和账号范围。Colab 登录与 Drive 授权分别管理，使用默认 Colab 登录时可以只配置 Drive。

凭据可能过期或被撤销。变更受众或发布状态后如需更新令牌，请分别重新授权。更详细的控制台步骤见[上游教程](https://github.com/suli666-code/ColabDeck/blob/3e93005e46801ad0db0a00319e4fce876669e76c/docs/google-cloud-setup.md)。

### 导入 rclone

在可信设备执行 `rclone authorize "drive"`。将输出中的完整令牌 JSON 粘贴到导入框，也可导入已有的 `rclone.conf`。多个远端共存时填写目标 Drive 区块名。令牌需要包含刷新令牌。切勿将配置、数据库、密钥、授权链接或令牌放进仓库或对话记录。

## 多账号使用

- 默认仅使用明确选择的绑定。设为全局默认后，未单独配置的账号将共用该云盘，单独绑定优先。
- 在凭据旁点击“取消全局共享”可以关闭共享。删除默认凭据后不会自动选用其他凭据。
- 删除本地凭据不会撤销已下发到实例的授权。需要撤销时，在 Google 账号中移除应用访问权限，并在确认数据保存后释放相关实例。
- 本地数据库加密保存凭据。自动发现的外部实例不会收到已保存的 rclone 配置。

## 验证和故障处理

1. 新建受管实例，观察监控面板的挂载方式和耗时。云盘路径为 `/content/drive/MyDrive`，工作区为 `/content/workspace`。使用项目前先核对目录和账号。
2. MCP 的 `connect_runtime` 在已配置云盘时默认最多等待 45 秒。可设置 `waitForDriveMount` 和 `driveMountWaitTimeoutMs`。超时后用 `get_workbench_status` 检查同一实例，避免重复分配。必须同时确认 `driveMounted` 与 `workspaceReady`。
3. 无法使用 FUSE 或授权失效时，可回退到官方授权。**官方挂载可能指向另一个账号的云盘**，继续同步前核对目标。已有挂载冲突、同名文件内容不同或状态不明时，先检查两边数据。
4. 释放前等待传输和写回完成。rclone 需要连续三次报告无待上传文件、无上传任务、无错误且缓存空间正常，并成功卸载。官方 Drive 使用自身的刷写与卸载流程。失败时实例可能继续计费，请排查网络、空间或打开的文件后重试。
5. 写回检查不能替代云端文件校验。重要训练产物仍应通过项目交付流程核对清单、本地副本和哈希。

挂载与授权功能参考 [ColabDeck 上游提交](https://github.com/suli666-code/ColabDeck/commit/0f9b3debd65600f838bba4aca7f591fd0acabd9f)。工作区迁移保留原始文件，遇到冲突中止。
