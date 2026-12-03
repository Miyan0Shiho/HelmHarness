# Runtime 内核实现与验收

更新：2026-12-03。分支 `codex/runtime-core`，worktree `../.worktrees/HelmHarness/runtime`。先 fast-forward 合并主分支 `17c0a233`（含 `efc4e52` 独立审查回归与 `maxOutput 393216` 边界），再在 `packages/runtime/**` 与本文件继续；未推送、未发布、不改根锁文件/清单。

## 目标与授权

交付独立于前端 wire、具体数据库和 Web 框架的单 Agent 运行时：领域类型/端口、工具循环、DeepSeek Chat Completions 适配、取消/审批、上下文压缩，以及受控行为/协议测试。用户已批准持续开发与本地 Git 检查点，不逐批请示；不推送、不发布、不改账户/供应商。

## 提交与回滚

| 提交 | 内容 |
| --- | --- |
| `828d2f7` | 领域类型、事件、错误、Store/Provider/ToolRegistry/Clock 端口与公共导出；仅类型检查 |
| `b2df78e` | Runtime 循环、DeepSeek 适配、工具校验/审批/取消、压缩、测试替身与 26 项受控测试 |
| `bbc9987` | 独立验收反例修复：compact→submit 反向互斥、Store snapshot 外部 activeRun 检查、终态持久化失败不再报 completed；测试增至 29 项 |
| `8e516b0` | 第二组协议验收修复：tools 请求回传全部历史 reasoning_content、显式 reasoning effort/max_tokens/thinking 与默认有界输出；测试增至 32 项 |
| `17c0a233` | 主分支集成（fast-forward 合并）：应用服务边界、SQLite/工具、DSH 前端与 `maxOutput 393216` 边界；本 worktree 未改这些文件 |
| `f30a968` | 自动上下文预算：`contextWindowTokens/reservedOutputTokens/contextSafetyMarginTokens`、投影+system+tools 估算、闭合边界自动压缩、失败明确收尾；测试增至 45 项 |
| `a03ff68` | Provider 错误脱敏：network/unknown 不再持久化原始 SDK `error.message`，用稳定公开错误；新增 fixture secret 反例；测试增至 47 项 |
| `61c9ba9` | 摘要请求预算与多语言估算：分块/滚动摘要、超大单条消息/旧 summary 有界、manual 同检查、旧 checkpoint 保留、保守 CJK/emoji 估算；测试增至 56 项 |
| `6d30ea0` | Journal 身份字段：`message.user.requestId?`、`message.assistant.model?/providerId?`；事件发射点写入，旧 journal 兼容 |

回滚点：`git reset --hard 8f2d3e4`（会丢弃本成果）；单独撤销实现用 `git revert b2df78e`，撤销第一组验收修复用 `git revert bbc9987`，撤销第二组用 `git revert 8e516b0`，撤销自动预算用 `git revert f30a968`（或整体 reset 到 `17c0a233` 仅保留集成）。所有提交仅在隔离 worktree/本地分支，未推送。

## 实际导出

单一入口 `@helmharness/runtime`（`packages/runtime/src/index.ts`）：

- 领域：`JsonValue/JsonObject`；`HistoryMessage = UserMessage | AssistantMessage | ToolMessage`；`AssistantMessage` 含 `content/reasoning/toolCalls/finishReason`；`SystemMessage` 仅用于模型可见投影；`RunStatus/RunOutcome/RunRecord`；`RuntimeEvent` 与 `StoredRuntimeEvent`；`CompactionCheckpoint/CompactionOutcome`；`RuntimeError/ProviderError`。
- 端口：`Store`（`loadSession/reserveRun/appendEvent`）、`Provider`（`stream`）、`ToolRegistry`（`list/prepare/execute`）、`Clock/IdFactory`。
- Journal 身份：`UserMessageEvent.requestId?` 在 `executeRun` 追加 user message 时写 `run.requestId`；`AssistantMessageEvent.model?/providerId?` 在 `consumeProvider` 追加 assistant message 时写 `config.model` 与 `provider.id`。字段可选，旧 fixture/journal 不需字段；SQLite Zod schema 由主协调者同步接受。
- 入口：`createRuntime(deps)` / `AgentRuntime`；`createDeepSeekProvider(config)`；`buildModelMessages`、`planCompaction`（含 `PlanCompactionOptions` 的 `allowEmptyTail/maxRetainedTokens/includeAllReasoning`）、`estimateMessagesTokens`、`estimateToolDefinitionsTokens`、`validateToolCalls` 等可复用纯函数；预算失败使用 `CONTEXT_BUDGET_EXCEEDED`。

