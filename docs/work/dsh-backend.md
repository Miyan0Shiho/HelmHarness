# DSH 生产 wire 适配

更新：2026-12-03。工作树 `../.worktrees/HelmHarness/dsh-backend`，分支 `codex/dsh-backend`，输入提交 `17c0a23`，成果提交 `c5a6bad`（实现）、`c551fe0`（持久身份字段修正）、`3c1ed66`（终态部分正文保留），本文件随后单独提交。依赖已由主仓库 `ae681a0`（Runtime 事件身份）、`0bbc702`/`6a5a8ba`（SQLite 可选字段）、`b3d4edd`（服务/适配整合）落地。

本文件为历史归档记录（v0.4.0 Phase 7 已移除旧版 DSH 前端与 `apps/server/src/dsh/`、`apps/web/server/backend.ts` 适配层）。当前产品状态见[当前工作](current.md)，模块边界见[架构](../../ARCHITECTURE.md)，运行命令见[开发说明](../development.md)。

## 目标与范围

在 `apps/server/src/dsh/` 实现 `createDshBackend(service: HarnessService)`，让真实 DSH Web 前端通过冻结的 `HarnessService` 操作连接到独立本地内核。适配层只做三件事：

1. 把服务操作（Session、事件、提交、取消、审批）暴露为 DSH 的 RPC 和逻辑流。
2. 把持久化的 `StoredRuntimeEvent` 日志确定性投影为 DSH Session wire 事件。
3. 把服务错误映射为明确的 wire 错误；不伪造成功。

适配层不创建 Runtime、不打开 SQLite、不访问 provider、不直接调用工具，也不 import `apps/web/server/fixture-backend.ts`。生产路径中唯一的执行入口是传入的 `HarnessService`。

## 交付物

| 文件 | 作用 |
| --- | --- |
| `apps/server/src/dsh/backend.ts` | `createDshBackend`、RPC 分发、follow/control/workspace/`$events` 流、审批转发 |
| `apps/server/src/dsh/session-state.ts` | 单 Session 的确定性 wire 投影、assistant live stream、投影值与摘要 |
| `apps/server/src/dsh/payload.ts` | 外部 `unknown` 的 Zod 结构验证与 `{ args }` 信封解包 |
| `apps/server/src/dsh/wire-types.ts` | 与上游 `4b399c39` 对齐的结构化 wire 类型、`DshBackendFailure` |
| `apps/server/src/dsh/index.ts` | 对外入口与类型导出 |
| `apps/server/tests/dsh-backend.test.ts` | 严格 fake `HarnessService` 的协议测试（18 项） |

## 设计要点

### 单一服务边界

所有持久操作都走 `HarnessService`：`createSession`、`listSessions`、`getSession`、`events`、`submit`、`cancel`、`approve`、`subscribe`。适配层只缓存可重建的 wire 投影。服务重启后，`events(afterSeq)` 重新回放即可重建；缓存不是事实来源。

### wire seq 的确定性派生

Store 的持久事件 seq 从 1 开始，而 DSH wire seq 要求从 0 开始且连续。适配层按服务返回的完整事件顺序重放，每映射出一个 DSH 事件就分配下一个 wire seq。映射只依赖当前事件和此前事件，不依赖后续事件，因此已发送前缀的 seq 在追加新事件后保持不变。

一个 domain 事件映射为多个 DSH 事件的情况：

| domain 事件 | DSH 事件 |
| --- | --- |
| `run.status` running（首次提交） | `turn/start` |
| `message.user` | `user/message`（`surfaceOp: append`） |
| `assistant.delta` | 仅 live frame；不产生 durable 事件 |
| `message.assistant` | `assistant/message`（含 `stream`，`surfaceOp: append`），随后 committed end frame |
| `tool.started` 或缺失 start 的 `tool.finished` | `tool/call` |
| `tool.finished` | `tool/result`（`surfaceOp: append`，`sourceEventSeqs` 指向对应 `tool/call`） |
| 首次需要 step 的 assistant/tool 事件 | `step/start` |
| 后续 assistant message 前 / 终态 | `step/end` |
| `run.status` 终态 | `turn/end`（completed / error / aborted / interrupted） |
| `approval.requested/resolved` | durable 侧不生成 turn 事件；进入控制状态和 `$events` |
| `compaction.*` | 当前不投影 |

