# NAS 部署与 NPM 配置

## 1. NAS 数据目录

ClipVault 只挂载 Vault 内的专用子目录，不挂载整个 Vault：

```text
/home/SynologyDrive/obsidian/will的知识库/随手贴/
├── 随手贴.md
└── assets/
    └── 随手贴/
```

Obsidian 附件目录沿用现有设置：`随手贴/assets/随手贴`。图片使用 `![[文件名.png]]`，其他文件使用 `[[文件名.pdf]]` 等 Wikilink；网页端从配置的附件目录读取同名文件。其他附件在手机上可点「下载/保存」，不依赖浏览器支持将任意文件写入系统剪贴板。

## 2. 配置

复制 `.env.example` 为 `.env`。通常只需要维护：

- `BASE_PATH`：NPM 对外路径，默认 `/clipvault/`。
- `APP_PORT`：NAS 主机映射端口，默认 `3088`。
- `NAS_DATA_PATH`：NAS 上的「随手贴」目录。
- `CLIPBOARD_FILE`：Markdown 文件名。
- `ATTACHMENTS_DIR`：相对于挂载目录的附件目录。
- `MAX_IMAGE_MB`：图片最大体积，默认 20 MB。
- `MAX_ATTACHMENT_MB`：其他附件最大体积，默认 100 MB。
- `SYNOLOGY_*`：可选的 Synology Drive File Station 通知配置，见 [单独说明](SYNOLOGY-DRIVE.md)。

宿主机目录映射到容器固定的 `/data`。不要把整个 Obsidian Vault 挂载给容器。

Compose 默认端口映射为：

```yaml
ports:
  - "${APP_PORT:-3088}:3088"
```

这等价于发布到宿主机所有 IPv4 接口（`0.0.0.0`），因此 NAS 的局域网 IP 和 NAS 本机 `127.0.0.1` 都可以访问。若希望限制监听范围，可改为显式绑定地址，例如：

```yaml
ports:
  - "192.168.5.102:${APP_PORT:-3088}:3088"
```

如需使用非 root 用户运行容器，可在本地 Compose 服务配置中增加适合 NAS 文件权限的 `user: "UID:GID"`。确保该 UID/GID 对数据目录和附件目录具有读写权限。不要为了更新应用而覆盖 NAS 上已有的本地 Compose 修改。

## 3. 启动与更新

首次启动或代码更新后：

```sh
docker compose config -q
docker compose up -d --build --no-deps clipvault
docker compose ps
docker compose logs --tail=80 clipvault
```

健康检查：

```sh
curl -fsS http://127.0.0.1:3088/clipvault/health
```

预期返回 JSON：`{"ok":true,"app":"ClipVault"}`。

更新前先确认工作区状态和本地配置差异。不要使用 `git reset --hard` 覆盖 NAS 本地配置；如果 `docker-compose.yml` 有本地修改，应先审阅差异，再执行 fast-forward 更新。备份文件和 `.env` 不应提交到 Git。

## 4. Nginx Proxy Manager

在现有 Proxy Host 下添加 Custom Location：

- Location：`/clipvault/`
- Scheme：`http`
- Forward Hostname / IP：NAS 的局域网 IP
- Forward Port：`.env` 中的 `APP_PORT`（默认 3088）
- WebSocket Support：启用

必须保留请求路径前缀 `/clipvault/`，不要在反向代理中剥掉此前缀。应用会使用同一个前缀生成静态资源、API 和 WebSocket 地址。

访问地址示例：`https://你的域名:端口/clipvault/`。

修改 `BASE_PATH` 后，需要重新构建容器，因为 Vite 静态资源路径也在构建时确定：

```sh
docker compose up -d --build --no-deps clipvault
```

## 5. 保存与实时同步

界面中的「已保存」和「实时同步」是两个不同状态：

- **已保存**表示 HTTP 保存接口已成功写入 Markdown 文件。
- **实时同步**表示 WebSocket 通知通道已连接；它不代表保存操作，也不替代 HTTP 保存。
- WebSocket 断开时，自动保存仍可通过 HTTP 工作。页面在前台会每 2.5 秒尝试重连。
- 页面进入后台时会关闭 WebSocket；若有未保存修改，会尽力先发起一次保存。页面回到前台或从页面缓存恢复时会重连，并通过 HTTP 检查远端文档。
- 如果远端文档哈希已变化且本地也有未保存修改，应用会暂停自动保存并显示冲突处理提示，避免静默覆盖。

快速验收：

1. 在设备 A 修改文档，确认出现「已保存」。
2. 在设备 B 打开同一文档，确认更新自动出现。
3. 将设备 A 切到后台再返回，确认状态恢复为「实时同步」。
4. 在设备 A 再次修改，确认 HTTP 保存正常。

## 6. 安全提醒

此应用没有登录或口令，所有能访问入口的人都能编辑、上传、删除和清空内容。默认 Docker 端口发布到所有 IPv4 接口；请通过 NAS 防火墙限制来源，或仅在可信内网 / Tailscale 中使用，不要直接公开暴露。

NPM 的 HTTPS 只保护经由该反向代理的访问；它不会自动为 NAS 上直接发布的 3088 端口增加身份认证或 TLS。