关键签名：

```ts
createRuntime({
  store: Store;
  provider: Provider;
  tools: ToolRegistry;
  clock?: Clock;
  ids?: IdFactory;
  config?: {
    model?: string;
    systemPrompt?: string;
    maxSteps?: number;
    cancelTimeoutMs?: number;
    contextWindowTokens?: number;
    reservedOutputTokens?: number;
    contextSafetyMarginTokens?: number;
    compaction?: Partial<CompactionConfig>;
  };
}): AgentRuntime

runtime.submit({ sessionId, requestId, text }): Promise<{
  runId; sessionId; requestId; duplicate; owned;
  done: Promise<RunOutcome>;
}>
runtime.cancel(runId): Promise<RunOutcome>
runtime.resolveApproval({ approvalId, decision: 'approve' | 'deny', reason? }): Promise<void>
runtime.compact({ sessionId, requestId }): Promise<{ compactionId; sessionId; done: Promise<CompactionOutcome> }>
runtime.cancelCompaction(compactionId): Promise<CompactionOutcome>
runtime.subscribe(({ event, seq }) => void): () => void
```

`Store.reserveRun` 返回 `created | existing | busy`；`appendEvent` resolve 即表示持久化。`Provider.stream` 的最后一个 `turn` 事件携带完整 assistant 终态；`ToolDefinition.requiresApproval` 决定是否逐次审批。

## 保障点与实现位置

| 要求 | 实现 | 受控证据 |
| --- | --- | --- |
| requestId 去重 / 单会话单活跃 run | `Store.reserveRun` 原子契约 + Runtime 每会话互斥；重复请求返回同一 runId | 并发同 requestId 只调用一次 provider；第二请求 `SESSION_BUSY` |
| 持久化先于发布 | `appendAndPublish` 先 `await store.appendEvent`，再同步通知 subscriber | trace 断言 persist 早于 publish |
| 完整正文/reasoning/tool_calls | 增量事件 + 终态 `message.assistant` 全量保存 | 消息断言、第二轮回放断言 |
| 工具组校验/闭合后续行 | 运行时 Ajv schema、JSON、名称、组内/历史唯一 id；失败也写 tool 结果；组内逐项闭合 | 5 个坏调用全部变错误结果且下一轮可续行 |
| 开始事件先于副作用 | 审批后先持久化 `tool.started` 再 `execute` | 工具执行时 trace 已含 `persist:tool.started`，不含 `tool.finished` |
| 写/shell 审批与拒绝续行 | `requiresApproval` → `approval.requested`；deny 写明确工具结果 | 批准执行；拒绝零副作用且第二轮看到拒绝结果 |
| 取消传递 | provider `AbortSignal`、工具 `signal`、摘要独立 AbortController | 取消 provider/工具/摘要各一项 |
| 迟到结果不翻转终态 | 终态先置 `terminal`，之后 `appendRunEvent` 丢弃 | 取消后迟到的 provider turn 不产生 assistant 消息 |
| 持久化失败释放内存 | reserve 失败不建内存；首次 append 失败走 `finish` 清理 active | 首持久化失败后同一会话可重新提交 |
| compact 与 submit 双向互斥 | submit 检查活跃 compaction 与 Store snapshot.activeRun；compact 同样检查活跃 run/外部 owner | 压缩中提交 `COMPACTION_BUSY`；外部 activeRun 提交 `SESSION_BUSY` / 同 requestId 返回既有身份 |
| 终态持久化失败 | 不发布未持久化事件、内存归属释放、outcome 改 `failed` + `STORE_FAILURE`，Store 留待恢复 | 注入 completed append 失败：无 completed 事件，outcome failed，snapshot.activeRun 仍在 |
| 压缩 | 事件化检查点；`cutIndex` 必须闭合；只有摘要非空且更小才替换；取消/失败不替换 | 压缩后继续只看到摘要+近期消息，完整历史仍在 |
| 协议边界 | Zod 校验流 chunk/assistant 终态；要求 finish_reason、完整 JSON 工具参数 | 10 项 loopback HTTP/SSE 协议测试 |
| DeepSeek 思维上下文与请求预算 | tools 请求回传全部历史 assistant reasoning_content；默认 low/8192/enabled 并允许快照覆盖；非法配置拒绝 | 连续普通回复→工具请求的请求体断言；默认/自定义/非法参数测试 |
| 自动上下文预算 | 每次 provider 调用前测量投影+system+tools，扣除 reserved output 与 margin；超预算在同一 run 内自动压缩一次 | 低预算 fixture 验证 summary+近期尾部、单步大工具结果、no_shrink、cancel、tool pairing |
| Provider 错误脱敏 | network/unknown 分支使用固定公开消息，不复制 SDK `error.message`/原始错误体；已分类状态保留 | 418 + fixture secret 的 provider 错误与持久 `run.status` 事件均不含 secret |
| Journal 身份重建 | user 事件带 requestId；assistant 事件带 model/providerId；字段可选 | runtime-run 简单任务断言 `requestId=r1`、`model=fixture-model`、`providerId=scripted` |
| 预算失败收尾 | plan 不可用/摘要失败/空摘要/未缩小/压缩后仍超预算 → `CONTEXT_BUDGET_EXCEEDED`，不发超限主请求 | 失败 details 含 reason/估算值；provider 主请求 0 次或仅 1 次摘要请求 |