终态映射：`completed` → `{kind:'completed'}`；`failed` → `{kind:'error', error:{message,code}}`；`cancelled` → `{kind:'aborted', reason:{kind:'user'}}`；`interrupted` → `{kind:'interrupted'}`。因此取消、失败和崩溃恢复都不会让 turn 永远停在 running。

### 持久身份字段

DSH 客户端的乐观输入靠 user message 的 `source.rpcId` 对齐，历史消息的模型身份也不能随当前设置漂移。适配层从**持久事件本身**读取主协调新增的向后兼容可选字段：

- `message.user.requestId?: string` → wire `user/message.data.source = {kind:'user', rpcId}`；缺失时只发 `{kind:'user'}`。
- `message.assistant.model?: string`、`message.assistant.providerId?: string` → wire assistant `message.source = {kind:'model', provider, model}`；任一缺失用固定 `'unknown'` 补齐。

读取方式是本地 Zod `safeParse(record.event)`，只校验这三个可选字段，不使用 `any` 或双重断言；非法/缺失字段一律走固定 fallback。投影**不再**读取 `service.settings()` 的当前模型，也不再读取 `session/prompt` 的进程内 requestId。因此同一 journal 在新 Backend 实例、设置改变或 REST/直接 `service.submit` 提交后重建，records 保持逐字节一致。

进程内的 `expectRequestId`/`bindRequestId` 仍保留，只服务于 native 客户端请求交接，不参与 durable 投影，也不会补写已投影记录。等主协调把 Runtime/SQLite 字段合并后，新事件自然携带身份；旧事件继续使用 fallback，不需要迁移或重写历史。

### assistant live stream

`assistant.delta` 的 content/reasoning 被映射为 DSH `StreamChunk`：

- 首次出现某通道时先发 `block-start`，再发 `text-delta` / `reasoning-delta`。
- 每个 frame 的 `revision` 单调加一；`index` 是 attempt 内从 0 开始的密集位置。
- attempt id 使用 `sessionId:attemptNumber`，`startedAfterSeq` 是 attempt 开始前的最后一个 durable wire seq。
- `message.assistant` 提交前补齐所有 `block-end`，durable `assistant/message` 携带与 live frame 完全一致的 `stream`；随后发 `end`，`outcome.seq` 等于该 durable 事件 seq。
- 失败或取消时没有 durable assistant message，attempt 以 `abandoned` 结束，再关 step / turn。

重连时，未提交的 attempt 会从 durable delta 事件重建：snapshot 的 `assistantStream` 携带当前 `revision`、`activeAttempt.stream` 和 `nextIndex`。客户端据此恢复 transient 行，后续 chunk 从相同 index 继续。

### 终态部分正文

取消、失败或中断可能在 `assistant.delta` 已持久化、但模型尚未提交 `message.assistant` 时到达。此前只发 `abandoned` end 并结束 step/turn，客户端会把已经显示的 transient 行移除，刷新后也没有 durable 记录。现在按上游 `assistant/message.interrupted` 语义处理：

1. 如果当前 attempt 已有可见的 reasoning/text 块，先补齐 `block-end`（stream 与 live frame 保持同一组 chunk）。
2. 生成 wire-only 的 `assistant/message`：`surfaceOp: 'append'`、`interrupted: true`、只含已交付的 reasoning/text 块、不含 tool-call（provider port 只在 terminal turn 给出工具参数，不会把半参数当工具）、`source` 固定为 provider/model `unknown`（delta 事件没有持久模型身份）。
3. 发 `end`，`outcome = {kind:'committed', eventType:'assistant/message', seq}`；随后 `step/end` 与原始 `turn/end`（aborted/error/interrupted）。
4. 该消息不写入 Runtime 消息历史；同一 journal 在新 Backend 重建时由相同 delta + 终态确定性重放。
5. 取消前没有任何 delta 时不生成消息，只保留 `turn/start`、`user/message`、`turn/end`。

失败/中断同样保留部分正文并标记为 interrupted 消息；没有改用 `assistant/attempt`，因为当前共享 `AssistantStreamFrame` 的 end `eventType` 只声明 `assistant/message`，而 `wire-types.ts` 由主协调维护、本分支按要求不覆盖。若后续把 shared 类型扩为 `assistant/message | assistant/attempt`，可改为 log-only attempt settlement，而不改变已投影 message 的可见方案。

