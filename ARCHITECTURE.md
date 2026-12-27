# 架构

## v0.6.0 诊断边界

[诊断记录](docs/trace.md)沿用四包依赖方向。contracts 只定义已消减的数据协议。Runtime 通过可选的同步端口传入显式操作身份和即时编码函数，SDK 通过本次调用私有的传输回调上报派发与帧边界。请求对象不携带观测状态。Server 在独立 SQLite 内管理本地密钥、记录、受时限约束的片段、授权和统计。业务事务先提交，诊断库不能决定重试、恢复或回放。只读页面与导出不持有凭据，不会调用模型。两个数据库之间没有原子性保证，游标落后、写入丢失和上次采集未收口都必须显式提示。

文件工具在本次读取得到的缓冲区上报告源版本和覆盖范围，执行回执、审批、检查点变更、恢复、目标版本与问题答复分别上报。读取侧按运行投影，长输入清单可独立压缩。工作台固定读取水位，导出受限单包或连续分卷。采集策略由宿主决定，Web 不能扩大内容授权。

一次运行在申请成功后只取一次工具快照。Runtime 把本步实际可见的名称交给宿主构造基础、附件与记忆提示。默认沿用全功能模板，能力受限时省去不可用的内建调用要求，保留用户笔记原文。预算、来源和请求按同一份渲染结果核算。执行仍经过独立的权限和参数校验，提示没有授权作用。

[单会话录制](docs/work/v0.6.0-private-recording.md)是与诊断库分开的本机文件通道。显式授权限制会话、时间、用途和体积，输入录制另行选择。工具调用 ID 只用于核对获准的私密内容。命令行把获准记录嵌入可离线打开的私密页，普通工作台不接收原文。录制失败和漏录不能改变模型重试或工具执行语义。应用重启默认不开启。

会话主循环从业务历史与检查点计算当前指令、摘要边界和预算修正。可选资料位置与最近一批读取同样只能来自宿主授权及运行历史，不查询诊断库。最后一步保留交接时，主答、指令构造和预算统一使用空工具清单，终态仍按耗尽步数处理。具体开关和反例见[诊断记录](docs/trace.md)。

[读取索引](packages/runtime/src/context/read-index.ts)由宿主按会话保留来源版本与持久位置。它不保存明文，不能从日志重建授权。[证据选择](packages/runtime/src/context/read-evidence.ts)在最终切点确定后工作。只有显式授权的、不可变的公开资料可以附回。普通会话在有余量时只提醒核查。来源不明时宁可保留证据缺口。

[只读进展判断](packages/runtime/src/loop/read-progress.ts)以实际文件版本、范围和已交付回执为输入，按运行隔离。已获准执行的读取照常进行。连续未取得新结果时先在余量内引导，再按宿主策略保留未验证的提前交接。该判断与诊断输出、模型推理和测试判分互相独立。

[离线程序](scripts/trace/reconstruct.mjs)只依赖 Node 内建模块和同目录代码，按游标和版本关联请求、文件及控制记录。它不访问运行数据库、工作区或模型。可按[开发说明](docs/development.md)先封存判读，再由独立测试程序核对预期、真实动作和故障注入条件。历史不完整、相同版本多次出现或无传输证据时须保留不确定性。

## v0.6.0 P0 评测边界

[验收入口](scripts/verify-real-api.ts)为独立进程。服务构造参数 `toolAllowlist` 只缩小已有工具集，不提升权限，省略时沿用原注册表。Runtime 的上下文预算、工具校验与实际执行使用同一份工具列表。DeepSeek 适配器可注入单个客户端的 `fetch`，验收层通过该接口切换离线 SSE 和受预算控制的真实传输。请求计数覆盖压缩调用。普通 Web 会话没有新增配置入口。详见[验收协议](docs/work/v0.6.0.md)。

## v0.5.0 架构级重做（4 包 DAG · DeepSeek 原生 · 权限/时空/IDE 升级）