## 自动上下文预算（f30a968）

- **默认配置依据**：`model: deepseek-flash`、`contextWindowTokens: 1_048_576`、`reservedOutputTokens: 8_192`、`contextSafetyMarginTokens: 512`。前四项与主分支 `apps/server/src/settings.ts` 的默认（`HELMHARNESS_MODEL`、`HELMHARNESS_CONTEXT_WINDOW=1048576`、`HELMHARNESS_MAX_OUTPUT_TOKENS=8192`）对齐；Provider 的 `maxOutputTokens` 上限沿用主分支已验证的 `393216`。服务端应显式传入 `settings.contextWindow` 与 `settings.maxOutputTokens`，Runtime 不读取全局设置。
- **测量**：`estimateMessagesTokens(projection, { includeAllReasoning: tools.length > 0 })` + `estimateTokens(systemPrompt)` + `estimateToolDefinitionsTokens(tools)`，要求不超过 `contextWindowTokens - reservedOutputTokens - contextSafetyMarginTokens`。投影包含 checkpoint 的 summary system message。
- **估算器**：ASCII 约 4 字符/token；每个非 ASCII 码点至少 1 token，emoji/符号码点 2 token。该规则对中文和 emoji 故意偏高，牺牲部分窗口利用率换取安全边界；它不是 tokenizer、账单或精确 usage。
- **规划**：只在 `findClosedBoundaries` 的闭合边界切分，不切开 open tool group；优先保留近期尾部；当近期尾部本身过大时，`allowEmptyTail` 允许切到最新闭合边界（可能到历史末尾），把单个超大工具结果纳入摘要，完整历史仍在 Store。
- **所有权与取消**：自动压缩是当前 run 的内部步骤，使用 `run.abort`，不注册独立 compaction owner、不新建 Runtime；取消 run 会同时中止摘要。`submit` 被活跃 run 阻断，`compact` 被活跃 run 拒绝，审批仍由同一 Runtime 处理。
- **摘要请求也受限**：`summarizeBounded` 把待压缩前缀滚成多个摘要请求；每个请求都按 `instructionTokens + messages` 校验，不超过 `contextWindow - reservedOutput - margin`。单条超大 user/assistant 消息拆分为带续段标记的片段；已有大 summary 在请求中使用带 `earlier summary omitted` 标记的有界摘录；最多 64 个摘要片段，超限明确失败。manual 与 auto 共用同一路径，工具结果仍按 `maxToolResultChars` 截断并标记。
- **成功**：持久化 `compaction.started/completed` 与绝对 `cutIndex` 检查点；下一次 provider 调用使用 summary + 保留尾部继续。检查点只在全部摘要片段成功后才写入；取消/中间失败保留旧 checkpoint。
- **失败**：plan 不可用 → `compaction.skipped` + `CONTEXT_BUDGET_EXCEEDED(compaction_unavailable)`；摘要预算无法容纳哪怕最小请求 → `summary_budget`（provider 0 次）；摘要 provider 失败 → `compaction.failed` + `summary_failed`；空摘要/未缩小 → `compaction.skipped` + `empty_summary/no_shrink`；压缩已成功但投影仍超预算 → `still_over`。每次检查最多一次自动尝试，摘要片段最多 64 段，不无限重试、不盲发超限请求；completed 检查点保留供后续使用。
- **证据**：`context-budget.test.ts` 14 项，覆盖 summary+近期尾部继续、单步大工具结果端切、no_shrink、取消、open tool group、system+tools 计数、摘要 provider 失败、summary_budget、still_over、超大单条消息分块、已有大 summary 有界、manual 中间失败保留旧 checkpoint、自动中间失败保留旧 checkpoint、默认/非法配置。独立复核的 `independent-budget.test.ts` 已复制进本 worktree，1/1 通过；`estimate.test.ts` 3 项覆盖 ASCII/中文/emoji 混合。

