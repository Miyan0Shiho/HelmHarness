# 11 Agent 六条端到端链路

> 迁入说明（2026-12-02）：本文保留原研究日期和固定源码基线。文中的 TimeHelm 需求、纯管理 super agent、多 Agent 及日历结论属于原项目背景，不作为本项目要求。当前范围以[单 Agent Harness 产品说明](../../product.md)为准。

固定版本 `4b399c39a6d1479cd84ca591b4d7c88e24d38a96`（`0.2.3-alpha.2`）。本篇依次连接客户端、Remote、驱动、工具和持久化；事件状态与物理写盘分别说明。未运行程序或测试。[研究入口](README.md)。

## 1. 发送消息并显示回答

1. **客户端提交。**`conversation.sendSession` 为附件建立暂存，序列化内容，调用 `session.beginSubmission` 建立 requestId 和本地提交回显；附件在 Host 接纳前仍由 composer 持有。它将 `session.prompt` 与接纳信号竞争，避免“已入队但 RPC 回执丢失”时错误地重复提交。[service.ts#L285](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/client/ui-conversation/src/client/service.ts#L285)
2. **地址与入站。**普通 Session 的客户端发 `remote.session.prompt`，携带 `requestId`、Session、`queue/steer`、内容与客户端时区；子 Agent continuation 走 `remote.subagents.prompt`，该分支拒绝文件附件。[session.ts#L260](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/api/session-controller/src/client/sessions/session.ts#L260)
3. **Host 准入。**`@Remote('prompt')` 验证非空内容与 IANA 时区，记录来源与 requestId。Commands 恢复 Agent、检查 requestId，校验图片能力，接纳附件并再次检查存活，再调用 followup 或 steer。[index.ts#L435](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/api/session-controller/src/index.ts#L435) · [commands.ts#L316](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/api/session-controller/src/commands.ts#L316)
4. **驱动。**消息以 inbox splice 入队；followup 对下一轮唤醒，steer 对下一步唤醒。Turn/step 记录边界；step 刷新上下文、加入消息，组装请求，流式输出 assistant 片段并最终提交 assistant/message。[agent.ts#L168](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/agent-loop/src/agent.ts#L168) · [step#L431](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/agent-loop/src/agent.ts#L431)
5. **更新界面。**Host 的 `follow` 返回带 cursor 的初始快照、无缺口持久事件和可选无 cursor 的 assistant stream；客户端校验流 revision，缺项时拒绝本代并走载体恢复。Conversation 将当前事件窗口折叠成可渲染节点；早期历史按页加载。[follow](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/api/session-controller/src/index.ts#L576) · [客户端 transport](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/api/session-controller/src/client/transport.ts#L205)

```mermaid
sequenceDiagram
 participant U as 用户与输入框
 participant C as Session Client
 participant H as Session Controller
 participant A as Agent Loop
 participant M as 模型
 U->>C: 文本与附件，queue 或 steer
 C->>H: prompt(requestId)
 H->>A: 准入并加入 inbox
 H-->>C: accepted 或错误
 A->>M: 上下文与请求
 M-->>A: 流式片段与最终结果
 A-->>C: follow 快照、事件及流片段
 C-->>U: 更新对话
```

其中 `accepted` 表示入队准入，不表示模型或任务已经完成。`steer` 的实际接入点是下一 step，不是强行撤销当前工具副作用。

## 2. 模型工具调用

模型 assistant 消息中含 `tool-call` 时，[step#L574](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/agent-loop/src/agent.ts#L574) 把同一步调用交给 `ctx.tools.execute`，带 Agent、signal、turn/step log、上限和步骤固定工具集。Pipeline 顺序为工具解析/参数、pre-execute 策略、询问/拒绝、guard、分派、post-execute 与最终内容；普通工具失败成为结果，不必终止整个 turn。结果事件归 Session，额外上下文追加 next-step inbox；没有调用时该 step 可完成。[pipeline#L187](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/tools/src/pipeline.ts#L187) · [工具说明](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/tools/README.zh.md)。

## 3. 并行、失败与取消

[`executeToolBatch`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/tools/src/batch.ts#L50) 按模型调用顺序规划，parallel 使用有界池，exclusive 形成屏障，开始下一调用前重查执行模式；已开始的 dispatch 可并行，准备/提交按序协调。取消不再启动未分发调用，等待已开始的调用结算，再对剩余调用生成按序取消结果。调度器异常返回带部分结算的 `ToolBatchExecutionError`；loop 保留已接纳附加上下文，并由 `ToolCallRecovery` 在 step 失败时尝试补记结果。单个工具普通失败和调度器失败必须区别。

## 4. 子 Agent 委派与接续

[tool-subagent](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/subagent/tool-subagent/src/index.ts#L270) 验证父 Agent、解析 preset/模型和 provider，必要时预检路由，以 `delivery:'parent'` 启动并立即返回名称。管理器在首次异步等待前捕获委派策略、深度与模型，解析目录、创建 child Session、将父消息作为任务放入 child inbox，并登记父子目录。[manager#L330](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/subagent/subagent/src/manager.ts#L330)

模型侧指导允许父方先结束当前 turn，结果到达时唤醒后续 turn；子任务过程仍在子 Session 中。管理器向存活成员投递时选择 steer/followup；activation 关闭或结构化结果已进入提交阶段时拒绝新输入。中断由合法祖先或用户发起，并保留 inbox。[deliver#L644](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/subagent/subagent/src/manager.ts#L644) · [interrupt#L191](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/subagent/subagent/src/manager.ts#L191)。不同 provider 的进程边界、结果结构和恢复能力不能合并推断。

## 5. 长任务、补充与停止

后台 job 由 `jobs-local` 管理，工具/控制器按所属 Session 读取、等待或取消；完成通知可进入会话。用户继续输入以 queue 或 steer 入队；用户点击停止经 Session Controller 取消活动 Agent，`keepInbox:true` 保留待处理项。[jobs 说明](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/jobs/jobs/README.zh.md) · [取消](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/api/session-controller/src/commands.ts#L523)。隐藏窗口不会停止 Host；Host 退出则进程内 job 不继续。

## 6. 中断后恢复

[`agent-loop` resume](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/agent-loop/src/index.ts#L775) 先获取会话写句柄，再读物理有效日志；构造 `interruptedTurnClosers` 并通过同一写句柄追加，随后以原记录加 closer 恢复 Session 与 Agent。JSONL 的 `session/event` 异步排队，`session/flush` 排空并 flush，后台失败保留缓冲并记录警告。[JSONL 路由](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/session/session-persistence-jsonl/src/storage.ts#L550)。

恢复会关闭旧的未完成 turn，允许新一轮基于已保存历史继续；它不恢复上次 Node 调用栈或断言外部副作用未发生。孤立工具输出未知时必须检查外部状态；本地后台 job 也不会随 Host 进程自动复活。完整失败注入矩阵见 [09](09-失败路径与验证清单.md)。
