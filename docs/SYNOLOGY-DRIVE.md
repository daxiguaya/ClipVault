# Synology Drive：Docker 写入后的主机侧变更通知

## 为什么需要

在部分 Synology DSM / Synology Drive 环境中，容器通过 Docker bind mount 直接改写文件后，文件内容已经落盘，但 Drive 没有立即收到文件变更通知。File Station 原生编辑可以立即同步；在 NAS 主机侧对同一文件执行一次 `touch` 后，Drive 又能立即识别。

ClipVault 的 Markdown 保存采用“临时文件 + rename”原子替换。不要为了 Drive 而取消原子保存或冲突保护。

## 处理方式

`scripts/synology-drive-notify.sh` 是一个运行在 **NAS 主机** 上的轻量轮询脚本：

- 每秒计算指定 Markdown 文件的 SHA-256。
- 发现内容哈希变化后，要求连续两次读到相同哈希，避免捕获原子替换过程中的短暂状态。
- 仅在内容确实变化时，由 NAS 主机执行 `touch`，提示 DSM / Synology Drive 重新感知该文件。
- 不改写文件正文，不访问 Drive 数据库，不执行全目录扫描。
- `touch` 只改变文件修改时间；脚本用内容哈希判断变化，因此不会因自己的 touch 无限循环。

脚本只监控一个 Markdown 文件，不监控附件目录。附件需要 Drive 同步时，应另行设计并测试，不要直接扩大监控范围。

## 先手动验证

在 NAS SSH 中执行（路径按实际部署保持一致）：

```sh
chmod +x /volume1/docker/clipvault/scripts/synology-drive-notify.sh
/bin/sh /volume1/docker/clipvault/scripts/synology-drive-notify.sh
```

保持该 SSH 会话运行。然后通过 ClipVault 修改并保存「随手贴.md」，观察终端是否出现：

```text
Detected content change; issued host-side touch notification.
```

同时确认 Synology Drive 网页端能否在几秒内显示新内容。按 Ctrl+C 停止测试脚本。

如果脚本报 `sha256sum is required`，先不要安装软件或改 NAS 系统环境；反馈报错，改用 DSM 已有的哈希工具。

## 设置 DSM 开机启动

手动验证成功后，再通过 DSM「控制面板 → 任务计划 → 新增 → 触发的任务 → 用户定义的脚本」创建任务：

- 用户：`root`
- 事件：`开机`
- 用户定义的脚本：

```sh
nohup /bin/sh /volume1/docker/clipvault/scripts/synology-drive-notify.sh >> /volume1/docker/clipvault/synology-drive-notify.log 2>&1 &
```

保存后可重启 NAS 验证；也可以先手动运行上述命令启动，无需重启。日志位于：

```text
/volume1/docker/clipvault/synology-drive-notify.log
```

检查运行状态：

```sh
ps | grep '[s]ynology-drive-notify.sh'
tail -n 30 /volume1/docker/clipvault/synology-drive-notify.log
```

如需停止：

```sh
pkill -f '/volume1/docker/clipvault/scripts/synology-drive-notify.sh'
rmdir /tmp/clipvault-drive-notify.lock 2>/dev/null || true
```

## 回退

在 DSM 任务计划中停用或删除该开机任务，并停止脚本即可。它不修改 Docker Compose、ClipVault 数据、Synology Drive 数据库或索引配置。

## 注意事项

- 必须在 NAS 主机运行，不能放进 ClipVault 容器；容器内的 `touch` 不能验证或修复主机侧通知链路。
- 先以前台方式测试，确认有效后再设置开机启动。
- 脚本每秒只读取一个小型 Markdown 文件，正常负载很低；不建议对整个 Vault 或整个共享目录运行。
- 这是针对当前实测现象的主机侧通知补偿方案，不是 Synology 官方支持的 Drive API，也不等于 Synology 已确认的产品缺陷。
