# NAS 部署与 NPM 配置

## 1. NAS 数据目录

ClipVault 只挂载 Vault 内的专用子目录，不挂载整个 Vault：

```text
/home/SynologyDrive/obsidian/will的知识库/随手贴/
├── 随手贴.md
└── assets/
    └── 随手贴/
```

Obsidian 附件目录沿用现有设置：`随手贴/assets/随手贴`。新粘贴的图片使用 Obsidian Wikilink 的 basename 形式，例如 `![[20261230-123456-ab12cd34.png]]`，让 Obsidian 按 Vault 内文件名解析；网页端则从配置的附件目录读取同名文件。

## 2. 配置

复制 `.env.example` 为 `.env`。通常只需要维护：

- `BASE_PATH`：NPM 对外路径，默认 `/clipvault/`。
- `APP_PORT`：NAS 主机映射端口，默认 `3088`。
- `NAS_DATA_PATH`：NAS 上的「随手贴」目录。
- `CLIPBOARD_FILE`：Markdown 文件名。
- `ATTACHMENTS_DIR`：相对于挂载目录的图片目录。

宿主机目录映射到容器固定的 `/data`。不要把整个 Obsidian Vault 挂载给容器。

## 3. 启动

```bash
docker compose up -d --build
docker compose logs -f clipvault
```

健康检查：

```bash
curl http://127.0.0.1:3088/clipvault/health
```

## 4. Nginx Proxy Manager

在现有 Proxy Host 下添加 Custom Location：

- Location：`/clipvault/`
- Scheme：`http`
- Forward Hostname / IP：NAS 的局域网 IP
- Forward Port：`.env` 中的 `APP_PORT`（默认 3088）
- WebSocket Support：启用

必须保留请求路径前缀 `/clipvault/`，不要在反向代理中剥掉此前缀。应用会使用同一个前缀生成静态资源、API 和 WebSocket 地址。

访问地址示例：`https://zwnas.notedream.com:18443/clipvault/`。

修改 `BASE_PATH` 后，需要重新构建容器，因为 Vite 静态资源路径也在构建时确定：

```bash
docker compose up -d --build
```

## 5. 安全提醒

此应用没有登录或口令，所有能访问入口的人都能编辑和清空内容。建议仅在可信网络或 Tailscale 内使用，不要直接公开暴露。
