# @helmharness/runtime

HelmHarness 的独立 Agent 内核。包含领域类型、Store/Provider/ToolRegistry 端口、单 Agent 工具循环、DeepSeek Chat Completions 适配与上下文压缩。

不依赖 React、DSH、Fastify 或具体数据库。DeepSeek 适配使用官方 `openai` SDK（Chat Completions 兼容层），所有外部边界用 Zod / Ajv 校验。

## 命令

需要 Node 26（本机路径见项目 `docs/development.md`）与 pnpm 11：

```bash
pnpm install
pnpm typecheck   # tsc --noEmit
pnpm test        # vitest run
pnpm build       # tsc -p tsconfig.build.json -> dist/
```

## 创建 Runtime

```ts
import { createDeepSeekProvider, createRuntime } from '@helmharness/runtime';

// Provider settings are snapshotted at construction; defaults are explicit.
const provider = createDeepSeekProvider({
  apiKey,
  baseURL,
  reasoningEffort: 'low',   // low | medium | high | max
  maxOutputTokens: 8192,
  thinking: 'enabled',      // enabled | disabled
});

const runtime = createRuntime({
  store,      // Store 端口：SQLite 或测试替身
  provider,
  tools,      // ToolRegistry 端口：本地文件 / shell 等
  config: {
    model: 'deepseek-flash',
    contextWindowTokens: 1_048_576,
    reservedOutputTokens: 8_192,
    contextSafetyMarginTokens: 512,
  },
});

const handle = await runtime.submit({ sessionId, requestId, text });
const outcome = await handle.done; // completed | failed | cancelled | interrupted

runtime.subscribe(({ event, seq }) => {
  // 事件已持久化；这里只做 SSE/UI 发布
});

await runtime.resolveApproval({ approvalId, decision: 'approve' });
await runtime.cancel(runId);          // 传递到 provider / 工具
const compaction = await runtime.compact({ sessionId, requestId });
await compaction.done;
```

服务端适配层的职责：把 `StoredRuntimeEvent` 映射成 wire 事件、把审批/取消命令转给 Runtime、启动时由 Store 适配器恢复未完成运行。Runtime 不会自动重放外部动作。

## 手动压缩请求

正式服务在执行手动压缩的 Hook 和摘要模型前，先由 SQLite 通过 `reserveCompaction` 保存会话与请求编号。重投相同编号只返回原 `compactionId` 与 `duplicate: true`，客户端应刷新会话核对当前活动。重投不占用其他运行的停止按钮。成功、跳过、取消、失败均保留原终态。服务重启时，对已预留却缺少终态的请求补记中断，保留费用未知提示，用户核对后才能决定是否用新编号重新压缩。

分支不会继承父会话的压缩请求编号，删除会话会清理相应记录。旧数据库中只含压缩事件、没有请求编号的操作无法倒推编号。自定义 Store 可不实现这一可选端口，此时去重只在同一个 Runtime 实例内生效。

## 端口约定

