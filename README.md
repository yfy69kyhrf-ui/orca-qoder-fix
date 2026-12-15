# orca-qoder-fix

零入侵解决原版 Orca 无法展示和恢复 `qoderclicn`（`qoder-cn`）工作区/项目历史会话的 Bash 脚本。

**不修改 `orcad-server.js` 或 Orca 安装目录下的任何文件**，不影响任何哈希校验，也不受 Orca 自动更新影响。

## 原理

1. **目录软链接**：将 `~/.qoder/projects` 软链接到 `~/.qoder-cn/projects`，让原版 Orca 扫描器直接读取 `qoderclicn` 的历史会话并在桌面端（工作区 / 项目 / 全部）中展示。
2. **命令包装脚本**：创建 `~/.local/bin/qodercli` 转发脚本指向 `qoderclicn`，使点击历史会话恢复时执行的 `qodercli --resume <id>` 无缝调用 `qoderclicn`。

## 使用方法

```bash
chmod +x orca-qoder-fix.sh

# 启用（建立软链接 + 创建 qodercli 包装脚本）
./orca-qoder-fix.sh setup

# 查看当前配置状态
./orca-qoder-fix.sh status

# 恢复原样（仅删除软链接与包装脚本，不影响 ~/.qoder-cn 真实数据）
./orca-qoder-fix.sh restore
```

可选环境变量：
- `QODERCN_CONFIG_DIR`：自定义 `qoder-cn` 配置目录（默认 `~/.qoder-cn`）
- `QODERCLICN_BIN`：自定义 `qoderclicn` 可执行文件路径（默认 `~/.local/bin/qoderclicn` 或 `PATH`）

## 已知限制（受限于原版 Orca）

- **右键删除会话**：原版 Orca 的删除白名单未包含 `qoder`，如需删除某条会话可直接删除 `~/.qoder-cn/projects/<项目目录>/<sessionId>*`。
- **原生聊天界面模型思考强度**：原版 `orcad-server.js` 中 `qoder-cn` 适配器未接入会话级 `reasoning_effort` 探测，且无 `qoder` 国际版原生聊天适配器；需要切换思考强度时可在终端模式下使用 `qoderclicn` 或等待 Orca 官方更新。
