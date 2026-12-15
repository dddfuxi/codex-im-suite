# 控制面板 AIBridge 与 Unity MCP 暂停实施计划

## 目标

- 在控制面板统一服务页展示 Unity 工程内的 AIBridge 能力。
- 保持 AIBridge 与 Unity MCP 分层，避免把编辑器 CLI 伪装成 MCP。
- 允许 Unity MCP 显式暂停/恢复；暂停后不自动启动、不参与工具路由。

## 已完成

- [x] 新增 `config/runtime.d/tool.aibridge.json`，以项目注册表为唯一发现入口。
- [x] Runtime Unit 显示启用 Unity 工程数量和可用 CLI 数量。
- [x] 桌面「检查编辑器连接」使用真实 AIBridge `editor get_state` 回执，并有界超时；HTTP Control API 不执行该动作。
- [x] Unity MCP 增加暂停/恢复动作；暂停写入 `enabled=false` 并尝试停止面板记录的托管进程。
- [x] 开发版 Unity MCP 默认暂停；包内检查与本机配置同步单独验证。

## 验收与后续

- [x] Control Panel C# 构建通过。
- [x] 复跑 `npm run test:boundaries` 和 `npm run check:human-docs`。
- [x] 通过发布面板的检查模块查询已登记工程：ST4 回包；ST3 和 ST3-master 的登记路径未提供可用 CLI。
- [x] 仅同步面板，打开已安装版；套件与本机 Codex 的旧 Unity MCP 已停用。
- [ ] 在面板服务页点击 AIBridge“检查”，逐个确认真实 Unity 工程回执。
- [ ] 如需恢复 Unity MCP，使用面板“恢复”并重新检查 Unity session；不得仅凭配置写入宣称可用。
