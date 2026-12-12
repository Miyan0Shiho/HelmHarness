# 执行与开发工作流扩展

2026-12-12 用户决定补充执行沙箱、完整终端运行、运行中纠正方向、会话分叉与开发隔离、代码审查工作流、JavaScript Code Mode / PTC。基线为 v0.2.0 归档提交 `7302e73`。本次授权实施，不扩展产品多 Agent，不调用此前已耗尽授权的真实模型/搜索 API。

## 交付要求

| 能力 | 完成条件 |
| --- | --- |
| 执行沙箱 | 命令与后台终端使用同一策略快照，OS 强制文件/网络边界；不可建立限制时拒绝执行；有允许与禁止的真实进程证据。 |
| 完整终端 | PTY 下程序实际识别 TTY，输入、窗口尺寸变化、退出、停止和清理可验证；保留普通管道兼容。 |
| 运行中纠正 | 对准当前 run，指令先持久化；旧未开始工具及待审失效，在闭合工具边界将新指令送入同一运行。已执行动作不宣称回滚。 |
| 分叉与隔离 | 复制安全历史边界与有效压缩点，保留来源；不复制活动执行/审批/目标/进程。Git worktree 使用独立分支和目录，不自动搬运主树未提交文件。 |
| 代码审查 | 支持工作区、提交和基准分支；固定比较对象、展示范围与差异，以能力白名单实施只读，问题关联文件/行/优先级。修复另开普通执行流程。 |
| JavaScript 编排 | `run_code` 中 await/循环/并发组合工具并筛选结果；子调用经过 Runtime 校验、审批、取消和审计；无宿主 process/fs/network，硬中断无限循环、限制内存/输出。 |

## 实现选择与依据

- macOS 执行限制优先采用 Anthropic Sandbox Runtime 的 Seatbelt 构造机制；避开跨会话共享可变策略。参考 [源码](https://github.com/anthropics/sandbox-runtime)，锁定依赖 `@anthropic-ai/sandbox-runtime@0.0.83`。策略是否生效由真实负例验证，不能由包装器返回成功推出。
- 真实终端复用 `node-pty@1.1.0`，不自己实现 PTY 分配。管道与 PTY 共享任务所有权、日志和终止语义。
- JavaScript 采用 `quickjs-emscripten@0.32.0` 的独立 WASM 引擎；它处理受限程序，不把 Node vm 或同进程 eval 当作安全隔离。
- 编排方式参考 [Anthropic 的 Code execution with MCP](https://www.anthropic.com/research/code-execution-with-mcp)及本地 DeepSeek Harness 的 `tool-executor-ptc` 与 `ptc-runtime` 源码。使用程序内数据流减少中间结果进入模型上下文；本项目不声称已经实测 token 节省比例。
- 首次交付的 `run_code` 使用无状态异步函数体；不预设跨轮持久 REPL，持久化外部结果与会话历史另有既有机制。

## 验证

开发检查点：实现已接线，完整 pnpm check 通过；真实 UI 验收停在工具行定位，尚未整体验收。最终结果、被测输入、失败与未验证范围维护在[当前工作](current.md)，不得把依赖安装或单模块测试当作整体验收。
