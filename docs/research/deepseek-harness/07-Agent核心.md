# 07 Agent 核心与可靠性

> 迁入说明（2026-12-02）：本文保留原研究日期和固定源码基线。文中的 TimeHelm 需求、纯管理 super agent、多 Agent 及日历结论属于原项目背景，不作为本项目要求。当前范围以[单 Agent Harness 产品说明](../../product.md)为准。

基线 `0.2.3-alpha.2` / `4b399c39a6d1479cd84ca591b4d7c88e24d38a96`；本篇静态阅读，未执行测试。[证据说明](README.md)。

## 已确认的核心结构

**源码确认：**[`ReactLoopAgent`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/agent-loop/src/agent.ts#L111) 拥有 inbox、turn/step 驱动及取消状态。驱动在 turn 和 step 边界追加事件，工具结果写入 `tool/result`，最终写 `turn/end`；请求组装有 `request/context` 记录。[turn](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/agent-loop/src/agent.ts#L323) · [请求](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/agent-loop/src/agent.ts#L603)。

**源码确认：**[`inbox.ts`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/agent-loop/src/inbox.ts#L20) 以持久化的 `agent/inbox/spliced` 事件投影队列；驱动可将输入安排到目标步或轮。存在事件并不单独证明同步写盘成功、崩溃后精确一次或外部业务动作幂等。

**源码确认：**[`send` / `followup` / `steer` / `inject`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/agent-loop/src/agent.ts#L168)：followup 加到下一轮并唤醒；steer 加到下一步并唤醒；inject 加到下一步但不唤醒。取消默认清空 inbox，除非显式 `keepInbox`；即使队列清理失败，`finally` 仍中止活动 phase。已中止活动期间到达的唤醒输入归入下一轮。step 失败时 `ToolCallRecovery` 尝试补写未结算工具结果，最后写 step/end 和 turn/end；补写也失败时抛出聚合错误。[turn 失败路径](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/agent-loop/src/agent.ts#L357)。

**源码确认：**界面经 Session Controller 发送时选择 `agent.steer` 或 `agent.followup`；用户停止路径显式调用 `agent.cancel({kind:'user'}, {keepInbox:true})`，所以界面停止不应套用核心方法的默认清空队列行为。[发送](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/api/session-controller/src/commands.ts#L334) · [停止](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/api/session-controller/src/commands.ts#L528)。

**源码确认：**`SessionCommands.prompt` 按 requestId 检查已接纳请求；验证附件与模型图片能力、接纳附件并再次检查 Agent 身份后入队。异常处理中再次检查 requestId，已接纳则返回成功，降低传输重试造成的重复输入；这不覆盖工具远端副作用。[prompt 准入](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/api/session-controller/src/commands.ts#L316)。

**源码确认：**[`step`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/agent-loop/src/agent.ts#L431) 刷新系统与运行上下文、写入用户消息并构造模型请求；模型流经 `agent/assistant-stream` 发布，正常结束写 `assistant/message`，取消时尽可能保留已生成内容并标记 interrupted，其他失败写 `assistant/attempt`。错误可经 `agent/request-error` 策略决定重试。完成的 assistant 消息含工具块时调用 `tools.execute`，附加上下文排入下一步；无工具块时结束该轮。模型返回完成和所有工具/整轮完成是不同事件。

**源码确认：**[`executeToolBatch`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/tools/src/batch.ts#L50) 对 parallel 使用有界滚动池，对 exclusive 形成屏障；分发前可重新分类。取消后等待已启动调用结束，并为未分发项生成有序的取消结果。已发生的外部副作用不会因为信号而自动撤销。

**源码确认：**[`subagent` 服务](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/subagent/subagent/src/index.ts#L1) 抽象 provider、激活、父子树发现和消息能力；进程内、fork、ACP 是不同 provider。存在该接口不等于项目级任务调度、权限隔离和长期报告已经实现。

**源码确认：**模型侧 [tool-subagent](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/subagent/tool-subagent/src/index.ts#L272) 取得父 Agent、派生委派选项并以 `delivery: 'parent'` 启动 activation；[manager](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/subagent/subagent/src/manager.ts#L332) 在异步切换前捕获父策略、解析子 Agent 深度和配置，再建立 child Session 与目录。结束通知面向父方；模型侧提示允许结束当前轮次等待结果，不要求睡眠轮询。祖先中断验证调用方身份并以 `keepInbox:true` 取消子 Agent。[中断](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/subagent/subagent/src/manager.ts#L191)。

**文档描述：**[jobs 契约](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/jobs/jobs/README.zh.md) 按 Agent 会话隔离后台任务，输出为有界环，观察者读取不消耗模型游标；结算可通知 Agent。须同时组合提供者和控制器，缺控制器时启动失败。随附进程内实现随 Host 退出消失；保存生命周期事件不等于恢复正在运行的进程。

```mermaid
flowchart TD
 I[用户输入] --> Q[持久 inbox 事件]
 Q --> T[Turn 与 Step 驱动]
 T --> M[上下文与模型请求]
 M --> B[工具批次或回复]
 B --> E[结果与会话事件]
 E --> T
```

## 六个验收路径的研究状态

| 路径 | 已知 | 未完成 |
| --- | --- | --- |
| 发消息并回答 | inbox、turn、step、请求事件已定位 | UI→RPC→持久化→增量展示的逐调用链 |
| 工具调用及结果 | loop 写入 `tool/result`，工具 pipeline 与 batch 分离 | guard、审批、工具输出和持久写盘边界 |
| 多工具并行及失败/取消 | bounded pool、exclusive 屏障、取消后 drain | 个别失败如何投影及相关测试运行 |
| 创建子 Agent | 服务及不同 provider 已定位 | 回传、父会话接续、取消传播逐路径 |
| 后台任务、补充指令、停止 | inbox 和 jobs 目录已定位 | 跨进程后台生命周期和输入接纳时点 |
| 应用中断恢复 | 上游文档描述通过追加 interrupted closer 结束旧轮次 | 具体配置、调用链与幂等实测 |

## 持久化和崩溃恢复

**文档描述：**[`session-persistence`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/session/session-persistence/README.zh.md) 的通用契约区分 `append` 被接受和 `flush` 持久屏障；一个进程内写句柄排他。恢复时不继续未闭合轮次，而是追加合成工具结果、`step/end` 和 `turn/end {interrupted}`。持久工具调用未发现结果会标为 `TOOL_OUTCOME_UNKNOWN`，提示核实副作用；未持久调用标为 `TOOL_NOT_STARTED`。这些修复不能证明远端副作用是否发生。

**文档描述：**[`session-persistence-jsonl`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/session/session-persistence-jsonl/README.zh.md) 的已完成追加会 `fsync`，读取时处理尾部撕裂和损坏，使用进程间锁；SQLite provider 的实现及实际 desktop 默认组合仍需核对。不同提供者的持久性不能混同，也不能以通用 `append` 接口推断 JSONL 的 `fsync` 语义。

会话日志、附件、派生索引和界面状态的路径与恢复边界见[数据持久化与恢复](20-数据持久化与恢复.md)。

## 工具审批与执行隔离

**源码与文档：**工具每一步先解析作用域和已准入工具集；schema 暴露、实际执行和 guard 是不同层。`tools/pre-execute` 给出 allow/deny/ask；单调 guard 可拒绝，后续监听器不能重新允许；分发前再次检查取消。`ask` 没有审批服务或 Agent 时返回 `APPROVAL_UNAVAILABLE`，拒绝和取消分别有错误码，不能自动放行；执行后 `tools/post-execute` 可处理结果。[pipeline](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/tools/src/pipeline.ts#L187) · [工具说明](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/tools/README.zh.md)。

**文档描述：**`ctx.tools.restrict` 收窄 Agent 继承的工具，但作用域内注册另有可见规则；只隐藏 schema 不是安全边界，最终 executor 和文件/子进程 provider 仍应强制授权。base 组合注册本地 sandbox、sandbox-policy、shell sandbox 和 user-approval，并提供 read-only、workspace-write、danger-full-access 预设；各 OS 后端能力和该次实际配置须单独验证。[组合](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/bundle/base/cordis.patch.yml#L246)。

## 定时与通知

**文档描述：**[schedule](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/schedule/schedule/README.zh.md) 管理一次、周期、日历和 cron/rrule 指令，可投递已有会话、首次创建后复用、每次新建会话。任务配置可跨重启保存，投递时 Host 必须运行；恢复时重复任务只补最近一次错过时点。投递先入 inbox 并等待 Session flush，再保存回执和下次发生时点；崩溃可能发生在独立提交之间并造成重复，业务动作需要幂等。JSON 后端的任务配置路径是 `$DSH_HOME/storages/schedule.json`，具体由存储后端配置决定。默认 Desktop 未开启该能力，见 [Desktop 说明](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/apps/desktop/README.zh.md)。

**数据路径：**[`resolveDshHome`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/util/home-paths/src/index.ts#L125) 指明默认 `~/.dsh`，可由 `DSH_HOME` 覆盖，支持 config/data/state/cache/backup 分类。各具体 session、凭据和日志路径仍需逐个 provider 查证，不能假定所有业务数据必定位于单一路径。

**相关测试：**源码库包含 agent-loop、batch、worktree 等测试；本机 Node 版本低于声明范围，且源码目录不在可写根，故未运行测试或安装依赖。不能把源代码路径或测试存在等同于运行可靠性验证。
