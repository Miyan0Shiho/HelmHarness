# 运行机制与面试追问

> 历史记录：2026-12-03 对应未跟踪实现、应用配置与生成物已按用户要求清理。下文的路径、命令、测试与实现状态仅对应清理前工作树，不代表当前应用或重写决定。最新要求与停点见[工作状态](work/current.md)。

本文解释 HelmHarness 当前实现里的 Agent 循环、审批与取消、事件恢复和上下文压缩，并给出可继续追问的问题。它描述 2026-12-03 工作树中的真实代码；真实 DeepSeek 兼容模型只完成 models 认证，chat 被网关配额阻塞，本文不把受控协议测试或模型列表当作真实模型结论。

## 一次任务怎样执行

入口在 `app.ts`（旧路径：`../apps/server/src/app.ts`） 的 `POST /api/sessions/:id/runs`，执行核心在 `engine.ts`（旧路径：`../packages/core/src/engine.ts`）。

1. `AgentEngine.start` 先在内存里检查同会话是否已有运行；同一 `requestId` 直接返回原运行。
2. `SqliteStore.createRun` 在一个 immediate 事务里再次按 `(sessionId, requestId)` 去重，并用部分唯一索引保证每个会话最多一个 `running`/`awaiting_approval` 运行。内存检查只是快速路径，数据库约束才是并发边界。
3. 用户输入先作为消息持久化，然后才进入后台执行。运行输入保存失败时运行标为失败，不进入模型调用。
4. 每一步都重新读取会话和压缩检查点，构造 `system + 摘要 + 投影消息`，把工具 schema 一并估算进预算。
5. 模型适配器把 OpenAI 兼容流聚合成完整回复，只有看到 `finish_reason=stop|tool_calls` 且流正常结束，才把 assistant 消息和工具调用写入历史；中途截断、取消或协议异常不会执行工具。
6. 工具按模型给出的顺序逐个执行。写文件和命令先创建审批，用户批准后才调用工具；工具结果作为 `tool` 消息按 `toolCallId` 回填，再进入下一步。
7. 没有工具调用即运行完成；达到 `maxSteps` 则以失败结束并保存已有历史。模型、工具与摘要调用都在数据库事务之外，事务只包短状态变更。

**为什么循环在服务端**：浏览器刷新或断线不应取消工作；服务端持有运行、审批和工具副作用，浏览器只是事件观察者。代价是服务端必须自己处理单实例所有权、取消与重启恢复。

## 审批与取消

- 审批由 `createApproval` 绑定 `runId + call.id`；`decideApproval` 只接受仍为 `pending` 且所属运行仍活跃的审批。运行进入终态时，未决审批统一过期。
- `awaitApproval` 把等待挂起为 Promise；批准后恢复执行，拒绝则回填“工具未执行”，模型可以调整方案。
- 取消绑定具体 `runId`：`cancel(runId)` 只中止对应运行的 `AbortController`，旧运行的停止请求不会取消后来开始的新运行。取消先触发 abort，再更新状态；数据库写失败不应阻止已经发出的停止信号。
- 工具收到 signal。命令工具以独立进程组启动，取消先 `SIGTERM`，随后 `SIGKILL` 整个进程组，避免只杀 shell 留下子进程。
- 停止不承诺回滚已经发生的文件或外部副作用。工具结果未知时如实记录“结果未确认”，不把迟到结果写成新运行的成功。

**追问**：如果用户在工具执行中取消，但工具已经写了一半文件，系统应该怎样记录？当前实现保存已发生的结果并禁止自动重放；恢复时需要用户或只读检查确认实际状态。

## 事件、刷新与恢复

- `appendEvent` 先提交数据库，再通知当前 SSE 订阅者；SSE 断线重连从 `Last-Event-ID` 或 `after` 游标回放，客户端按事件 id 去重。
- 刷新时 `GET /api/sessions/:id` 在同一数据库事务里返回 `lastEventId` 和可选的 `activeStream`。后者只由活动运行尾部连续的 `delta` 事件重建；遇到 message/tool/approval/run 边界就停止，因此不会把已落成 assistant 消息的文本重复显示。
- 启动时先取得数据目录实例写锁，再执行 `recoverInterrupted`。第二个实例不会修复或中断第一个实例仍在进行的运行。
- 恢复把未闭合运行标为 `interrupted`。对已请求但没有结果的工具调用，追加一条明确标注“结果未知、未自动重放”的合成 tool 结果，保持消息配对；不会把工具调用伪装成成功。
- 数据目录锁是独立 SQLite 锁库上的 `BEGIN EXCLUSIVE` 事务（rollback journal、`busy_timeout=0`），不是读取 PID/token 后删文件。第二连接得到 SQLITE_BUSY 即拒绝；进程崩溃由操作系统释放。token/PID 只是进程内说明元数据。

