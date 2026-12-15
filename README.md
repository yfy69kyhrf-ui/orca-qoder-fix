# orca-qoder-fix

修复 Orca（`orcad`）对 `qoder-cn`（`qoderclicn`）支持不完全的 CLI 工具，解决两个核心问题：

1. **工作区与项目历史会话展示及恢复**
   - 将 `qoder-cn` 注册到会话扫描器（`session-scanner-service-entry.js`、`orcad-server.js`、`foreign-sqlite-reader-entry.js`、`out/cli/index.js`），扫描 `~/.qoder-cn/projects`（或 `$QODERCN_CONFIG_DIR/projects`）下的 `.jsonl` 文件并兼容 `workspace-directories` CWD 读取与 `--resume` 命令。
   - 在 `orcad-server.js` 的 `qoder-cn` 适配器（`I5u` / `jLv`）中补全 `rowAgents: ["qoder-cn"]`、`Tue` 会话家族、以及 `transcriptImport` / `Nmn` / `RPR` / `rSm` / `b8o` 导入链路。
   - 在 `aiVault.*` RPC 边界增加 `qoder-cn <-> qoder` 客户端兼容映射，解决桌面端/移动端前端过滤白名单不含 `qoder-cn` 导致历史会话被隐藏的问题（同时保留 `qoderclicn --resume` 与原生聊天 `structuredSession` 归属）。

2. **模型强度（Reasoning Effort）无法选择**
   - 将 `I5u.modelDiscovery` 从 `--list-models` 切换为 ACP 会话级探测（`{ kind: "session", listingNamesConfiguredModel: false }`），利用 `qoderclicn --acp` 的 `session/delete` 与 `configOptions`（`reasoning_effort` / `thought_level`）获取真实 `modelId` 与各模型对应的强度列表。
   - 在 `iTo` 方言中启用 `probesModelEfforts: "eager"` 和 `listedSelection` 映射，将 `qoder-cn` 加入 `u8()` 以便把目录探测到的强度合并进活跃会话选项，并在终端启动参数校验 `VRm` 中补充 `qoder-cn` 的 `--model` / `--reasoning-effort`。

3. **启动完整性与安全保护**
   - 同步更新 `orcad.js` 内嵌的 `orcad-server.js` SHA-256 校验值，并调整 `orcad-server.js` 的启动预检（`krb`）在校验全部文件可读性的同时与当前安装的 `.version` 对齐。
   - `apply`、`verify`、`restart` 都会默认用 Orca 自带的 Node 运行时执行真实的 `orcad.js --orcad-startup-preflight <uuid>` 预检：`apply` 若预检失败会自动从备份回滚，`restart` 若预检失败会直接拒绝停止正在运行的 `orcad`。

## 已暴露的 CLI 命令

已链接至 `~/.local/bin/orca-qoder-fix`，可直接在任意终端运行：

```bash
# 查看当前 active orcad 的补丁状态
orca-qoder-fix status

# 预览将要修改的文件（不写入磁盘）
orca-qoder-fix apply --dry-run

# 应用补丁（默认自动备份、校验 JS 语法、清理编译缓存和旧的模型目录缓存）
orca-qoder-fix apply

# 验证 JS 语法、补丁完整性，并实测探测 qoderclicn --acp 能力
orca-qoder-fix verify --probe-acp

# 在外部终端重启 session-scanner 与 orcad，使其加载补丁代码
orca-qoder-fix restart

# 回滚到最近的备份
orca-qoder-fix restore
```

> **重要**：如果只执行了 `apply` 而 `orcad` / `session-scanner` 进程仍在运行旧代码（`status` 会提示 `WARNING: ... running process(es) started BEFORE the latest file edits`），需要**在外部终端执行 `orca-qoder-fix restart`**（或完全退出并重开 Orca）使其重新加载，模型强度与工作区历史会话才会生效。
