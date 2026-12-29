# 验证入口

## 从旧版升级本地数据

在两个可信的本地 Git 工作树中分别安装锁定依赖，依次执行 `pnpm --filter @helmharness/contracts build` 和 `pnpm --filter @helmharness/runtime build`。保留旧版工作树，在候选版执行以下命令。将示例相对路径换成旧版工作树根目录。

```sh
node scripts/verification/upgrade.mjs --from ../previous
```

默认旧版为 `e29cf952fc6ff22c81422d268e31535bc9adafc8`。其他采用同一服务接口和 v2 目标库的旧版需额外传 `--from-sha` 与完整提交号。脚本核对本地提交、服务端与两包源码的工作状态、工作区依赖指向，并用各自的 TypeScript 在内存中逐文件比对已有 JavaScript。请先检查源码和已安装依赖的来源。脚本会加载两树的代码，模拟模型与网络拦截不能隔离不受信的代码。

验收串行启动四个进程。旧版创建会话、插话、审批、分支、目标和文件恢复点，关闭后重新打开，另在一次等待审批时直接退出。候选版接手临时 SQLite 库，核对原始历史、消息归属、未决审批、重复提交、失败后手动继续和回退冲突，再次重启验证不会重复执行。输出含两端提交和编译指纹。会话标识每次随机生成，历史指纹只在同次检查中比较。命令使用临时工作区与独立环境，不接收用户数据目录，不请求在线模型。正常结束或断言失败时清理当次临时目录。

单轮目标另有故障对照。在旧版临时库通过 SQLite 触发器中止轮次记账，保留一次已完成的本地运行。升级后应补记为 1/1，拒绝使用目标旧修订号的恢复请求，按最新修订号明确恢复也不能再派发。第二次打开时复核同一状态。

