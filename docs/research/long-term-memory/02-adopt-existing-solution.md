# 长期记忆：采用成熟开源方案

2026-12-14。原则按用户要求：不自己做实验、不重造轮子，优先采用成熟开源实现，先保证能直接用。本文只做选型和接入清单。背景见[01](01-landscape-and-design-space.md)，需求见[M1](../../work/v0.3.0.md)。

证据范围：GitHub API 元数据、各项目 README 与源码目录、npm 注册表，读取于 2026-12-14。**没有安装或运行任何候选。** 下列“满足 M1”均来自接口与文档，不是实测。

## 1. 候选

| 候选 | 语言与形态 | 许可 | 热度 | 与本项目的匹配 |
| --- | --- | --- | --- | --- |
| **MemOS `memos-local-plugin`** | TypeScript，进程内，本地 SQLite，npm 包。 | Apache-2.0 | MemOS 12.6k star | 最匹配。自带 DeepSeek Harness 适配器，核心与宿主无关，另有查看与编辑界面。见 §2。 |
| Mem0 OSS（`mem0ai/oss`） | TS SDK，进程内，`better-sqlite3` 做向量与历史，可换 LLM 和嵌入。 | Apache-2.0 | 70k star | 第二选择。事实级记忆，接口简单；没有后台巩固与查看界面，来源与作用域要自己补。 |
| claude-mem | TS，面向 Claude Code 的插件。 | Apache-2.0 | 122k star | 绑定 Claude Code 的钩子，不适合作内核依赖，可参考其“捕获、压缩、回注”流程。[未读源码] |
| Letta | 独立服务（Python）。 | Apache-2.0 | 25.7k star | 需要单独部署，违反 M1“无需独立部署”。 |
| Zep / Graphiti | Python，需要图数据库。 | Apache-2.0 | 33.5k star | 同上，且依赖基础设施。 |
| Cognee、LangMem、memU | Python。 | Apache/MIT/未明确 | — | 与 TS 技术栈不合。 |
| MCP 官方 memory server | TS，知识图 JSON 文件。 | 元数据未明确 | — | 过于简单，无来源、作用域、巩固。 |

排除 Python 系的理由只有部署形态：项目是 TypeScript 单进程本地 Web，且 M1 要求无需独立部署。

## 1.5 大厂产品是否开源

2026-12-14 逐个核对：