### follow：先订阅，再回放

`session/follow` 的顺序：

1. 在 Session 投影上注册事件/frame 监听。
2. 从 `service.events(afterSeq)` 拉取并应用完整日志。
3. 发送 snapshot（`header.version = 3`、`cursor`、`records`、`projections`、`assistantStream`）。
4. 发送 cursor 之后的 wire 事件；只发送 `revision > snapshot.revision` 的 frame。
5. 切换到 live。

因此回放期间追加的事件要么进入 snapshot，要么在切换后发送，不会重复或留洞。缓冲事件只用于覆盖切换窗口，最终以 wire seq 去重。测试覆盖“回放中追加”和“中途断开后重连继续 attempt”。

snapshot 目前发送完整日志（`hasMore: false`），忽略 `maxMessages`/`turnWindow`。这是首版边界；大数据量时应改为 message 对齐窗口，并用 `session/page` 补齐历史。

### 审批

- 服务事件 `approval.requested` 会创建 approval flow；`$events` 以真实 Remote waterfall 帧下发：`{type:'waterfall', event:'approval/request', eventId, agentId: sessionId, request:{toolName, callId, reason}}`。`agentId` 使用 session id，让客户端按 Session 建立 agent scope。
- 客户端通过 `$events/result` 回传 `allowed-once` / `rejected`（或 `next`），适配层调用 `service.approve({approvalId, decision})`。所有客户端都收到同一 flow；第一个有效结果生效，其余客户端收到 `cancel`。`next`/拒绝且无其他客户端时按 fail-closed 拒绝。
- 额外提供 `session/approve`（适配层扩展，不属于上游 Session RPC）用于直接验证 `service.approve` 透传。
- `session/control` 的 baseline 额外携带 `approvals` 数组（上游 baseline 只有 `projections`；客户端会忽略未知字段）。原生 UI 的审批卡走 `$events` waterfall，控制流只是可观察状态。
- 浏览器中的审批 UI 尚未验收；见“未验证边界”。

### control、workspace 与全局事件

- `session/control`：baseline 包含每个 Session 的 `{asOfSeq, values}`，之后在投影值变化时发送 `{type:'projection', sessionId, seq, changes}`。支持断线重连 baseline。
- `workspace/follow`：Workspace 由 Session 的 `cwd` 派生（默认 Workspace 始终存在），baseline 为上游 `{items, archivedSessionIds, pinnedSessionIds}`；Session 创建或活动后发送 `upsert`。没有独立 Workspace registry，因此 `workspace/create` 明确不支持；`workspace/list` 是适配层补充的 unary 查询。
- `$events`：先发 `{type:'ready', clientId, host:{home}}`，随后转发 `api-session/added`、`api-session/activity`、`api-session/status`、`api-session/error`，以及审批 waterfall/cancel。打开 `$events` 时会从 `getSession().approvals` 补发仍在等待的审批。
- `session/projections`、`session/state`、`session/wait`、`session/page`/`session/events`、`session/modelCatalog` 均按上游请求形状实现。`state.queue` 在无活跃运行时为 `null`，有活跃运行时为空数组（当前没有队列实现）。

### 模型目录

`session/modelCatalog` 只返回 `service.settings()` 中已配置的模型，不向 provider 或网络查询。未配置 API key 时返回 `session/provider-credentials-unavailable`，消息明确要求先配置 key。由于当前只有 DeepSeek 兼容适配器，provider id 固定为 `deepseek`；reasoning efforts 来自设置模型的 `low|high|max` 枚举，默认值来自已保存设置。

### 错误与 payload

- 所有 unary/stream payload 先解包 `{ args: { request } }`（也接受直接 `{request}` 和单元素 `args` 数组），再用具名 Zod schema 验证；失败返回 `gateway/bad-request` 并带截断后的 issues。
- 未知 unary/stream 方法返回 `gateway/unimplemented`，不返回空成功。
- `ServiceFailure` 映射：`SESSION_NOT_FOUND → session/not-found`、`WORKSPACE_INVALID → workspace/invalid-path`、`SESSION_BUSY → session/agent-busy`、`SERVICE_CLOSED → gateway/service-unavailable`、`MODEL_NOT_CONFIGURED → session/provider-credentials-unavailable`、其余 → `gateway/internal`。
- 跨包错误实例不能依赖 `instanceof`：真实 service 与适配层可能来自不同模块实例，因此同时按结构化 `code` 识别（见 `errorCodeOf`）。
- 权限投影只发布 `workspace-write`，没有复制 fixture 的 `danger-full-access`；当前工具策略本身也不提供无限制模式。

