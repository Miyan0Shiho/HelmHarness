# HelmHarness v0.2.0

开源的本地单 Agent Harness，macOS 优先。执行内核独立实现，Web 界面采用固定版本的 DeepSeek Harness 前端；用于实际任务、Harness/LLM 学习与简历准备。

当前版本在流式对话、审批、停止、持久化与上下文压缩上，加入精确编辑/补丁、后台进程、AGENTS 与 Skills、MCP、搜索抓取、LSP、共享浏览器面板、macOS 桌面和持续目标。

审批在聊天区原生卡片中处理；模型与 MCP 配置位于左下角“设置”。右栏“浏览器”与 Agent 共享同一受控实例；会话顶部可控制目标、桌面、停止与压缩。人类接管后暂停对应自动输入，归还时重新观察。

代码任务、搜索到动态网页资料、后台进程跨暂停/压缩恢复、真实原生桌面、MCP 图片与面板操作均有完整本地验收。Provider 与 Search/Fetch 对端受控，本版没有新增真实付费 API 调用；v0.1 的4次真实 DeepSeek 核心验收单独保留。[最终报告](scripts/verification/v02-acceptance.md)区分这些证据。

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
pnpm verify:release # v0.1 审批/设置/压缩基线回归，无模型网络请求
```

- [运行、数据与验证](docs/development.md)
- [v0.2.0 完整路径复跑与证据](scripts/verification/README.md)
- [版本记录](CHANGELOG.md)
- [当前成果、被测版本与剩余事项](docs/work/current.md)
- [架构与模块边界](ARCHITECTURE.md)
- [机制、实际反例与面试追问](docs/mechanisms.md)
- [产品范围](docs/product.md) / [学习目标](docs/learning.md) / [采用与取舍](docs/decisions.md)
- [前端来源和许可](vendor/dsh-web/README.md) / [文档索引](docs/README.md)

文件修改、进程输入及外部工具按调用审批；文件读取受工作目录和保护路径限制，已批准的 shell 使用当前本机用户权限，不能当作 OS 沙箱。后台 stdin 为管道，非 PTY；任务不跨服务重启，目标重启保留但需显式恢复，MCP 重启需重新连接。桌面须先构建 helper 并授权辅助功能/屏幕录制，搜索网关需实现对应协议，具体见开发说明。

文件树/代码预览、变更审查、交互终端、用户附件、队列、steer、会话改名/删除、子 Agent 与远程部署仍不在本版。版本保留本地 Git 检查点与标签，未推送或发布。
