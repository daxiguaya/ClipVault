# Synology Drive：通过 File Station API 通知 Markdown 更新

## 为什么需要

在部分 DSM / Synology Drive 环境中，Docker bind mount 写入的文件虽然已经在 File Station 中更新，但 Drive 网页端没有立即刷新。实测发现：

- 容器内直接写入或 `touch` 不会触发 Drive 网页端立即更新。
- NAS 主机侧 `touch` 可以触发更新，但需要常驻 watcher 才能自动化。
- **通过 Synology File Station API 覆盖同一个 Markdown 文件，可以触发 Drive 网页端立即更新。** 使用原文件内容覆盖后，SHA-256 保持一致，Drive 网页端仍立即显示更新。

因此 ClipVault 支持在保存 Markdown 后，异步调用 File Station Upload API 覆盖同一文件，作为 DSM 侧的变更通知。不需要常驻 watcher、DSM 开机任务、数据库或额外容器。

## 配置

在 NAS 项目的 `.env` 中填写以下四项：

```dotenv
SYNOLOGY_API_URL=http://192.168.5.102:5000/webapi/entry.cgi
SYNOLOGY_API_USERNAME=你的DSM账号
SYNOLOGY_API_PASSWORD=你的DSM密码
SYNOLOGY_FILESTATION_PATH=/homes/你的DSM账号/SynologyDrive/obsidian/你的知识库/随手贴
```

- `SYNOLOGY_API_URL`：DSM WebAPI 的 `entry.cgi` 地址。上面的 HTTP 5000 地址已在本项目的 NAS 环境中实测；如果使用 HTTPS，请确保容器信任 DSM 证书。
- `SYNOLOGY_API_USERNAME` / `SYNOLOGY_API_PASSWORD`：DSM 账号凭据。建议使用只对目标文件夹有读写权限的专用账号；也可以先用已有账号验证。
- `SYNOLOGY_FILESTATION_PATH`：File Station 共享文件夹路径，不是 Linux 文件系统路径。比如 Linux 路径 `/volume1/homes/账号/...` 对应 File Station 路径通常从共享文件夹名 `/homes/账号/...` 开始。

四项全部填写才会启用。全部留空则保持原有行为，不调用 DSM API。只填写部分配置时，ClipVault 会在启动日志中提示配置不完整。

**安全注意：** 不要把密码提交到 Git。保护 NAS 上的 `.env` 文件（例如 `chmod 600 .env`）。DSM 管理员及 Docker 管理员仍可读取容器环境变量。优先使用 HTTPS 和权限受限的 DSM 账号；如果使用 HTTP，只应在可信的内网环境中使用。ClipVault 本身没有登录认证，因此仍建议只通过可信网络或 Tailscale 访问。

## 工作方式

1. ClipVault 先按原有方式将 Markdown 写入 bind mount：临时文件写入、哈希复核、原子 rename。
2. 保存成功后，后台使用 DSM API 登录 File Station。
3. 通过 `SYNO.FileStation.Upload` v3 将同样的 UTF-8 内容覆盖到配置的共享文件夹路径，文件名使用 `CLIPBOARD_FILE`。
4. 上传后登出 DSM API 会话。

通知在后台串行执行，不阻塞编辑器保存响应。连续保存期间会合并尚未开始的通知，只上传最新待处理内容，避免旧内容覆盖新内容。API 调用失败不会撤销已经成功写入的 Markdown；错误会记录在容器日志中。下一次保存会再次触发通知。

当前只对主 Markdown 文件执行通知，不会通过 File Station API 重传附件。附件仍由原有 bind mount 方式写入。

## 部署与验证

修改 `.env` 后，重新创建 ClipVault 容器以加载环境变量：

```sh
docker compose up -d --build
docker logs --tail 100 clipvault
```

日志应显示：

```text
Synology Drive File Station notification: enabled
```

然后通过 ClipVault 修改并保存 Markdown，检查日志是否出现：

```text
Synology Drive notified through File Station
```

同时确认 Synology Drive 网页端立即显示新内容。

如需排查 API 失败，查看：

```sh
docker logs --since 10m clipvault
```

日志只记录 HTTP 状态和 DSM API 错误码，不输出密码或 SID。

## 禁用与回退

清空 `.env` 中的四个 `SYNOLOGY_*` 配置项，再执行：

```sh
docker compose up -d
```

ClipVault 将恢复为原有纯 bind mount 保存方式。此功能不修改 Drive 数据库或索引，也不需要安装额外服务。
