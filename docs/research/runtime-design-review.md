# 运行机制研究与风险核对

日期：2026-12-02。用途：供主负责人实现工具调用、会话运行与上下文压缩时使用。

输入为当前产品说明、技术栈、架构，以及迁入研究中的 Agent 核心、持久化、模型接入专题。本报告不改变这些决定。DeepSeek Harness 参考源码为 `4b399c39a6d1479cd84ca591b4d7c88e24d38a96`，本轮只读核对，未复制实现。

证据范围为官方资料、固定源码和配置存在性检查。下面的实现与测试建议尚未在 HelmHarness 中验证，未调用真实模型，未输出密钥。本文是独立研究交付，入口与状态文件由主负责人整合。

## 优先处理的返工风险

| 风险 | 对实现的影响 | 建议 |
| --- | --- | --- |
| 只保存 assistant 的正文与工具调用 | DeepSeek thinking 模式所需的 `reasoning_content` 在重放时丢失，下一次请求可能被拒绝 | 持久消息与适配器显式保留该字段及提供方来源，增量展示与完整消息分别处理 |
| 把流式参数的一个可解析前缀视为完整调用 | JSON 后续仍可变化，连接也可能被截断；提前执行会产生错误副作用 | 完成流式聚合、确认终止、解析与校验后才分发工具 |
| 工具执行前只更新内存或缓冲日志 | 工具可能已执行，重启后却没有 started 记录 | 对调用开始记录完成持久提交，再进入实际工具执行点 |
| 只用一个内存 busy 标志处理单会话并发 | 重复请求、多标签页、取消与手动压缩交错时破坏状态；多进程启动还会误修复另一实例的工作 | 单会话统一运行入口、持久请求身份、实例写所有权与短事务共同保护 |
| 直接覆盖或裁剪原始消息做压缩 | 完整历史、重启重放和问题追踪无法恢复 | 原始历史保留，单独保存上下文检查点与当前投影版本 |
| 工具配对只按数量计算 | 错误或重复的 `tool_call_id` 仍可能被判断为数量闭合 | 边界检查使用调用身份集合，并在请求投影前复核完整对应关系 |