## 与 apps/web 的整合

返回对象与 `FrontendBackend` 结构一致（`call` / `openStream`）。错误类不同，因此 `createDshBackend` 接受可选的 `failure` 工厂，把适配层失败转成 Web 的 `BackendFailure`，让 `wireError` 保留 code/message/details：

```ts
import { createDshBackend } from '../../server/src/dsh/index.ts'
import { BackendFailure, type FrontendBackend } from './backend.ts'

const backend: FrontendBackend = createDshBackend(service, {
  failure: (code, message, details) => new BackendFailure(code, message, details),
})
```

若主协调选择不改 `apps/web`，也可以用一个 5 行包装层达到同样效果。`createDshBackend` 的默认失败类仍是 `DshBackendFailure`，供不依赖 Web 包的调用方使用。

## 验证

在本工作树用隔离 Node 26.14.0（`/Users/liuminxuan/.npm/_npx/467e8368f001f19b/node_modules/node/bin` 加入 `PATH`）执行：

| 命令 | 结果 |
| --- | --- |
| `pnpm --dir apps/server typecheck` | 通过 |
| `pnpm --dir apps/server test` | 51 项通过（33 项既有 + 18 项新增 DSH 协议测试） |
| `pnpm typecheck`（先 `pnpm --dir apps/web install --frozen-lockfile`） | 通过（runtime、server、web） |
| `pnpm test` | 通过（runtime 构建 + 全 workspace 测试） |
| `git diff --cached --check` | 通过 |

新增测试覆盖：

- 未知识别/坏 payload/图片内容被拒绝；`session/create/list/prompt/cancel` 真实调用 fake `HarnessService`。
- follow snapshot 形状（version 3、id、cwd、records、cursor、projections、assistantStream）。
- durable 顺序 `turn/start → user/message → step/start → assistant/message → tool/call → tool/result → step/end → turn/end`，wire seq 连续。
- reasoning、工具、usage、committed end 的 `outcome.seq`、stream 与 live chunk 一致。
- 失败与取消的 turn/end、`running=false`；有正文 delta 时保留 `assistant/message.interrupted`，无 delta 时不会凭空生成消息。
- 审批 waterfall、`$events/result`、`session/approve`、control baseline 中的 approvals。
- 历史重建：新 follow 的 records 与已发送 durable 记录逐字节一致。
- 同一 journal 在新 Backend 实例、修改 settings 的模型后，records 仍逐字节相等；新字段缺失时 user source 无 `rpcId`、assistant source 为固定 `unknown/unknown`。
- 直接 `service.submit`（不经过 `session/prompt`）仍能把持久 `requestId` 投影到 wire；进程内 pending requestId 不会泄漏进缺失字段的旧事件。
- 回放中追加事件只出现一次；中途断开后重连 snapshot 带 activeAttempt，并继续 index/revision。
- 订阅清理、pagination、workspace baseline/upsert、`$events` added/activity、control projection 更新。
- Web `BackendFailure` 工厂保留 wire code。

另外用**真实**主仓库 `apps/server/src/service.ts`、真实 Runtime、真实 SQLite 和脚本 provider 做了四次一次性 smoke（脚本在 `/tmp`，不提交、不进入仓库检查）。主仓库已合入 `ae681a0`（事件身份字段）、`0bbc702`/`6a5a8ba`（SQLite 可选字段）与 `b3d4edd`（服务/适配整合）：