- **4 包严格有向无环图（DAG）与单一真相源**：引入 `packages/contracts`（`@helmharness/contracts`），将权限模式/规则、审批动作、DeepSeek 模型与定价、DAG 分支与协议 Schema 统一沉淀至共享零框架契约层；`scripts/check-architecture.mjs` 强制执行 `contracts → runtime → server → web` 静态边约束（218 源文件），`packages/runtime` 仍保持零 Web/SQLite/React/OS 进程依赖。
- **DeepSeek 原生与安全底座**：移除伪多商预设，聚焦 DeepSeek 视觉多模态（`user`/`tool` 图片块）、思维链、`medium` 推理强度、`fastModel` 副模型与 KV 缓存成本统计；凭据优先经 macOS Keychain 加密持久化，富媒体二进制通过内容寻址 `BlobStore`（`/api/blobs/:blobId`）解耦 SQLite，`/api/stream` 提供全局多会话事件总线。
- **四档权限与规则引擎（`apps/server/src/permissions/`）**：统一 `plan` / `ask` / `auto-edit` / `sandbox-auto` 四档会话策略、会话/持久化 Allow/Deny 规则、安全只读 Shell 分类器与破坏性命令守卫；与 Runtime `PermissionGatePort`、`PreToolUse` Hook `updatedInput`/`permissionDecision` 协同工作。
- **Shadow-Git 全工作区快照与对话 DAG（`apps/server/src/checkpoints/shadow-git.ts` + `storage/sqlite-store.ts`）**：Shadow-Git 裸仓库（独立于用户 `.git`）透明捕获 `shell`/`task_*`/`mcp__*` 产生的工作区文件改动，支持多阶段逆序恢复、外部编辑 409 冲突阻断与显式 `force` 覆盖，以及原子级文件+对话同步回退；会话支持分支树查询、任意轮次编辑重发/重新生成/分叉与 `helm/` Worktree 管理。
- **高性能前端与 IDE 工作台（`apps/web`）**：`shiki/core` + JS 引擎将生产构建体积由 12 MB / 366 文件压缩至 4.4 MB / 92 文件；`<StreamingTurnLeaf>` 叶节点订阅与 60fps rAF 节流隔离流式 Token 渲染；工作台支持文件/全文 Grep/Git Diff/内联原子保存、滚动尾缓冲终端任务 Tab、浏览器 FIFO 队列与隐藏 `<textarea>` CJK IME 输入桥接。

## v0.4.0 单协议自研前端架构（Phase 7 已完成切换）

- **单协议与零外部前端壳依赖**：`apps/web` 已全面切换为 HelmHarness 完全自研的 React 18 + TypeScript 6 + Vite 6 + Tailwind CSS v4 + Radix UI + Zustand 单页应用，彻底移除 `@deepseek-ai/dsh-*` / `@deepseek-ai/cordis*`、`apps/server/src/dsh/` 与 `vendor/dsh-web`。Fastify 直接托管构建产物 `apps/web/dist` 并通过 `/api/*` REST + `/api/sessions/:id/stream` SSE 与唯一 `HarnessService` 通信。
- **共享线协议契约**：`apps/web/shared/{browser,desktop,goal,mcp}-contract.ts` 作为无框架依赖的纯 wire 契约保留，由 `apps/server` 与前端共用；新增 `apps/server/src/workspace/`（只读树/预览/搜索）、`apps/server/src/questions/`（多问题 `ask_user` 工具与待答状态管理）、`PATCH/DELETE /api/sessions/:id`、`POST/DELETE /api/sessions/:id/skills/:name`（服务端确定性 Skill 激活）及 `POST /api/approvals/:id` 可选拒绝原因。
- **前端结构与体验边界**：三栏同级停靠布局（`apps/web/src/lib/layout.ts`）、独立全窗口控制台（`ControlCenter.tsx` 聚合设置与扩展中心）、长周期工作过程折叠与行内 `toolCallId` 精确回退（`apps/web/src/lib/turns.ts`）、全链路等待计时与观测持久耗时、精密蓝压缩引用芯片（`InlineRefChip.tsx` 连通对话/工作区行号/扩展中心）与百级技能 `/skill:` 模糊检索引擎（`fuzzy-skills.ts`）。