固定源码的原生 DeepSeek 适配器使用 Anthropic Messages 子集，不是本项目首版选定的 Chat Completions 协议。其状态、检查点和重放思想可参考，请求字段与流事件必须按所选协议实现。[固定 wire 定义](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/llm/llm-deepseek/src/wire-types.ts#L1-L41)。

## OpenAI 兼容流式工具调用

### 官方行为与兼容边界

OpenAI 文档的流式工具调用按 `index` 累加 `function.arguments`；`id`、名称与类型通常只在首块出现。一次响应可以含多个工具调用，工具结果按 `tool_call_id` 关联。[流式工具调用说明](https://developers.openai.com/api/docs/guides/function-calling#streaming)。

DeepSeek 当前 Thinking Mode 指南要求：带 `tools` 的请求，其后续请求保留并回传完整的 `reasoning_content`，包括没有调用工具的 assistant 消息。指南明确指出缺失可能导致400。它与普通无工具多轮对话的说明不同。[Thinking Mode 的工具调用](https://api-docs.deepseek.com/guides/thinking_mode/#tool-calls)。

同站 Chat Completions API reference 的同名字段说明仍保留 prefix completion 的 Beta 描述。首版应依照更具体的 thinking 工具示例保留字段，普通工具循环不要因此增加 `prefix: true`；以真实目标服务测试确认适配行为。[API reference](https://api-docs.deepseek.com/api/create-chat-completion/)。

当前 DeepSeek reference 还说明，末块同时含 usage 与单个终止 choice；OpenAI 兼容服务也可能提供独立 usage 块。适配器应先处理 usage，再判断 `choices` 是否为空，保留使用量缺失与数值为零的区别。精确计数以提供方返回为依据，不能把字符估计当作真实消耗。

### 可实现的首版建议

1. 首个适配器固定单个 completion choice。按 choice 和工具 `index` 分开聚合，逐段保存正文、推理文本和原始参数字符串。
2. `id`、名称和类型只允许按协议补齐。对同一 index 的身份冲突、重复 id、未知工具、过大的参数与无效 JSON 返回明确错误。
3. 增量只用于展示或独立的未完成 attempt 记录。取得成功终止证据且流正常结束后，才产生完整 assistant 消息。`length`、过滤、abort、流异常或缺失终止信息不能触发工具副作用。
4. 完整 assistant 消息保存 `content`、`reasoning_content`、工具调用与原始参数，以及 provider、model 和请求配置。保留空串、null 和字段缺失的语义差别。
5. 对完整参数执行 JSON 解析、Zod schema 校验、工具存在性与当前权限检查。权限判断靠近真正执行点，不能只根据之前展示给模型的工具列表放行。
6. 先持久提交工具开始记录，再执行；完成后持久保存结果，按原调用身份回填。只有完整工具组已得到结果，才能继续模型请求。
7. 工具返回错误也使用对应的 tool result，并保留结构化错误。执行异常不能悄悄丢掉某个调用结果，形成悬空工具消息。

OpenAI SDK 7.68.0 的底层 chunk normalization 保留扩展字段；高层 `ChatCompletionStream` 对未知 delta 字段直接合入快照，并没有针对 `reasoning_content` 的专门字符串累加逻辑。源码核对支持的建议是：使用 SDK 的底层流式请求，在自己的 Provider Adapter 中验证并累加 DeepSeek 扩展，而非假定高层 final message 已正确合并所有提供方字段。此处是源码推断，未进行 SDK 行为实验。[SDK 固定版本高层流](https://github.com/openai/openai-node/blob/v7.68.0/src/lib/ChatCompletionStream.ts)、[底层 normalization](https://github.com/openai/openai-node/blob/v7.68.0/src/lib/chat-completions/streaming.ts)。本地核对位置分别为 `src/lib/ChatCompletionStream.ts:1984-1991` 与 `src/lib/chat-completions/streaming.ts:11-20`。

SDK 的默认重试与运行层重试应明确由谁负责。初版可以关闭 SDK 隐式重试，由适配器控制有限的模型请求重试。不要重试整个包含工具副作用的运行，也不要把已展示的半条 assistant 消息再次写成完整历史。认证、无效请求、预算不足与传输中断分别处理。

### 固定源码的采用与拒绝

- 采用推理、文本、工具增量与最终完成状态分离的词汇，以及截断流不算成功的原则。参考 `packages/llm/llm-pi-ai/src/stream.ts:138-151,178-185`；该适配器先依赖 pi-ai 解释线协议，因此不能用来证明原生 OpenAI SDK 已完成这些工作。[固定流转换](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/llm/llm-pi-ai/src/stream.ts#L138-L185)。
- 采用持久内容与提供方 replay metadata 分别保存、重放时验证来源与模型的思路。拒绝将某个 Messages 协议的 thinking signature 直接当成 Chat Completions 的推理字段。参考 `packages/llm/llm-deepseek/src/replay.ts:1-61` 与 `wire-types.ts:1-40`。[固定重放元数据](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/llm/llm-deepseek/src/replay.ts#L1-L61)。

## 持久化、单会话并发、取消与重启

### 最低数据语义

下面是语义要求，表名、事件名和实际存储结构由主实现对应。它不要求照搬上游完整事件系统。

| 对象 | 至少需要区分的事实 |
| --- | --- |
| 会话消息 | 稳定身份、角色、原始内容、调用与结果关联、提供方重放字段、顺序 |
| 运行 | session 与 run 身份、输入身份、当前拥有者、活动与终态、取消请求、错误 |
| 工具执行 | 已请求、尚未分发、已持久记录开始、结果已知、结果未知；对应调用身份 |
| 上下文检查点 | 覆盖的稳定消息身份与投影版本、摘要、保留尾部、生成配置、提交状态 |

会话串行入口同时管理普通运行与维护操作。手动压缩占用同一写所有权，自动压缩在所属运行的安全边界执行。多标签页的 SSE 连接只是观察者，浏览器断开不直接取消 Agent。

新增用户输入可以先持久入队，按顺序执行；若首版尚无队列，就明确返回 busy。两种方式都应防止同一输入重试产生两次运行。客户端请求身份在短事务内去重，不能在 await 之后才设置内存 busy。

首版可以约定一个数据目录只有一个后端实例。实例先获得明确的写所有权，再修复旧记录；第二个实例不得把另一个仍在工作的实例标成 interrupted。会话活动记录可配合数据库约束保护。SQLite 的单写事务本身不会自动串行化跨越网络与工具执行的整个运行过程。

### 持久提交与外部效果

运行输入在向客户端确认接收前保存。模型请求所依据的消息、模型配置与工具 schema 身份应能定位；工具开始标记在实际分发前提交。模型调用、命令执行和摘要生成均在数据库事务之外进行，事务只保护短小的状态变更。

上游明确区分 append 接受和 flush 的持久屏障，并由 `session-checkpoint-policy` 在模型请求和工具 body 之前 flush；失败时不进入外部调用。这是恢复语义成立的条件。SQLite 版应使用已提交的短事务承担相应职责，并核对所选 synchronous 配置的崩溃保证。[持久屏障契约](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/session/session-persistence/src/handle.ts#L85-L109)、[调用前检查点](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/session/session-checkpoint-policy/src/index.ts#L20-L81)。

建议初版明确采用 WAL 与 `synchronous=FULL` 作为持久屏障的配置基线，并读取实际 pragma 值确认生效。SQLite 官方区分进程崩溃与系统崩溃、断电：WAL 的 NORMAL 模式可能在后两种情况下丢失已确认事务。不能把普通进程重启测试扩张为断电耐久性验证。[SQLite synchronous 保证](https://www.sqlite.org/pragma.html#pragma_synchronous)。

### 取消与迟到结果

每次运行拥有自己的 AbortController，向模型、摘要和工具传递 signal。在每次异步返回后、每个工具分发前以及最终提交前复查取消和运行身份。新运行使用新控制器。

取消请求立即触发对应运行的控制信号，并记录 cancel_requested。取消事件写入失败也要触发 AbortController，不能等待数据库写成功才停止工作。随后停止新动作并等待已开始的工作收束。实际终态应区分正常取消、失败与结果未知。工具可能在取消前后已经完成副作用，已有结果仍需归属于原运行保存；迟到结果不得把旧运行改成成功或写入新运行。停止请求绑定 run 身份，旧请求不能取消后来开始的新运行。

终止进程工具时只处理本次创建且拥有的进程与子进程。仅终止 shell 的直接 PID 不保证其后代结束，进程分组与输出 drain 的语义需要 macOS 实测。模型请求 abort 不等于工作目录文件回滚。

上游使用 phase 管理 idle、running 与 maintenance，取消会触发当前控制器，维护与运行共用入口；这些控制原则适用，具体清空 inbox 的策略应按本项目的用户行为确定。[固定运行与维护入口](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/agent-loop/src/agent.ts#L189-L261)、[工具分发前取消检查](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/tools/src/pipeline.ts#L184-L230)。

### 重启恢复

取得数据目录与会话写所有权后，读取已提交事实，把未闭合运行标为 interrupted，而不是直接继续原来的 Promise。

- 没有工具开始记录，且实现保证“提交开始标记之后才执行”的，可以确定尚未分发。
- 已有开始记录但没有持久结果的，标为 outcome_unknown。只读或有明确幂等保证的动作可以按策略重试；写文件、命令或外部请求先核对实际状态。
- 为继续模型对话，可以追加清楚标明恢复原因的合成 tool error，保持消息配对。合成结果不能伪装成实际工具执行结果。
- 已完成或已经修复的尾部再次恢复应保持幂等。压缩的 pending 记录可以标为 aborted，但旧的有效上下文继续可用。

固定源码先获取写句柄，再读取与修复；`repair.ts` 具体区分 `TOOL_NOT_STARTED` 和 `TOOL_OUTCOME_UNKNOWN`，通过追加结果和边界闭合旧轮次，保留原历史。[固定恢复入口](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/agent-loop/src/index.ts#L761-L810)、[固定修复语义](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/session/src/repair.ts#L14-L47)、[结果构造](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/session/src/repair.ts#L157-L192)。

## 在闭合边界压缩并保留完整历史

### 完整历史与模型上下文分别保存

原始用户、assistant、工具内容与运行事实保留稳定身份。模型上下文由有效检查点、后续消息、当前系统指令和工具 schema 构建。用户历史查看与导出读取原始记录，不能读取已压缩的模型投影充当完整历史。

上游 `surface.ts` 明确以 append-only 日志为事实来源，并区分原始 append 消息与仅用于模型的 replacement；压缩通过追加摘要与替换描述改变投影，不删除被覆盖记录。[固定投影定义](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/session/src/surface.ts#L1-L8)、[完整 transcript 的来源](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/session/src/surface.ts#L78-L92)、[固定摘要提交](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/compaction/compaction-basic/src/region.ts#L476-L515)。

本项目可用原始消息与独立的 compaction checkpoint 表实现这些语义，无需复刻上游插件机制。

### 范围选择与提供方要求

压缩范围两端均不得跨越尚未闭合的工具组。用调用 id 集合追踪 pending：assistant 产生的每个调用必须恰好对应一个结果；缺失、重复或错误 id 都拒绝。系统指令独立保留，当前用户要求与近期完整工具组作为受保护尾部。

上游边界函数按调用数量维护平衡，身份匹配另由历史和序列化路径校验；首版不能只复制一个计数器就声称配对正确。`region.ts` 检查两端边界与受保护系统头，序列化层还检查重复、孤立和缺失结果。[固定工具边界](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/compaction/compaction/src/tool-pairing.ts#L28-L63)、[范围检查](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/compaction/compaction-basic/src/region.ts#L337-L363)、[调用身份校验](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/llm/llm-deepseek/src/serialize.ts#L131-L146)。

工具闭合只是必要条件。对于 DeepSeek thinking，首版建议额外保留当前用户轮次中尚需延续的完整 assistant 推理与工具链，优先压缩更早完成的轮次。将更激进的轮次内压缩留给真实提供方验证。任何保留的 assistant 消息都要符合该提供方的推理回传要求。

重复压缩应基于当前投影的位置及稳定身份集合选区。旧摘要插入到早期逻辑位置后，其日志 seq 可能比后面的消息大；不能用原始日志的数值区间或最后 N 条记录代替当前上下文顺序。

### 摘要生成与提交建议

1. 在单会话运行所有权内读取上下文版本与候选范围，确认工具闭合和提供方保护条件。
2. 计算系统指令、工具 schema、投影消息、预留输出和安全余量的总预算。摘要请求本身也要符合其目标模型预算。
3. 保存 pending 摘要尝试及输入身份。模型调用放在数据库事务之外，转发运行与维护操作的取消信号。
4. 摘要至少保留目标、约束、已完成动作与结果、未完成工作、关键决定、成果位置与需要核实的未知状态。摘要是任务资料，不提升为系统权限指令。
5. 检查摘要有效且带包装后的估算预算确实下降。空摘要、估算不降、没有合法范围或无法装入摘要请求时返回受控结果，避免无限压缩循环。
6. 重新校验输入身份、上下文版本和取消状态。在一个短 SQLite 事务中追加完成记录与检查点，切换 active context version；失败时旧检查点继续有效。
7. 提交完成后再向 UI 确认成功并发起下一次模型请求。重启时只使用已完整提交的检查点，保留失败尝试供诊断。

上游摘要前快照输入，生成后重新检查选区，要求摘要在包装后比原范围小，再追加 summary、replacement 和闭合标记。SQLite 可以利用事务减少其多步追加可能出现的部分提交状态，但仍须处理模型调用期间上下文变化。[稳定性与取消](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/compaction/compaction-basic/src/region.ts#L174-L271)、[摘要需有效缩减](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/compaction/compaction-basic/src/region.ts#L392-L427)、[选区重验](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/compaction/compaction-basic/src/region.ts#L437-L472)。

Token 估算需要按模型和工具格式计价，不能将一个通用字符比当作精确 tokenizer。摘要前后记录估算口径，另存提供方返回的真实 usage。超大工具输出应有明确的模型输入预算与原始结果保存方式，避免压缩请求自己再次溢出。

## 本机模型接入条件

本节只记录变量名、配置位置和存在性，不包含值、URL、账户标识或密钥。环境检查仅代表本进程，不代表 GUI 会话、其他宿主或新启动的服务。

| 检查项 | 本次观察 | 结论 |
| --- | --- | --- |
| 当前进程中的模型凭据变量 | `OPENAI_API_KEY` 可见 | 名字和非空状态已确认，目标服务兼容性、权限与余额未验证 |
| DeepSeek 官方变量 | `DEEPSEEK_API_KEY` 当前进程未设置 | 使用该路径前需由合法配置提供凭据 |
| 可选配置变量 | `OPENAI_BASE_URL`、`OPENAI_MODEL`、`DEEPSEEK_MODEL` 当前进程未设置 | 不能仅凭现有 API key 推断模型与协议路由 |
| Harness 凭据位置 | `/Users/liuminxuan/.dsh/.credentials.yaml` 存在 | `refs` 中有 `HONGQIYE_API_KEY`、`ZZ_API_KEY` 形式的引用名；它们当前并非本进程已导出的变量，未检查凭据有效性 |
| Harness 历史配置位置 | `/Users/liuminxuan/.dsh/settings.yaml.imported` 存在 | 文件存在不证明当前运行实例仍加载它 |
| Codex 配置位置 | `/Users/liuminxuan/.codex/config.toml` 存在 | 本轮未发现 `env_key` 一类字段引用的变量名，不推断其当前有效模型或认证方式 |

首个真实模型验收前，主负责人应通过项目明确的配置入口选择 endpoint、model 和 key 来源，解析为进程内凭据；不直接将其他宿主的整个凭据文件当成应用配置，也不把密钥放入 SQLite、前端响应、运行事件或错误日志。

本轮未验证任何模型可以实际调用。建议用一次真实的流式工具闭环与一次压缩后继续执行确认：认证、协议、推理字段回传、usage 与取消确实适用。模式与思考强度应显式来自本次运行配置，不用宿主的历史默认值代替。[DeepSeek 请求参数与默认行为](https://api-docs.deepseek.com/api/create-chat-completion/)。

## 需要转成行为测试的失败路径

这些是建议验收用例，尚未执行。

| 范围 | 场景 | 应观察到的结果 |
| --- | --- | --- |
| 流式工具 | 两个工具的参数片段交错，id 和名称仅首块提供 | 聚合结果不串线，按各自身份执行一次 |
| 流式工具 | 正文为空，仅有推理和工具调用 | 正常保留消息，不因正文为空丢掉调用 |
| 流式工具 | `choices` 为空的 usage 块，或终止 choice 携带 usage | 使用量被记录，不访问不存在的 choice |
| 流式工具 | 参数分片中暂时出现可解析 JSON，后续继续到达 | 终止前无工具副作用 |
| 流式工具 | EOF、网络异常、length 或取消发生在参数中间 | 保留失败 attempt，不执行未确认工具 |
| 流式工具 | 无效 JSON、schema 错误、未知工具、重复 id 或身份改变 | 明确错误，副作用为零 |
| 推理重放 | thinking 工具调用后继续、没有工具的 assistant 后再次请求、重启重放 | 所需 `reasoning_content` 完整回传，真实提供方接受 |
| 请求重试 | 提供方请求失败，运行内已有工具副作用 | 不重复整个工作流，既有工具结果保留 |
| 单会话 | 两个标签页同时提交相同或不同请求 | 相同请求去重，不同请求按既定队列或 busy 语义处理，最多一个活动执行者 |
| 单会话 | 运行中手动 compact，或摘要过程中收到新输入 | 维护与运行不并发写入；输入按策略保存，过期摘要不覆盖新上下文 |
| 实例所有权 | 两个服务实例共用数据目录 | 第二实例被明确拒绝或无法取得写所有权，不修复另一实例的活跃运行 |
| 取消 | 模型流中、工具分发前、工具执行中、工具返回与最终提交之间取消 | 不再派发新动作，已发生效果与结果如实记录，终态不会被迟到消息改写 |
| 取消 | SSE 断线后重新连接 | Agent 生命周期保持明确，按持久身份补齐已确认事件，不自动重复工具 |
| 取消 | cancel_requested 持久化失败，或旧 run 的停止请求迟到 | 当前目标仍会收到 abort；旧请求不影响新运行，持久化失败如实报告 |
| 持久化 | 工具开始记录提交失败 | 实际工具 body 不被调用 |
| 持久化 | 已发生工具副作用，但结果写入失败或进程被终止 | 重启显示结果未知，不盲目重放副作用 |
| 恢复 | 分别在输入、assistant、tool started、tool result、run terminal 提交边界退出 | 按已提交事实恢复，消息关联保持闭合，不生成虚假的成功 |
| 恢复 | 同一 interrupted 尾部恢复两次 | 修复幂等，无重复结果和重复执行 |
| 压缩边界 | 范围切在工具组中间；数量平衡但 result id 错误 | 拒绝范围或历史，不调用摘要模型 |
| 压缩提交 | 摘要期间上下文变化或取消，提交事务失败 | 旧上下文仍可用，不出现半个检查点 |
| 压缩质量 | 空摘要、包装后不变小、没有合法范围、单个工具输出过大 | 受控失败或跳过，原始历史保留，无无限重试 |
| 重复压缩 | 前次摘要已替换早期逻辑位置，再次压缩并重启 | 投影顺序、覆盖身份与原始完整历史均正确 |
| 压缩续行 | 压缩前给出约束，压缩后继续工具任务 | 约束、关键结果与待核实状态保留，能完成真实后续工作 |
| 凭据 | 缺少 key、错误路由、认证失败及日志检查 | 清楚反馈配置问题，任何响应与日志均无密钥 |

优先将协议聚合、身份校验、取消竞争和压缩提交做成可控的行为测试，再用真实服务覆盖推理回传与压缩续行。mock 不能证明凭据、网关和目标模型兼容；真实模型也不能替代对事务失败与竞争顺序的受控验证。