1. 文本回合：durable `turn/start,user/message,step/start,assistant/message,step/end,turn/end`；wire seq 0–5；8 个 live frame（revision 1–8）；终态 completed；`state.running=false`；provider 只调用 1 次。
2. 工具与审批：`write_file` 触发真实审批；`$events` waterfall 收到 `write_file`/`call-write-1`；`$events/result` `allowed-once` 经 `service.approve` 放行后真实写文件；durable 序列含 `tool/call`、`tool/result`、第二个 step 和终态 completed；文件内容为批准内容；provider 调用 2 次。
3. 持久身份与跨设置重建：真实 Runtime 写出的 user message source 为 `{kind:'user',rpcId:'persisted-real-req'}`，assistant source 为 `{kind:'model',provider:'scripted',model:'deepseek-flash'}`；dispose 后把 settings 模型改为 `deepseek-changed`，新 Backend 重建的完整 records 与旧 Backend 逐字节相等。
4. 取消部分正文：真实 slow provider 先交付 `hello ` 与 `world!`，`session/cancel` 后 durable 为 `turn/start,user/message,step/start,assistant/message,step/end,turn/end`；assistant/message 为 `interrupted:true`、正文 `hello world!`、无工具调用、source 为 `unknown/unknown`；end `committed` 指向该消息 seq；turn/end 仍为 `aborted/user`；改 settings 后新 Backend 重建 records 逐字节相等。

这四次 smoke 证明适配层能与真实服务/Runtime/工具/身份字段/取消部分正文闭环协作，但不等于浏览器产品验收。尤其是工具 smoke 只在服务层成功；原生浏览器整合中写工具前文件尚未生成，已捕获失败快照，不能宣称浏览器工具通过。

## 未验证边界

- **原生浏览器中的 DSH UI 未验收**。主协调负责浏览器会话；本工作树没有启动整合后的 Web host。审批卡、输入框、会话列表、模型选择器、workspace 行的实际渲染与交互仍需真实浏览器操作证据。
- **默认 waterfall 在未装 ui-approval 的 REST 前端会被自动拒绝（浏览器实测，主已修）**。客户端收到 `$events` 的 `approval/request` 后无人 claim，返回 `next`；旧适配层 fail-closed 将其映射为 deny，用户尚未点击审批就结束。主协调已在整合分支加入 `DshBackendOptions.approvalTransport: 'rest' | 'waterfall'`（默认 `rest`，waterfall 显式 opt-in），本分支按约定不重做审批。REST 审批路径的真实浏览器结果归主协调；本分支不覆盖该文件。
- **审批 UI 的 agent scope 未在浏览器核实**。适配层用 `agentId = sessionId` 发送 waterfall；客户端理论上会 `retainAgentScope` 并在该 Session 注册审批卡。若浏览器显示不出审批卡，应报告为协议/身份缺口，而不是把服务端 waterfall 成功当作 UI 验收。
- **依赖已落地，本分支未合并整套 main**。主仓库已合入 `ae681a0` 与 SQLite 可选字段；本工作树仍以旧 Runtime 类型编译，用本地 Zod 读取事件顶层字段。真实 smoke 用主仓库代码验证了字段消费与重建一致性。旧事件仍走 `{kind:'user'}` 与 provider/model `unknown` fallback，不重写历史。
- **字段位置已确认在事件顶层**。`ae681a0` 将 `requestId` 放在 `UserMessageEvent`、`model/providerId` 放在 `AssistantMessageEvent`，与本分支 `record.event.*` 的 Zod schema 一致；若未来移动字段才需要改 schema。
- **未接真实模型 API**。所有验证使用 fake `HarnessService` 或脚本 provider；没有读取凭据、没有付费请求。
- **未验证 `session/wait`、`observeEvent`、`observeProjections` 在原生 UI 的实际调用路径**。实现了协议形状，但当前 Web 包是否使用这些入口未逐项核对。

## 明确 unsupported / 已知缺口

| 端点或行为 | 现状 |
| --- | --- |
| `session/updateQueue` | 未实现（没有队列）；显式 `gateway/unimplemented` |
| `session/attachment`、image/file prompt | 文本 only；附件请求显式 `session/attachment-invalid` |
| `session/steer` | 显式 `session/steer-unavailable`；当前 submit 只能开新 turn |
| subagent Session address | `subagent/not-found`；不暴露子 Session 日志 |
| `workspace/create` | 显式 unsupported；Workspace 由 cwd 派生 |
| `workspace/rename/delete/archive/pin` | 未实现 |
| `session/selectModel`、`session/rename`、`session/fork`、`session/search` | 未实现；未在分发中伪装成功 |
| `settings/describe` | 返回 no-document；其他 settings 读写在 DSH settings 文档之外，未接入 |
| `markRead`/`acknowledge`/`commands/list`/`skills/list`/`agentPresets/list` | 未实现 |
| compaction 事件 | 不投影为 DSH 事件；压缩后的历史仍可从 Runtime checkpoint 继续 |
| follow 历史窗口 | 全量发送，忽略 `maxMessages`/`turnWindow` |
| 工具参数流 | provider port 只在 terminal turn 给出 tool calls，因此没有 `tool-call-delta` live frame；durable assistant message 仍含 tool-call block |
| 悬空工具调用 | turn 结束时若日志中工具调用没有 result，适配层补发 wire-only 错误结果（不写入持久库），避免 UI 永远停在进行中 |

