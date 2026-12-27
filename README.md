# HelmHarness v0.5.0

HelmHarness 是本地运行的开源单 Agent 工作台，优先支持 macOS。用户通过 Web 与执行 Agent 对话，检查工具提案，允许或拒绝操作，纠正正在进行的任务，再从事件记录、文件和恢复点核对结果。执行内核与当前 Web 工作台独立实现。

初次体验可在构建后运行 `pnpm demo`。演示使用受控模型和固定指令，无需密钥。真实模型需单独配置，可能产生费用。主动批准持续目标还可能发起多轮请求，**轮数上限不等于费用上限**。

工作台支持流式回复、上下文压缩、对话分支、文件回退、长期记忆、Skills、Hooks、MCP、代码导航、文件处理和浏览器操作。各项依赖不同。**Windows 可以运行本地服务和演示，正式服务的受保护命令执行依赖 macOS 隔离后端**。文档预览和 OCR 另需外部工具，请先执行 `pnpm check:documents`。

最新工程验证见[工作状态](docs/work/current.md)、[严格审查与性能复测](docs/work/strict-audit.md)和[Windows 实测](docs/work/windows-platform-audit.md)。v0.5.0 为当前包版本。后续机制和离线回放不代表新版已发布，真实模型按[独立验收协议](docs/work/v0.6.0.md)核验。开发从 `main` 开始，见[协作规则](AGENTS.md#git-协作与发布)。

## 运行

推荐使用 `.node-version` 指定的 Node.js 24.21.0 和 pnpm 11.7.0。

```bash
pnpm bootstrap
pnpm start
```

在浏览器中打开终端给出的本地地址，默认 `http://127.0.0.1:4317`。从「设置 → 模型与密钥」配置服务，或按 `.env.example` 设置绑定该服务来源的密钥。需要样例工作区时使用 `pnpm demo:showcase`。按 Ctrl+C 关闭服务。

### 无密钥试用

运行 `pnpm bootstrap` 后用 `pnpm demo` 启动，选择空的测试工作区，在默认询问模式下一次发送下面两行。第一行是指令和文件名，第二行是文件内容。

```text
WRITE helm-demo.txt
这是我的第一次工具调用。
```

核对审批前文件尚未出现，批准后发送 `READ helm-demo.txt` 读回内容。再发 `SLOW` 测试中途停止。关闭并重开演示服务，回到同一会话检查历史。文件操作会真实写入所选目录。

### 开发检查

```bash
pnpm check          # 应用与离线脚本测试、全包类型、架构边界、文档链接
pnpm check:documents # 探测文档处理所需 Python 模块和命令行工具
pnpm verify:offline # 核心流程 + 20 道任务离线回放，不需要密钥
pnpm verify:web     # 构建并串行验证本机 Chrome 的交互、断线重连、恢复与导出
```

- [运行、数据与验证](docs/development.md)
- [v0.4.0 前端重构规格](docs/work/v0.4.0.md) / [设计打磨记录](docs/work/v0.4.0-design-polish.md)
- [版本记录](CHANGELOG.md)
- [当前成果、被测版本与剩余事项](docs/work/current.md)
- [架构与模块边界](ARCHITECTURE.md)
- [技术栈与采用依据](docs/technology.md) / [采用与取舍](docs/decisions.md)
- [机制、实际反例与面试追问](docs/mechanisms.md) / [文档索引](docs/README.md)

文件修改、进程输入及外部工具按会话权限模式和规则审批。文件读取受工作目录和保护路径限制，已批准的 shell 在 macOS 上经执行策略收敛但仍须结合实际权限边界审慎确认。任务不跨服务重启，持续目标重启保留但需显式恢复，MCP 重启需重新连接。桌面控制须先构建原生 helper 并授权辅助功能/屏幕录制，具体见开发说明。