## 命令与证据

环境：Node 26.14.0（`/Users/liuminxuan/.npm/_npx/467e8368f001f19b/node_modules/node/bin/node`），pnpm 11.7.0，macOS arm64。合并后依赖由 workspace 根锁文件管理；本轮未修改根 `package.json` / `pnpm-lock.yaml`。执行约定：

```bash
cd <runtime-worktree>
PATH=... pnpm --filter @helmharness/runtime typecheck   # exit 0
PATH=... pnpm --filter @helmharness/runtime test        # 8 files / 56 tests passed
PATH=... pnpm --filter @helmharness/runtime build        # exit 0，dist/ 不提交
python3 scripts/check_repository.py                     # 通过
```

- `typecheck`：`tsc -p tsconfig.json --noEmit`，0 错误。
- `test`：56/56 通过。8 个文件：`deepseek-provider.test.ts` 12 项、`runtime-run.test.ts` 15 项、`compaction.test.ts` 7 项、`context-budget.test.ts` 14 项、`estimate.test.ts` 3 项、`independent-budget.test.ts` 1 项、`review-races.test.ts` 2 项、`review-provider.test.ts` 2 项。独立复核文件已复制进本 worktree；本轮未修改其断言。
- `build`：`tsc -p tsconfig.build.json` 通过；已用 Node 26 导入 `dist/index.js` 冒烟，`createRuntime`、`createDeepSeekProvider` 均为 function。
- 测试全部只使用 loopback HTTP/SSE fixture（`127.0.0.1` 随机端口）与内存 Store/Provider/ToolRegistry 替身；未读取任何凭据，未调用真实/付费模型。

## 独立验收反例修复（bbc9987）

复核方在 `review-runtime` 检出 `b2df78e`，给出两个行为反例；本轮在相同所有权内修复：

