# Runtime 内核实现与验收

更新：2026-12-03。分支 `codex/runtime-core`，worktree `../.worktrees/HelmHarness/runtime`，基线 `8f2d3e4`。仅修改 `packages/runtime/**` 与本文件；未推送、未发布。

## 目标与授权

交付独立于前端 wire、具体数据库和 Web 框架的单 Agent 运行时：领域类型/端口、工具循环、DeepSeek Chat Completions 适配、取消/审批、上下文压缩，以及受控行为/协议测试。用户已批准持续开发与本地 Git 检查点，不逐批请示；不推送、不发布、不改账户/供应商。

## 提交与回滚

| 提交 | 内容 |
| --- | --- |
| `828d2f7` | 领域类型、事件、错误、Store/Provider/ToolRegistry/Clock 端口与公共导出；仅类型检查 |
| `b2df78e` | Runtime 循环、DeepSeek 适配、工具校验/审批/取消、压缩、测试替身与 26 项受控测试 |
| `bbc9987` | 独立验收反例修复：compact→submit 反向互斥、Store snapshot 外部 activeRun 检查、终态持久化失败不再报 completed；测试增至 29 项 |

回滚点：`git reset --hard 8f2d3e4`（会丢弃本成果）；单独撤销实现用 `git revert b2df78e`，撤销验收修复用 `git revert bbc9987`。所有提交仅在隔离 worktree/本地分支，未推送。

## 实际导出

单一入口 `@helmharness/runtime`（`packages/runtime/src/index.ts`）：

- 领域：`JsonValue/JsonObject`；`HistoryMessage = UserMessage | AssistantMessage | ToolMessage`；`AssistantMessage` 含 `content/reasoning/toolCalls/finishReason`；`SystemMessage` 仅用于模型可见投影；`RunStatus/RunOutcome/RunRecord`；`RuntimeEvent` 与 `StoredRuntimeEvent`；`CompactionCheckpoint/CompactionOutcome`；`RuntimeError/ProviderError`。
- 端口：`Store`（`loadSession/reserveRun/appendEvent`）、`Provider`（`stream`）、`ToolRegistry`（`list/prepare/execute`）、`Clock/IdFactory`。
- 入口：`createRuntime(deps)` / `AgentRuntime`；`createDeepSeekProvider(config)`；`buildModelMessages`、`planCompaction`、`validateToolCalls` 等可复用纯函数。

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
| 协议边界 | Zod 校验流 chunk/assistant 终态；要求 finish_reason、完整 JSON 工具参数 | 7 项 loopback HTTP/SSE 协议测试 |

## 命令与证据

环境：Node 26.14.0（`/Users/liuminxuan/.npm/_npx/467e8368f001f19b/node_modules/node/bin/node`），pnpm 11.7.0，macOS arm64。依赖安装在 `packages/runtime` 自己的 `node_modules` / `pnpm-lock.yaml`，未改根工程。

```bash
cd packages/runtime
PATH=/Users/liuminxuan/.npm/_npx/467e8368f001f19b/node_modules/node/bin:$PATH pnpm install
PATH=... pnpm typecheck   # exit 0
PATH=... pnpm test        # 3 files / 29 tests passed
PATH=... pnpm build       # exit 0，产物 dist/ 不提交
```

- `pnpm typecheck`：`tsc -p tsconfig.json --noEmit`，0 错误。
- `pnpm test`：29/29 通过。3 个文件：`deepseek-provider.test.ts` 7 项、`runtime-run.test.ts` 15 项、`compaction.test.ts` 7 项。
- 独立验收的原始反例文件 `review-races.test.ts`（只读 review-runtime，未修改）已复制为临时文件对本 worktree 源码运行，2/2 通过；运行后临时文件已删除。
- `pnpm build`：`tsc -p tsconfig.build.json` 通过；已用 Node 26 导入 `dist/index.js` 冒烟，`createRuntime`、`createDeepSeekProvider` 均为 function。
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

## 边界与未验证

- **不是真实模型验收**：fixture 只证明协议聚合与 Runtime 行为，不证明 DeepSeek 官方端点的认证、真实 `reasoning_content`、usage、余额或延迟。真实 API 需要另设 origin/预算/授权，本轮未做。
- **不是 SQLite/服务端验收**：Store 端口由内存替身实现；原子 reserve、恢复（标记 interrupted、闭合工具组、过期审批）由后续 SQLite 适配器负责，Runtime 不自动重放外部动作。
- **审批策略的信任边界**：Runtime 依据 `ToolDefinition.requiresApproval` 决定是否审批；服务端定义文件写入/shell 工具时必须设为 `true`。Runtime 不按工具名猜测。
- **取消超时的真实副作用**：工具若完全忽略 `AbortSignal`，Runtime 在 `cancelTimeoutMs` 后仍终结为 `cancelled`；迟到的工具结果被丢弃，但外部副作用是否已发生未知且不伪装撤销。
- **压缩估算**：token 用字符数近似（仅用于“是否缩小”的相对比较），不作为真实 token/费用；阈值可配置。压缩与运行互斥（有活跃 run 时返回 `COMPACTION_BUSY`）。
- **内存保留**：已完成 run 保留在 Runtime 的 `runs`/`requestIndex` 中以支持 `getRun` 与去重，长期进程可后续增加清理策略；不影响当前正确性。
- **模型元数据（脱敏）**：2026-12-03 通过 Agent HUD `list_sessions` 读取本会话自身记录，model=`deepseek-flash`（对应 DeepSeek Account · DeepSeek-V4.1-Flash 的 DSH 标识）；返回结构只有 model/state/steer 等字段，没有 reasoning effort，**effort 未核实**，不声称 low/high。未读取凭据、账户余额或供应商配置。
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