- **Store**：`reserveRun` 必须原子地处理 `(sessionId, requestId)` 去重与单会话单活跃 run；`appendEvent` 返回即代表持久化完成，Runtime 之后才发布。适配器负责重启恢复：标记 `interrupted`、闭合不完整工具组、过期审批。
- **会话互斥**：`submit` 会检查本会话的活跃 compaction 与 `loadSession().activeRun`；压缩中提交返回 `COMPACTION_BUSY`，其他 owner 的活跃 run 返回 `SESSION_BUSY`（同 requestId 返回 `owned:false` 的既有身份）。`compact` 也拒绝活跃 run。
- **终态持久化**：`finish` 的终态事件 append 失败时，不发布事件、立即释放内存归属，并以 `failed` + `STORE_FAILURE` 返回；未完成 run 留在 Store 等适配器恢复，不宣布已完成。
- **Provider**：`stream` 输出 `content` / `reasoning` / `usage` 增量，并以唯一 `turn` 终态携带完整 assistant `content`、`reasoning`、`toolCalls`。DeepSeek 适配要求 `finish_reason` 与完整 JSON 工具参数，否则报 `provider_protocol`。
- **请求头隔离**　DeepSeek 适配器只向传输层传递显式 API Key 的 Bearer 认证和 JSON 所需的 `Accept`、`Content-Type`。启用诊断时也不会转发宿主的 `OPENAI_ORG_ID`、`OPENAI_PROJECT_ID` 或 `OPENAI_CUSTOM_HEADERS`。若自定义部署需要附加请求头，可信宿主可显式注入 `fetch`。
- **流结束与重试**　DeepSeek 每次只请求一个候选。每帧的 `choices` 只能为空或含唯一的第 0 项，防止把不同候选的工具和参数拼在一起。协议层允许在线路的 `finish_reason` 后补报用量，适配器须将这些帧处理完再发 `turn`。主答、摘要和记忆都拒绝 `turn` 后的事件。Runtime 与 DeepSeek SDK 默认都不重试，原生 fetch 禁止重定向。网络断开、HTTP 408、5xx 或响应流异常会留下 `error.details.providerOutcome = 'unknown'`，先核对费用和副作用。即便宿主明确提高 `maxProviderRetries`，DeepSeek 适配器也只将收到的 429 拒绝标为可重试。Runtime 收到任何事件后不重发。等待重试时收到用户纠正，会用下一步预算重新构造请求。
- **累计用量**　同一次尝试中的用量是累计快照。适配器、运行时和诊断各自核对整次尝试的快照，兼容的缓存和推理明细可以互补。任意两帧矛盾、总量或分项不合理时，保留合法答复，助手消息的 `usage` 置空，不校准下一步预算。诊断单列冲突。`checkedTokenUsage` 也可用来检查历史单帧。若同一线路帧的两个缓存命中字段互相矛盾，适配器无法给出唯一值，直接按协议错误终止。独立评测的付费保护仍可在看到不一致报告时提前停止。
- **普通回答的结束条件**　无工具调用时，只有 `stop` 进入完成分支。遇到 `length`、`content_filter` 或 `unknown` 时保留消息、用量和结束原因，以 `failed` 和 `INCOMPLETE_RESPONSE` 结束，避免自动重发。支持 `RunRecord.finishReason` 的 Store 还能在跨进程重放同一请求时返回原结束原因。
- **Provider 错误脱敏**：network / unknown 使用固定公开错误消息，不复制 SDK `error.message` 或原始返回体；401/403/429/400/404/422/5xx 既有分类保留。日志/事件只应记录序列化后的错误。
- **DeepSeek 请求参数**：`createDeepSeekProvider` 快照 `reasoningEffort`（默认 `low`）、`maxOutputTokens`（默认 `8192`）与 `thinking`（默认 `enabled`），并以 `reasoning_effort`、`max_tokens`、顶层 `thinking:{type}` 发送；非法值在构造时被 Zod 拒绝。请求携带 tools 时，所有历史 assistant 轮（包括没有工具调用的轮次）的 `reasoning_content` 都会回传；不带 tools 时不回传。
- **ToolRegistry**：`list` 声明 `inputSchema` 与 `requiresApproval`；`prepare` 只做无副作用归一化。Runtime 在副作用前校验工具名、唯一 id、完整 JSON、JSON Schema，持久化 `tool.started`，然后执行。
- **停止与纠正**　`tool.started` 和 `tool.subcall.started` 表示调用意图已落盘。实际执行前还会复查停止、纠正和子调用取消信号。若在此期间失效，保留已有审批决定并写入未执行的错误回执。已进入工具的外部效果仍可能发生。助手消息落盘后、运行提交完成状态前收到停止时，保留消息，运行记为 `cancelled`。
- **事件**：`message.user`、`message.assistant`、`tool.finished` 是完整历史；`assistant.delta` 仅用于流式展示；`run.status` 终态后迟到结果被丢弃。`message.user.requestId?`、`message.assistant.model?/providerId?` 是可选 journal 身份字段，由 Runtime 发射，旧历史无需这些字段。
- **宿主消息来源**：可信宿主可在 `submit` 中设置可选 `origin: { kind: 'automation', label }`；Runtime 校验并快照标签，与原始 `content` 一起持久化。标签仅供展示，Provider、token 估算和压缩仍使用完整正文。HTTP/DSH 等外部适配器不能转发调用者提供的来源；旧消息缺少 `origin` 时保持原文。
- **单次运行的重试限制**。宿主在 `submit` 中指定 `disableProviderRetries: true` 时，本次运行的主答不会由 Runtime 自动重试。限制在提交时固定，不依赖消息来源或请求名，不影响后续普通运行。适配器内部及 SDK 的重试需要宿主另行配置。
- **Compaction**：完整历史保留在 Store，`compaction.completed` 事件携带检查点；模型可见历史 = 摘要 system message + `cutIndex` 之后的最近消息。摘要失败/为空/未缩小/取消都不替换检查点。
- **自动上下文预算**：每次 provider 调用前估算投影 + system instructions + tool schemas，并扣除 `reservedOutputTokens` 与 `contextSafetyMarginTokens`。超预算时在同一 run 内自动压缩一次：只在闭合工具边界切分，更新持久 checkpoint 后用 summary + 近期尾部继续；取消 run 会同时中止摘要。无法缩小/摘要失败/压缩后仍超预算时以 `CONTEXT_BUDGET_EXCEEDED` 失败，不会盲发超限请求或无限重试。
- **自动摘要失败记录**　若无法确认 `compaction.failed` 是否已写入，但仍能保存 `run.status`，终态以 `STORE_FAILURE` 保留压缩编号和摘要错误码。适配器报告请求结果未知时，终态同时保留 `error.details.providerOutcome = 'unknown'`，提醒用户核对用量。发送前被拦截的请求不会触发费用提醒。运行库不会重发摘要或重复写入失败事件。
- **摘要请求预算**：manual 与 auto 共用 `summarizeBounded`；前缀滚动为多个摘要请求，每段都按 `instructions + messages` 校验预算。超大单条消息拆为带续段标记的片段，旧 summary 用 omission 标记限幅，最多 64 段；任何中间失败都不写 checkpoint。
- **token 估算**：ASCII 约 4 字符/token，非 ASCII 每码点至少 1，emoji/符号 2；保守高估中文/emoji，不是精确 tokenizer、账单或 usage。