## v0.3.0 扩展架构（M2–M6）

- **M2 Hooks 生命周期（`packages/runtime/src/ports/hooks.ts` + `apps/server/src/hooks/`）**：Runtime 仅定义纯端口 `LifecycleHookPort`（零进程/存储依赖）；`PreToolUse`/`PostToolUse`/`PostToolUseFailure` 在普通工具与 Code Mode 子调用共用门禁，返回后立即复查停止与纠正状态。项目级 `.helmharness/hooks.json` 须匹配已显式信任的 SHA-256 指纹才可执行；超时/取消按进程组终止；关闭 Hooks 后审批、沙箱与取消语义不变。
- **M3 文件处理与成果交付（`apps/server/src/files/`）**：`FileArtifactManager` 持有 `<dataDir>/files.sqlite`、上传目录与预览缓存，通过 `PathGuard` 约束工作区路径并做魔数/大小校验；通过无 shell 注入的 `python3 doc_worker.py` 复用本地成熟库与 CLI（PyMuPDF/ReportLab/python-docx/python-pptx/Pillow/lxml/Poppler/LibreOffice/Tesseract/Pandoc/TeX Live）。成果关联 `sessionId`/`runId`/`toolCallId` 并持久化预览与导出。
- **M4 Checkpoint 与恢复（`apps/server/src/checkpoints/`）**：`wrapToolsWithCheckpoints` 透明包装非审查会话的 `ToolRegistry`，写前将磁盘真实字节写入内容寻址 blob 库（保护已有未提交修改），并显式记录 Shell/浏览器/桌面/MCP 等不可恢复副作用；恢复前全量比对磁盘 SHA-256 与最新追踪哈希，发现外部并发修改返回 409 `CHECKPOINT_CONFLICT`，拒绝静默覆盖。
- **M5 运行观测与 M6 评估（`apps/server/src/observability/` + `scripts/eval/`）**：Runtime 在 `message.assistant` 与 `compaction.started` 附带向后兼容的可选耗时、上下文预算分解与触发来源，并在 DeepSeek 适配器解析缓存命中与推理 Token；观测聚合器区分 `provider`/`estimated`/`missing` 来源与记忆“检索命中/实际注入/可观察引用”。`scripts/eval/` 提供可复跑受控评估与 A/B 对照实验。

## 长期记忆（v0.3.0 M1）

- [长期记忆模块](apps/server/src/memory/README.md)独立于 `packages/runtime`，由 `apps/server` 的 `MemoryManager` 拥有，使用 `<dataDir>/memories.sqlite`（WAL + FULL + FTS5，权限 0600）与 `<dataDir>/memory-config.json`（原子写入 0600），共用主实例锁，不改写对话主库。
- 两阶段流水线与提示词移植自 OpenAI Codex `codex-rs/memories/`（Apache-2.0，见模块 `NOTICE.md`）：Phase 1 带 SQLite 租约与失败退避并发提取空闲非活动会话，支持 `succeeded_no_output` 与落盘前密钥脱敏；Phase 2 按 `(userId, agentId, projectScope)` 串行巩固，以内容哈希 diff 驱动单次无工具模型调用，无变更零调用，拒绝指向已删来源的摘要。
- Git worktree 经 `.git` 文件与 `commondir` 归并回主仓库 `projectScope`，分叉与 worktree 共享项目记忆，无关项目和不同身份由 SQL 与工具层确定性隔离。读路径经 `InstructionSource.load` 注入，不进入持久历史且不授予任何工具执行权限；Phase 1 渲染历史时省略 `memory_read`/`memory_search` 工具输出与引用块，防止已删记忆经后续会话回流。
- 记忆工具 `memory_read`（支持 `includeSourceQuotes` 追溯原始用户原话）、`memory_search` 和 `memory_note` 通过 `ToolRegistry` 组合；只读审查仅允许前两个只读工具，拒绝 `memory_note`。REST 接口位于 `/api/memory/*` 与 `/api/sessions/:id/memory`，前端以 `@helmharness/memory` 本地插件挂入原生设置容器。

