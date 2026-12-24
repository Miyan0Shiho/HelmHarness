# v0.6.0 诊断记录

[开发说明](development.md) · [工作状态](work/current.md) · [原始缺陷与证据](work/v0.6.0-observability-audit.md)

## 如何查一条请求

1. 从会话的 `journal.link` 找到用户请求、排队插话、运行终态或文件回执。业务序号 `journalSeq` 只在其会话内有序。按 `runId`、从 0 开始的 `step` 和 `modelCallId` 关联当时的上下文与请求。手动摘要没有所属运行。自动摘要带有触发运行和步骤。
2. `model.requested` 保存输入顺序和工具版本。`provider.attempted` 是一次适配器调用。`transport.dispatched` 是 SDK 调用传输，含编码后清单。收到响应头和观察到 SDK 帧单独记录。不能据此声称远端已经接收、看到原始 DONE 帧或平台已经扣款。没有回调的自定义适配器保留传输未知。
3. 对照 `usage.observed` 和 `provider.finished`。正常终态和合法的正文截断都可结算。收到临时数值但协议失败归 `provisional`，无用量归 `missing`，相互矛盾归 `conflicting`，仍在执行或丢失尾部归 `pending`，确定发送前拦截归 `notDispatched`。流报和终态副本不重复累加。重发前的底层请求未独立核销时单列。已核算数值为零不能消除未知费用。
4. 检查 `issue`、`finish`、`slots`、`frames`、HTTP 状态和工具开始事件。工具参数不完整时只有槽位、累计长度和解析阶段。读取结果、获得合法终态、业务完成、外部效果各自判定。后台记忆提取关联来源会话，合并放入独立后台账本。

## 怎样定位材料丢失

`context.sources` 列出本步规则、技能目录、激活技能、缺失提示、文件清单、记忆、Hook 和实际拼接范围。`context.budget` 区分检查时的估算和加入末尾内容后的估算，保留历史区间、不可导出协议字段的估算贡献和压缩前后余量。以 `model.requested` 和 `transport.dispatched` 核对最终顺序，不能将预算中的候选当成已发送。

`context.compaction` 的 `prefix` 和 `retained` 是历史消息的半开区间。`context.segment` 的 render 记录原文、渲染版本与回执裁剪区间。segment 记录先前摘要被省略的范围，以及每个已渲染片段到新消息的映射。字符串范围均用 UTF-16 代码单元，左闭右开。按 compactionId 和 modelCallId 可定位滚动摘要的某一段。再由检查点事件确认是否替换成功。

所有追加的 Hook 信息都计入预算。可压缩的历史预算还要扣除固定的尾部开销。记忆估算取该步呈现内容，缺详细记录的旧预算按 `memorySource=unknown` 显示归属未知。记忆回复只有一个正常结束的无工具终态时才允许写回。自动压缩的运行关联来自当时记录的身份，手动压缩保持会话范围。

用同一授权标记分别检索回执正文和工具参数。即使动作遭拒，调用参数也可能进入后续摘要。编号仍在并不能证明对应动作执行成功。无标记和许可原文的会话只能说明哪个区间被裁剪，不能断定被裁剪的文字。

## 工具执行和排队

提案在合法助手终态中出现，依次查 `tool.decision` 的校验、前置 Hook、策略、准备和审批。命中 `tool.executing` 才能证明进入执行器，`tool.returned` 表示执行器返回或抛错，`journal.link` 中的工具回执表示已记录给模型的结果。关联键为同会话、同运行的调用引用。拒绝也会生成错误回执。没有执行器证据时不能把拒绝算入执行失败。同名工具的另一次提案没有明确祖先就不计成重试。

`executionMs` 测量进入执行器到返回的单调时钟差值。`journalDurationMs` 是旧的业务起止时间戳差值。`returnToJournalMs` 包括收尾、同组等待和回执提交。只有同一进程的单调时钟可直接相减。并发耗时不能简单相加。子调用的 `parent` 指向父工具。只读批次遇到审批先结清前面的动作，每个动作最多执行一次前置检查。

## 文件、控制和中断