该命令按需运行。`pnpm check` 仅包含入口与隔离逻辑的单元测试。正式升级前仍需停服务并备份整个数据目录，回退旧版时恢复升级前的一致备份。详见[目标恢复与升级](../../apps/server/src/goals/README.md#recovery-and-upgrades)。

## Web 会话与交互回归

`node scripts/verification/first-run-ui.ts` 在生产前端构建完成后使用临时数据目录和无头 Chrome。分别检查未配置密钥的普通服务与无需密钥的本地演示。选择演示写入示例只填写草稿，发送并审批后才实际创建文件。读回内容、关闭服务、重开同一数据库，再核对历史和磁盘。没有命令沙箱时还检查 Shell 提示、零审批和文件未被创建。另用浏览器内的模拟响应检查已绑定密钥的文案及与当前主机相反的沙箱状态。该流程不验证外部模型连接。

`pnpm verify:web` 先构建生产包，再在本机 Chrome 中逐组运行受控用例。先安装项目依赖与 Chrome，准备可用的 Git、Shell 和文档处理环境。每组用独立 Node 进程。某组断言失败时继续其余检查，命令最终返回非零。用户中断或子进程无法启动时停止派发。运行清单见[浏览器入口](web.mjs)，不读取真实模型配置，不使用付费模型。

需要单独复查时可在 `pnpm build` 后运行本节对应的脚本。核心交互用 `pnpm verify:v040`，停止检查同时核对接口回执与实际传到受控模型的中止信号。记忆页面用 `node apps/web/tests/memory-session-ui.mjs`，浏览器响应由本地静态文件和模拟接口提供。诊断导出用 `node scripts/verification/trace-ui.ts`。

| 独立复查 | 重点观察 |
| --- | --- |
| `node scripts/verification/goal-ui.ts` | 自主执行的审批、暂停、轮数和过期操作 |
| `node scripts/verification/provider-warning-ui.ts` | 服务收到请求后中断，重新打开时保留结果未确认的提醒 |
| `node scripts/verification/evidence-ui.ts` | 原件预览、授权、撤回及核对交接时的回复、文件版本和过期提示 |
| `node scripts/verification/approval-evidence-ui.ts` | 无授权、原件未变、审批时变更或撤权，快捷键与两种允许规则的复核 |

这些检查与无密钥试用均纳入 `pnpm verify:web`。原件预览、审批复核和交接比对不得增加模型调用。

`pnpm --filter helmharness-web test` 随 `pnpm test` 运行，检查延迟确认、事件丢失与重连、会话切换和辅助请求乱序。通过手动控制模型事件、网络回包、定时器和绘制顺序复现竞态。

会话快照的 `messageRunIds` 与 `messages` 逐条对应，SSE 增量事件追加相同来源的运行 ID。工具结果只关联前一个助手调用批次，耗时与文件恢复点按运行归属。运行归属缺失或一轮运行被纠正指令、压缩边界拆分时，界面保留可确认的历史，不提供可能跨轮误用的行内回退。用 `node --test apps/web/tests/turns.test.ts` 验证重复调用 ID、自动续行、嵌套工具、压缩和按历史长度线性读取的索引。

运行中的 `GET /api/sessions/:id` 还可能返回 `partialAssistant`，包含当前运行的 `runId`、`content` 和 `reasoning`。仅取最后一条正式消息之后、同一事务游标之内的增量。该字段用于在会话切换和页面重载后恢复流式显示，不进入模型历史。运行结束后不再返回。用 `node scripts/verification/sse-ui.ts` 在隔离的 Chrome 会话中切断两次真实 SSE 连接，分别在断线期间产生正文和终态，同时核对切换、重载、接续游标与最终消息数量。

先执行 `pnpm build`，再执行 `node scripts/verification/session-ui.ts`。它在本机无头 Chrome、临时工作区和 SQLite 上运行受控 Provider，禁止浏览器对外请求。检查输入时的快捷键、明确审批后的文件效果、停止请求晚于新一轮审批时的保护、发出消息后继续编辑和切换会话、载入失败后的重试、编辑草稿跨面板与会话的隔离、保存冲突恢复以及 BOM 和 CRLF 的保留。文件草稿只留在当前页面内存中，刷新或关闭前请保存或复制。此命令不使用真实模型。

`node scripts/verification/web-loading-ui.ts` 使用同一构建条件和隔离环境，按首次打开空会话、表格与文件引用、公式、代码高亮、工作台和设置，记录 Chrome 实际取回的 JS 与 CSS 文件和解码字节数。还会在另一个浏览器上下文中中断公式模块下载，检查原文和普通 Markdown 仍可阅读。数据来自 `PerformanceResourceTiming.decodedBodySize`，仅覆盖页面请求的生产 JS 和 CSS，不包含字体、网络压缩和耗时。比较时在两个工作树各自执行 `pnpm build` 并使用相同浏览器。

首次显示审批栏时从 `@helmharness/contracts/goal-consent` 复用授权判断。导入完整契约入口会把额外的模式校验依赖带入首屏。修改审批入口后请对照上面脚本的 `initial.js`，再用 `node --test apps/web/tests/goal-consent.test.ts apps/web/tests/goal-presentation.test.ts` 核对一次性审批和目标终态。

`node scripts/verification/v050-ui.ts` 在受控会话中验证授权与真实文件恢复冲突。有系统沙箱时检查 Shell 写入并由 Shadow Git 建立恢复点。无此后端时检查「沙箱全自动」不可选、受保护命令免于审批直接拒绝且没有写入，再通过已授权的 `write_file` 建立恢复点。两条路径都要求外部编辑先引发 409，用户明确强制恢复后才还原原文。无命令沙箱时，`session-ui.ts` 用浏览器内的模拟审批数据独立验证命令规则范围和复合命令仅能单次授权，不向服务发出命令。

审批栏的“本会话允许”和“跨会话允许”都先打开范围确认。写入类授权覆盖整个工具，简单命令按完整命令词前缀授权，其余可匹配目标按预览所示。无法核对范围和复合命令仅可逐次审批。范围确认框内的预览、返回和 Ctrl+Enter 均不授权。输入框下方的权限菜单可查看规则并撤销允许项。浏览器回归在临时会话中检查实际写入、授权范围和撤销后重新出现的审批，Shell 命令仅查看范围后停止。

Web 停止按钮向 `POST /api/sessions/:id/cancel` 发送当前界面的 `target`，值为 `{ "kind": "run", "runId": "…" }` 或 `{ "kind": "compaction", "compactionId": "…" }`。服务端先核对活动再暂停持续目标。过期请求返回 409 `SESSION_ACTIVITY_CHANGED`，不会取消或暂停新任务。旧客户端的空请求体仍按会话停止。用 `node --test apps/server/tests/cancel-target.test.ts` 验证目标自动继续、压缩、跨会话和待审批状态。

`POST /api/sessions/:id/messages` 的 `attachments` 最多 20 项。任何文件 ID 已删除或属于其他会话时，整条消息返回 409 `ATTACHMENT_UNAVAILABLE`，不调用模型。纠正指令 `/steer` 不接受非空附件数组。分支不会继承原会话的附件登记，`/rewind` 含附件时也在创建分支前返回 409。请在新分支重新上传。用 `node --test apps/server/tests/trace-http.test.ts` 检查拒绝、重试与匿名追踪。

`POST /api/sessions/:id/rewind` 可传 `expectedLastSeq`。Web 的行内分叉、编辑重发和重新生成会传入显示时的历史游标。游标过期返回 409 `CHECKPOINT_HISTORY_CHANGED`，保留编辑框和未发送的修改。带会话附件的消息需要先核对可编辑的文字，再确认仅重发文字。

`node scripts/verification/composer-ui.ts` 在临时会话验证多文件部分失败、附件重选、回包晚于切换、异步删除冲突、改航和目标命令限制，以及重新键入相同文字时的草稿保护。脚本有意触发坏 PDF 的 422 和删除附件后的 409。输入框的移除按钮只将附件移出待发消息。文件保留在本会话的“来源”面板，可以再次添加或明确删除。待发附件选择仅保存在页面内存中，刷新后需重新选择。

工作区 `GET /api/sessions/:id/workspace/file` 仅为完整 UTF-8 文本返回原文件字节的 SHA-256 `version`。同一路径的 `PUT` 可传入预览返回的规范相对路径 `relPath` 作为 `path`、新文本 `content` 与原 `expectedVersion`。文件删除、替换为目录、路径转向或内容改变时返回 409 `WORKSPACE_FILE_CONFLICT`。不带版本的兼容请求仍可创建或直接写入文件。用 `node --test apps/server/tests/workspace-save.test.ts` 核对精确字节、保护路径和并发保存。同一服务进程同步核对并重命名，外部编辑器仍有可能在最后一次核对与重命名之间写入。

`node scripts/verification/workspace-ui.ts` 检查文件树打开与刷新次数、显示隐藏文件时迟到的回包、目录筛选和跳转、非法正则与空查询、后台面板请求，以及不同文件的 Git 差异乱序与重试。文件树和全文检索使用临时工作区的真实 HTTP 接口。Git 响应、文件名筛选的失败响应和延迟顺序由浏览器夹具控制。真实 Git 工作区由 `v050-ui.ts` 覆盖。

`POST /api/sessions/:id/checkpoints/:checkpointId/restore` 可携带会话游标 `expectedLastSeq` 与预览版本 `expectedFiles`。每项由 `relPath` 和 `currentSha256` 组成，哈希为小写 SHA-256，文件不存在时用 `null`。整轮恢复按日志顺序覆盖该恢复点和所有后续恢复点，每个路径只传一次。单文件恢复只传指定路径。游标过期返回 409 `CHECKPOINT_HISTORY_CHANGED`。路径缺失、重复、多余或内容变化返回 409 `CHECKPOINT_FILES_CHANGED`。两种错误都要求重新预览，`force` 只能覆盖确认时已经存在的冲突。未提供这些字段的旧调用仍按原行为处理。用 `node --test apps/server/tests/checkpoint-conversation.test.ts apps/server/tests/checkpoint-restore.test.ts` 检查冲突期间再次修改、分支与文件的一致性和多轮范围。

行内回退和工作台使用同一恢复确认框。打开时重读磁盘，列出完整受影响路径、将删除的文件及不可撤销操作。确认只绑定本次查看的版本，外部冲突需再次勾选才能强制覆盖。同步回退对话会从所选用户消息之前建立新分支。浏览器回归检查重载后两轮文件的真实影响范围、确认后新增消息、冲突后再次外部编辑，以及新分支逐条消息与原分支前缀相同。

共享浏览器面板可用 `node scripts/verification/browser-ui.ts` 复查。真实 Chrome 承载页面，服务返回受控画面与动作回执。验证切页、旧帧、连续输入、粘贴、滚轮及中文输入法提交，未连接外部站点。真实远程浏览器驱动仍需独立验收。

业务观测面板的助手消息用量逐条选择供应商实测或本地估算，估算存在时总数显示“约”。缺用量的调用只统计次数，不把局部输出当成总量。分支继承的消息不重复计数。用 `node --test apps/web/tests/usage-summary.test.ts` 复查。

`node scripts/verification/tasks-ui.ts` 用受控的任务接口回包和真实 Chrome 复查后台进程面板。重点检查任务间草稿隔离、重复回车、输入回执乱序、刷新和停止后的日志归属。Windows 真实进程与终端生命周期另见[执行说明](../../apps/server/src/execution/README.md)。

## 压缩后交接的原件核对

运行 `pnpm build` 后，执行 `node --test scripts/eval/handover-grade.test.mjs` 和 `node scripts/eval/verify-handover.mjs`。后者通过带本地认证的回环 HTTP 服务、临时 SQLite 和真实文件工具跑合成任务，模型回复由脚本控制。每组创建独立工作区，结束后清理。脚本不接受在线模式或外部样本。

先根据签收单写出排班表，再压缩历史、查阅旧稿并写文字交接。检查审批前后文件状态、模型当时可见的原行或坐标、最后的文件内容和出处。原件版本号分别高于和低于旧稿。仅原件获得授权时，受控回答根据坐标定向重读。未获授权、撤回、整份原件变化、分支和重开后尚未重读时，检查不会再次补回原行。撤回组在原行已投影后再压缩一次，不能据此断言已经发送的内容已被收回。分支组还要求父会话与共享工作区的完整分支都拒绝把刚生成的排班表登记为原件，拒绝后授权列表保持不变。

每行结果分别给出排班表 `structured`、交接提案时的证据 `input` 和实际交付 `delivery`。`input` 为 `matched` 说明模型确实拿到了与当时授权版本一致的原行。交付还会重读原件的完整字节，核对会话、授权列表修订号和原件状态。只有交接正文、出处和当前原件均能核对时才给 `verified`。缺证并明确保留待核实给 `unknown`。两组故意提交旧稿的反例必须得到 `incorrect` 和 `unsupported`，即使排班表无误。

另外两组在第 4 版交接稿等待写入审批时，将原件改成第 9 版或撤回原件授权，再批准已经提出的交接稿。两组都必须同时得到 `input=matched` 和 `delivery=recheck`，后续模型输入不得再给检索表附上过期原行。撤权不会取消既有写入提案。只要结果与预期不符，命令就返回非零。通过只说明这些受控路径及评分能复现，真实模型如何选择版本仍需独立验证。

## v0.6.0 P0 模型验收

先用 `pnpm verify:offline` 对核心和 20 道试题执行离线回放。生产构建后用 `pnpm verify:compaction-ui` 在本机 Chrome 验证压缩失败时保留历史和继续操作。两条命令均不调用真实模型。真实模型调用需单独授权，按[验收协议](../../docs/work/v0.6.0.md)选择范围、核对预算。报告按版本和提交保存。离线回放、受控评估、真实请求分别记录。

## v0.5.0 已有验证入口

下表验收使用本地受控 Provider，**零付费真实模型 API 调用**。

| 验证路径 | 仓库根运行命令 | 覆盖范围 |
| --- | --- | --- |
| 工程检查 | `pnpm check` | 应用与离线脚本测试、4 包类型、架构正反例和仓库文档链接 |
| v0.5.0 真浏览器全链路 | `pnpm verify:v050` | Chrome 验证 DeepSeek 专属设置、Memory 全局笔记、MCP 信任指纹、Hooks 用户 CRUD 与试运行、四档权限与 `approve_session`、Shadow-Git `shell` 捕获与 409 强制覆盖、IDE Grep/内联保存/Git Diff/终端 Tab、多模态图片上传、对话 DAG 编辑重发与分支切换、DeepSeek 成本 KPI |
| v0.4.0 核心 UI 回归 | `pnpm verify:v040` | Real Chrome 28 项核心交互回归（含 390px 零溢出与亮暗主题） |
| Agent 行为受控评估 | `pnpm eval:run` | 8 场景 + 4 组 A/B 对照实验 |

---

## v0.2 历史验证入口（保留备查）

当时的 DSH 端到端脚本已从现行前端移除。`check:compat`、`verify:release` 与旧版 `apps/web/tests/*-real*.ts` 均不能用于当前验收。历史环境和覆盖范围见 [v0.2.0 验收](v02-acceptance.md)、[证据清单](v02-evidence.json)、[组合任务](workflow-acceptance.md)、[图片与共享面板](capabilities-acceptance.md)和[桌面报告](desktop-acceptance.md)。

当前 macOS 的原生桌面验证仍需构建 helper，明确授予辅助功能和屏幕录制权限。步骤见 [desktop README](../desktop/README.md)。物理桌面验收单独执行，禁止和其他桌面输入并发。