## 执行与开发工作流

- Runtime 管理运行、纠正指令与审批。Web 打开纠正表单时固定 runId，REST 和 DSH 都按该 ID 投递。工具准备可能跨越一次纠正，登记审批前须重新检查取消和纠正状态。QuickJS 通过同一个 Runtime 调用子工具，父子事件供审计和 UI 使用，模型只接收外层结果。
- [执行模块](apps/server/src/execution/README.md)为前台命令、后台管道与 PTY 提供相同的启动策略。OS 限制只覆盖这条启动路径。浏览器、桌面与 MCP 另有权限边界。
- SQLite 保存分叉来源、安全历史和压缩点。Git worktree 独立于敏感数据目录。只读审查会话持久化审查身份，工具注册表在准备和执行时限制能力，分叉继承该身份。比较范围和机制见[工作流说明](docs/work/execution-workflows.md)。

后文涉及旧版本范围的描述按对应版本理解。

## 当前状态与选择

2026-12-03 已从清理后基线 f7730e5 恢复开发。当前设计是内核独立、传输适配与真实 DSH 前端复用；模块是否可运行以[工作状态](docs/work/current.md)和实际验收为准。清理前实现没有被Git追踪，只在仓库外恢复副本保留；f7730e5基线含53个文档/入口文件，不含旧应用源码。

比较了两种内核结构：由 HTTP/DSH 路由分别维护运行、审批和工具状态，或由独立 Runtime 统一拥有运行状态、路由只适配命令与事件。采用后者，使取消、结果配对、恢复和压缩只有一个负责者，避免浏览器、路由与后台循环竞争状态。

前端比较 B（保留 DSH 前端容器，适配 boot/RPC/流）与 A（保留 ChatView/InputBar 等功能组件，替换服务入口）。已通过B的启动、静态隔离和真实浏览器门禁，采用固定alpha.2发布包，boot graph组合固定发布client入口和本地品牌、设置、目标、桌面、浏览器与MCP扩展。v0.1.0加入原生ui-approval与ui-settings-general；模型配置作为原生设置分区扩展。A保留为证据驱动的替代路径。发布包身份不等同研究源码SHA。

## 模块与写入边界

| 模块 | 职责与所有权 |
| --- | --- |
| `packages/contracts` | 零框架共享线协议与领域契约（权限、审批、模型、DAG、工具分类），被 runtime / server / web 共同依赖 |
| `packages/runtime` | 领域类型/端口、并行工具调度、指数退避重试、provider 适配、KV 友好 Hook 注入与压缩控制；零 Web/SQLite/OS 依赖 |
| `apps/server` | 单协议 REST + 全局/会话 SSE、Keychain/BlobStore、四档权限、Shadow-Git 检查点、IDE 工作区、终端任务、记忆/Hooks/文件/观测服务 |
| `apps/web` | 统一 pnpm workspace 下的自研 v0.5.0 Web 前端（`src/`），纯 REST + SSE 消费 `apps/server` 与 `@helmharness/contracts` |
| 根工程与共享文档 | 主整合者：命令、统一锁文件、架构门禁、评估与真浏览器端到端验收 |

外部输入在边界解析成类型，内部使用具名领域对象；非法状态用可区分联合表达。类型来源和具体导出由 Runtime 的单一模块承载，不再另造一套前后端并行定义。DSH wire 只在服务端适配层，不成为内核依赖。

## 内核端口约定

