# Synology Drive：通过 File Station API 通知文件变更

## 为什么需要

在部分 DSM / Synology Drive 环境中，Docker bind mount 写入的文件虽然已经在 File Station 中更新，但 Drive 网页端可能不会立即刷新。ClipVault 因此提供可选的 File Station API 通知：

- Markdown 保存成功后，将相同 UTF-8 内容上传覆盖到同一个 Markdown 文件。
- 图片和普通附件上传成功后，将附件上传到同一共享文件夹下的附件目录。
- 删除附件时，通过 File Station Delete API 删除对应文件。

这是一种 DSM 侧变更通知/同步补充机制，不需要常驻 watcher、DSM 开机任务、数据库或额外容器。是否能立即触发 Drive 更新，仍取决于 DSM / Synology Drive 的版本、索引状态和共享文件夹配置。

## 配置

在 NAS 项目的 `.env` 中填写以下四项：

```dotenv
SYNOLOGY_API_URL=http://192.168.5.102:5000/webapi/entry.cgi
SYNOLOGY_API_USERNAME=你的DSM账号
SYNOLOGY_API_PASSWORD=你的DSM密码
SYNOLOGY_FILESTATION_PATH=/homes/你的DSM账号/SynologyDrive/obsidian/你的知识库/随手贴
```

- `SYNOLOGY_API_URL`：DSM WebAPI 的 `entry.cgi` 地址。上面的 HTTP 5000 地址仅为内网示例；如果使用 HTTPS，请确保容器信任 DSM 证书。
- `SYNOLOGY_API_USERNAME` / `SYNOLOGY_API_PASSWORD`：DSM 账号凭据。建议使用只对目标文件夹有读写权限的专用账号。
- `SYNOLOGY_FILESTATION_PATH`：File Station 共享文件夹路径，不是 Linux 文件系统路径。比如 Linux 路径 `/volume1/homes/账号/...` 对应的 File Station 路径通常从共享文件夹名 `/homes/账号/...` 开始。

四项全部填写才会启用。全部留空则保持原有行为，不调用 DSM API。只填写部分配置时，ClipVault 会在启动日志中提示配置不完整。

**安全注意：** 不要把密码提交到 Git。保护 NAS 上的 `.env` 文件（例如 `chmod 600 .env`）。DSM 管理员及 Docker 管理员仍可读取容器环境变量。优先使用 HTTPS 和权限受限的 DSM 账号；如果使用 HTTP，只应在可信的内网环境中使用。ClipVault 本身没有登录认证，仍建议只通过可信网络或 Tailscale 访问。

## 工作方式

### Markdown 文档

1. ClipVault 先按原有方式将 Markdown 写入 bind mount：临时文件写入、哈希复核、原子 rename。
2. 本地文件写入成功后，立即返回 HTTP 保存成功；File Station 通知在后台异步执行，不阻塞编辑器。
3. 后台使用 DSM API 登录 File Station，通过 `SYNO.FileStation.Upload` v3 将相同 UTF-8 内容覆盖到配置的共享文件夹路径，文件名使用 `CLIPBOARD_FILE`。
4. 上传完成后 best-effort 登出 DSM API 会话。

连续保存期间会合并尚未开始的通知，优先上传最新待处理内容，避免旧内容覆盖新内容。通知失败会记录在容器日志中，不会撤销已成功写入的 Markdown；再次保存会再次触发通知。失败的同一通知不会持续无限重试。

### 图片与普通附件

1. 上传接口先将文件写入 bind mount 中的 `ATTACHMENTS_DIR`。
2. 本地写入成功后即返回上传结果，File Station 上传在后台异步执行。
3. 图片和普通附件共用同一附件目录；附件上传任务按队列顺序执行，队列保存磁盘路径，不长期保留大文件 Buffer。
4. 删除附件时，会等待该文件尚未完成的上传任务，再调用 `SYNO.FileStation.Delete` v2 删除对应文件，避免快速上传后立即删除造成任务乱序。

附件通知失败不会撤销本地上传。删除通知失败时，应用会回退为删除 bind mount 中的本地文件，并在日志中记录错误；如果 DSM 端未成功删除，Drive 侧可能暂时残留该附件，需要手动核对清理。

清空文档后的「清理未引用附件」会检查附件目录中的文件，只删除当前 Markdown 不再引用的文件。删除操作同样会经过上述 File Station 流程。

### 队列与会话

每个 File Station 操作使用短生命周期 DSM 会话，操作结束后 best-effort 登出。附件上传/删除共用串行队列；Markdown 通知有独立的合并队列。两类队列互不阻塞本地编辑器的保存响应。

## 部署与验证

修改 `.env` 后，重新创建 ClipVault 容器以加载环境变量：

```sh
docker compose up -d --build --no-deps clipvault
docker compose logs --tail=100 clipvault
```

日志应显示：

```text
Synology Drive File Station notification: enabled
```

然后分别验证：

1. 通过 ClipVault 修改并保存 Markdown，检查日志是否出现 `Synology Drive notified through File Station`。
2. 上传一张图片或普通附件，检查日志是否出现 `Synology Drive asset uploaded through File Station`。
3. 删除一个已不再被 Markdown 引用的附件，检查日志是否出现 `Synology Drive asset deleted through File Station`。
4. 检查 File Station 与 Synology Drive 网页端中的文件内容和状态。

如需排查 API 失败，查看：

```sh
docker compose logs --since=10m clipvault
```

日志只记录 HTTP 状态和 DSM API 错误码，不输出密码或 SID。

## 禁用与回退

清空 `.env` 中的四个 `SYNOLOGY_*` 配置项，再执行：

```sh
docker compose up -d --no-deps clipvault
```

ClipVault 将恢复为纯 bind mount 文件操作，不再调用 DSM API。此功能不修改 Drive 数据库或索引，也不需要安装额外服务。
