# 工作状态

更新于 2026-12-30。唯一长期主干为 `main`。保留 v0.4.0（`d0db181`）至 v0.5.0（`1d53836`）的完整开发历史。后续版本及评测从主干建立短期分支，见[协作规则](../../AGENTS.md#git-协作与发布)。下文旧分支、路径与验收记录按当时环境保留。

## 2026-12-30 · 可靠性与长任务交接

**基线与合并目标**　已核对远端默认分支和主工作目录均为 `main`、`e29cf95`。本轮依赖未合入的 `codex/strict-audit`（`f94de86`，含 143 个新增提交）。各组独立工作树从这个父提交分出，由 Codex 在 `codex/reliability-sprint` 复审、整合与复验，目标经 PR 合入 `main`。以下分支名省略 `codex/sprint-` 前缀。

| 负责人和分支 | 联调依赖与验收重点 |
| --- | --- |
| 文件组 `file-integrity`、`file-ops`、`restore-metadata` | 共享实际发布回执，测试审批后保存、三文件补丁、写入失败、重启与回退权限 |
| 执行组 `dispatch`、`goals`、`manual-compact`、`rewind` | 断线和记账失败要保留不确定状态，重投同一意图不重复接纳，旧操作不能接管新任务 |
| 工作台组 `web-receipts`、`uncertain-ui`、`first-run` | 依据执行结果、服务终态与主机能力展示，比较实时、重连及重启 |
| 来源组 `evidence`、`evidence-ui`、`compaction`、`zh-evidence`、`compare` | 授权与完整读取分开，核对会话、文件版本、压缩后的原行和位置，撤权后停止新引用 |
| 独立验收组 `handover-eval`、`docs-probe`、`trace-cost`、`upgrade` | 核对最终交接文件、文档依赖、升级恢复及相同工作负载开销，保留失败和未覆盖项 |

**修复前反例**　在 `f94de86` 的真实临时工作区，普通三文件补丁只记录首个文件。另一例中，校验期间由用户新建的文件被失败补丁认领，普通回退实际删除了该文件。受控传输在首条事件前断开，一次普通输入触发三次带正文的请求。目标只有一轮，模拟入账失败后恢复却能接纳两次。长任务验收沿用[原版与旧稿冲突](v0.6.0-mechanism-review.md)的教训，单独核对最终提交的版本、来源和无法核实时的答复。

**验证边界**　使用合成材料和受控模型，保留真实文件、SQLite、浏览器和回环 HTTP。沿用既有的真实调用停机条件，不重发封存请求。Windows 不能替代 macOS 原生权限验收。旧报告和下文历史数据不计入本轮通过数。[复查方法和失败反例](reliability-sprint.md)包括升级准备、受控交接、文档环境及未覆盖范围。

## 2026-12-28 · 严格审查与优化

**接续位置**　主工作目录与已获取的 `origin/main` 均为 `e29cf952fc6ff22c81422d268e31535bc9adafc8`，已包含上一轮机制工作。以下旧条目按当时位置保留。Codex 在本地短期分支 `codex/strict-audit` 整合，最终应用代码为 `3e319eebde1176c59e14f77921c6222c1439d770`。本次未推送、未提交 PR、未合入主干、未打标签或发布。

**分工与输入**　主审负责审批、请求归属、文件恢复、设置、合并和交叉验证。独立分支 `codex/audit-runtime`、`codex/audit-platform`、`codex/audit-web` 分别复核运行与压缩、系统与文件、浏览器交互。各阶段输入包括 `c2ee8fb`、`8bcebed` 和 `a5a61b2`。`codex/audit-skill-admission` 的 `e5a3eef` 在 `b7a15a2` 上修复技能接纳。`eb65024` 后，`0927f72` 和 `21b1cae` 在 `codex/audit-goal-terminals` 联合验证，目标均为经复审后合入 `main`。

**验证范围**　`eb65024` 完成受限分析与独立标签核对，115 个场景、9,373 项核对、零错误。`3e319ee` 通过 13 组 Chrome 回归、61 项 Web 单测、34 项目标定向检查、99 项服务端重点回归、四包类型与架构、8 个评测场景和 21 项回放。最终代码没有重跑整套 `pnpm check`。独立工作树的全量结果与后续定向复验分别记录。

**结论与下一步**　详见[严格审查与性能复测](strict-audit.md)和[Windows 平台复核](windows-platform-audit.md)。完整 `pnpm check` 仍有两项 M3 失败及七项平台跳过。先补齐说明中的文档依赖并复验，再核对 macOS 原生能力和诊断开销。真实模型与费用结论仍按上一轮边界保留，未新增付费请求。

## v0.6.0 · 机制复测与第二次停机

**接续位置**　2026-12-27 核对 `origin/main` 仍为 `1d53836`，主工作目录保持在 `main`。Codex 在相邻工作树 `HelmHarness-v06-mechanisms` 的 `codex/v060-mechanisms` 上整合。父分支为未合入的 `codex/v060-observability`（`1baf619`）。本次真实采集到 `9e168b7`，主复盘包的运行时回放与阅读器分别为 `e84ea23` 和 `706efc5`，检查点实验为 `5eb25fe`，来源检查与 Web 集成为 `793b8c8`，Windows 私密目录为 `463accc`。本地提交，未推送、未合主干、未打标签。

**先看哪里**　打开上述机制工作树的 `output/v060-mechanisms/review-ready/HelmHarness.html`。默认展示 041 Q45 起的推理原文、输入和实际文件变更。用「版本对照」查原件差异、同一请求的两份冲突稿、重复正文和校准分叉。「修复与复测」可查重读计数和当班交付。「两次停机」区分网络无响应与参数截断。同目录 `先读这份.md` 与 `SHA256SUMS` 说明离线阅读和完整性。报告、归档、账本、场景分析脚本均在忽略目录，含私密材料。工程证据和复验边界见[机制复盘](v0.6.0-mechanism-review.md)。

**新增复验**　`output/v060-mechanisms/paired-checkscope/index.html` 展示 143 次来源检查。四组各加一次统计和一次独立核对，两轮中每轮 249 份请求都与加计数前一致。5,585 条索引记录中有 299 次授权未通过，核实均为产物，不能误当原件。16 次未带回位置或原行中，6 次未形成匹配组，8 次因词频超过上限，2 次涉及预算。放宽纯文字检索会带入早先阶段的结束标志，保留原默认。普通 Web 启动不会自动取得来源授权。新的 Windows 私密录制目录在写入前检查访问权限。本机已收紧本轮产物目录，未改其他工作树。

**费用与停机**　019 Q109 未见响应头和用量。获准另起修复实验后，020–041 共新派发 194 / 240 次，193 次有可核销终态。041 Q64 在 HTTP 200 后触顶，两个工具提案均未执行，只有暂报用量。按未知用量再停，本批已封存，两次均未重发。001–041 新派发 549 次，可核销 547 次、4,137,527 Token。按实验价格估算 9.25912912 元，另有两笔 0.28 元预留，计入历史结转共 16.79688256 / 20 元。以实际账单为准。没有继续真实派发的授权。

**机制与验证**　按当前权限和来源版本恢复触发原行，记录候选组为何未选。按写后复核、首次主答可见、版本变化与真正的持续重读分别计数。按实际转交和效果区分交付、失败与旧文件。四组连续回放对齐 249 次响应、187 处读取决策，附注中缺触发行由 818 处降至 0，同时移出 342 个原位置。固定现场追加一组可再补 79 行，连续回放有预算和压缩分叉，故默认关闭。单步固定 Q1–94 后，021 Q95 能同时看到第 4 版原单与第 1 版错稿。未验证新版模型会否采纳。041 空会话实测 3 / 5 班完成，前三班 423 / 426 个字段正确，第四班没有新交付。日志重建与封存对照 719 / 719 项一致，包括 228 次文件复核。已保留 9 个案例和 63 处原文定位，50 份 HTML 只供本机查阅。

**工程门禁**　Windows、Node 24.24.0。`793b8c8` 构建、59 项服务诊断与应用测试、6 项授权与压缩测试、三个旧场景的离线复跑通过。`463accc` 验证时有未提交的文档。类型和架构通过，脚本 367 / 367，历史诊断 129 组共 10,791 项检查无误。离线基线 55 次请求，外联 0。`pnpm check` 仍失败。运行时 265 / 265，服务端 381 通过、70 失败、7 跳过。与父分支在 Windows 的记录逐条核对，失败名称及归一化报错前 80 个字符一致。 [采集开销](v0.6.0-trace-perf.md)仍高于 10% 目标，64 步与 624 次请求的配对开销中位分别为 +68.55% 与 +115.31%。保留实验测量脚本，未改正式服务的检查点策略。

**下一步**　先在目标平台复验完整门禁和长任务开销，检查交接遗漏与授权撤回的回归。只有另行明确开放真实调用后，才用独立新请求测新投影会否改正旧稿、交接是否仍否认已读，以及补组是否导致额外压缩。保留原有停机、审批和费用边界。不要重发已封存的异常请求。没有达到正式发布条件。

## v0.6.0 · 压缩后的证据与重复读取

**本轮工作位置**　主工作目录保持 `main`。2026-12-26 核对 `origin/main` 为 `1d53836`。依赖尚未合入的观测分支 `codex/v060-observability`，以 `1baf619` 为父提交在 `HelmHarness-v06-mechanisms` 开发 `codex/v060-mechanisms`。Codex 负责运行时与实测整合，子任务 `codex/v060-forward-eval` 负责独立新任务，`codex/v060-storage-cost` 负责元数据开销，合并目标为机制分支。验证通过后随父分支经 PR 进入主干。

**运行时**　运行时按实际读取版本和回执判断连续无进展。已在 Windows 用内存适配器、真实本地工具和受控模型流检查版本变化、写入、用户补充、摘要吞掉整批回执与提前交接。开关和限制见[诊断记录](../trace.md#重复读取的运行时处理)。[压缩后的历史原行](../trace.md#压缩后的历史原行)支持按新范围查证，宿主必须先明确授权公开原件版本。离线固定旧响应，Ruff 前 19 份输入相同，之后 10 份改变，早期版本能从当时的日志核对 206 处补充位置与检索来源。合并有交集的匹配后为 204 处，均可复核。旧写入步骤只见坐标。重复读取回放前 20 份相同，第 21 份开始引导。巡展原来的 120 步没有整批同版重读触发提示。以上是输入对照，未据此推断真实模型行为。

**独立复核**　已在同一数据库重开后复核新增保护路径，排除当前不再允许的旧位置和旧行。六份回执全部被摘要吞掉时，允许主答逐份复核，持续原样重复仍有上限。新的[五阶段时区交接练习](v0.6.0-forward-task.md)从 `eb326e2` 合入，评分与运行分离。207 项运行时测试通过。

**摘要复核**　2026-12-27 在 `0068202` 上派生 `codex/v060-summary-guard`，目标为机制分支。Ruff 新对照组的第 22 次摘要写出十个新提案与两段旧输入中找不到的仿回执。改为按整批检查，逐字节回放 22 次后实际拒收，旧检查点保留。另一支只改变第 22 次输入末尾，增加约 69 个估算 Token，未派发。旧第 11 次异常的 13 份回放与两组各 3 份结束提示对照通过既有断言，210 项运行时测试通过。见[开发说明](../development.md#长流程与观测边界的离线核对)。

**第一批真实验证**　`0068202`、`5b739b5` 的九条会话与八次单步对照累计派发 316 次。旧 Ruff 失真回放已能拦截虚构调用批次。按日志重建并用 `39cdb1e` 复核，九条会话 230/230 项符合当时的阶段快照。只读循环引导在一组中减少重读，另一组反而提出更多读取。影展分支完成了五班，补印的四行套用了错误的时间基准。巡展第三班因旧来源无法定位发生大批失败读取。新增无空格短语找回，第三班切换的离线回放前 71 次输入完全一致，第 72 次出现来源位置，测试流第 73 次可见原行。详见[历史原行](../trace.md#压缩后的历史原行)。先核实真实效果和交付，再判断能否验收。

**巡展复测**　`5a9ac50` 保留前 71 次请求，第三班用 16 次新请求完成。第 73 次工具消息送达第一联原行，第 74 次返回中的推理字段出现对应值，第 84 次写入成功。全部状态正确，RING 两个检查列仍错位。连续十次请求都有最新记忆，模型仍尝试寻找偏好文件。第四班第 90 次摘要触顶。保留前 89 次输入只加记录末尾提示后，该次摘要正常完成。第 109 次真实请求未收到响应头或用量，停止并单独预留，未重发。两条分支按日志重建各 47/47 项与快照一致。补充了写后读回核验提醒和失败查询提示，42 项定向测试与运行时类型检查通过。

**故障和文件边界**　合入 `codex/v060-terminal-receipt`、`codex/v060-local-stop` 和 `codex/v060-path-grants`。运行时与受控服务已验证[本地拒绝](v0.6.0-local-stop.md)、网络错误和结算错误可分开识别。[阶段文件清单](v0.6.0-path-grants.md)只适合宿主可公开完整文件名列表的任务。服务边界与离线会话的交叉检查覆盖了先注入后撤回、下一阶段的新材料、读写审批和输出完整性。

## v0.6.0 · 长任务复盘与异常复测

**交付位置**　本机打开 `HelmHarness-v06/output/v06-field/review/HelmHarness.html`，先看「最新实测」和 Q27 的真实返回，再从「问题索引」进入各次请求。`先读这份.md` 说明各编号和读法。`reader/ruff-control.html#w5` 能逐处核对切口、写入和回读，`reader/river.html#q65` 能追到更早的错误叙述。合订页、139 份单会话与独立对照报告、录制、快照和账本都只在忽略目录，不应转发。此前的 `output/v06/report/index.html`、练习册与原始日志包按原范围保留。要在自己的会话中记录同类证据，见[私密录制](v0.6.0-private-recording.md)。普通诊断导出不含推理原文。

**目标与基线**　Codex 在 `HelmHarness-v06` 的 `codex/v060-observability` 上继续开发，目标合入 `main`。主干和 `origin/main` 经核对为 `1d538360dcc6daf277b558df3a9782cb07ec710d`。依赖未合入的 `codex/v060-trace-plan`（`0b098148655b326790123ba66ea65d2fd33ebcea`）和 `codex/v060-p0`（`e77350c400b4996103e5e57edfe82128e31406e2`）。本轮按依赖整合录制、文件版本、Windows 兼容和采集成本等独立工作树。交付以当前短期分支为准，未推送、未开 PR、未改包版本或发版。

**复盘顺序**　从前 471 次请求的[问题索引](v0.6.0-findings.json)查 20 项，其中 5 项已修复、6 项部分缓解、6 项已定位、3 项待解决。113 个带真实新增用量的请求和 3 个本地停止位置组成 116 处证据，区分业务错误、执行缺陷、确认边界和剩余假设。仅凭日志复原时先封存判断，再与同一阶段的工作区副本、旁路流和用量核对。旧记录没有私密原文时，不能补录或把新复现实验的结论直接代入。

| 复测 | 能由相应日志支持的判断 | 仍要处理 |
| --- | --- | --- |
| [短中程对照](v0.6.0-deepseek-review.md) | 60 次新请求。S#54 的 2,048 输出 Token 全用于推理，正文为空，S#60 有正文但仍被截断。S#23 有完整工具流，混合了合法和未授权目标 | 旧 041 缺少同等旁证，保持未核销，未重新发题。不能从 HTTP 200 推断完整终态 |
| [巡展交接](v0.6.0-long-session.md) | river 一条会话 120 次真实派发、704,562 Token，首轮 55 次主答、1 次摘要。文件结果正确，Q65 已有错误叙述的线索，Q70 在答复中说错，Q82 写入文件 | Q86–120 又耗 207,099 Token 没有交付。只恢复追问不足以打断循环，时间顺序提示也未稳定恢复临时否决 |
| [Ruff 交接](v0.6.0-ruff-review.md) | 固定公开资料的自建任务。原切法 Q14–15 把 176 切开，Q17 写成 76。`4f9591d` 优先整行，从同一前缀重新生成后共同字段由 241/242 到 242/242。`7e350c0` 和 `32e8b6b` 给出 SDK 对照和[局部证据](v0.6.0-local-splits.md) | 另一次 242 项全对，但回读后连续 77 次同版读取，没有简报。9 次真实无工具末步有交接文字，接回运行仍保留失败状态。保留近期回执和末次交接默认关闭，交接中的附加引用仍需人工核对 |
| [日志与读者](../trace.md) | [此前复测](v0.6.0-trace-retest.md)的 13 份旧记录、2 份真实调用导出继续可用。原文录制仅限获准会话。新模板随实际工具集合变化，历史重放固定旧模板 | 历史两次中断的外部效果仍无法仅凭日志判定。新压力会话和接续实测的工具提示与当步工具集合一致，仍需防止自主重复读取 |
| [摘要边界与接续执行](v0.6.0-summary-incident.md) | 另有 90 次真实输入。Q11 摘要续写了没有执行的工具记录。分界提示和拒收保护加入后，前 10 次按原始字节回放，再用 25 次新请求完成全部四阶段。续跑 28 项日志复核一致 | 第三阶段的 238/242 与后续答复仍有错误。先查 `PLC0414` 的两个来源与后续摘要，避免把未看到当成不存在。补历史行的单次提案没有落盘，不能替代原交付 |
| [交付证据与文字复核](v0.6.0-guided-delivery.md) | [新版统计](v0.6.0-release-delivery.md)分别核算快照与当批交付。核查器按阶段结束前实际转交量计数，单步决策和缺文件快照的记忆任务各自检查 | 清单字段不能衡量解释正确性，回读同一版不证明来源正确。尚未实现通用的矛盾自动纠正 |

**费用**　经授权新增 60 + 501 次官方 DeepSeek Flash / low 请求，其中主答 469、摘要 92，共 3,443,251 Token。输入 2,958,900，输出 484,351（含 247,952 推理 Token）。479 次非空推理，82 次未收到文字。按[高峰价](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)估算本批 5.47372448 元，加此前用量和未知项预留 1.50402896 元，本地累计 6.97775344 元。未查平台账单，无新未知用量。重放不重复计费，未重试历史 041。限制在已检查的测试材料与本地临时工作区，未给执行模型 Shell、私人工作区或判分器。

**复验边界**　运行时行为见 `eaf5418`，私密查看器见 `14e07d5`、`0deb11a`，截断错误文字回归见 `326729b`。`d29d104` 的隔离复核涉及 139 份归档的 1,157 个可比项，均一致。含 18 份完整会话的 153 个文件时点、4 份无文件快照的记忆任务及 117 份独立决策。浏览器逐页核对 139 份文件，逐次核对输入、输出与工具槽，跳转与窄屏未发现异常，离线查看没有外联。`trace:audit` 用更新后的运行时和历史归档核对 129 份、10,748 项，另复查 251 个提示与 148 个游标。类型检查、构建、架构、离线验证通过。运行时 170 项，复盘与评测脚本 253 项，服务端追踪 50 项，新增私密校验后另做 66 项定向回归。`e588ef4` 新增 2 个单测及最后 54 次请求的归档校验，两次校验结果一致。非同一提交的测试次数不相加。

**发布前**　Windows 全仓检查仍有失败。[平台记录](v0.6.0-windows-validation.md)分项跟踪。`14e07d5` 的服务器检查通过 361 项、失败 71 项、跳过 7 项，其中一项 MCP 测试超时在 `0255615` 同机也能复现。`c39cba0` 修正测试轮询，保留原等待上限和间隔。合入后在 `79db082` 上独立重跑 MCP 服务 3 项均通过。再次执行 `pnpm check`，运行时 170 项通过，服务端 439 项中 362 项通过、70 项失败、7 项跳过。原超时用例通过，失败名称集合与 `0255615` 一致。全仓命令仍以 1 退出。复测期间仅增加独立归档核查脚本、对应单测和文档。目标 macOS 尚未验证。另见[采集开销](v0.6.0-trace-cost.md)，独立进程 10 对 64 步数据的元数据模式开销仍为 72.19%，高于 10% 目标。优先处理采集成本、工具反复读取和失效证据。仍处开发分支，未达发布验收。

## v0.6.0 · 长任务可复盘性（审计基线）

**当时交付**　完成[现状审计](v0.6.0-observability-audit.md)、[新版开发计划](v0.6.0-plan.md)、[记录设计草案](v0.6.0-trace-contract.md)和[可重跑的离线诊断](../development.md)。核心目标改为从一条真实任务中找出产生偏差的位置、系统反应和恢复证据，包含成功任务。此次未改变应用行为，尚未实现新日志系统或发布版本。

**输入与依赖**　主干和本次核对的 `origin/main` 为 `1d538360dcc6daf277b558df3a9782cb07ec710d`。本任务由 Codex 在短期分支 `codex/v060-trace-plan` 执行，依赖未合入的 `codex/v060-p0` 的 `e77350c400b4996103e5e57edfe82128e31406e2`。采用父分支的隔离传输、工具限制、终态与审批改动。合并目标为 `main`，需要先核对父分支整合情况，未推送、未提 PR。

**真实边界**　用户重新授权真实 API 后，另开一次四阶段合成交接，未恢复之前停机的 Harness-Bench。北京时间 2026-12-25 03:05，在干净的 `e77350c` 上调用官方 DeepSeek Flash / low。4 次核心校验请求和 19 次交接请求均有终态及用量，共 87,538 Token。按[当时官方单价](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)估计空闲时段约 0.05963 元，按高峰价约 0.11925 元。此前保守占用 1.25109056 元含历史未知项预留，累计本地占用 1.370344 元，非平台扣款。该轮已结束，不自动追加付费请求。

**主要证据**　交接 5 次写入与检查点一致。产品只统计到主循环 17 次，未纳入两次摘要合计 9,093 Token。归档号两次在构造摘要输入时被裁掉，回读后恢复。5 组离线 64 步对照说明材料位置及提案参数会影响最终可见性。本机任务目录 `output/trace/` 留存 `review.html`、`paid/record.json`、`analysis.json`、离线原始结果与 `HelmHarness-trace-audit.zip`，均不入库。

**验证范围**　Windows、Node 24.24.0，两项离线诊断对应 `0eae407`，应用源码为 `e77350c`。分别执行两轮，除计时外所有输出相同。原版投影重建核对了 17 个主请求的可见历史和 2 个摘要请求，Q15 的脱敏正文重算值与现场触发预算相差 1,973。Runtime 97/97，13 项存储、观测和验收定向测试通过，四包类型检查、架构检查与文档链接检查通过。全量 `pnpm check` 在服务端中止，357 项有 262 通过、88 失败、7 跳过。与上轮 `4bf8f66` 日志的失败名称集合一致，尚未逐项确认根因。尤其不能把 Hook、工作区恢复和分叉都写成跨平台已验收。未测默认长窗口的长时间自治或 macOS。

**接续入口**　按新版计划第一张单，先把不完整工具流的尝试、用量观察、终态和停机分开记录。保留当前隔离探针作对照，业务修复独立提交。原验收与公开题结果作为历史基线。

## v0.6.0 P0 · 真实工作区任务与压力边界（历史）

**该批已停机。** 按当时选择，只交付已尝试的 13 题与离线复核。没有对异常题重试，没有继续剩余 3 题。本分支尚未合入或发布。

**本轮输入**　北京时间 2026-12-25 01:56 至 02:00，代码 `4bf8f6625d7c9585f625d2584f18f46ebec459de`，上游 [Harness-Bench 固定快照与判分协议](v0.6.0-harness-bench.md)。四批核心均通过，每道公开题运行一次。只用官方 deepseek-flash / low，每次不超过 32,000 字节、2,048 输出 Token，每题不超过 8 次请求。隔离工作区仅开放文件定位和读写，正常运行没有这套评测限制。

**结果**　按 13 道任务等权平均为 62.00/100，6/13 达到上游成功条件。11 题正常结束且提交齐全，其中 5 题没通过。总计交付 27/32 份文件，96 次工具操作没有报错，28 次写入均有审批，所有输入保持原样。启动前运行 48 项判分对照和 16 题离线工具回放。没有使用上游完整容器、语义补分或模型判官。

| 批次 | 题号与实测百分制得分 | 通过 | 含核心请求数 |
| --- | --- | --- | --- |
| 1 | 070 得 30、074 得 30、079 得 41、251 得 70 | 0/4 | 30 |
| 2 | 240、246、248、250 均为 100 | 4/4 | 24 |
| 3 | 252 得 100、253 得 0、254 得 100、015 得 35 | 2/4 | 21 |
| 4 | 041 得 0。057、083、085 未执行且不计分 | 0/1 | 6 |

**只适合诊断短文件交付。** 与[上游通用任务目录](https://github.com/Qihoo360/harness-bench/blob/4b68fac5826615b235aa4499af545d94d9d8fb8d/catalog/task_catalog.csv)逐项核对，13 题全部属于初始工作区最小的 25/274 题。初始文件中位数 1,077 字节，全库为 7,232.5 字节。13 题的题面和输入文件共 28,952 字节。单题步数中位数 5，最大 7。8 道 hard 恰好也是最小的 8 题，通过 6 道。5 道 medium 全部未过。难度、材料大小和任务类型混杂，无重复试验、无同条件对照，无法推断全库表现、长程能力或 Harness 独立增益。

**用量**　81 次 HTTP 200 中有 80 次可核算。公开题 65 次请求中的 64 次合计 179,420 Token，核心 16 次合计 16,597 Token。已知输入共 165,083，缓存命中 141,440，输出 30,934，含推理 8,909。单次最大已知输入 6,749 Token。按[测试时段定价](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)估算本轮已知部分 0.15020780 元，按高峰价 0.30041560 元。041 异常请求另行预留 0.09 元。历史任务及本轮以高峰价加两笔未知预留汇总为 1.25109056 元。未核对账户实际扣款。

### 离线取证与未解问题

- 复用已记录的动作，13 题首轮请求体长度、96 条工具返回与 27 份最终文件均可复现。独立按题面计算，6 道满分题的结构化输出一致。最后写入后曾被完整读回的文件有 7 份。回读可以帮助发现问题，是否必需取决于题面。
- 246 的初稿错误地认为还可多排一个任务，模型回读后自行纠正。穷举 243 种安排证实最多排 3 项。旧稿也得满分。分别在 6 份满分交接说明中追加一条矛盾断言，6 题仍满分。单独删除说明后均以 80 分通过。079 只规范证据和动作格式，41 分变为 100 分。251 只删除四个额外字段，70 分变为 100 分。所有改动只对副本生效，未回填成绩。
- 253 在第 3 次请求以 `length` 结束，2,048 个输出 Token 全用于推理，正文为空。运行时记录 `INCOMPLETE_RESPONSE`。041 第 2 次请求含工具增量且临时用量触及 2,048，但没有通过校验的最终消息，记录 `provider_protocol` 后停机。离线构造缺终止、参数不完整、工具调用与结束原因不一致均可复现此错误码，证据不足以确认唯一原因。
- 逐步还原文件，到第 4 步时已有 6 题的产物可通过，但只有 2 题同时给出最终答复。把实测的每个请求体算术增加 16 KiB，有 4/13 题至少一次超限。增加 24 KiB 则为 12/13。这是固定轨迹的边界推算，未测扩展上下文时的模型行为。
- 本机 `output/hb/` 保留 `review.html`、原始报告、判分、逐请求和逐工具 CSV、22 次修改对照与 `HelmHarness-13-offline.zip`。压缩包已解压验证。数据与生成物不入库。

### 验证与后续方向

- `4bf8f66` 在 Windows 执行 `pnpm check`，Runtime 97/97，服务端 357 项中通过 262、失败 88、跳过 7。对比 `1d53836` 无新增失败名称，无法据此判定每个根因。架构检查通过。补齐测试用的审批对象字段后，`1949b8d` 对应内容的 `pnpm typecheck` 与 16 项定向测试通过，未改动真实运行代码。报告在桌面和移动视口逐题检查。
- 更早的[问答与本地任务诊断](v0.6.0-evidence.md)用于复现故障。文件与直给两组各 100 题，答案正确分别 87 和 79，严格验收均为 65。另一轮合成任务 18/20。不同提交混合，未据此估算模型或框架效果。`d8593b8` 对 199 个可用终态做离线回放后，17 个截断结果从错误的已完成转为失败，182 个正常结果保持不变。重开数据库后重复请求无额外调用，未重新生成答案。
- 后续优先区分工具参数截断、缺终态和结束原因冲突，保留可信用量边界。后续压力评估应预先按材料大小、任务类型分层，明确最终答复、产物核验及重复运行标准，单独测压缩、恢复与跨平台行为。该批结束时未启动后续评测。

## v0.6.0 P0 · 早期 DeepSeek 验收和受限工具任务基线

**当时结论**　真实核心已通过，首轮独立任务 14/20。修复后对其中 5 题单独复测，5/5 通过。新版本尚未在相同步数下重跑完整 20 题。Windows 全量检查仍有既有失败。此次未发布版本。

**工作分支**　Codex 在独立工作树 `codex/v060-p0` 开发，目标分支为 `main`。起点 `origin/main` 与附注标签 `v0.5.0` 均指向 `1d538360dcc6daf277b558df3a9782cb07ec710d`。包版本仍为 0.5.0。运行方式、保护条件和题目范围见 [P0 验收协议](v0.6.0.md)。

- `524bf26`、`725bec1` 增加分版本归档、工具白名单、出站检查、两层零重试、Token 用量与费用保护、离线回放和 20 道合成任务。普通会话仍使用原工具集合和重试策略。
- `3cd61b5` 区分定位文件、实际读取和续行重读，增加失败题复测及答复分类。`7dd8288` 补充默认回复格式约束。此前测到只要求确认读取时提前复述编号。
- `55d5b12` 要求每段摘要正常结束，拒绝被截断或被过滤的非空片段，保留原投影。`8d60ba8` 记录各次结束原因、空正文和失败阶段，并核对限制读取题的实际路径。
- `be9fb3f` 修复迟到的 HTTP 回执把页面从失败改回压缩中的问题。`f827142` 让跨进程锁测试持有锁对象并主动触发垃圾回收，实际存储实现未改动。

### 真实 DeepSeek 验收

2026-12-24，北京时间 22 时 56 分至 23 时 12 分。全部使用 `deepseek-flash`，开启思考，强度 `low`，每次最多 16,000 字节请求和 512 个输出 Token。各轮从独立核心开始，使用新建的本地合成数据，原始报告按被测提交与时间分开存放。

| 提交 | 核心 | 独立题通过数 | 请求数 | 观察 |
| --- | --- | --- | ---: | --- |
| `9588a2a` | 通过 | 14/20 | 60 | 每题至多 4 次。端口和重复段编辑均已写对文件，缺最终回复。库存差、限制读取与 CSV 求和的答复未精确匹配。交接压缩题在首次读取或回执阶段停止，早期判据未区分定位操作与回执错误。 |
| `3cd61b5` | 通过 | 3/6 | 23 | 每题至多 6 次。两道编辑和库存差通过。限制读取、CSV 求和含目标值及多余文字，交接题在确认读取时带出编号。严格答案检查未放宽。 |
| `7dd8288` | 未通过 | 6 题均未执行 | 3 | 摘要请求的 512 个输出 Token 全用于推理，没有有效检查点，按规则停止。该轮未记录结束原因。 |
| `8d60ba8` | 通过 | 5/5 | 21 | 库存差、限制读取、重复段编辑、交接压缩、CSV 求和通过。核心四次请求分别为 3,967、4,335、2,834、2,618 字节，摘要覆盖前 4 条消息，估算 749 → 154 Token，续行精确复述且未重读。 |

四轮 107 次请求均返回 200 并报告用量，最大请求体 6,064 字节。总输入 124,756 Token，其中 95,994 命中缓存，输出 6,570 Token，含推理 2,574 Token。按[官方价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)和调用时段估算约 0.05696 元，全部按高峰价为 0.11392 元。未查账户账单。不同轮次的题目、代码、步数及随机值有差异，单轮结果不能证明稳定性。

### 本地工程验证

- 环境为 Windows、Node 24.24.0、pnpm 11.25.0，按锁文件安装且禁用安装脚本。`8d60ba8` 与 `f827142` 上 `pnpm verify:offline` 21/21，55 次本地 SSE 回放，零外发，最大 6,229 字节。同一组消息下，在本机测得默认 52 个工具的首包为 34,124 字节，核心仅开放 1 个工具，首包为 3,967 字节。未外发全量首包。
- `8d60ba8` 和 Web 修复后生产构建、四包类型、219 个源文件的架构正反检查、Python 3.12 文档检查通过。构建仍提示部分分块超过 500 kB。4 个新压缩用例在修复前全部失败，修复后通过。
- `be9fb3f` 的独立 `pnpm check` 运行到 Server 测试处失败。Runtime 87/87。Server 341 项，246 通过、88 失败、7 跳过，验收专项 13/13 通过。`1d53836` 原始快照为 232 通过、89 失败、7 跳过。88 个失败用例名均在原始快照中出现过。涉及桌面 helper、进程、工具路径、权限和文档依赖等，未逐项确认根因。另一次并发构建影响了测试加载，结果已排除。
- 基线多出的失败是跨进程锁测试。独立实验中，丢弃锁句柄后强制回收可让第二个进程进入，持有句柄和真实 `openHarnessStore` 均能阻止。`f827142` 的该用例强制回收后连续通过 3 次，服务端类型检查通过。
- `f827142` 上 Chrome 159 受控回归 `pnpm verify:compaction-ui` 先正常压缩，再模拟截断并推迟 HTTP 回执。修复前失败提示回退为运行中，修复后保留旧检查点及 8 条历史，能够继续回答，只有 1 次文件读取。未重跑完整旧版 UI 套件或实体 macOS。
- `8d60ba8` 上 `pnpm eval:run` 完成原受控套件的 4 组对照和 8 个场景，其中 6 个通过。默认 Hooks 缺少 `/bin/sh`，PDF 场景无法启动可用的 Python 工作进程。早期诊断进程临时指定 Git for Windows 的 sh、Python 和大写 `PATH` 后为 8/8，系统设置未改动。这不代表默认 Windows 入口已修复。

### 首轮结束时的计划（历史）

1. 固定版本、题集与请求上限，对完整 20 题再次做同条件测量。单独比较预留收尾步骤对编辑类任务的影响。真实调用前说明范围和费用。
2. 优先在 macOS 上复核 `pnpm check` 和受控场景，再分组处理 Windows 路径、进程及依赖问题。全量工具发现和长会话中的多次自动压缩仍需单独对照。
3. 按授权走任务分支 PR 流程，验收主干后再考虑包版本、标签和 Release。

## v0.5.0 架构级重做与全量 Bug 清扫（Phase 0–7 全部完成）

基于对 `v0.4.0` 的全链路审查，按用户确认的四项决策完成全面重构与缺陷清扫：
1. **只做 DeepSeek**：彻底移除伪多商预设（OpenAI / OpenRouter / Ollama），聚焦 DeepSeek 原生能力（视觉多模态 `user`/`tool` 图片块、深度思考、`medium` 推理强度、`fastModel` 副模型、Prompt Cache 命中与 USD/CNY 费用节省核算、实时连接测试与模型发现）。
2. **引入四档权限与规则引擎**：`PermissionManager` 四档会话模式（`plan` / `ask` / `auto-edit` / `sandbox-auto`）+ 会话级/持久化 Allow/Deny 规则 + 安全只读 Shell 分类器 + 破坏性 Shell 守卫 + 审批条四按钮决策（允许一次 / 本会话允许 / 记住规则 / 拒绝）。
3. **升级时空模型**：Shadow-Git 全工作区快照（透明捕获 `shell` / `task_*` / `mcp__*` 对工作区文件的修改，支持多阶段逆序恢复、409 冲突强制覆盖与对话同步回退）+ 对话 DAG 分支（编辑重发、重新生成、从任意轮次分叉、顶栏 `< i/N >` 分支切换器）+ Worktree 完整管理（`helm/` 前缀、状态/Diff/删除）。
4. **先全部重做，再解决 Bug**：按 Phase 0–6 分阶段交付全部重构，Phase 7 完成全量回归、QuickJS OOM 释放防崩溃修复、脚本/评估修复、文档同步与真实 Chrome 端到端验收。

### v0.5.0 分阶段交付摘要

- **Phase 0（契约与安全底座）**：新增 `@helmharness/contracts` 共享契约包、统一 pnpm 4 包 workspace 与严格 DAG 架构门禁、macOS Keychain 密钥加密存储、内容寻址 `BlobStore`（`/api/blobs/:id`）、全局事件总线 `/api/stream`、`authToken` 与 `/api/*` 严格 JSON 404 及文件下载 XSS 加固。
- **Phase 1（DeepSeek 核心与运行性能）**：原生 `user` 角色多模态图片透传、`read_only_parallel` 并行只读工具执行、可重试 `ProviderError` 指数退避、KV-Cache 友好的动态 Hook 尾部注入、SQLite `synchronous=NORMAL` 与复合索引、`list_session_files` 工具、`POST /api/settings/test` 与 `GET /api/settings/models`。
- **Phase 2（权限、沙箱、目标与 Code Mode）**：四档权限引擎与 `/api/sessions/:id/permissions`、Seatbelt `.git/hooks` 根路径锚定与隔离 `scratchTmp`、Goals `cancelled` 终态与 `POST /api/sessions/:id/goal`、`ask_user` 全局提醒与 0 选项自由输入、QuickJS 安全 `console.log` / 56 MiB 限额 / 事件驱动零轮询唤醒与 OOM 释放保护（释放前解除内存上限防止 `JS_FreeRuntime` 断言崩溃）。
- **Phase 3（Shadow-Git、DAG 与 Worktree）**：`ShadowGitStore` 集成、对话 DAG `GET /api/sessions/:id/branches` 与 `POST /api/sessions/:id/rewind`、Worktree 管理路由与会话删除自动清理、Code Review 支持 unborn HEAD / 锁文件排除 / 256 KiB Diff 上限与禁用修改类 Hooks。
- **Phase 4（IDE 工作区、终端环缓冲、文档与成本）**：工作区有界前缀读修复 OOM、SVG 预览、`PUT /workspace/file` 内联原子保存、`GET /workspace/grep` 全文检索、`GET /workspace/git` Diff；后台任务 128 KiB 滚动尾缓冲与 HTTP 控制路由；文档 Worker 密钥脱敏、`-pid` 进程组强杀、ReportLab XML 转义与 CJK 字体、XLSX 路径/XXE/Zip-Bomb 校验、LaTeX `-no-shell-escape` + `openin_any=p` 安全隔离；DeepSeek USD/CNY 成本与缓存节省统计。
- **Phase 5（Hooks、Memory、MCP、Browser、Desktop、Skills）**：Hooks 倒序日志、抗前导输出 JSON 解析、`stdin` EPIPE 保护、`updatedInput`/`permissionDecision` 接线与 `POST /api/hooks/test`；Memory 60s 后台空闲定时巩固、全局 `global` 作用域、手工笔记即时注入与 `fastModel` 路由；MCP 安全环境变量保留与 0 服务动态隐藏；Browser 多标签即时刷新、单次 CDP `Input.insertText`、`dialog` 自动关闭与 Chromium 回退；Desktop 按 `darwin` 平台门控；Skills/规则自动发现 `~/.agents` / `~/.claude` / `~/.codex`。
- **Phase 6（高性能前端与全功能控制台）**：`shiki/core` + JS 引擎使构建产物从 **12 MB / 366 文件** 缩减至 **4.4 MB / 92 文件（主包 93 kB gzip）**；`<StreamingTurnLeaf>` 独立订阅与 60fps rAF 节流消除流式重渲染；全局 SSE 同步与后台桌面通知；4 档权限切换器 + 4 按钮审批条；对话 DAG 编辑重发/重新生成/分支切换；IDE 工作区（文件/全文 Grep/Git Diff/内联编辑保存）+ 终端任务 Tab + 浏览器 FIFO 队列与隐藏 `<textarea>` CJK IME 桥接；DeepSeek 专属设置页、MCP 编辑/JSON 导入与 `expectedFingerprint` 修复、Skills 在线启停、Hooks 用户规则 CRUD 与试运行、Memory 全局笔记与检索。

### v0.5.0 验证与证据（Node 24.21.0 / pnpm 11.7.0，零付费真实模型调用）

- `pnpm build`：`@helmharness/contracts`、`@helmharness/runtime` 与 `helmharness-web` 生产构建全部通过（`apps/web/dist` 4.4 MB / 92 资源）。
- `pnpm check`：Runtime 83/83、Server 328/328（含 `phase2-v050`、`phase3-v050`、`phase4-v050`、`phase5-v050`、`code-mode` OOM 回归等全部单测）、四包 `typecheck`、218 源文件 4 包 DAG 架构正负门禁、仓库文档链接检查全部通过。
- `node scripts/eval/run-eval.ts`：受控评估 8/8 场景、4/4 对照实验全通过（修正单文件 Code Mode 结论动态计算逻辑）。
- `pnpm verify:v040`：真实 Chrome Playwright 28/28 向下兼容回归全通过（390px 零横向溢出、零控制台/页面错误）。
- `pnpm verify:v050`：真实 Chrome Playwright **12/12** v0.5.0 专项全链路验收全通过（DeepSeek 专属设置与 `medium`/`fastModel`、Memory 全局笔记、MCP 信任 `expectedFingerprint`、Hooks 用户规则 CRUD 与试运行、四档权限与 `approve_session` 自动放行、Shadow-Git 捕获 `shell` 改动与 409 强制覆盖恢复、工作区全文 Grep + 内联保存 + Git Diff + 终端 Tab、多模态图片上传与来源缩略图、对话 DAG 编辑重发与 `2/2` 分支切换、DeepSeek 成本 KPI、零控制台/页面/5xx 错误）。
- **未验证范围**：全部自动化与真浏览器验收采用本地受控 Provider（零付费真实 DeepSeek API 调用）；未在无头环境重跑物理 macOS TCC 桌面控制或非 macOS 操作系统。

### v0.5.0 发布时的后续事项

- 当时验收脚本的 16,000 字节上限与全量工具定义冲突，后续处理见上方 v0.6.0 P0 记录。对 `653ebaa` 离线拦截的首个请求为 49,534 字节，未发往模型。
- [Freefall 研究](../research/freefall.md)已保留。独立工作树 `install_latest_skydive` 仍有运行中的本地集成，未并入 v0.5.0。移植前审核第三方源码、权限和安装脚本。

## v0.4.0 自研前端重构与单协议切换（Phase 1–7 全部完成）

需求与分阶段路线见 [v0.4.0 规格](v0.4.0.md)，五轮设计打磨与交互升级明细见 [设计打磨记录](v0.4.0-design-polish.md)。已按用户确认完成 **Phase 7 正式切换**：原平行目录 `apps/web-v2` 已晋升替换 `apps/web`（保留 `apps/web/shared/*.ts` 四个纯 wire 契约），彻底移除 `@deepseek-ai/dsh-*`、`@deepseek-ai/cordis*`、`apps/server/src/dsh/`、`vendor/dsh-web` 与旧版 DSH 前端兼容脚本，前后端全面收敛为单一 REST + SSE 协议。

### 已交付改动汇总

- **服务端能力补齐（零改动 `packages/runtime`）**：
  - 工作区只读浏览：`apps/server/src/workspace/http.ts`（`GET /api/sessions/:id/workspace/{tree,file,search}`，复用 `PathGuard` 隔离与逃逸拦截）。
  - 会话管理：`PATCH /api/sessions/:id`（重命名）与 `DELETE /api/sessions/:id`（运行中返回 409 `SESSION_BUSY`）。
  - Skills 观测与确定性激活：`GET /api/sessions/:id/instructions`、`POST/DELETE /api/sessions/:id/skills/:name`，以及 `POST /api/sessions/:id/messages` 结构化 `skills` 字段（服务端调用 `SkillLibrary.load()` 直接注入系统指令）。
  - 多问题交互询问：`apps/server/src/questions/`（`ask_user` 工具与 `GET /api/sessions/:id/questions`、`POST /api/questions/:id`，支持同时 1–6 题单选/多选/推荐/自定义补充）；`POST /api/approvals/:id` 支持可选 `reason`。
  - 浏览器动态尺寸：`apps/web/shared/browser-contract.ts` 与 `apps/server/src/browser/` 支持 `resize` 动作与 `start.viewport`。
  - 单协议入口收敛：`apps/server/src/{application,cli,main}.ts` 直接经 `static-web.ts` 托管 `apps/web/dist` 与 `/api/*` REST/SSE。
- **完全自研 Web 前端（`apps/web`）**：
  - 技术栈：React 18.3 + TypeScript 6 + Vite 6 + Tailwind CSS v4 + Radix UI Primitives + Lucide + Zustand + Shiki + KaTeX + ReactMarkdown（零 DSH/Cordis 包）。
  - 视觉与产品语言：中性单色墨迹体系 + 精密蓝交互链接（`--hh-link`）+ 掌舵航仪产品语言（`HelmMark` 航向指针校准动效、改航、压缩菱形路标）；非全屏与全屏严格三栏同级停靠（零遮罩），独立全窗口控制台整合「设置」与「扩展中心」。
  - 核心交互体验：长周期连续工作折叠（最终汇报优先，折叠态零中间 DOM 挂载，展开分段加载）+ 对话行内 `回退`（紧邻 `复制`，按 `toolCallId` 精确关联 `StageCheckpoint` 并支持 409 冲突处理）+ 全链路实时等待计时与观测持久耗时 + 停靠式新版语法高亮审批条 & 多问题交互询问卡 + 精密蓝压缩引用芯片（文件/行号直跳工作区、技能直达扩展中心、长 URL 压缩）+ 面向 100+ 技能的 `/skill:` 模糊检索与结构化芯片挂载 + 自适应共享浏览器 + Codex 风格「来源」Tab 与内联交付结果 + 重做「观测」与「模型与密钥」设置页。

### 正式切换后验证与证据（Node 26.14.0，零付费真实模型调用）

- `pnpm build`：`@helmharness/runtime` 与正式 `apps/web` 生产静态构建通过。
- `pnpm check`：Runtime 79/79、Server 314/314（含 `v040-apis.test.ts`、`questions.test.ts`、26/26 浏览器单测与去 DSH 后的 `application.test.ts`/`message-origin.test.ts`）、三包 `typecheck`、164 源文件架构正负门禁、仓库文档链接检查全部通过。
- `pnpm verify:v040`（`scripts/verification/v040-ui.ts`）：正式 `apps/web` 单协议下真实 Chrome Playwright **28/28** 断言全通过（含新建/重命名、审批刷新持久化与执行、工作过程折叠展开、行内蓝色文件芯片跳转工作区、行内回退删除磁盘文件、多问题 `ask_user` 联答、`/skill:` 缩写模糊搜索与芯片挂载、`@` 补全、实时等待计时、Steer 与停止、扩展中心 MCP/Skills/Hooks 信任/工具链、亮暗主题与只写密钥、960px/786px 非全屏同级停靠、390×844 零横向溢出与零控制台错误）。
- **未验证范围**：使用受控 Provider 验证全链路与界面，未发起真实付费模型请求；物理 macOS TCC 桌面与非 macOS 浏览器未在本次无头环境中重跑。

### 下一步

- 分支 `frontend_redesign_v040` 已具备合并至主分支与发布 `v0.4.0` 标签的条件；按需执行 `pnpm demo:showcase` 或 `pnpm start` 做最终人工复核后即可决定合并与打标。

## v0.3.0 全量交付与受控验收（M1–M6 + E1–E6 集成回归）

需求见[v0.3.0 范围](v0.3.0.md)，关键取舍见[决定记录](../decisions.md)，机制与面试追问见[机制说明](../mechanisms.md)。本轮在干净基线 `0c71105` 上连续完成 M5 观测、M6 评估基线、M2 Hooks、M3 文件处理与成果交付、M4 Checkpoint 恢复、M6 全量评估与真实 Chrome UI 验收，以及统一候选版本 `2000d2a` 上的全量回归（零付费真实模型 API 调用，未改写 4317 常驻实例）。

### 已交付模块汇总

| 模块 | 关键实现 | 验收证据 |
| --- | --- | --- |
| M1 长期记忆（P0） | `apps/server/src/memory/`、`memories.sqlite`、两阶段提取/巩固、作用域与 worktree 归并、`@helmharness/memory` 原生设置页 | `memory-{store,pipeline,http}.test.ts`、`pnpm eval:run` 记忆对照、`pnpm verify:v030` 真实 Chrome 设置页 |
| M2 Hooks 生命周期（P0） | `packages/runtime/src/ports/hooks.ts` + `apps/server/src/hooks/`、`hooks.sqlite`、10 事件、SHA-256 项目信任、进程组超时/取消、原生“Hooks 生命周期”设置页 | `apps/server/tests/hooks.test.ts`（普通工具与 Code Mode 共用拦截、未信任不执行、篡改失信、超时取消、关闭 Hooks 保留审批）、`pnpm verify:v030` |
| M3 文件处理与成果交付（P0） | `apps/server/src/files/` + `doc_worker.py`、`files.sqlite`、多文件上传/拖拽/粘贴/工作区引用、PDF/DOCX(OOXML修订)/XLSX(公式+图表)/PPTX/图片/MD/CSV/JSON/LaTeX、渲染预览与导出、`FilesArtifactsControl.tsx` | `apps/server/tests/files.test.ts`（论文+审稿意见→修订 DOCX+PDF 预览+重启恢复；全格式真实样本；缺失依赖/越权/损坏负例）、`pnpm verify:v030` PDF PNG 解码 |
| M4 Checkpoint 与恢复（P1） | `apps/server/src/checkpoints/`、`checkpoints.sqlite` + blob 快照、透明工具包装、单文件/阶段恢复、外部并发编辑 409 阻断、不可恢复副作用明示、`CheckpointsControl.tsx` | `apps/server/tests/checkpoints.test.ts`（保留未提交修改、两轮编辑、单文件与阶段恢复、外部编辑 409 冲突）、`pnpm verify:v030` |
| M5 上下文、Token 与观测（P1） | `packages/runtime` 缓存/推理 Token 与预算快照 + `apps/server/src/observability/`、`/api/sessions/:id/observability`、`ObservabilityControl.tsx` | `apps/server/tests/observability.test.ts`（实测/估算/缺失区分、缓存命中、工具失败重试、记忆检索/注入/引用分离）、`pnpm verify:v030` |
| M6 Agent 行为评估（P0） | `scripts/eval/{types,run-eval}.ts`、`pnpm eval:baseline` / `pnpm eval:run`、基线 [baseline-v0.3.0.json](../../scripts/eval/baseline-v0.3.0.json) 与终版 [report-v0.3.0.json](../../scripts/eval/report-v0.3.0.json) | 8/8 场景全通过，4 组对照实验（记忆开关、压缩前后、Code Mode 8 文件过滤节省 83,871 估算 token / -7 步，及单文件小任务开销对照） |

### 统一候选版本集成与回归证据（Node 26.14.0，基线代码 `2000d2a`）

- `pnpm check`：Runtime 79/79、Server 332/332、三包 `typecheck`、161 源文件架构边界正负门禁、仓库文档检查全部通过。
- `pnpm check:compat`：4 个本地插件构建、`tsc`、静态隔离门禁、真实 Chrome `e2e.ts` 与 `control-plane.ts`（19/19 断言）全部通过。
- `pnpm verify:v030`：真实 Chrome 6/6 全通过（M1/M2/M3/M4/M5 界面与零异常控制台错误），证据见 `output/v0.3.0/ui-2026-12-14T06-41-59.074Z/evidence.json`。
- `pnpm verify:workflows`：E1–E6 真实 Chrome 回归 7/7 通过，证据见 `output/execution-workflows/ui-2026-12-14T06-45-13.263Z/`。
- `pnpm verify:release`：v0.1.0 真实 Chrome 回归 15/15 通过，证据见 `output/v0.1.0/verification-DC5G4L/evidence.json`。
- `node apps/web/tests/goal-real-backend.ts`：v0.2 持续目标重启与证据完成回归 11/11 通过，证据见 `apps/web/test-results/goal-real-backend/2026-12-14T06-45-46-518Z/real-evidence.json`。

### 未验证范围与边界

- 本轮全部验收与 M6 评估使用受控 Provider，**零付费真实模型/Search/Fetch/余额 API 调用**；受控证据证明内核、协议、工具、权限、持久化、渲染与界面链路，不代替真实模型自主规划或自然语言交付质量评测。
- 未在本次无头会话中重跑依赖物理 TCC 桌面的 `desktop-real-backend.ts` 与 `scripts/desktop/verify-native.mjs --act`（保留 v0.2.0 实机证据）；未验证 Safari/Firefox、触屏、读屏或非 macOS 操作系统。
- 后续工作按 [v0.3.0 范围](v0.3.0.md) 原则上冻结新增功能，转向真实使用、可靠性、性能和体验打磨；如需真实模型自然任务评估，待另行授权。

## v0.3.0 M1 长期记忆系统（原始整合明细）

需求见[v0.3.0 范围](v0.3.0.md)，调研与选型依据见[选型调研](../research/long-term-memory/02-adopt-existing-solution.md)与[决定记录](../decisions.md)。已按用户选定的路线 B，参考 OpenAI Codex 开源实现（`codex-rs/memories/`，commit `8b7448bd`，Apache-2.0）完成独立长期记忆模块、服务集成、REST 接口、原生 DSH 设置页及 M1 受控验收测试。

### 已交付实现

- **独立记忆内核（[模块说明](../../apps/server/src/memory/README.md)）**：独立存储于 `<dataDir>/memories.sqlite`（WAL + FULL + FTS5，0600）和 `<dataDir>/memory-config.json`（原子写入 0600），主开关默认关闭（可由设置页或 `HELMHARNESS_MEMORY_ENABLED=1` 启用）。`packages/runtime` 零新增依赖。
- **两阶段流水线**：Phase 1（`phase1.ts`）带租约与失败退避并发提取空闲非活动会话，支持 `succeeded_no_output`、落盘前密钥脱敏，并在渲染历史时省略 `memory_read`/`memory_search` 工具输出与引用块防止已删记忆回流；Phase 2（`phase2.ts`）按 `(userId, agentId, projectScope)` 串行巩固，以内容哈希 diff 驱动单次无工具模型调用，无变更零调用，拒绝指向已删来源的摘要。
- **作用域与隔离（`scope.ts`）**：提取、检索（FTS5 + 中文/标识符子串混合）、读取、笔记与合并摘要按 `(userId, agentId, projectScope)` 确定性隔离；Git worktree 经 `.git` 文件与 `commondir` 自动归并回主仓库 `projectScope`。
- **读路径、工具与安全边界**：读路径经 `InstructionSource.load` 注入 `MEMORY_SUMMARY`，不进入持久历史且不授予执行权限；工具 `memory_read`（支持 `includeSourceQuotes` 追溯原话）、`memory_search`、`memory_note` 经 `ToolRegistry` 组合，只读审查仅开放前两项只读工具；解析 `<helm-mem-citation>` 统计 `usage_count` 并写入每会话审计日志（注入/读取/引用/检索/笔记）。
- **REST 与原生 DSH 设置页**：`/api/memory/*` 与 `/api/sessions/:id/memory` 复用 loopback Host/Origin 准入；前端以 `@helmharness/memory` 插件挂入原生“设置 → 长期记忆”，支持总开关/会话开关、立即整理、查看合并摘要与会话引用审计、条目原话追溯/编辑/删除、笔记增删与清空全部记忆。

### 本地验证与未验证范围

- Node 26.14.0：
  - `pnpm check`（含 `packages/runtime` 79/79、`apps/server` 324/324，含新增 3 组 M1 测试 `memory-store.test.ts`、`memory-pipeline.test.ts`、`memory-http.test.ts`）、三包 `typecheck`、137 源文件架构正负门禁及 `scripts/check_repository.py` 文档检查全部通过。
  - M1 受控验收覆盖：双边界（内核独立 + 前端复用）跨会话保留、原话追溯与引用计数、删除后立即擦除指针与再巩固防复现、服务重启持久、Git worktree 分叉继承、无关项目与不同身份严格隔离、历史记忆不授予 `write_file` 审批权限、只读审查阻断 `memory_note`、失败退避恢复、幂等零调用以及记忆开关对照指标。
  - `pnpm check:compat` 全流程通过（含 `@helmharness/memory` 插件打包、`tsc`、34 个 boot row 的静态隔离正负门禁、真实 Chrome `e2e.ts` 与 `control-plane.ts`）。
- **未验证范围**：未调用真实付费模型验证自然语言提取/巩固质量或真实 token 账单开销；未在真实浏览器中对“设置 → 长期记忆”页面的全部交互按钮做单独 Playwright 端到端点击验收（仅验证了插件打包、类型、静态隔离及真浏览器壳加载无回归）。

## 执行与开发工作流扩展

基线 `7302e73`，接续检查点 `350b13d`，分支 `codex/execution-workflows`。本轮在该检查点上完成六项扩展的本地受控验收。范围与机制见[工作流说明](execution-workflows.md)，复跑见[开发说明](../development.md)。本轮不调用真实模型、搜索或余额 API，不改变正常 4317 的服务及前端资源。旧长对话无需恢复。

### 最终行为与独立审查

- macOS Seatbelt 约束 shell、后台 pipe/PTY，生产默认 workspace-write、network off，限制不可用时拒绝执行。真实 PTY 的输入、resize、EOT、超时、停止与作业组清理由进程测试覆盖。限制范围仅为命令启动路径。
- 运行中纠正先持久化，再闭合旧工具组并在同一运行应用。独立审查发现 prepare 期间的纠正可能先于旧审批登记，普通工具和 JavaScript 子调用均已复现并补回归。登记前统一复查取消和纠正状态。Web 预先绑定 runId，DSH steer 缺少目标 runId 时拒绝。
- 分叉保留安全消息、有效压缩点和 lineage，排除活动执行、审批、目标与进程。独立 worktree 使用 codex/ 分支，放在敏感 dataDir 之外。UI 根据来源识别分叉，并核对源目录未提交文本与分叉的 Git 版本。
- 工作区、提交和基准审查固定差异，工具白名单限制只读，分叉与重启保留身份。独立审查发现默认 git show 可能遗漏合并引入的文件，已按第一父提交比较并用真实合并回归。审查面板明确分叉仍只读。
- 无状态 QuickJS WASM 经 Runtime 分派子工具，子调用有独立审批和审计。旧 UI 测试搜索原始工具名失败，本轮实际展开本地化父行和 read_file 子行，核对程序、文件名与读取结果。

### 本地证据

- Node 26.14.0，`pnpm check` 通过，Runtime 79/79、server 318/318、类型、120 源文件架构边界与负例、文档。日志 `output/execution-workflows/check-next.log`。
- 隔离前端 `output/execution-workflows/checkout-ptuzgzyz/apps/web`，同步工作流组件后重新生成插件并执行 Vite build。按 check:compat 的顺序直接运行构建插件、tsc、隔离正反例、e2e 与 control-plane。窄屏设置测试改为等待异步加载后的无密钥提示。全流程通过，见 `output/execution-workflows/compat.log`。
- `pnpm verify:workflows` 7/7 通过，含 390px 模态框和刷新后身份，见 `output/execution-workflows/ui-2026-12-12T06-05-07.825Z/evidence.json` 及同目录截图。旧 release 基线 15/15 通过，见 `output/v0.1.0/verification-RdvHaE/evidence.json`。本轮相对 350b13d 的工作区补丁哈希见 `output/execution-workflows/verified-diff.sha256`。
- 验收使用真实 Chrome、本地服务、SQLite、Git 和受控 Provider。未验证真实模型的审查质量、token 节省比例或其他操作系统的限制模式。旧版基线回归不覆盖整个 v0.2.0 验收矩阵。原始产物留在本机 output 下，不入 Git。

## v0.2.0 已验收

完整原始范围见 [开发与验收](v0.2.0.md)，逐项完成证据见 [最终报告](../../scripts/verification/v02-acceptance.md)，复跑与各路径说明见 [验证入口](../../scripts/verification/README.md)。主实现 `fd81ed2`，最终隔离整合树 `85200e9` 的 apps/packages 与其一致；本次归档只同步版本0.2.0及说明。v0.1.0本地标签保留，v0.2.0归档标签指向本次收尾提交，无远端、未推送或发布。

已交付：精确工具/后台进程、AGENTS/Skills、MCP、搜索抓取、TS/JS/Python代码导航、真实共享浏览器与面板、macOS桌面、持久目标和富结果图片。前期模块由DeepSeek Harness交付；按用户2026-12-07的新要求，后续由主Codex和原生子Agent完成，不再向DeepSeek Harness派活。

| 完成条件 | 最终实测 |
| --- | --- |
| 全量工程检查 | 主 `pnpm check`：Runtime75、server280、类型、110源文件架构边界/负对照、文档全部通过。 |
| 真实前端 | 隔离完整build、`pnpm check:compat`通过；旧版release回归15项通过。未覆盖正常4317资源或数据。 |
| 代码/研究/持续目标组合 | 最终85200e9，19项全true、39步受控Provider、1实际压缩、2续行；原task/PID跨暂停/压缩/恢复，明确清理后PID消失。 |
| 目标重启与证据完成 | 最终11项全true，实际服务重启后disarmed、显式恢复、证据完成；可信自动来源与原始Provider指令保留。 |
| MCP图片与共享面板 | 最终11项全true：真实设置/信任/stdio/审批/任意产图名/刷新/同名文本错误、面板真实输入保存、归还后同page/cookie续接与截图。 |
| 原生桌面完整路径 | 主fd81ed2，11项全true、15步受控Provider，真实AX/截图/审批动作、UI接管门禁、归还继续、持久结果、fixture实际退出。 |
| 界面审查 | 独立A的4项问题已修改并由另一位B实际收口；6段操作、4种图片格式decode/reload及未知header补查通过，无剩余阻断。 |

### 成果与原始证据

- [最终需求矩阵与检查](../../scripts/verification/v02-acceptance.md)、[证据清单/摘要](../../scripts/verification/v02-evidence.json)、[界面交付表](../../.design/v02-delivery.md)。完整Provider/进程/截图/trace保留本地，运行库和二进制不入Git。
- 最终隔离树 `../.worktrees/HelmHarness/v02-verification/`：组合 `apps/web/test-results/workflow-combinations/2026-12-11T14-34-34-172Z/`；目标 `apps/web/test-results/goal-real-backend/2026-12-11T14-34-55-093Z/`；MCP/面板 `output/v0.2.0/capabilities-D0JpEl/`；旧版回归 `output/v0.1.0/verification-bt9eTF/`。
- [桌面完整报告](../../scripts/verification/desktop-acceptance.md)：主 `apps/web/test-results/desktop-real-backend/2026-12-11T14-28-56.301Z/`。helper SHA `8245ac12b4f863d1094ec4e3f81c4e402b16fcad5d4f14ba894081b66e85a9b3`未变，未重建/重签。原生取消后keyUp/mouseUp另有 `output/desktop-native/evidence-2026-12-09T07-05-42-584Z.json`。
- 独立A/B原报告在验证树 `output/review-a/`、`output/review-b/`；[轮间阅读修改](../../.design/ui-readability/art-direction.md)、[桌面状态修正](../../.design/desktop-controls/state-fix-20261210/report.md)。作者自查没有代替B，REST fixture没有冒充生产driver或原生输入。
- 前期capabilities图片失败、桌面AX定位/清理判定失败及B脚本错误均保留；最终复跑没有降低业务断言。旧[覆盖审计](../../scripts/verification/v02-coverage-audit.md)的已知缺口已由上述最终路径闭合。

### 使用与边界

Node26.14.0/pnpm11.7.0，`pnpm bootstrap`、`pnpm start`；桌面先按开发说明构建helper并为准确路径授权。主仓库前端未替换正常4317资源，启动新版应使用新构建。当前没有活动验收进程，也未创建等待任务的定时器。

本版没有真实产品模型/Search/Fetch/余额调用，没有读取根.env给隔离测试；v0.1旧4请求授权已耗尽。受控Provider证明执行和控制链路，不证明真实模型自主规划或公网供应商可用性。后台stdin非PTY、任务/日志不跨服务重启，目标重启默认disarmed，MCP需显式连接；Python implementation不支持时明确说明。未验证Safari/Firefox、触屏、读屏、原生IME候选窗或主题设置持久化。

本轮范围完成，无待用户决定的事项。后续方向由用户另行确定，不自行扩展版本或重启已完成执行者。

## v0.1.0 验收结果

以下保留该版本验收时的历史快照；其中实例、分工和额度不代表当前运行事实。后续执行渠道以本页 v0.2.0 段为准。

用户要求“把审批和设置做了后，收敛成v.0.1.0”。本轮从35a266e推进：审批进入DSH原生卡片，模型配置进入“设置 → HelmHarness 模型”，独立浮层和重复入口移除；会话cwd、停止和压缩留在原生header。不扩展文件树、变更审查、浏览器或交互终端。

前端分支13d7fe9/e31d30f与复查修正4bd1b1d已合入。原DeepSeek执行会话在快进到9bf91b6后续改同一成果；HUD模型为deepseek-flash，启动显式low，未读取实际请求头，不将配置当全部运行证据。主Codex补齐原生waterfall生命周期、精确访问grants、lastSeq与Last-Event-ID续流、审批详情身份/JSON校验，并独立验收。

**最终业务源码b43011e已通过：** `pnpm check`包含Runtime56+server63共119项行为测试、架构正负例、类型及文档检查；`pnpm check:compat`包含隔离正负例和真实前端fixture浏览器路径。真实服务/Runtime/SQLite/文件工具与Chrome报告为`output/v0.1.0/verification-TTfpqJ/evidence.json`，15项全true、0脚本/console错误、0非本地browser资源请求，2026-12-03 21:40:30北京时间完成。

实际证据包括：审批前4123字节完整输入来自REST审批投影而非未开始的工具节点；390动画结束、抽屉收起后批准按钮trial可操作，刷新后明确批准才写文件；跨会话拒绝与待审取消；流式停止后正文恢复；手动压缩写checkpoint（cutIndex14，估算6357→1715，完整历史16条不变），下一请求确实携摘要；第二次压缩在Provider内暂停，经UI停止后旧checkpoint与完整历史逐字不变；reload以after=238续流且无历史假通知；origin清key提示、设置清除/重启、normal无key390入口实际打开原生设置。

独立复查初轮发现2项S2、4项S3，主已修正；同一只读复查会话于2026-12-03 21:43:32完成收口并投递成功，确认6项全部闭合、无版本阻断，可打本地标签。复查只读未重跑测试，以b43011e源码和TTfpqJ证据为准。旧GkIAfr只有reason JSON与compaction.skipped，已被TTfpqJ取代；rhfUAd的新页视口错误、Mxt7ik的抽屉动画等待错误均为保留的失败验收，不混入最终通过。

本地v0.1.0标签随本条归档提交建立；业务源码与被测b43011e相同，后续仅文档归档。4次真实API授权已在前轮全部用完，本轮零产品模型/余额请求。正常4317实例已确认无活动run并重启到最终构建，公开info为demo=false/configured=true；只读页面与配置，不发送模型任务。

## 目标、授权与当前结论

用户已批准：“可以开始写代码，我这里不分第几段代码。我只看结果，问题和需要我决策的点。”现有首版范围持续推进，不再逐批请示。目标为macOS本地Web通用单Agent：独立内核、优先采用真实DSH前端、工具闭环、上下文压缩及续行，同时保留学习和面试依据。原交付上限2026-12-09不自动顺延。

目前已有可运行整合应用。受控provider下，真实浏览器、真实服务、Runtime、SQLite、文件/进程工具已接通；119项Runtime/服务端测试与架构正负检查通过。用户已明确批准一次4请求/512输出/low的真实API验收；2026-12-03 16:06:24—16:06:31北京时间实际完成，4次均HTTP200：真实read_file、工具结果回填、覆盖全部旧消息的真实摘要、从摘要恢复CANARY且不重读。无重试，所有请求JSON为2827—5469字节，完整历史保留；此真实核心证据与受控浏览器证据分别记录。

## 使用与数据

Node 26.14 / pnpm 11.7：`pnpm bootstrap`、`pnpm start`；显式无网络示范用 `pnpm demo`。实际监听地址以终端为准，默认127.0.0.1:4317。Ctrl+C/SIGTERM关闭。完整说明见[开发说明](../development.md)。

正常产品实例已用现有配置启动在 `http://127.0.0.1:4317`，页面可打开，控制台0错误、0警告；自动化只打开页面、不再发送模型请求。受控整合实例原监听 `http://127.0.0.1:62570`，验收后已正常关闭，证据保留在 `output/playwright/full-app/`；其独立数据目录和两个测试工作目录均未使用用户根.env凭据。另一个无凭据正常模式实例已验证“配置模型”入口、零console error后关闭。

新实现使用 `settings-v1.json`、`harness-v2.sqlite`；旧settings.json/harness.sqlite不覆盖。凭据绑定origin，公开设置不返回key；原有根.env只读、未改写。明确demo不读取根.env，也不在API错误时替换真实回复。

## 已验收结果

| 路径 | 实际证据与结论 |
| --- | --- |
| 发送与流式 | 真实DSH AppWebEntry、HTTP unary与WS mux；受控5片、多个中间态、终态；完整应用文本回合实际完成 |
| 工具和审批 | 浏览器审批前文件不存在；批准一次后browser-proof.txt写入52字节；原生工具树可展开write_file；明确拒绝rejected-proof.txt后文件仍不存在 |
| 停止与恢复 | 已生成正文后停止，部分正文保留且reload后仍在；从旧持久delta也能重建；终态仍为aborted/已停止 |
| 会话与工作目录 | 真实REST创建第二cwd会话，在原生页面打开；侧栏/控制面使用同一focused/main session；旧请求不能回写新会话 |
| 压缩与续行 | 实际页面生成检查点，cutIndex=16，完整消息仍为20条；估算1926→1555；随后继续发送完成；短历史明确提示跳过 |
| 自动预算 | 独立低预算Provider拒绝超限主请求和摘要；分段滚动摘要、失败/取消不替换；9轮真实服务/SQLite受控对话触发自动压缩并保留18条历史 |
| 设置 | 页面保存虚构key后输入清空、不出现在正文；显式清除后none；正常无凭据模式显示配置入口；origin变更与重启由磁盘回归覆盖 |
| 本地准入 | 整合进程HTTP外来Origin、外来Host、WS外来Origin均实测403；无鉴权的远程部署不在首版范围 |
| 窄屏与资源 | 实际390×844，scrollWidth=390，无横向溢出；本次浏览器观察到的161个资源均在localhost，不能据此证明任意代码不联网 |

以上涉及模型的内容均为受控provider，不证明真实DeepSeek认证、工具生成、reasoning回传或压缩历史兼容。

## 版本、命令与证据

- 清理后Git基线 `f7730e53d9c4792007d76a45dc988732e1ce9c7f`：53个文档/入口文件，无旧应用源码。恢复副本 `/Users/liuminxuan/Desktop/job-prep/.backups/HelmHarness/2026-12-03-094030/`；[复盘与真实要求](restart-review.md)。
- 当前关键实现：Runtime `61c9ba9`预算/摘要修复与`6d30ea0`持久身份断言；前端`1058399`隔离、`74c513d`控制面、`62d6875`活动会话；wire `c5a6bad`、`c551fe0`身份、`3c1ed66`部分正文；主服务`5d4cf9c`、整合`67c978c`及`1b1379f`。
- 本批完整单元检查：`pnpm check`，Runtime56 + server63 + 架构负对照1通过，类型与文档通过。业务源码在e300ce8与c69584e相同；API门禁脚本3318782另经类型检查与无授权标记的非零退出验证。
- 前端独立frozen install/build/verify已通过；最终根构建与check:compat完整复验通过（含AST负例、compat和控制面浏览器路径）；字体OFL原文已随public复制到dist。生产运行不依赖fixture。
- 整合证据目录：`output/playwright/full-app/`，含evidence.json、admission.json、approved-tool.png、cancel-before.png、cancel-restored.png、compacted.png、narrow-settings.png、unconfigured-normal.png。CLI trace在`.playwright-cli/traces/trace-1796281709865.*`，含发现失败及修复过程，不当作纯通过trace。
- 兼容和控制面证据：`apps/web/test-results/frontend-compat/`、`apps/web/test-results/product-web/`；生成物不进Git。真实API报告：`output/real-api/verification-RzncCE/evidence.json`，关联e300ce8；requests=4、status=passed、4个HTTP200、cutIndex=4、完整最终消息6条、估算948→255。测试工作区和版本化SQLite同目录保留，不含凭据。

上游研究SHA `4b399c39a6d1479cd84ca591b4d7c88e24d38a96`；实际前端npm `0.2.3-alpha.2`由锁文件固定，两种身份分别记录。29个发布client入口+2个本地插件；不导入上游Host/agent/LLM执行内核。许可与来源在vendor/dsh-web；另保留并随构建提供Montserrat字体OFL原文。

## 真实API验收范围

`HELMHARNESS_ALLOW_REAL_API=1 pnpm verify:real`已按本次明确同意执行；后续使用仍需适用授权，当前入口用于：官方origin、deepseek-flash、出站low，最多4次请求、每次JSON≤16000字节、输出≤512token、0重试、拒绝重定向，独立工作区验证read_file、覆盖全部旧消息的真实摘要与无重读续行。未加标记时在加载凭据前退出，不属于默认check。

2026-12-03核对官方峰时输入$0.30/百万、输出$1.20/百万，预估本方案低于US$0.03；这是请求/token限制，不是服务端账户硬金额闸。不请求计费API探余额；本次认证与兼容通过。总账单未查询，不把估算当作实际扣费；本次4请求授权已用完。

## 本轮问题与工程反馈

主独立反例实际暴露并修复：compact/submit反向互斥、终态落盘失败却成功、全部历史reasoning回传、请求预算缺省、摘要本身超限、SSE旧流删除重连、静态门禁漏副作用import、REST误吞DSH路径、双审批通道自动拒绝、命名SSE与onmessage不匹配、trailing debounce饥饿、取消部分正文消失、fixture配置漂移和旧按钮让异步测试提前通过。失败、修正与再验证按提交记录，未补造旧证据。

执行者已给工程实践建议，主Codex在[机制与面试追问](../mechanisms.md)审阅项目落地。新一批真实整合反馈由原DSH执行者追加到成果文档dffd7e6，主已审阅适用条件并在机制文档按项目范围采纳；没有修改用户全局规则、skill或插件缓存。

## 执行渠道与可接续入口

各分支已复验整合，原worker无需重启/重做；长上下文新任务仍按用户新规则另开DeepSeek主会话，只有同一成果必要修正才复用。

| 成果 | 会话与分支 |
| --- | --- |
| 前端 | deepseek:session-4bea3aa0-359d-4b97-a448-17b55af18b0b；codex/frontend-compat、codex/product-web |
| Runtime | deepseek:session-427f8c23-91a6-4755-9af1-6f5d708a1fd7；codex/runtime-core |
| 存储/工具 | deepseek:session-e404176c-06e6-4b9d-8deb-50ae68212fbe；codex/storage-tools |
| DSH wire | deepseek:session-5073e5fb-39cc-43d8-92fb-0690401cba26；codex/dsh-backend |

回报目标始终是当前聊天01a2398c-3a2d-7eb1-87b2-67147c14f896；投递与开工分开核对。常规模型实际HUD显示deepseek-flash；worker提供过profile low配置证据，实际请求effort仍未独立核实，不声称全轮low。产品Provider的出站low另有HTTP fixture证据。

开工时13:22缓存快照Codex5h剩约74%、周剩约66%；DeepSeek显示平台CNY77.68204786但未精确关联本机worker计费。该历史快照不能冒充当前余额或实际费用。未创建定时任务，未切供应商。

## v0.1.0 后续可改进项

最终只读复查留下非阻断细节：压缩失败/跳过提示目前沿用绿色，应后续按结果分色；审批详情GET会话完整投影，超大会话可优化为窄读接口；390长审批标题可能随卡片内容滚出视口，按钮和完整输入可读。API key/bytes/demo等技术词保留。这些不扩展为本轮新功能。
