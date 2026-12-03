# HelmHarness

开源的本地单 Agent Harness，macOS 优先。执行内核独立实现，Web 界面采用固定版本的 DeepSeek Harness 前端；用于实际任务、Harness/LLM 学习与简历准备。

当前可运行版本包含文本流、会话与工作目录、真实文件/进程工具、逐次审批、停止、持久化恢复，以及手动/自动上下文压缩。完整浏览器路径已在无网络受控模型下验证；真实 DeepSeek 的读取工具、历史压缩与无重读续行也已在批准的4次请求预算内通过。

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
```

- [运行、数据与验证](docs/development.md)
- [当前成果、被测版本与剩余事项](docs/work/current.md)
- [架构与模块边界](ARCHITECTURE.md)
- [机制、实际反例与面试追问](docs/mechanisms.md)
- [产品范围](docs/product.md) / [学习目标](docs/learning.md) / [采用与取舍](docs/decisions.md)
- [前端来源和许可](vendor/dsh-web/README.md) / [文档索引](docs/README.md)

文件写入与 shell 需要逐次批准。文件工具限制在会话工作目录，已批准的 shell 拥有当前用户的本机权限，不能当作 OS 沙箱。首版暂不提供附件、队列、steer、会话改名/删除与子 Agent。

旧的未跟踪实现已清理，恢复副本在仓库外；本次从 `f7730e5` 开始保留本地 Git 检查点。未推送或发布。