**追问**：为什么不能只靠内存 busy 标志？多标签页、进程重启和手动压缩会绕过它；需要数据库唯一约束与实例锁共同承担。为什么恢复不自动重试写文件？副作用可能已经发生，重放会造成重复写入。

## 上下文压缩

入口在 `context.ts`（旧路径：`../packages/core/src/context.ts`） 与 `AgentEngine.prepareContext`。

- 原始消息、工具结果和运行事件永久保留；压缩只新增检查点，不删除历史。模型请求使用“最近有效检查点摘要 + 该检查点之后的消息”，并固定保留最新用户请求。
- 自动压缩在估算上下文超过输入预算的 75% 时触发；手动压缩强制触发。输入预算是上下文窗口减输出预算和 5% 余量。
- `safeCompactionBoundaries` 只允许在完整用户轮次或完整工具组之后切分；未闭合工具调用、重复 id、孤立结果都会拒绝压缩，避免产生配不上的历史。
- 摘要请求本身也受输入预算约束，按完整轮次分批；已有摘要与新历史合并。摘要为空、带工具调用、或压缩后估算没有变小，都不会替换检查点。
- 压缩完成后先提交检查点，再继续模型请求。失败时旧上下文仍可用，并显示“本次压缩未完成，原始历史保持完整”。

**追问**：字符数估算不是提供方 tokenizer，偏差如何处理？当前保守估算并保留输出余量；真实模型验收应记录提供方 usage，再校准估算。为什么不按“最近 N 条”切？日志顺序与投影顺序在重复压缩后可能不同，必须按稳定消息身份和边界判断。

## 工具与凭据边界

- 文件工具限制在会话工作目录内，拒绝绝对路径、越界路径、写路径中的符号链接和硬链接；写入使用临时文件 + fsync + rename。
- 运行时数据目录与 `.env` 作为受保护路径，读写和列目录都拒绝；真实路径与词法路径都会检查，防止 symlink 别名绕过。
- 命令工具是用户批准的本机 shell，不是操作系统沙箱；子进程环境剔除服务自己的 provider key。它仍能读取当前用户有权读取的内容，这是明确的能力边界。
- 设置只发送到配置的 endpoint；OpenAI-only key 不会因为环境存在就发给 DeepSeek 端点；切换 origin 未提供新 key 时拒绝保存。

## 可继续追问

1. 同一 `requestId` 并发到达时，内存去重和数据库唯一索引各解决什么？如果两个进程同时启动会怎样？
2. 为什么工具开始记录要在实际执行前提交？提交成功后进程崩溃，恢复应显示什么？
3. 取消与工具完成同时发生时，怎样保证终态不被迟到结果改写？
4. SSE 重连如何做到不重不漏？`lastEventId`、客户端游标和事件去重各自负责什么？
5. `activeStream` 为什么只取尾部连续 delta？如果文本中间夹了一条 notice 会怎样？
6. 压缩边界为什么必须用调用身份集合而不是工具调用数量？
7. 摘要成功后、提交检查点前上下文发生变化，应该怎么处理？
8. 为什么数据目录锁用 SQLite `BEGIN EXCLUSIVE` 而不是读取 PID/token 后删文件？后者在跨进程下有什么 TOCTOU？
9. 受控协议测试能证明什么、不能证明什么？真实模型验收还要覆盖哪些字段？
10. 若把 SQLite 换成远程数据库，实例锁、事务和事件顺序需要怎样改？
11. 如何测量首屏传输、长任务和帧时间？这些数值在什么条件下才可比较？
12. 如果要求多 Agent 并行，当前“每会话一个活动运行”的约束应放在哪一层？

## 证据边界（2026-12-03）

受控 HTTP/SSE fixture、真实浏览器和两次独立审查证明的是本机协议、状态与界面路径，不是真实模型能力。真实 provider 已验证到：绑定网关的 `GET /models` 返回 200 与 115 个模型；两个同 origin 的既有凭据各做一次尝试，选择 `deepseek-v4.1-flash` 后真实 chat 均返回 403 `insufficient_user_quota`。因此本页解释的推理字段回传、真实 token 成本、工具调用与压缩续行仍属实现设计，不能写成真实模型已通过。脱敏阻塞记录见 `output/playwright/real-provider-receipt.json`；有余额的授权凭据到位后运行 `scripts/verify-provider.ts` 再更新。

## 相关材料

- 实现入口：`engine.ts`（旧路径：`../packages/core/src/engine.ts`）、`provider.ts`（旧路径：`../packages/core/src/provider.ts`）、`context.ts`（旧路径：`../packages/core/src/context.ts`）、`storage/index.ts`（旧路径：`../apps/server/src/storage/index.ts`）、`tools/index.ts`（旧路径：`../apps/server/src/tools/index.ts`）
- 验证与证据：[DeepSeek Harness 整合与验收](work/deepseek-integration.md)、[开发说明](development.md)、`性能数据`（旧路径：`../output/playwright/performance.json`）
- 学习入口：[知识学习与面试准备](learning.md)