## 工程实践可复用建议

1. **日志到 wire 的投影先保证“前缀稳定”**：只依赖当前及以前事件分配 seq，并用“新连接 snapshot 与旧连接已发送记录逐字节相同”作为回归测试。比事后重排 seq 可靠。
2. **订阅先于回放，再按 cursor/revision 去重**：durable 事件用 wire seq，transient assistant frame 用独立 revision；两者分别设基线，能同时避免丢洞和重复。
3. **跨包错误按 code 识别，不按 instanceof**：真实服务实现和适配层可能来自不同模块实例；测试 fake 与服务同实例会掩盖这个问题。真实服务 smoke 已暴露并修正一次。
4. **fixture 只做 wire 形状参考**：生产适配层不 import fixture，也不复制其 `danger-full-access` 权限投影；共享的只有上游公开的 wire 词汇。
5. **UI 验收与适配层验收分开**：服务端 waterfall/ durable 事件正确，不等于浏览器审批卡可见；报告时必须区分服务证据与浏览器证据。
6. **持久身份必须由写入方落盘**：主协调已决定在 Runtime 事件上增加 `requestId`/`model`/`providerId`。适配层只读持久字段、旧值固定 fallback，避免了“进程内 pending 映射让 live 与重放不同”的隐蔽非确定性；若字段位置或命名变化，只改 Zod schema，不复制第二套身份表。

## 接续条件

- 代码提交：`c5a6bad`（实现）、`c551fe0`（持久身份修正）、`3c1ed66`（终态部分正文保留）；本文件随后单独提交。
- 输入：`17c0a23`；分支 `codex/dsh-backend`；不推送。
- 主协调整合时优先在 `apps/web/server/` 加生产 backend 装配（见上文 factory 片段），再用真实浏览器验收审批、取消、工具与重连。
- 若发现浏览器协议缺口，保留本适配层的服务证据，明确记录客户端期望与当前帧差异，不把缺口包装成已通过。

## 本批工程实践改进建议待 Codex 审阅

本节只提炼本批真实浏览器、服务整合与测试反例暴露出的可复用做法，供主协调独立审阅和按项目范围采纳。不改 skill、全局规则、插件缓存或代码，也不宣称全局技能已修改。每条按“适用触发 → 结构/流程机制 → 验证证据 → 既有 engineering-practice 落点”组织。

### 1. 终态验收必须覆盖 reload / 新 follow 重建

- **适用触发**：流式对话出现 stop、cancel、failed、interrupted，或 UI 只显示“已停止”而正文可能依赖 transient 行。
- **结构/流程机制**：把终态验收固定为“live 观察终态 → reload 或新 follow → 对比重建 records”三步；同时断言 durable partial 正文、interrupted 标记、end committed seq 和原始 turn/end 原因。截图/records 作为证据，不以即时页面作为唯一结论。
- **验证证据**：cancel-before / cancel-restored 截图；停止 SLOW 后可见正文从前 2 处到 reload 后 4 处保留；3c1ed66 的真实 Runtime slow-provider smoke 得到 `assistant/message(interrupted:true)`、正文 `hello world!`、end committed、turn/end aborted、`REBUILD_EQUAL true`；dsh 反例覆盖有 delta 与无 delta 两种取消。
- **既有 skill 落点**：`engineering-practice:task-verification` 的“关键用户路径与状态行为 / 证据设计”环节，增加“终态后重建”检查项。

### 2. 真实付费 API 预检预算与来源门禁