1. **compact→submit 反向互斥**
   - 修复前：压缩进行中时，同一会话的新 `submit` 仍会创建新 run，形成压缩与运行交叉维护。
   - 修复：`submit` 在会话锁内依次检查本实例活跃 run、本实例活跃 compaction（抛 `COMPACTION_BUSY`），再读取 `Store.loadSession(sessionId).activeRun`。非终态 activeRun 若属于本实例则不遮蔽、若由其他 owner 创建则：同 requestId 返回 `duplicate:true, owned:false` 的既有身份，不同 requestId 抛 `SESSION_BUSY`。`compact` 同样检查 snapshot.activeRun，避免跨实例交叉。
   - 为减少重复读取，新 run 复用同一 session lock 下取得的 snapshot 作为初始历史，并把已持久化的 user message 追加到本地副本后再进入循环。
   - 证据：`compaction.test.ts` 的 “rejects a new submission while the same session is compacting”；`runtime-run.test.ts` 的 “treats an active run reported by the store as foreign ownership”；复核方临时测试 2/2 通过。
2. **终态事件持久化失败不再报 completed**
   - 修复前：`finish` 吞掉终态 `run.status` 的 append 失败，仍以原 `completed` resolve。
   - 修复：终态 append 失败时保留内存清理，但把该 run 的状态改为 `failed`，以 `STORE_FAILURE` resolve，details 记录 `intendedStatus`、`storeError`、`intendedErrorCode`；不发布未持久化事件，Store 中的未完成 run 留给适配器恢复。服务端若在恢复前重试，同会话会得到 `SESSION_BUSY`。
   - 证据：`runtime-run.test.ts` 的 “reports STORE_FAILURE and leaves the store run recoverable when the terminal event fails”；原有首次持久化失败测试与正常完成测试仍通过。

## 第二组协议验收修复（8e516b0）