当前类型入口为 packages/runtime/src/index.ts，应用操作入口为 apps/server/src/service-contract.ts。REST与DSH通过同一个HarnessService，每个会话复用同一Runtime处理submit与compact；活动运行保留开始时配置，空闲后才替换实例。

- Runtime 接受提交消息（sessionId、requestId、text）、取消（runId）、审批（approvalId、decision）与压缩/继续命令，返回运行身份并提供可等待的执行结果。
- Provider 接受已经组装的模型历史、工具定义、AbortSignal，输出正文/思考增量及完整 assistant/tool_calls 终态。协议适配器负责流式聚合/终止证据，内核在副作用前校验工具名、唯一 id、完整 JSON/schema；不执行半截工具参数。
- 历史区分 user、assistant（content/reasoning/toolCalls）与 tool（toolCallId/content），不把思考拼入正文；一组工具结果闭合后才续行。
- Store 原子保留 session/requestId 对应的 run，重复请求返回同一身份；同一会话只能有一个活跃 run。持久事件 append 先于向外发布；存储失败不能遗留内存归属或开始工具副作用。
- ToolRegistry 先 prepare/校验，再由 Runtime 审批和记录开始，最后 execute。文件写入与 shell 默认需要逐次批准；取消传递到执行器，未知副作用如实记录，不伪装撤销。
- Context/Compaction 保留完整持久历史，另建模型可见投影/检查点；只在工具配对闭合处压缩。摘要失败或没有缩小不替换原上下文；取消能中止摘要；压缩后真实继续是最终验收要求。

运行状态至少区分 running、awaiting_approval、completed、failed、cancelled、interrupted；终态不可再被迟到结果写回成功。重启标记未结束运行为 interrupted、闭合不完整结果并过期审批，不自动重放外部动作。

## 证据与外部能力

### v0.2.0 扩展边界

版本的完整能力与验收见 [v0.2.0 开发](docs/work/v0.2.0.md)。执行适配器继续通过 Runtime 的 ToolRegistry 端口组合，第三方协议、浏览器和原生进程留在服务端。审批、开始事件、执行、结果持久化及取消不因新增工具另开通道。

内核通过 `InstructionSource.load({sessionId, runId, signal})` 在预算计算前读取宿主提供的有效项目规则和已激活技能。每次组装使用一份快照，与固定 systemPrompt 合并后同时用于预算与模型请求，不写进完整历史。前一步的 skill 激活可立即影响后一步。压缩仅改变历史投影，不会删除独立的有效指令。等待指令或压缩时收到取消就停止发起请求。主答派发前收到纠正时，保留已提交的压缩检查点，应用纠正并重新加载本步指令，不消耗额外主答步数。已发出的请求仍占用步数。文件发现、作用域和 Skill 格式解析由服务适配器负责，内核不读文件或依赖特定 Skill 目录。

当前工具结果可持久化 `contentBlocks` 和 `structuredContent`，保留有界文本回退；完整SQLite历史与DSH投影保留丰富数据。DeepSeek按模型能力发送tool图片块，未知模型默认只发文本，预算计入每图1024 token，适配器另限单图与整个JSON请求字节。base64不进入文本回退或摘要。`read_image`已接实际会话，MCP/Web已改为canonical富结果；Provider图片wire经loopback请求验证，未调用真实付费模型。

搜索/抓取沿用当前模型设置的服务地址和origin绑定凭据，仍需工具审批。会话资源可为替换后的Runtime创建新工具组合，保留本地进程、技能与LSP管理器；旧待审工具继续绑定旧服务地址，凭据origin改变后旧调用不可取得新地址的key。后台任务按会话落私有有界磁盘spool，保留已存开头、计数未保存字节，服务close结束进程并清理该会话日志；它不宣称跨崩溃恢复任务。

