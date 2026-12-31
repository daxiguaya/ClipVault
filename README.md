# ClipVault · 随手贴

一个轻量、Markdown 原生、跨设备共享的剪贴板。电脑端可直接用 Obsidian 编辑同一份 `随手贴.md`，手机端通过浏览器访问。

## 设计原则

- **唯一数据源**：NAS 上的 `随手贴.md`，不使用独立数据库。
- **附件共用**：图片、文档、压缩包、音频和视频统一写入 `assets/随手贴/`，Markdown 使用 Obsidian Wikilink。
- **Live Preview 风格**：单编辑区，输入时即时显示标题、粗体、斜体和图片；不需要预览切换或保存按钮。
- **自动保存**：650ms 防抖、文件哈希乐观锁和服务端写入串行化；发现其他设备或 Obsidian 外部修改时保护本地未保存内容。
- **可配置部署**：`.env` 管理 NPM 子路径、端口和 NAS Vault 子目录。

## NAS 目录

以下是 Vault 内的逻辑目录结构；宿主机实际路径由 `NAS_DATA_PATH` 决定，容器内统一挂载到 `/data`。

```text
随手贴/
├── 随手贴.md
└── assets/
    └── 随手贴/
        ├── 图片
        └── 其他附件
```

## 快速部署

1. 将仓库克隆到 NAS 的 Docker 项目目录。
2. 复制配置模板：`cp .env.example .env`。
3. 修改 `.env` 中的 `NAS_DATA_PATH`，指向 Vault 内的 `随手贴` 子目录。
4. 检查 `docker-compose.yml` 的端口映射和目录映射符合本机环境，再启动：`docker compose up -d --build`。
5. 在现有 Nginx Proxy Manager 添加 Custom Location：`/clipvault/`，转发到 NAS IP 的 `APP_PORT`，并启用 WebSocket 支持。
6. 浏览器访问 `https://你的域名:端口/clipvault/`。

## 配置

见 [`.env.example`](.env.example)。宿主机目录映射到容器固定路径 `/data`；应用内部不依赖 NAS 的实际目录。

## 当前功能

- 单一 Markdown 文档：文本编辑、粘贴、选择和复制。
- 图片可直接粘贴；其他文件可粘贴或通过「＋附件」按钮多选添加。
- 图片可预览和复制；普通附件可下载/保存；附件支持从文档中删除。
- 支持 PDF、Office 文档、文本/数据文件、常见压缩包、音频和视频格式；附件默认上限 100 MB，可在 `.env` 调整。
- Markdown Live Preview 风格编辑，支持 Obsidian 图片 Wikilink 和普通附件链接。
- 自动保存、WebSocket 多设备更新、后台恢复补同步和冲突保护；同时编辑时不会静默覆盖本地未保存内容。
- 支持清空文档，以及清理文档中不再引用的附件。

首版不是完整 Obsidian 替代品：不解析 Vault 中其他笔记的双链，也不实现多人逐字符协同编辑。无口令意味着任何能访问该地址的人都能读写和清空内容，建议只通过可信网络或 Tailscale 暴露。

## Synology Drive 同步

在部分 DSM 环境中，Docker bind mount 写入后，Synology Drive 网页端可能不会立即刷新。ClipVault 提供可选的 DSM File Station API 集成：

- Markdown 保存成功后，后台通过 File Station Upload v3 覆盖同一 Markdown 文件，通知 Synology Drive。
- 图片和普通附件上传后，通过 Upload v3 将文件内容写入对应的 Drive 目录。
- 从 ClipVault 删除附件时，通过 File Station Delete v2 删除 Drive 中的对应文件。
- 附件操作串行执行，避免同一文件的上传和删除发生竞态。

该集成不需要常驻 watcher、DSM 开机任务、数据库或额外容器。配置、同步行为和失败回退说明见[《Synology Drive 配置说明》](docs/SYNOLOGY-DRIVE.md)。

**注意：** File Station API 操作失败不会撤销已经完成的本地文件操作。上传失败时本地附件仍可使用；删除 API 失败时会回退本地删除，因此 Drive 端可能暂时留有旧文件，需要查看容器日志并在 File Station 中核对。ClipVault 不会自动清理历史遗留附件。

## 安全

ClipVault 本身没有登录认证。任何能够访问服务地址的人都可以读取、修改或清空剪贴板及附件。请仅在可信网络或 Tailscale 等受控访问环境中使用，不要直接暴露到公网。

启用 Synology API 时，请勿将 DSM 密码提交到 Git；NAS 上的 `.env` 应限制读取权限（例如 `chmod 600 .env`）。优先使用权限受限的 DSM 账号和 HTTPS。

## 开发

```bash
npm install
npm run dev
```

后端默认监听 3088；Vite 开发服务器代理 API 和 WebSocket 到后端。