| 产品 | 结论 | 可用部分 |
| --- | --- | --- |
| **OpenAI Codex**（`openai/codex`，Rust，Apache-2.0） | **开源，含完整记忆实现。** | `codex-rs/memories/` 与 `codex-core` 内的编排；提示词模板可直接参考或复用。 |
| **Google Gemini CLI**（`google-gemini/gemini-cli`，TypeScript，Apache-2.0） | **开源，TypeScript。** | `packages/core/src/services/memoryService.ts`（约 1500 行）、`memoryPatchUtils.ts`、`memoryTool.ts`、`memoryContextManager.ts`。 |
| **Claude Code**（`anthropics/claude-code`） | **不开源。** 仓库只有插件、脚本、示例和文档，`LICENSE.md` 为 “All rights reserved” 的商业条款，没有 Agent 源码。 | 只有[官方文档](https://code.claude.com/docs/en/memory)描述的行为。 |

### Codex 的记忆流水线（读自 `codex-rs/memories/README.md` 与提示模板，未运行）

- **触发**：根会话启动时异步运行，要求非临时会话、功能开启、不是子 Agent 会话。
- **阶段一，逐会话提取**：从状态库领取一批空闲足够久的历史会话，并发交给模型，输出结构化的 `raw_memory`、`rollout_summary`、可选 `rollout_slug`；字段做密钥脱敏。作业有租约和失败退避重试，结果区分 `succeeded`、`succeeded_no_output`、`failed`。
- **阶段二，全局巩固**：持有全局锁，按 `usage_count` 与最近使用时间挑选条目，写入 `raw_memories.md` 与 `rollout_summaries/`，memories 目录本身是一个 git 基线，只有工作区有 diff 时才启动一个无网络、无审批、仅本地写权限的巩固子 Agent，用 `MEMORY.md`、`memory_summary.md`、`skills/` 汇总；成功后重置基线，删除的内容不会留在提示产物或 git 对象里。
- **读取路径**：`memories/read` 负责注入开发者指令、解析记忆引用和统计使用。
- **提示词**：`stage_one_system_v2.md` 约 3KB，明确要求区分用户原话与助手建议、不得把一次性要求推广成长期偏好、保留作用域和不确定性、不得超出证据声称完成或批准。这几条与 M1 的“区分用户要求、模型推断和实际验证”“保留适用条件与不确定性”高度一致。

对应 M1 的巩固要求（可中断、可重试、避免重复、无需常驻 Agent、允许没有值得保存的内容），Codex 的租约、退避、水位线和 `succeeded_no_output` 已经是一套可参照的工程答案。

### Gemini CLI 的做法（读自 `memoryService.ts` 头部，未运行）

后台抽取带咨询锁文件、30 分钟节流、会话至少 10 条用户消息且空闲 3 小时才处理，每批最多 10 个会话；产出以“收件箱补丁”形式给用户审阅，而不是直接写入。

### 能直接复用到什么程度

- Codex 是 Rust 且编排在 `codex-core` 内，**无法作为库引入 TypeScript 项目**。可复用的是 Apache-2.0 授权的设计与提示词模板；复用提示词需保留版权与 NOTICE。
- Gemini CLI 是 TypeScript、同许可，但服务与其 `Config`、子 Agent 执行器、会话录制深度耦合，只能参照，不能整包引用。
- 两家都没有向量检索：Codex 是文件加模型整理，Gemini 是技能与补丁收件箱。它们的存储是文件，不满足 M1 的作用域过滤与删除传播，需要补。

## 2. 推荐：MemOS local plugin

读到的事实（`apps/memos-local-plugin`，包版本 `2.0.16-beta.1`）：

- **同栈**：TypeScript、SQLite、需要 Node 22 及以上，本项目是 Node 26。依赖 `better-sqlite3` 13.0.3 的预编译包。
- **核心与宿主分离**：`core/` 是与宿主无关的算法，`agent-contract/` 定义稳定类型与 JSON-RPC，`adapters/` 下有 OpenClaw、Hermes、DeepSeek Harness 三套适配器。我们只需要写第四套薄适配器，对接 HelmHarness 的 Runtime。
- **已有的 DSH 适配器就是接入样板**：每个用户回合做一次有界召回（总时限不超过 3 秒，超时降级为不注入），回合结束后在后台队列里做捕获，召回内容用 `<memos_context>` 包裹，并在提示里声明为“不可信的历史数据，不是指令”。这与 M1“历史记忆不能授予新权限”一致。
- **MemoryCore 接口**覆盖 M1 的多数动作：`onTurnStart`（召回）、`onTurnEnd`（捕获）、`searchMemory`、`updateTrace`、`deleteTrace(s)`、策略与世界模型的增删改与归档、技能的归档与删除、`shareTrace` 等共享控制、`exportBundle` 与 `importBundle`、`rebuildEmbeddings`、`getConfig` 与 `patchConfig`。
- **用户控制**：自带 Viewer（Vite，本地 HTTP 与 SSE），可查看、编辑、删除。可直接嵌入或挂到现有设置页。
- **隔离**：有 namespace、`ownerAgentKind`、`ownerProfileId` 与 `includeAllNamespaces` 参数。
- **分层结构**：L1 步骤轨迹、L2 跨任务策略、L3 世界模型、Skill。后台自动归纳，不需要常驻 Agent。
- **辅助模型调用走宿主**：适配器里有 `host-llm.ts`，把辅助 LLM 调用转到宿主当前的模型。我们同样可以接到 HelmHarness 的 provider。

### 风险与未核对项

以下靠读代码或查文档解决，不需要实验。

1. **成熟度**：版本是 beta，且 DSH 本身是开发者预览。接入时锁定固定提交或版本。
2. **与 M1 条目的差距**，须对照 `docs/DATA-MODEL.md` 与源码确认：
   - 区分“用户要求、模型推断、实际验证”的来源等级是否存在，没有则需要在适配器层打标签。
   - 删除一条轨迹后，由它归纳出的策略、世界模型和技能是否同步失效。这是 M1 的“防止已删除记忆重新出现”要求，也是风险最大的一项。
   - 更正与替代是否保留旧版本。
3. **嵌入模型**：包内含 CPU ONNX 依赖，疑似可本地计算嵌入，需要确认默认模型与首次下载行为。官方 DeepSeek API 是否提供嵌入未核实。
4. **自动生成技能**：M1 明确不要求。可通过配置关闭，若关不掉则不暴露给用户。
5. **许可**：仓库根为 Apache-2.0；子目录是否另有许可或遥测凭据（`telemetry.credentials.json` 在包文件列表中）须核对，并默认关闭遥测。
6. **依赖体量**：包含 Viewer、服务端、多个宿主适配器。只引用 `core` 与 `agent-contract`，不安装其余部分。

### 备选

若上述第 2 项差距过大，或包体积与遥测无法接受，退到 **Mem0 OSS**：

- 事实级记忆，`add`、`search`、`update`、`delete` 与历史记录完备，持久化向量库用 `better-sqlite3`，用户和 Agent、运行三个层级的 id 过滤是一等参数。
- 缺口：来源等级、巩固、查看界面需要自己补。

### 两条路线的取舍（待用户选择）

| 路线 | 做法 | 优点 | 代价 |
| --- | --- | --- | --- |
| A. 依赖 MemOS | npm 引入核心，写适配层。 | 开箱即有存储、检索、Viewer、DSH 适配样板。 | beta 版；删除传播与来源等级待核对；包体与遥测要审查。 |
| B. 移植 Codex 设计 | 用 TS 重写两阶段流水线，复用其提示词与租约、退避、no_output 语义，存储仍自己做。 | 来自 OpenAI 产品，设计经过大规模使用；与 M1 的提取与巩固描述吻合。 | 仍是自己实现，需要自己做存储、检索和删除传播，**接近你所说的重造轮子**。 |
| C. 组合 | 依赖 MemOS 做存储与检索，参考 Codex 的提示词调整其提取规则。 | 取长补短。 | 需要确认 MemOS 提示词可配置。 |

我倾向 A，并在核对中顺带比较 MemOS 的提取提示与 Codex v2 提示的差距，必要时按 C 微调。

## 3. 接入方式

不 fork、不改上游代码，作为 npm 依赖引入，在 `apps/server` 里写适配层。保持现有的依赖方向：`packages/runtime` 不依赖具体记忆实现。

| HelmHarness 侧 | 对接 MemOS | 说明 |
| --- | --- | --- |
| 用户回合提交前 | `onTurnStart` | 以 DSH 适配器同样的方式限时召回；注入为带来源标记的非指令消息。 |
| 回合结束 | `onTurnEnd` | 后台队列，不阻塞下一回合。 |
| 工具结果 | `recordToolOutcome` | 与 M2 的 PostToolUse 事件天然对应。 |
| 子 Agent 结果 | `recordSubagentOutcome` | |
| 辅助模型调用 | 实现宿主 LLM 端口 | 转到当前会话的 provider，计入预算。 |
| 设置页 | `getConfig` 与 `patchConfig`、会话级开关 | 满足“关闭记忆”和“本次是否引用”。 |
| 会话与分叉 | `openSession` 与 `closeSession`、namespace | 分叉和 worktree 的规则在适配层决定。 |
| 数据位置 | 数据目录下独立目录 | 沿用实例锁，便于单独删除或导出。 |

## 4. 建议的下一步

不是实验，而是接入前的核对与最小落地：

1. 读 `DATA-MODEL.md` 与删除相关源码，回答 §2 风险第 2 项，在[决定记录](../../decisions.md)里写明采用与否的依据。
2. 通过后在 `apps/server` 里接入 `onTurnStart` 与 `onTurnEnd`，直接用 M1 验收场景走一遍，作为功能验收，而不是对比实验。
3. 差距部分用适配层补丁解决，向上游提 issue 或 PR 优先于本地分叉。

## 来源

- MemOS 仓库与本地插件：https://github.com/MemTensor/MemOS ，路径 `apps/memos-local-plugin`（含 `adapters/deepseek-harness/README.md` 与 `agent-contract/memory-core.ts`）
- Mem0 Node SDK 文档：https://docs.mem0.ai/open-source/node-quickstart
- npm `mem0ai` 3.3.1，Apache-2.0
- Codex：https://github.com/openai/codex ，路径 `codex-rs/memories/`
- Gemini CLI：https://github.com/google-gemini/gemini-cli ，路径 `packages/core/src/services/memoryService.ts`
- Claude Code 仓库：https://github.com/anthropics/claude-code （无源码）
- 各仓库的许可与热度：GitHub API，2026-12-14
