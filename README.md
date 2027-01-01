# ClipVault · 随手贴

一个轻量、Markdown 原生、跨设备共享的剪切板。电脑端可直接用 Obsidian 编辑同一份 `随手贴.md`，手机端通过浏览器访问。

## 设计原则

- **唯一数据源**：NAS 上的 `随手贴.md`，不使用独立数据库。
- **附件共用**：图片、文档、压缩包、音频和视频统一写入 `assets/随手贴/`，Markdown 使用 Obsidian Wikilink。
- **Live Preview 风格**：单编辑区，输入时即时显示标题、粗体、斜体和图片；不需要预览切换或保存按钮。
- **自动保存**：650ms 防抖、SHA-256 乐观锁和服务端写入串行化；发现其他设备或 Obsidian 外部修改时保护本地未保存内容。
- **保存与同步分离**：HTTP 自动保存和 WebSocket 实时通知是两条独立通道；实时连接中断时仍可保存，恢复连接后会重新检查远端文档。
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
2. 复制配置模板：`cp .env.example .env`。
3. 修改 `.env` 中的 `NAS_DATA_PATH`，指向 Vault 内的「随手贴」子目录。
4. 启动：`docker compose up -d --build`。
5. 在 Nginx Proxy Manager 添加 Custom Location：`/clipvault/`，转发到 NAS IP 的 `APP_PORT`。启用 WebSocket 支持，并保留 `/clipvault/` 路径前缀。
6. 浏览器访问 `https://你的域名:端口/clipvault/`。

Compose 默认将端口发布到宿主机所有 IPv4 接口（`0.0.0.0`）。如需限制访问范围，可在本地 Compose 配置中指定宿主机绑定地址。详细步骤见 [NAS 部署与 NPM 配置](docs/DEPLOYMENT.md)。

## 配置

见 `.env.example`。宿主机目录映射到容器固定路径 `/data`；应用内部不依赖 NAS 的实际目录。

## 当前功能范围

- 单一 Markdown 文档；文本编辑、粘贴、选择和复制。
- 图片直接粘贴；其他文件可粘贴或通过「＋附件」按钮多选添加。
- 图片可预览和复制；其他附件可下载/保存；均支持删除。
- 支持 PDF、Office 文档、文本/数据文件、常见压缩包、音频和视频格式；附件默认上限 100 MB，可在 `.env` 调整。
- Markdown Live Preview 风格编辑、Obsidian 图片 Wikilink。
- 自动保存、WebSocket 更新、后台恢复补同步、冲突保护；同时编辑时不会静默覆盖本地未保存内容。
- 清空文档与清理不再引用的附件。

### 保存状态与实时同步状态

界面显示两个互相独立的状态：

| 状态 | 含义 |
| --- | --- |
| **已保存** | 当前编辑内容已通过 HTTP API 写入 NAS 文件。 |
| **正在保存 / 等待自动保存** | 有修改正在等待或正在写入。 |
| **保存失败** | 本次 HTTP 保存失败；页面会提示不要关闭，并尝试重试。 |
| **存在修改冲突** | 服务端文件已变化，为避免覆盖内容，自动保存暂停，需要处理冲突。 |
| **实时同步** | WebSocket 通知连接正常，可及时获知其他客户端或外部文件变化。 |
| **同步中断 · 重连中** | 实时通知连接断开，前台页面会自动重连；HTTP 保存仍独立工作。 |
| **后台暂停** | 页面进入后台后主动关闭 WebSocket，减少无用连接；回到前台会重新连接并检查远端文档。 |
| **检查失败** | 远端文档检查请求失败；不代表此前的本地保存失败。 |

WebSocket 只负责提示文档可能发生变化，不传输文档正文，也不负责保存。连接恢复后，客户端通过 HTTP 重新读取文档并比较哈希。若本地存在未保存修改，会显示冲突提示，而不是静默覆盖。

首版不是完整 Obsidian 替代品，不解析 Vault 中其他笔记的双链，也不实现多人逐字符协同编辑。

## Synology Drive 更新通知

在部分 DSM 环境中，Docker bind mount 写入后 Synology Drive 网页端可能延迟刷新。ClipVault 可在 Markdown 保存、附件上传或附件删除后，通过 DSM File Station API 通知 Drive 识别变更。该功能可选配置，不需要常驻 watcher、DSM 开机任务或额外容器。配置方法见 [Synology Drive 配置说明](docs/SYNOLOGY-DRIVE.md)。

## 安全说明

ClipVault 当前没有登录、用户身份识别或访问控制。任何能够访问应用地址的人都可以读取、修改、上传和删除内容，也可以清空文档。不要直接暴露到公网；建议只通过可信内网、VPN 或 Tailscale 访问，并结合 NAS 防火墙限制来源。

## 开发

```bash
npm install
npm run dev
```

后端默认监听 3088；Vite 开发服务器代理 API 和 WebSocket 到后端。运行检查：`npm run check`、`npm run test:synology` 和 `npm run build`。
