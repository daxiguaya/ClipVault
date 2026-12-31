# Synology Drive 集成：File Station API 通知与附件同步

## 为什么需要

在部分 DSM / Synology Drive 环境中，Docker bind mount 写入的文件虽然已经在 File Station 中更新，但 Drive 网页端不会立即刷新。项目环境中的实测表明，通过 Synology File Station API 对同一文件执行上传/覆盖，可以触发 Drive 识别文件变更。

因此 ClipVault 提供可选的 File Station API 集成，用于 Markdown 更新通知以及附件上传、删除同步。它不需要常驻 watcher、DSM 开机任务、数据库或额外容器。

## 配置

在 NAS 项目的 `.env` 中填写以下四项：

```dotenv
SYNOLOGY_API_URL=http://你的NAS地址:5000/webapi/entry.cgi
SYNOLOGY_API_USERNAME=你的DSM账号
SYNOLOGY_API_PASSWORD=你的DSM密码
SYNOLOGY_FILESTATION_PATH=/homes/你的DSM账号/SynologyDrive/obsidian/你的知识库/随手贴
```

- `SYNOLOGY_API_URL`：DSM WebAPI 的 `entry.cgi` 地址。HTTP 5000 在项目 NAS 内网环境中已实测；如使用 HTTPS，请确保容器信任 DSM 证书。
- `SYNOLOGY_API_USERNAME` / `SYNOLOGY_API_PASSWORD`：DSM 账号凭据。建议使用仅对目标目录有必要读写权限的账号。
- `SYNOLOGY_FILESTATION_PATH`：File Station 中包含主 Markdown 文件的目录路径，不是 Linux 文件系统路径。Linux 路径例如 `/volume1/homes/账号/...`，File Station 路径通常从共享文件夹名开始，例如 `/homes/账号/...`。

ClipVault 使用 `CLIPBOARD_FILE` 作为 Markdown 文件名，并在该目录下拼接 `ATTACHMENTS_DIR` 作为附件目录。例如默认配置下：

- Markdown 目录：`SYNOLOGY_FILESTATION_PATH`
- 附件目录：`SYNOLOGY_FILESTATION_PATH/assets/随手贴`

请确保 DSM 账号对这两个目标位置有读取、上传、覆盖和删除所需权限，并且附件目录已经存在。此集成不会替你创建 NAS 目录结构。

四项全部填写才会启用。全部留空则不调用 DSM API，ClipVault 仍按原有 bind mount 方式工作。只填写部分配置时，启动日志会提示配置不完整。

## 同步行为

### Markdown 保存

1. ClipVault 先将 Markdown 写入 bind mount，采用临时文件、哈希复核和原子 rename。
2. 本地保存成功后，后台登录 File Station。
3. 通过 `SYNO.FileStation.Upload` v3 将相同 UTF-8 内容覆盖到配置目录中的 `CLIPBOARD_FILE`。
4. 上传完成后尝试登出 DSM API 会话。

通知在后台执行，不阻塞编辑器保存响应。连续保存会合并尚未开始的通知，只处理最新待通知内容。API 失败不会回滚已经成功写入的 Markdown；错误会写入容器日志，后续保存会再次触发通知。

### 图片和普通附件上传

1. 文件先写入 NAS bind mount 中的 `ATTACHMENTS_DIR`。
2. ClipVault 在后台将文件内容通过 File Station Upload v3 上传到对应附件目录，文件名保持一致。
3. 上传任务按队列串行执行；任务开始时才读取文件，避免多个大附件同时占用额外内存。

上传 API 失败不会影响本地上传结果，附件仍保留在 NAS 本地目录并可由 ClipVault 访问。此时 Drive 端可能尚未出现该附件，应检查容器日志和 File Station 目录。

### 从 ClipVault 删除附件

1. 删除前，ClipVault 检查主 Markdown 内容是否仍包含该附件文件名；仍被引用时拒绝删除。
2. 删除任务会等待同一文件此前排队的上传任务结束，再调用 `SYNO.FileStation.Delete` v2 删除 File Station 中的附件。
3. File Station 删除成功后，删除操作完成。
4. 如果 File Station API 删除失败，ClipVault 会记录错误并回退为删除 bind mount 中的本地文件，避免用户的删除操作被远端 API 故障阻断。

**重要：** 删除 API 失败时，本地文件仍会被删除，但 Drive/File Station 端可能留下旧文件。请根据容器日志核对远端目录；不要仅凭网页端暂时未刷新就批量清空目录。

附件上传与删除共享串行队列，以降低同一文件快速上传、删除时发生竞态的风险。API 操作失败不会自动回滚本地文件，也不会自动清理过去遗留的附件。

## 部署与验证

修改 `.env` 后，需要重建或重启容器以加载环境变量。请保留 NAS 上已有的 `docker-compose.yml` 本地定制（例如端口绑定、user、卷映射），不要直接用仓库模板覆盖本地文件。

在项目目录执行适合当前部署方式的命令，例如：

```sh
docker compose up -d --build clipvault
docker compose logs --tail=100 clipvault
```

检查日志中的 Synology Drive 集成状态。之后分别验证：

1. 在 ClipVault 修改并保存 Markdown，确认 Drive 网页端更新。
2. 上传一张测试图片或普通附件，确认 File Station 与 Drive 中出现相同文件。
3. 在 ClipVault 删除该测试附件，确认 File Station 对应文件消失；如 Drive 网页端未立即刷新，再重新打开页面核对。

查看最近日志：

```sh
docker compose logs --since=10m clipvault
```

日志会记录操作成功或失败及 DSM API 错误码，不应输出 DSM 密码或 SID。排错时不要把包含凭据的 `.env` 内容贴到公开 issue 或聊天中。

## 禁用与回退

清空 `.env` 中的四个 `SYNOLOGY_*` 配置项，再重建或重启 ClipVault 容器。集成将被禁用，应用恢复为纯 bind mount 文件操作，不再调用 DSM API。

禁用集成不会删除或迁移任何已有文件，也不会自动修复历史上未同步的附件。历史遗留文件应先对照 Obsidian Markdown 引用和实际目录，确认后再单独清理。