复核方在同一 review-runtime 检出运行两项 loopback SDK 反例；本轮按 [DeepSeek Thinking Mode 官方文档](https://api-docs.deepseek.com/guides/thinking_mode/) 修正：

1. **tools 请求必须回传全部历史 reasoning_content**
   - 官方文档明确：请求携带 `tools` 时，所有历史轮次的 `reasoning_content` 都要回传，包括没有工具调用的普通 assistant 轮；不携带 `tools` 时不需要回传（即使传入也会被忽略）。
   - 修复：`toWireMessage` 接收 `includeReasoning = request.tools.length > 0`，对所有 reasoning 非空的 assistant 历史轮附加 `reasoning_content`；无 tools 的摘要请求不附加。
   - 测试标准同步修正：旧测试把普通 assistant 轮的 reasoning 写成“must not be replayed”，已改为应回传；新增连续两个普通回复后再发起工具请求的 loopback 请求体断言，以及无 tools 不回传的反向断言。
   - 证据：`deepseek-provider.test.ts` 的 “replays reasoning_content for every previous assistant turn when tools are present”“replays consecutive normal assistant reasoning before a tool request”“does not replay reasoning_content when the request has no tools”；复核方 `review-provider.test.ts` 2/2 通过。
2. **显式 reasoning effort、输出上限与 thinking 控制**
   - 官方默认 thinking 开启且 effort=high，不能依赖默认。
   - `createDeepSeekProvider` 新增并快照：`reasoningEffort`（默认 `low`；接受 `low|medium|high|max`）、`maxOutputTokens`（默认 `8192`，Zod 要求正整数且 ≤393216）、`thinking`（默认 `enabled`；`enabled|disabled`）。非法值在构造时被 Zod 拒绝。
   - 出站请求实际发送 `reasoning_effort`、`max_tokens` 与顶层 `thinking:{type}`；后者是当前 OpenAI Node SDK 类型未包含的 DeepSeek wire 扩展，由已校验配置经 `Object.assign` 加入，不使用未经校验的 `as unknown`。
   - 证据：默认值与自定义值均通过 loopback 请求体断言，非法值构造失败；复核方 `review-provider.test.ts` 的 effort/max_tokens 断言通过。
3. **Provider 错误脱敏（a03ff68）**
   - 兼容服务可能把请求 URL、header 或密钥原文回显到 SDK `error.message`；network 与 unknown 分支原先把它拼进 `ProviderError.message`，会被 `serializeError` 持久化到 `run.status`。
   - 修复：`provider_network` 使用固定 `Provider connection failed`；未知 APIError 使用 `Provider returned an unrecognized error`（只保留数字 status）；最终 fallback 使用 `Provider request failed`。不再复制原始 `error.message`。401/403/429/400/404/422/5xx 既有分类保持不变。
   - 证据：`deepseek-provider.test.ts` 新增两项 loopback 反例——status 418 的错误体带 fixture secret 时，直接 `ProviderError` 与 Runtime `run.status` 事件、`RunOutcome`、`RunRecord` 的 JSON 都不包含 secret；provider 测试增至 12 项。

## 边界与未验证

- **不是真实模型验收**：fixture 只证明协议聚合与 Runtime 行为，不证明 DeepSeek 官方端点的认证、真实 `reasoning_content`、thinking 控制、usage、余额或延迟。真实 API 需要另设 origin/预算/授权，本轮未做；默认/自定义请求参数已由 loopback 请求体证明“真实过线”，但未证明官方接受。
- **不是 SQLite/服务端验收**：Store 端口由内存替身实现；原子 reserve、恢复（标记 interrupted、闭合工具组、过期审批）由后续 SQLite 适配器负责，Runtime 不自动重放外部动作。
- **审批策略的信任边界**：Runtime 依据 `ToolDefinition.requiresApproval` 决定是否审批；服务端定义文件写入/shell 工具时必须设为 `true`。Runtime 不按工具名猜测。
- **取消超时的真实副作用**：工具若完全忽略 `AbortSignal`，Runtime 在 `cancelTimeoutMs` 后仍终结为 `cancelled`；迟到的工具结果被丢弃，但外部副作用是否已发生未知且不伪装撤销。
- **压缩与预算估算**：token 使用保守多语言近似（ASCII 约 4 字符/token；每个非 ASCII 码点至少 1；emoji/符号 2），故意高估中文与 emoji，牺牲部分窗口利用率。它不是 provider tokenizer、账单或精确 usage，实际费用仍需真实 usage 数据。手动 `compact` 与运行互斥（有活跃 run 时返回 `COMPACTION_BUSY`）；自动压缩是 run 内部步骤，不注册独立 compaction。
- **摘要分块边界**：摘要请求按 `instructionTokens + messages` 逐段校验；单条超大消息拆为带续段标记的片段，已有大 summary 在请求中用带 omission 标记的有界摘录，最多 64 段。工具结果仍按 `maxToolResultChars` 截断并标记。Provider 返回的最终摘要本身不做二次截断：若过大，auto 走 `no_shrink/still_over` 失败，manual 走 shrink 检查；旧 checkpoint 保留。该策略覆盖请求预算，不等同于精确摘要质量或无损压缩。
- **未验证/增强项**：未用真实 tokenizer 校准估算误差；未调用真实模型验证分块摘要的语义质量；摘要输出未做二次摘要/截断；这些不改变本轮“请求不超预算、失败明确、旧 checkpoint 不提前覆盖”的受控结论。
- **服务端接线边界**：Runtime 不读取 `settings.contextWindow`；服务端必须把 `settings.contextWindow` 与 `settings.maxOutputTokens` 分别传给 `RuntimeConfig.contextWindowTokens` 与 `reservedOutputTokens`，否则会使用 Runtime 默认值（1,048,576 / 8,192）。本轮只改 Runtime，未改服务端。
- **Journal 字段接线**：Runtime 已发射 `requestId/model/providerId`，但当前主分支 SQLite `RuntimeEventSchema` 仍是 strict；主协调者需同步接受这三个可选字段后才能持久化新事件。Runtime 侧字段可选，旧 journal 不受影响。
- **Provider 错误脱敏边界**：401/403/429/400/404/422/5xx 仍是稳定分类；network/unknown 不再透出原始 SDK message。Provider 返回体的其他内容（例如自定义 error body）不会被持久化，但运维若自行记录底层 SDK 对象仍可能泄露，项目日志应只记录序列化后的 `SerializedError`。
- **服务端余量校验**：现有 `ProviderSettings` 只保证 `maxOutputTokens < contextWindow`；Runtime 还要求 `contextWindowTokens > reservedOutputTokens + contextSafetyMarginTokens`（默认余量 512）。服务端接线需保证该条件，否则 `createRuntime` 抛 `INVALID_INPUT`；这是有意的失败早于请求。
- **内存保留**：已完成 run 保留在 Runtime 的 `runs`/`requestIndex` 中以支持 `getRun` 与去重，长期进程可后续增加清理策略；不影响当前正确性。
- **模型元数据（脱敏）**：2026-12-03 通过 Agent HUD `list_sessions` 读取本会话自身记录（self=true），model=`deepseek-flash`（对应 DeepSeek Account · DeepSeek-V4.1-Flash 的 DSH 标识）；返回结构只有 model/state/steer 等字段，没有 reasoning effort，**本会话模型 effort 未核实**，不声称 low/high。Provider 的 `reasoningEffort` 默认 `low` 是出站请求参数快照，不等同于本会话模型实际思考强度，两者分开记录。未读取凭据、账户余额或供应商配置。
- **终态持久化失败后**：Runtime 内存归属立即释放，但 Store 仍保留未完成 run；下一条同会话 submit 会因 `snapshot.activeRun` 返回 `SESSION_BUSY`，直到适配器按约定恢复（标记 interrupted / 闭合工具组 / 过期审批）。这是有意的“数据库留给恢复”，不是静默重放。

## 可复用工程建议（供主 Codex 审阅）

1. **运行状态单一所有者**：HTTP/SSE 只转发命令、订阅已持久化事件；审批、取消、工具配对和终态都由 Runtime 维护，避免路由与循环各存一份状态。
2. **端口契约写进类型**：`reserveRun` 的三态返回、`appendEvent` 的“resolve 即持久”、Provider 唯一终态 turn，比口头约定更容易让 SQLite/provider 适配器并行接入。
3. **持久化先于发布**：先 `appendEvent` 再通知订阅者，UI 断线重连只依赖 Store，不需要补发内存事件。
4. **终态先置位再清理**：迟到 provider/tool 结果在写入前被终态守卫丢弃；取消超时也保持内存所有权释放，避免“慢工具永久占用会话”。
5. **工具校验前置**：JSON 完整性、Ajv schema、名称、组内/历史唯一 id 全部在审批和 `tool.started` 之前；坏调用也写 tool 结果，让模型能自我纠正并续行。
6. **压缩事件化**：检查点作为不可变事件写入，完整历史不删；只有摘要非空且实际缩小才替换，失败/取消保留原投影，测试能直接断言。
7. **测试替身围绕外部行为**：HTTP/SSE fixture 断言真实请求体与流式聚合；内存 Store 注入持久化失败；断言 provider 调用次数、工具执行次数、事件顺序和续行内容，而不是只测内部函数。
8. **避免 `as unknown`**：SDK 未声明的 `reasoning_content` 从已校验的领域字符串构造为 wire 扩展；响应 chunk 用 Zod 解析，类型断言不进入数据路径。
9. **预算守卫放在循环入口**：每次 provider 调用前统一测量 projection/system/tools 并扣除输出与余量；自动压缩复用同一 run 的 AbortSignal 与 compaction 规划/检查点，取消和所有权不分裂。
10. **超预算的失败要可诊断**：错误 details 固定记录 reason、窗口、reserved、margin、input/projection/tool 估算；摘要失败同时保留 provider code。这样 UI/日志能区分“历史太大”“工具 schema 太大”“摘要失败”“压缩后仍超”。
11. **摘要也要做请求预算**：分块/滚动摘要，单条超大消息用续段标记拆分，旧 summary 用 omission 标记限幅；每块都按与主请求相同的保守估算校验，避免“修好了主请求、摘要请求仍超窗”。
12. **估算器按语言保守**：ASCII/中文/emoji 分别计费单位，宁可高估窗口占用也不把 UTF-16 长度当 token；在文档和 UI 中明确它是安全边界而非精确用量/费用。
