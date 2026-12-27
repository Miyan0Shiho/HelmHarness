# HelmHarness v0.5.0

开源的本地单 Agent Harness，macOS 优先。执行内核与 Web 前端完全自主实现（零第三方 Harness 前端壳依赖），用于真实工作流任务、Agent Harness / LLM 学习与工程实践。

当前版本完整覆盖流式对话、逐次工具审批（支持拒绝说明）、多问题交互询问（`ask_user`）、停止与运行中纠正（Steer）、持久化与上下文压缩、行内文件回退（Checkpoint 409 冲突保护）、长周期持续工作折叠与等待计时、精确编辑/补丁、后台进程/PTY、代码编排（Code Mode）、AGENTS 与百级 Skills 检索激活、Hooks 生命周期、文件解析与成果交付、长期记忆、MCP、搜索抓取、LSP、自适应共享浏览器、macOS 原生桌面与持续目标（Goal）。

界面采用纯单协议（REST + SSE）自研三栏可停靠工作台：左栏按工作区分组管理会话；中栏聚焦最终汇报与可点击的精密蓝文件/技能/链接芯片、底部停靠式审批/多问题询问决策栏与命令甲板；右栏集成「工作区」「来源」「浏览器」「恢复点」与次级「观测」面板；独立全窗口控制台整合「设置」与「扩展中心」。

v0.5.0 增加 DeepSeek 多模态输入与费用观测、四档会话权限、工作区快照和对话分支。真实模型验证按[独立验收协议](docs/work/v0.6.0.md)执行，证据见[工作状态](docs/work/current.md)。开发请从 `main` 开始，见[协作规则](AGENTS.md#git-协作与发布)。

## 运行

推荐使用 .node-version 指定的 Node 24.21.0 与 pnpm 11.7：

```bash
pnpm bootstrap
pnpm start
```

打开终端输出的本地 URL（默认 `http://127.0.0.1:4317`）。在页面「设置 → 模型与密钥」配置模型，或按 `.env.example` 设置绑定正确 origin 的 key。`pnpm demo` 启动显式无网络演示，`pnpm demo:showcase` 启动全功能交互演示环境；Ctrl+C 关闭。

```bash
pnpm check          # 应用与离线脚本测试、全包类型、架构边界、文档链接
pnpm check:documents # 探测文档处理所需 Python 模块和命令行工具
pnpm verify:offline # 核心流程 + 20 道任务离线回放，不需要密钥
pnpm verify:v050    # 自研 Web 前端真实 Chrome 端到端验收（受控 Provider，零付费调用）
```

- [运行、数据与验证](docs/development.md)
- [v0.4.0 前端重构规格](docs/work/v0.4.0.md) / [设计打磨记录](docs/work/v0.4.0-design-polish.md)
- [版本记录](CHANGELOG.md)
- [当前成果、被测版本与剩余事项](docs/work/current.md)
- [架构与模块边界](ARCHITECTURE.md)
- [技术栈与采用依据](docs/technology.md) / [采用与取舍](docs/decisions.md)
- [机制、实际反例与面试追问](docs/mechanisms.md) / [文档索引](docs/README.md)

文件修改、进程输入及外部工具按会话权限模式和规则审批；文件读取受工作目录和保护路径限制，已批准的 shell 在 macOS 上经执行策略收敛但仍须结合实际权限边界审慎确认。任务不跨服务重启，持续目标重启保留但需显式恢复，MCP 重启需重新连接。桌面控制须先构建原生 helper 并授权辅助功能/屏幕录制，具体见开发说明。