- **适用触发**：任何准备调用真实模型/外部付费 API 的验证，尤其是本地假后端已通过、只剩真实调用时。
- **结构/流程机制**：先运行独立预检脚本，显式记录请求数、请求字节、输出上限、重试次数和允许的官方 origin；任一上限不符即拒绝执行；脚本只能输出计划与证据，实际付费调用另设人工确认门。禁止自动重试和隐式 fallback 到其他 origin。
- **验证证据**：真实 API 脚本已准备为 4 请求 / 16k 字节 / 512 输出 / 0 重试 / 官方 origin 门禁；付费确认仍待用户，尚未发真实请求。该脚本可作为后续同类调用的模板。
- **既有 skill 落点**：`engineering-practice:task-verification` 的“验证方案与证据缺口 / 外部范围确认”环节，把预算与 origin 预检列为真实调用的前置条件。

### 3. 异步等待按身份或持久游标断言，不用“元素存在”断言

- **适用触发**：异步新建会话、审批、流式追加后，旧 UI 控件或旧条目仍短暂留在页面。
- **结构/流程机制**：等待并断言新的 active ID、消息 ID、approval ID 或 durable wire seq 发生变化；禁止用“按钮存在/文本出现”作为完成条件。为旧控件仍存在的窗口补一个负向或竞态用例，证明等待条件不会提前满足。
- **验证证据**：异步新建测试曾因旧审批按钮仍在页面而提前通过，改为等待 active ID 改变后修复；该失败模式已在本批真实浏览器路径中复现并纠正。
- **既有 skill 落点**：`engineering-practice:task-verification` 的“关键路径与状态行为 / 失败复现”环节，加入“身份键控断言”规则。

### 4. 传输边界要同时测精确路由与双向事件契约

- **适用触发**：Fastify/HTTP/SSE/WS 适配层、REST 与 wire 双栈、服务端与客户端各自解析事件名。
- **结构/流程机制**：路由表使用精确 path + method，避免 REST 前缀吞掉更长端点；SSE 客户端同时接受命名事件与默认 `onmessage`；服务端与 fixture 共享配置来源。为前缀碰撞和命名事件各加一个负向/双形态测试。
- **验证证据**：Fastify REST 前缀误吞 `/api/settings/describe` 已改为精确路由；SSE 发送 `event:record` 而客户端只收 `onmessage` 已改为两种都收；生产准入 HTTP/WS 与 117 项单元行为另有证据。
- **既有 skill 落点**：`engineering-practice:engineering-constraints` 的“模块边界 / 接口不变量”环节，把路由精确性和事件命名双向契约列为可执行检查。

### 5. 异步状态不变量：固定窗口合并 + 会话身份守卫

- **适用触发**：连续 token 高频合并、trailing debounce；切换 Session 时旧 HTTP 请求仍在途中。
- **结构/流程机制**：流合并改为有最大延迟的固定窗口，避免连续 token 让 trailing 定时器永不触发；异步响应携带 Session 身份/世代，回写前校验当前 Session，丢弃过期响应。补“连续 token 仍按时合并”和“切换中途旧响应不覆盖新会话”的竞态测试。
- **验证证据**：trailing debounce 被连续 token 饿死已改为固定窗口合并；native 会话切换时旧 HTTP 返回回写已加会话身份守卫。
- **既有 skill 落点**：`engineering-practice:engineering-constraints` 的“并发规则 / 状态不变量”环节，把窗口上限和世代校验写成运行时约束与竞态用例。

### 6. 维护门禁覆盖 fixture 漂移、AST 违规变体与子进程失败清理

- **适用触发**：测试 fixture 的 demo/configured 状态、架构规则门禁、测试启动子进程或外部命令。
- **结构/流程机制**：fixture 的配置状态从同一服务配置源派生，避免与真实服务分叉；AST 架构门禁同时跑违规变体，证明规则确实会拦截；每个子进程放入 try/finally 生命周期，启动失败路径也执行回收，并保留失败用例。全部纳入标准 check 流程，而不是一次性人工检查。
- **验证证据**：control fixture 曾 demo 但 configured=false 造成假状态，已对齐实际服务；根架构 AST + 违规变体门禁已落地；测试子进程启动失败 finally 回收已落地。
- **既有 skill 落点**：`engineering-practice:engineering-maintenance` 的“自动化 / 失败处理 / 清理漂移”环节，把 fixture 同源、违规变体和子进程清理作为维护门禁的一部分。