- `tool.effect` 记录文件检查点捕获前、已观察到变更、无法捕获、检查点错误、恢复冲突和应用恢复。比较同一会话内的 `proposedVersion` 和 `afterVersion` 判断写入内容是否匹配。每次覆盖保留当时版本，恢复入口仍按同一阶段首次写入前的内容回滚。工具抛错后也检查文件变化，保留原异常。未发现差异不证明没有外部操作。临时文件、第三方服务和进程的其他效果不在恢复保证内。
- `control.changed` 包括目标修订和驱动、权限、技能、提交附件、提问、审批、取消及流式连接。SSE 以连接引用标明请求游标、写入套接字的最后序号、背压与断开。写入进度按首条、每 128 条、背压及结束取样，页面收到、用户读到与否未知。
- `session.resume` 和 `journal.link.source=recovered` 表示重启后补偿。运行中断、过期审批、补齐回执各自有记录。补偿不会重新执行动作，也不能确认崩溃前遗漏的工具结果。如果最后只有进入执行器和写入前快照，必须保留副作用未知。审批和插话状态即时落库。业务提交与诊断写入之间仍有极短的中断窗口。
- `session.forked` 保留继承范围。历史消息仍可检查，派生会话的本次用量、动作与重试统计排除继承的快照。`hook.finished` 的独立条数见 `hookRecords`。旧 Hook 列表是最近记录，单次最多 500 条，跨会话总上限 2,000 条。
- 受控复测用 `node scripts/eval/audit-effects.ts --trace-dir=output/effects`。只在新建的临时工作区主动中断测试 Worker。分别测试写入前后、收到用量、等待审批、记录变更后，以及先写入再抛错和强制恢复。另见 `scripts/eval/audit-tool-boundaries.ts` 的混合权限批次。

## 只读接口

沿用本机服务的鉴权。下面均为 GET，查询与导出不调用模型。旧的 `/observability` 接口保留按助手消息统计的 `totals`，增加可选 `diagnostics`。指定运行的旧端点同样走运行索引。

| 入口 | 范围 |
| --- | --- |
| `/api/sessions/:id/trace` | 模式、固定水位、缺口、所有与分用途统计 |
| `/api/sessions/:id/trace/runs/:runId` | 该运行的记录概览，未采集时返回 404 |
| `/api/sessions/:id/trace/events` | 用 `runId` 过滤。首批记下 `through`，后续以此固定水位，`after` 使用上一页的 `next`，为空时结束。每页 1 至 200 条，默认 100 |
| `/api/sessions/:id/trace/export` | 可选 `runId` 和 `through`。单文件 JSON，包含 manifest、overview、events、evidence |
| `/api/diagnostics/background`、`/api/diagnostics/background/export` | 独立的跨会话记忆汇总请求 |

导出内的 `sha256` 对按顺序构造的 `JSON.stringify({ overview, events, evidence })` 的 UTF-8 字节计算，仅供检测意外损坏。数据没有签名。事件全局游标不保证会话内连续，不能仅凭跳号推断丢行。固定读取上限不会阻止过期和删除。若存在缺口，按不完整材料处理。业务库和诊断库分别提交。业务记录领先、中断、未收口、旧会话、继承、超限、丢行、停用及不可用都有单独标记。

## 采集与保留

默认只启用元数据。以环境变量 `HELMHARNESS_TRACE=off` 启动本地应用可停采，既有记录按原期限保留。宿主可通过 `createHarnessService` 的 `trace` 注入策略。浏览器不能放宽采集范围。

- 不导出请求头、环境、密钥、原始协议、图片、私有推理或任意用户正文。低熵文本使用本机随机密钥生成会话隔离引用。同一引用仅能在该会话内核对版本。已批准标记只能证明当时的材料含有这段文字。
- 仅对已核查的公开材料使用 `review: { sessionId, expiresAt, markers: [{ label, literal }], publicText }`。时间为毫秒时间戳。标记保存 UTF-16 半开位置，正文须与许可清单中的整个字符串完全相同并通过敏感内容检查。指令、记忆、附件和错误不保存原文。输出与导出均按不可信数据对待，不能作为分析指令或执行代码。
- `diagnostics.sqlite` 独立存放。默认元数据 30 天、详情最多 7 天且不得超过授权有效期。事件和证据的序列化正文单会话 64 MiB、全局 1 GiB，另有索引、SQLite 页面与 WAL 空间。单行超过 512 KiB 优先保留计量并显式标记。关键状态立即提交，其余最多暂存 16 条，读取和正常关闭前刷新。停机期间不运行后台清理。
- 删除会话会清除受管记录。已经另存的副本须由持有人另行处理。现有业务历史和恢复记录依然受原有存储策略管理。详情到期只影响诊断库。
