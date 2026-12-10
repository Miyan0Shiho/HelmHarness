# HelmHarness v0.1.0

开源的本地单 Agent Harness，macOS 优先。执行内核独立实现，Web 界面采用固定版本的 DeepSeek Harness 前端；用于实际任务、Harness/LLM 学习与简历准备。

当前可运行版本包含文本流、会话与工作目录、真实文件/进程工具、逐次审批、停止、持久化恢复，以及手动/自动上下文压缩。完整浏览器路径已在无网络受控模型下验证；真实 DeepSeek 的读取工具、历史压缩与无重读续行也已在批准的4次请求预算内通过。

审批在聊天区原生卡片中处理；模型配置位于左下角“设置 → HelmHarness 模型”。独立的“Harness 控制”浮层已移除，停止和压缩保留在会话顶部。

v0.2.0 正在扩展工具、Skills、MCP、网络、代码导航、共享浏览器面板、macOS 桌面与持续目标；有效范围和验收进度见[版本工作状态](docs/work/current.md)。

## 运行

需要 Node 26.14 与 pnpm 11.7：

```bash
pnpm bootstrap
pnpm start
```

打开终端输出的本地 URL（默认 `http://127.0.0.1:4317`）。在页面配置模型，或按 `.env.example` 设置绑定正确 origin 的 key。`pnpm demo` 启动显式无网络演示；Ctrl+C 关闭。

```bash
pnpm check          # Runtime / 服务端行为、类型、架构正负例、文档
pnpm check:compat   # 真实 DSH 前端的受控浏览器验证
pnpm verify:release # 真实本地服务/SQLite/工具的原生界面验收，无模型网络请求
```

- [运行、数据与验证](docs/development.md)
- [v0.1.0 版本记录](CHANGELOG.md)
- [当前成果、被测版本与剩余事项](docs/work/current.md)
- [架构与模块边界](ARCHITECTURE.md)
- [机制、实际反例与面试追问](docs/mechanisms.md)
- [产品范围](docs/product.md) / [学习目标](docs/learning.md) / [采用与取舍](docs/decisions.md)
- [前端来源和许可](vendor/dsh-web/README.md) / [文档索引](docs/README.md)

文件写入与 shell 需要逐次批准。文件工具限制在会话工作目录，已批准的 shell 拥有当前用户的本机权限，不能当作 OS 沙箱。v0.1.0 暂不提供文件树/代码预览、变更审查、内嵌浏览器、交互终端、附件、队列、steer、会话改名/删除与子 Agent。

旧的未跟踪实现已清理，恢复副本在仓库外；本次从 `f7730e5` 开始保留本地 Git 检查点。未推送或发布。