写文件与 shell 是否逐次审批由 ToolRegistry 的 `requiresApproval` 决定；服务端定义本地工具时必须为这两类工具设为 `true`。

## 压缩后核验原件

宿主通过 `readEvidence` 逐次核准当前会话中已完整读取的文件版本。缺少可承载补充行的授权回执时，命中结果最多给出已授权的路径和从 1 开始的物理行号。按行复核时，本地 `read_file` 的 `offset` 取行号减一。单独读取一份旧稿不会把旧稿变成原件，也无需为旧稿授权。

授权原行只附在符合条件的工具结果中，维持 `[路径, 行号, 原文]`。当这类回执与其他成功读取混在一起时，若有余量，模型还会收到一条定位说明，按倒数第几条工具结果和末尾几行 JSON 指明核验范围。说明不含正文、文件名或摘要值。运行时先保留完整匹配组，再计入提示消耗。同次运行同一压缩边界至多提示一次。已有读取建议或预算不足时可省略说明。

核准的是来源版本。哪一版适用于当前任务仍须依据用户要求判断。来源权限过期后不能继续补回对应原行。撤权不会抹去模型已收到的内容或普通会话历史。详见[来源检查与诊断](../../docs/trace.md)。

## 依赖（锁定）

`openai@7.68.0`、`zod@4.6.7`、`ajv@8.20.0`；开发依赖 `typescript@6.0.3`、`vitest@4.1.11`、`@types/node@26.6.11`。版本记录在 workspace 根 `pnpm-lock.yaml`。
