# ClipVault · 随手贴

一个轻量、Markdown 原生、跨设备共享的剪切板。电脑端可直接用 Obsidian 编辑同一份 `随手贴.md`，手机端通过浏览器访问。

## 设计原则

- **唯一数据源**：NAS 上的 `随手贴.md`，不使用独立数据库。
- **附件共用**：图片、文档、压缩包、音频和视频统一写入 `assets/随手贴/`，Markdown 使用 Obsidian Wikilink。
- **Live Preview 风格**：单编辑区，输入时即时显示标题、粗体、斜体和图片；不需要预览切换或保存按钮。
- **自动保存**：650ms 防抖、文件哈希乐观锁和服务端写入串行化；发现其他设备或 Obsidian 外部修改时保护本地未保存内容。
- **可配置部署**：`.env` 管理 NPM 子路径、端口和 NAS Vault 子目录。

## NAS 目录

```text
/home/SynologyDrive/obsidian/will的知识库/
└── 随手贴/
    ├── 随手贴.md
    └── assets/
        └── 随手贴/
```

## 快速部署

1. 将仓库克隆到 NAS 的 Docker 项目目录。
2. 复制配置模板：`cp .env.example .env`
3. 修改 `.env` 中的 `NAS_DATA_PATH`，指向 Vault 内的 `随手贴` 子目录。
4. 启动：`docker compose up -d --build`
5. Nginx Proxy Manager 添加 Custom Location：`/clipvault/`，转发到 NAS IP 的 `APP_PORT`。启用 WebSocket 支持。
6. 浏览器访问 `https://你的域名:端口/clipvault/`。

## 配置

见 `.env.example`。宿主机目录映射到容器固定路径 `/data`；应用内部不依赖 NAS 的实际目录。

## 当前版本范围

- 单一 Markdown 文档；文本编辑、粘贴、选择和复制。
- 图片直接粘贴；其他文件可粘贴或通过「＋附件」按钮多选添加。\n- 图片可预览和复制；其他附件可下载/保存；均支持删除。\n- 支持 PDF、Office 文档、文本/数据文件、常见压缩包、音频和视频格式；附件默认上限 100 MB，可在 `.env` 调整。
- Markdown Live Preview 风格编辑、Obsidian 图片 Wikilink。
- 自动保存、WebSocket 更新、后台恢复补同步、冲突保护；同时编辑时不会静默覆盖本地未保存内容。
- 清空文档与清理不再引用的附件。

首版不是完整 Obsidian 替代品，不解析 Vault 中其他笔记的双链，也不实现多人逐字符协同编辑。无口令意味着任何能访问该地址的人都能读写和清空内容，建议只通过可信网络或 Tailscale 暴露。

## Synology Drive 更新通知

在部分 DSM 环境中，Docker bind mount 写入后 Synology Drive 网页端可能延迟刷新。ClipVault 可在 Markdown 保存成功后，通过 DSM File Station API 覆盖同一文件，触发 Drive 识别更新。该功能可选配置，不需要常驻 watcher、DSM 开机任务或额外容器。配置方法见 [Synology Drive 配置说明](docs/SYNOLOGY-DRIVE.md)。

## 开发

```bash
npm install
npm run dev
```

后端默认监听 3088；Vite 开发服务器代理 API 和 WebSocket 到后端。