会话扩展由服务的SessionResources拥有，Runtime因模型设置替换时保留Skill激活、后台进程和LSP管理器。local、Skills、LSP与目标工具使用同一Composite；LSP按查询懒启动应用固定语言服务器/编译器，不默认执行工作目录内的tsserver或自动下载类型。关闭先停止回合，再释放各会话资源，即使某一步失败也继续尝试其余释放；复合工具目录只在显式list快照时更新，prepare不自行替换已发布的提供者。浏览器和桌面已组合进会话工具与公开控制路由；浏览器按会话管理同实例画面和动作，桌面由全应用 manager 管理物理输入与人类接管。实际验收范围见工作状态。

持续目标由应用服务持有独立goals.sqlite和GoalDriver，沿用数据目录已有实例锁；Runtime只处理普通submit回合。create_goal和工具resume通过显式control hook激活driver，当前回合结束后才提交下一轮；完成/暂停的store通知先撤销续行，不在执行工具内部等待取消自身。用户普通停止先disarm，再取消执行；driver取消携带预期runId并在会话锁内核对，延迟取消不能误停新的用户回合。目标状态、轮次预算与证据持久化，进程重启后driver默认不激活，读取状态不启动工作；恢复由显式控制触发。服务关闭先停止driver，再关闭Runtime、会话资源与目标库。

受控模型/HTTP/SSE fixture 验证边界与行为，不证明真实提供方。DeepSeek 官方提供搜索/抓取/文件解析时按需采用，不自建同类服务。其 Responses 兼容表不支持 context_management/store/conversation，不能依赖静默忽略参数获得压缩；本地负责可见历史投影和恢复。

首个前端兼容性验证不进行任何真实模型调用。工具、持久化、取消、审批和压缩的受控证据与后续真实 API 证据分别记录；未通过的范围不写完成。

## 实际接线与额外约束

DSH聊天与原生审批通过HTTP unary和 `/api/remote.mux` WebSocket；原生设置分区通过REST保存模型配置，会话header操作通过REST与SSE命名record事件读取同一服务投影。Fastify在JSON解析前把DSH RPC原始流交给transport；REST的settings精确路径不能吞掉DSH settings/describe。

生产入口显式启用DSH waterfall，审批由原生composer卡片接管；工具名、完整输入和审批ID仍来自本项目服务。只有allowed-once/rejected的明确答案才能解决审批；next、视图离开或框架错误保留pending，重连可重发。REST审批端点保留给API调用，不再有重复UI入口。会话header操作跟随native sessionId，以身份和请求代次丢弃迟到响应，不自行维护run状态机。压缩的请求受理、运行中和完成分开显示，运行中保留停止入口。

本地Host经共享Host/Origin准入后只发布已实现action的精确访问快照；owner=false不代表远程用户或OS权限降级，而是让上游UI隐藏未实现的工作区改名/删除、会话fork/pin等操作。工具审批仍由Runtime/Store独立控制。SessionView.lastSeq在历史投影之前读取，以该游标续接SSE允许少量重读而不遗漏并发追加；通知还须绑定本次compactionId，不能把历史重放当作新操作。原生会话已读标记属于当前Host内存投影，完成轮次从持久日志的wire投影派生，标记操作不改模型历史；重启恢复执行历史与保留已读提醒分别处理。

Store seq从1起，DSH wire seq从0起；wire是可重建的视图。requestId、model、providerId写在持久消息事件上，重启不从当前设置或内存RPC映射补造历史身份。取消后从已持久delta构造interrupted部分消息，只用于UI，工具参数不从半流执行。

运行前估算system、tools、全部需回传的reasoning和模型投影；输出预算另行预留512余量。摘要自身也受相同预算约束，长前缀分段滚动，全部成功且缩小后才写检查点，最多64段。中文/emoji不再统一按length/4估算；仍是近似，不是提供方tokenizer或账单。

实例锁先于恢复；恢复不重放外部动作。HTTP、WS升级共享loopback Host/Origin准入。根AST门禁与负例阻止Runtime依赖Web/SQLite和生产服务导入fixture；静态门禁不等于任意代码没有网络行为。
