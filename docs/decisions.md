# 决定记录

## 2026-12-24 · v0.6.0 P0 隔离验收与费用约束

原验收只需要读取合成文件，注册的全量工具已使首包超过 16,000 字节。保留原请求上限，给服务构造参数增加可选工具白名单，在 Runtime 估算预算和校验调用前收窄注册表。普通产品会话保持原有行为。全工具首包只做本地测量，动态工具发现的产品取舍需另做同任务对照。

通过每个 DeepSeek 客户端独立的传输函数检查实际出站参数。SDK 与 Runtime 重试分别关闭，请求发送前计数。费用使用服务商回传的 Token 和可核对的牌价估算，缺失用量时停止。受控测试、离线 SSE 回放与真实模型分开归档，单个受控场景失败仍保留其他场景的验证结果。详见[验收协议](work/v0.6.0.md)。

在失败题复测中，模型有时给出目标值后继续解释，甚至在只要求确认读取时复述受限信息。服务端默认提示补充一条通用约束，要求按用户指定的格式作答，遵守仅确认、不复述等要求。保留正常任务的解释能力，继续由独立判分器检查实际输出，不根据答案删改模型回复。提示不能作为隐私保护措施，敏感内容仍需在送入模型前隔离。

模型可能在推理阶段耗尽输出额度，也可能只留下半句正文。手动与自动压缩共用的摘要入口要求每一段都以 `stop` 正常结束，先检查结束原因，再检查空白和压缩收益。`length`、`content_filter` 和 `unknown` 均按不完整摘要处理，终止本次压缩并保留原历史与检查点。摘要提示要求把对话当作待整理的数据，按原样保留标识符并合并重复内容。未提高输出预算或引入额外模型请求。

压缩请求的 HTTP 回执只表示已受理。浏览器若先收到 SSE 完成或失败事件，稍后到达的回执不能把状态切回运行中。Web 在提交前快照会话、加载代次和事件序号，回执到达时三者都未改变且会话仍空闲，才显示临时的运行状态。用[浏览器回归](../scripts/verification/compaction-ui.ts)主动延迟第二次确认，检查失败提示、原摘要和后续输入。

## 2026-12-15 · v0.5.0 架构级重做与四项核心产品决策

经全功能挑剔审计后，按用户确认的四项决策推进 v0.5.0 全量重构，并遵循“先完成架构重做，再清扫遗留缺陷”的节奏落地：

1. **只做 DeepSeek，聚焦原生能力深度**：移除无法落地多商特性的 OpenAI/OpenRouter/Ollama 伪预设，将工程投入集中在 DeepSeek 原生视觉多模态（含 `user` 角色图片附件）、思维链与 `medium` 推理强度、`fastModel` 轻量副模型路由、KV-Cache 友好的尾部动态 Hook 注入，以及 USD/CNY 费用与缓存节省核算。
2. **四档权限模式与规则引擎取代二元审批**：引入 `plan` / `ask` / `auto-edit` / `sandbox-auto` 四档会话策略与会话/持久化 Allow/Deny 规则，辅以只读 Shell 白名单与破坏性命令守卫；点击「本会话允许」对工作区编辑类工具按工具粒度在 `PathGuard` 边界内放行，对 `shell`/`task_start` 按命令前缀放行，兼顾流畅度与安全性。
3. **Shadow-Git 全工作区快照 + 对话 DAG 时空模型**：在原有内容寻址快照基础上叠加独立 Shadow-Git 裸仓，透明捕获 `shell` / `task_*` / `mcp__*` 对工作区文件的变更；支持外部修改 409 冲突阻断与显式强制覆盖、文件+对话同步回退，以及编辑重发/重新生成/分叉与顶栏分支切换器，工作树统一使用 `helm/` 分支前缀。
4. **工程底座与性能彻底收敛**：引入 `@helmharness/contracts` 形成 4 包严格 DAG 门禁；凭据优先入 macOS Keychain、富媒体走内容寻址 `BlobStore`；前端切换 `shiki/core` JS 引擎使构建产物缩减 63%（12 MB → 4.4 MB），流式渲染隔离至 `<StreamingTurnLeaf>` + 60fps rAF 节流；QuickJS 沙箱释放前解除内存上限，彻底消除 OOM 触发 `JS_FreeRuntime` WASM 断言崩溃的风险。

## 2026-12-15 · v0.4.0 完全自研前端与单协议正式切换（方案 B 落地）

v0.1.0–v0.3.0 过渡期复用的 DeepSeek Harness 预编译前端壳在扩展管理、设置体验、三栏响应停靠与单协议维护上长期受限。经用户确认采用方案 B 并完成五轮深度设计打磨与实机验证后，正式将自研前端晋升为 `apps/web`，并彻底移除 `@deepseek-ai/dsh-*`、`apps/server/src/dsh/` 与 `vendor/dsh-web`。

关键工程取舍：
- **单一协议（REST + SSE）取代双协议并行**：所有会话、流式增量、审批、多问题询问、工作区、来源、浏览器、恢复点、观测与扩展配置均统一消费 `/api/*` 与 `/api/sessions/:id/stream`，保留 `apps/web/shared/*.ts` 四个零依赖 wire 契约，大幅降低状态同步复杂度。
- **克制黑白基底 + 精密蓝交互链接与掌舵航仪产品语言**：沿用 Codex / Linear 级中性单色层次，避免多色卡片堆砌；以统一的精密蓝 `--hh-link` + 类型微图标将长文件路径（含 `:行号`）、技能名与长 URL 压缩为可点击芯片，打通对话、输入框、审批条、工作区与扩展中心。
- **长周期工作折叠 + 行内精确回退 + 实时等待计时**：将同一任务下的多轮工具调用、中间思考与自动续跑收折为最终汇报上方的一行摘要（折叠态零中间 DOM 挂载，展开分段加载）；通过 `toolCallId` 精确关联 `StageCheckpoint` 在回复底部紧邻「复制」提供「回退」与 409 冲突保护；基于服务端时间戳提供刷新不归零的实时等待计时与持久耗时。
- **多问题 `ask_user` 与服务端确定性 Skill 激活**：在 `apps/server/src/questions/` 实现独立多问题交互工具（不改动 `packages/runtime`），支持 1–6 题单选/多选/自定义补充；通过 `POST/DELETE /api/sessions/:id/skills/:name` 与 `/skill:` 模糊检索引擎替代自然语言文本拼接，支持百级技能快速定位与确定性指令注入。

## 2026-12-14 · v0.3.0 M2–M6 核心实现取舍（Hooks、文件处理、恢复点与观测评估）

- **M2 Hooks 生命周期与项目级信任边界**：在 `packages/runtime` 仅新增纯接口 `LifecycleHookPort`（零 OS/存储依赖），使同一规则在 `executeToolGroup` 与 `executeSubcall`（Code Mode）两端同步生效，且在钩子返回后统一复查取消与纠正状态，消除超时/停止后的迟到执行。项目级 `.helmharness/hooks.json` 采用内容 SHA-256 指纹显式信任，未信任绝不执行且文件变更自动撤销信任；超时与取消按进程组（`-pid`）强杀，防止子进程残留。
- **M3 文件处理优先复用成熟本地库与 CLI**：不自研 Office 编辑器或 PDF 渲染器，通过单入口 Python worker（`apps/server/src/files/doc_worker.py`）以无 shell 注入方式组合 PyMuPDF/ReportLab/python-docx/python-pptx/Pillow/lxml/Poppler/LibreOffice/Tesseract/Pandoc/TeX Live；DOCX 修订使用标准 OOXML `<w:del>`/`<w:ins>` 保留格式与表格，XLSX 通过标准 OOXML 写出真实公式与嵌入式图表，由 LibreOffice + Poppler 生成可重启复用的 PNG 预览页；路径经 `PathGuard` 隔离并做文件头魔数校验。
- **M4 Checkpoint 采用内容寻址快照与外部并发修改阻断**：不在 Git 层直接 `checkout`/`reset`，而是通过工具包装器在写前对目标文件真实磁盘字节落盘（内容寻址 blob），从而天然保护用户已有的未提交修改。恢复前全量比对磁盘 SHA-256 与最新追踪哈希，发现外部并发编辑立即返回 `409 CHECKPOINT_CONFLICT` 拒绝静默覆盖；Shell/浏览器/桌面/MCP 等外部工具副作用显式登记在阶段记录中，不承诺撤销。
- **M5 观测与 M6 评估诚实区分证据来源与负向结果**：Runtime 仅追加向后兼容的可选遥测字段（耗时、上下文预算分解、压缩触发源、缓存命中/推理 Token），聚合器严格区分 `provider` 实测、`estimated` 估算与 `missing` 缺失，并分离记忆的检索命中、实际注入与可观察引用（绝不凭注入推断模型采纳）。M6 评估框架在开发前保留基线（`scripts/eval/baseline-v0.3.0.json`），并对 Code Mode 单文件小任务保留负向/开销结论，防止以偏概全。

## 2026-12-14 · v0.3.0 范围与长期记忆归属

用户确认[v0.3.0 开发需求](work/v0.3.0.md)。单个 Agent 跨会话积累经验应当在独立使用时就能成立，因此长期记忆归 HelmHarness，模块负责记忆生命周期、来源和作用域约束。TimeHelm 后续负责多 Agent 之间的协调及共享策略。本版保持单 Agent，无需常驻服务或独立部署记忆系统。

## 2026-12-14 · v0.3.0 M1 长期记忆采用 Codex 架构移植与确定性作用域隔离

对比引入第三方记忆插件（如 MemOS）与移植 OpenAI Codex 开源两阶段记忆流水线（`codex-rs/memories/`，commit `8b7448bd`，Apache-2.0），经用户确认采用后者：避免对外部 beta 插件效果与删除传播语义的不可控依赖，同时直接复用成熟的两阶段提取/巩固架构、租约/退避状态机与经验证的提示词约束，不重复做零起点实验。

相对 Codex 原版做了四项刻意工程取舍：
- **SQLite + FTS5/子串混合检索替代本地 git 工作树**：记忆独立存放于 `memories.sqlite`（与 `goals.sqlite` 同模式，无独立部署），用内容哈希计算 Phase 2 增/改/删差异，补齐中文与代码标识符检索。
- **单次无工具模型调用替代整理子 Agent**：符合 v0.3.0 不引入 Subagent 的边界，由结构化校验（`v1`、固定四段标题、字节上限、已删来源指针拦截）兜底。
- **确定性 `(userId, agentId, projectScope)` 分区隔离**：弥补 Codex 全局单份摘要在多项目与多身份隔离上的不足；Git worktree 通过 `.git` 与 `commondir` 归并回主仓库，使分叉与 worktree 继承同项目记忆而不跨项目/跨身份泄露。
- **防回流与立即擦除**：删除会话记忆时立即擦除当前摘要中的对应指针行、关闭该会话自动提取并置签名失效；Phase 1 渲染历史时省略 `memory_read`/`memory_search` 结果与 `<helm-mem-citation>` 块，阻断已删记忆经后续阅读会话被重新提取。主开关默认关闭（可通过设置或 `HELMHARNESS_MEMORY_ENABLED=1` 开启），保持既有回归零扰动。

细节见[长期记忆模块](../apps/server/src/memory/README.md)与[选型调研](research/long-term-memory/02-adopt-existing-solution.md)。

## 2026-12-12 · 纠正、分叉与只读审查

纠正必须绑定用户看到的运行。提交时临时查询最新运行会让迟到的请求改变另一轮任务。检查也要放在异步准备结束后，否则旧审批可能在取消动作之后才登记。普通工具和 JavaScript 子调用共用登记入口，相关反例见 [Runtime 回归](../packages/runtime/test/steering.test.ts)。

分叉复制已闭合的对话，独立 worktree 从 Git 提交开始。两者的边界不同，源工作区未提交内容可能出现在历史里，新目录中的文件仍来自提交。只读身份随分叉保留，修复须回到普通工作会话。审查合并提交时明确与第一父提交比较，避免 Git 默认合并展示省略只来自一侧的改动。见 [Git 回归](../apps/server/tests/workflows-git.test.ts)和[扩展选型](work/execution-workflows.md)。

## 2026-12-10 · 自动续行的来源与桌面未知结果

自动续行使用持久的受信任 `origin` 表示来源，聊天显示“继续目标”，完整提示仍保留给模型、预算与压缩。没有按文本前缀或 requestId 识别自动消息：普通用户可以输入相同文本，旧历史也可能没有来源，不能因此隐藏正文。只有内部 GoalHost 可以设置 automation 来源，公开 REST/DSH 不接受伪造；原 SQLite JSON payload 可直接保存可选字段，不需重写旧记录。

桌面释放只有收到有效 helper 回复才确认；RPC 报错、超时或无效数据不再吞成空数组。失败围栏与响应解析位于同一串行队列内，避免后续已排队动作越过失败窗口。controller 隔离并断连，显式恢复后才取得新 handle；终态释放失败如实返回 `released: false`。关闭仍尽力释放后断连，不用关闭成功冒充输入释放已确认。

独立界面审查证实缓存的控制者会误导用户：另一会话已归还，关闭的详情入口却仍显示接管；写入响应丢失时，旧标题还声称用户控制。采用关闭详情时中性“桌面”、未知结果首屏“控制权待确认”及重新读取；不为维持一个状态词而在关闭时持续轮询。成功读取清除旧错误，失败写入不自动重放。详见[状态修复证据](../.design/desktop-controls/state-fix-20261210/report.md)。

## 2026-12-06 · 能力快照、共享浏览器与物理桌面的所有权

服务组合本地工具、Skills、LSP、目标、图片、Web、MCP、浏览器和桌面，保留每个会话的资源，Provider 设置变化只替换模型适配。服务关闭尝试释放全部资源；不能只关闭 Runtime 而留下后台进程、语言服务或浏览器。

MCP 配置/信任/连接变更与新运行准入有明确围栏：变更中提交立即返回忙，不排队到用户停止之后再启动。底层仍检查已附着会话空闲。远端 list_changed 只暂存完整工具目录，在 Runtime 真正保留新 run 后的首次 list 同步发布已经就绪的快照，不在提交前等待网络发现；prepare/execute 始终绑定本次目录和 provider。状态 GET 不发布目录、不启动连接。代价是慢连接期间新任务会明确被拒，用户可以在更新完成后重试；避免无法取消的隐式等待与执行时 schema 漂移。

浏览器面板传输同一受控 Chrome 的图片帧与输入，不用远程 iframe；DOM/Agent/用户共同拥有标签、cookie和登录状态。画面绑定实例、pageId、revision与真实捕获顺序；观察前的旧帧不能被赋予新 revision。同毫秒的帧无法可靠排序时，另截取观察后的当前画面，而不是等待静态页面产生新 screencast。接管先排空，归还先重观察，失败隔离。

原生桌面是全机共享的物理资源，不能把会话隔离误当成多个独立桌面。采用全局人类控制门禁和每个 run 的输入租约，终态先释放按住的输入，再允许新 run 输入。helper 是独立 vendor 的原生组件，具有 HelmHarness 自己的 bundle/TCC 身份；宿主权限不能继承为完成证据。ad-hoc 重建或同名旧条目可能使已显示开启的授权不被当前构建认可，必须用准确应用路径和 fresh helper 的能力响应核验。

## 2026-12-04 · v0.2.0 扩展通过端口组合，Skills 指令独立于历史

用户确认扩大工具、Skills、MCP、网络、LSP、浏览器/桌面操作、应用内浏览器面板和持续目标。实现保持独立单 Agent Runtime，大部分开发通过 HUD 交给 DeepSeek Harness 的隔离 worktree；主整合者维护统一依赖、接口、Git 检查点与验收。完整范围见 [v0.2.0 开发](work/v0.2.0.md)。

比较把 AGENTS/Skill 正文作为普通消息追加、只在 Runtime 创建时读取、以及每个模型步骤独立读取三种接入方式，采用最后一种。普通历史会被压缩，创建时的固定快照无法使工具刚激活的 Skill 立即生效。InstructionSource 的每步快照既参与预算也进入模型请求，避免测量旧指令、发送新指令的偏差；服务负责发现与加载，内核仅接收文本和取消信号。完整历史不重复保存指令正文。

MCP 使用[官方 TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)，当前固定 npm 1.32.2，stdio 与 Streamable HTTP 的协议实现留在服务适配器，不能为接入 MCP 导入上游 Harness 执行内核。Skill frontmatter 采用成熟 YAML 解析库，由主统一依赖版本，防止受限自制解析器与真实技能格式漂移。

公开文档核对改变了图片与网络接入的实现前提：[DeepSeek Vision](https://api-docs.deepseek.com/guides/vision/) 已支持 flash 模型的 user/system/tool 图片块，当前项目的文本适配限制不能当作模型能力限制；需要同时改结果类型、持久化和出站投影。[Search](https://api-docs.deepseek.com/api/search/) 与 [Fetch](https://api-docs.deepseek.com/api/fetch/) 是独立请求，可直接获取结构化来源与 Markdown，优先采用；服务 API 的成功状态不能冒充目标网页状态或最终 URL。上述为协议与实现选择依据，本轮没有调用其计费端点；真实运行证据与范围仍以工作状态为准。

## 2026-12-03 · v0.1.0 原生审批、设置与收敛

按用户要求，保留原生DSH审批消费者和设置容器，移除独立控制浮层。比较“完整兼容上游账户/凭据配置协议”和“原生设置容器中的本项目模型分区”；采用后者，数据继续走现有SettingsStore/REST，不引入账户、计费或上游执行内核。审批则使用原生Remote waterfall和composer卡片，明确决策才触发本项目服务，视图离开不当作拒绝。

停止与压缩使用原生header插槽；后端投影仍是状态来源，SSE只触发重读和展示已持久化的终态。修正了迁移中把压缩受理当完成、压缩中无停止入口的回归；fixture也改为真实的started→completed/cancelled生命周期。v0.1.0明确不扩展文件树/审查/浏览器/交互终端，以原生审批与设置、已有工具/恢复/压缩闭环为本地版本边界。

原生整合复查又暴露两处测试替身与运行时的差异：审批先于工具开始，因此详情从持久审批投影读取，不能从尚不存在的工具节点取参数；真实压缩验收必须有completed检查点和可停止路径，skipped只证明跳过提示。通知绑定本次compactionId，并从服务投影先取lastSeq再接SSE；服务端优先采用更大的Last-Event-ID，以免浏览器携固定after参数重连时重复历史。UI访问快照改为精确已实现action，避免用owner:true把尚未实现的上游菜单全部打开。

## 2026-12-03 · 真实前端兼容与独立服务边界落地

实际采用 DSH alpha.2 发布前端容器与本项目 HTTP/WS 协议适配；内核不依赖 Cordis、React、上游 agent/session 执行代码。协议兼容不等于复用执行内核。前端研究 SHA 与 npm 构建身份分别记录，许可与来源见 vendor/dsh-web。

前端保留已实际验证的 React 18.3.1/Vite 6.4.3 与独立锁文件，不强制迁到历史预选的 React 19/Vite 8；根 workspace 负责内核与服务，bootstrap 安装两套锁定环境。SQLite 直接通过 better-sqlite3 的具名 SQL 事务实现，目前没有采用 Drizzle，避免文档列出并不存在的 ORM 层。

一个会话共用一个 Runtime 处理运行、取消和压缩，服务设置仅在空闲后替换实例。正常入口连接配置的真实模型；无网络示范必须显式启用 demo，独立目录保存数据，不作为真实 API 验收证据。

官方 max_tokens 上界核对为 393216，默认显式 low/8192，输出预算还必须小于上下文窗口。DeepSeek Responses 不支持的服务端上下文管理能力不作为实现前提。当前验证与范围见工作状态，不由构建成功推断产品可用。

## 2026-12-03 · 凭据显式绑定 origin 与来源模式

新设置使用 version=1，credential 区分 none/environment/saved；环境来源绑定保存时的 origin，重启时只有设置端点与当前环境端点均匹配才可回退。切换 origin 且未给新 key 时变成未配置，显式清除不被环境变量重新填入；不根据 OPENAI_API_KEY 名字推断服务归属。新文件 settings-v1.json 不覆盖旧运行数据。临时文件以 0600 写入后原子替换，加载错误不回显文件内容。

[设置实现](../apps/server/src/settings.ts)与 8 项行为回归覆盖上述边界；TypeScript 6 需在服务端 tsconfig 显式声明 node types，已以实际失败修正。

## 2026-12-03 · 恢复开发与真实前端兼容验证

用户已批准写代码，明确只看结果、问题和需其决策的事项；不再按开发检查点重复请示。清理后 Git 基线为 f7730e5，后续按可验证成果本地提交，不推送、不发布、不改账户或供应商。

前端优先实际保留 DSH 容器与功能代码，先用本地受控后端验证，不引入上游执行内核；静态报告不证明兼容。独立 Runtime 拥有运行状态，服务端仅实现端口和 wire 适配；拒绝让路由与浏览器各自维护审批、取消与执行状态。两个工作 Agent 使用从已核对提交派生的独立 worktree，根工程与共享文档由主整合者维护。

官方模型与托管工具按需采用；DeepSeek Responses 明确不支持 context_management 等上游能力，不能把兼容协议视为功能全量。第一轮不进行真实模型调用。授权、当前版本和验证范围见[工作状态](work/current.md)。


## 2026-12-03 · 清理旧实现，等待同意后重启

用户要求先总结错误与真实要求，删除未被 Git 跟踪的代码，获得同意后再开发。本轮已清理应用实现与生成物，保留定位、研究、学习要求、本地凭据和原有文档检查，没有创建新实现、提交或远端。清理与恢复范围见[工作状态](work/current.md)和[重启前核对](work/restart-review.md)。

以下实现相关条目保留为上一轮历史依据，不代表当前有相应代码或通过证据。重启后先建立可追溯的 Git 基线与回滚方式，再按有意义的可验证成果推进，不补造历史。

## 2026-12-03 · 首版前端二次开发与官方 API 能力优先

用户重申首个可运行版本前端优先基于 DeepSeek Harness 前端二次开发，不执着于自定义；API 已提供的功能优先采用。该要求更新此前对源码复用的笼统限制，仅涉及明确的前端采用范围；Harness 内核继续独立实现，不以整个上游为底座。具体采用在获准开发后核对，本轮不实施。

## 2026-12-03 · 重启加载的环境凭据只按同 origin 回退

已保存的 `settings.json` 可能包含自定义 provider 且没有 `apiKey`。重启时不能把当前进程里属于另一个默认 origin 的 `OPENAI_API_KEY`/环境 key 静默附加到该 provider；否则一次保存后的重启会把凭据发给未绑定的端点。

规则：仅在 `saved.provider.baseUrl` 与当前环境生成的 `defaults.provider.baseUrl` origin 相同时，才用环境 `defaults.apiKey` 补缺失值；已有 `saved.apiKey` 原样保留并绑定其 provider；不同 origin 保持无 key，`credentials()` 返回 `MODEL_NOT_CONFIGURED`。更新路径的换 origin 校验保留。回归覆盖“无 key 保存自定义端点→关闭→仅以 OPENAI_API_KEY 重开→hasApiKey=false 且拒绝”、同 origin 合法 fallback，以及已保存 key 不被环境替换。

## 2026-12-02 · 验收区分受控协议替身与真实模型，并保留独立审查与性能证据

自动化 HTTP/SSE 集成与浏览器路径使用 `tests/support/protocol-server.ts` 作为受控协议替身，用于证明协议聚合、审批、取消、重连、压缩和界面状态；它不证明真实提供方的认证、流式参数、`reasoning_content`、usage 与余额限制。文档与回报必须明确写出这一区别，真实模型验收需另用有效凭据完成，不能把 fixture 结果写成真实模型通过。

界面交付按 crafted-design 的两轮独立审查执行：A 先在实际 Chrome 截图与状态上独立评审，轮间做实际修改并保留前后截图；不同执行者 B 再审当前页面并操作关键路径。审查报告保存在 `.design/review-a.md`、`.design/review-b.md`，采纳与不采纳理由随报告记录。

性能测量记录首屏请求/传输量、长任务与连续操作帧时间，条件和数值写入 `output/playwright/performance.json`；构建通过不等于视觉或性能通过。该决定用于避免把受控测试、静态截图或主观“流畅”当作交付证据。

## 2026-12-02 · 数据目录单实例写所有权由 SQLite 独占事务承担

服务启动必须先取得数据目录写所有权，再修复未完成运行，避免第二实例把仍在工作的第一实例标成 interrupted。初版基于文件内容、PID 与 token 的“检查后删除”方案被独立验收指出存在跨进程 TOCTOU：两个进程可能同时判定旧锁陈旧，其中一个删除另一个刚创建的新锁。该方案不再作为所有权保证。

当前实现使用独立锁库 `dataDir/instance-lock.sqlite`：以 better-sqlite3 打开，显式设置 rollback journal（DELETE，不使用 WAL）与 `busy_timeout=0`，成功执行并持续持有 `BEGIN EXCLUSIVE` 即成为唯一 owner；第二连接在打开、pragma 或 BEGIN 任一步得到 SQLITE_BUSY，立即返回 `INSTANCE_LOCKED`。释放只做 ROLLBACK + close，进程崩溃时由操作系统与 SQLite 自动释放，不需要判断或删除锁文件。锁库与业务 `harness.sqlite` 分离，避免把业务写入串行化。

token、PID、hostname 仅保留为进程内说明元数据，不参与所有权判断。跨进程原子性由 SQLite 文件锁承担，不依赖再次读取文件。验证使用多个真实子进程同时抢同一 dataDir、SIGKILL 持有者后重开与真实双服务进程，均断言恰好一个 owner。细节见[DeepSeek Harness 整合与验收](work/deepseek-integration.md)。

## 2026-12-02 · 选定全栈 TypeScript 与本地运行技术栈

用户要求确定技术栈。结合 macOS 本地 Web、工具调用、上下文压缩、独立实现与简历学习用途，采用 TypeScript、Node.js 26 LTS、React 与 Vite、Fastify、SQLite 与 Drizzle、HTTP 与 SSE。契约使用 Zod，测试采用 Vitest 与 Playwright，工程使用 pnpm workspace。

比较了全栈 TypeScript 与 React 加 Python、FastAPI 两条路线。当前首版以模型 API、工具、状态和本地交互为主，选用同一语言共享契约并管理前后端运行过程。Agent 循环与压缩控制由项目独立实现，模型 SDK 提供请求与响应能力。

隔离依赖预实验验证了数据库保存、重开与回滚，真实本地 HTTP SSE、Zod、类型检查与前端构建；未进行真实模型调用或应用验收。版本、取舍和验证记录见[技术栈](technology.md)。

## 2026-12-02 · 首版本地 Web、macOS 优先与一周期限

用户明确首版采用本地 Web，先支持 Mac，交付范围至少包含工具调用与上下文压缩。两项能力是范围下限，首版仍需满足可直接使用的完整应用要求。

用户要求一周完成，并明确不能按人类的时间安排计划 Agent 工作。按2026-12-02北京时间起算，最迟交付日期为2026-12-09。工作按依赖、Agent 实际执行能力和可验收成果组织，适合并行的独立任务按已有规则安排，争取更早交付。

本决定更新此前“应用形态未定、上下文压缩深度待讨论”的状态。压缩的具体实现和其他能力深度继续调研与设计；技术栈已由本页“选定全栈 TypeScript 与本地运行技术栈”的决定确定。

## 2026-12-02 · 成熟基础机制由 Agent 调研形成方案

用户指出会话、执行与工具调用等基础设计已有成熟做法。后续将这些机制作为参考研究与独立实现的基础，由 Agent 核对具体实现差异、形成推荐方案并验证。用户参与影响目标、范围和方向的重要取舍。

## 2026-12-02 · 确定开源通用 Agent 的产品定位

用户明确“就定好是通用 agent”。HelmHarness 独立实现开源、可直接使用的通用 Agent，先做好单个执行 Agent。开发、调研、文档与资料处理是适用场景，不把代码开发设为唯一产品方向。

技术路径可以参考成熟项目，不追求技术原创性，重视可用性与持续打磨。该次定位讨论时尚未选定技术栈与运行形态，后续已确定为全栈 TypeScript 与本地 Web，具体能力深度随首版设计形成。

## 2026-12-02 · 参考成熟项目并独立实现（前端范围已由 2026-12-03 更新）

用户明确允许阅读 DeepSeek Harness 源码、参考其机制与界面，但不接受直接源码复用、fork 或以其为底座做二次开发。

本项目由自身工程承担 Harness 的实现。模型 SDK、数据库和 UI 组件等通用依赖按需求选择。项目经历围绕自己的设计、实现和解决的问题展开，DeepSeek Harness 作为研究与实现参考说明。

本决定取代初始化阶段“源码采用方式与分叉尚未确定”的状态。当前依据见[产品说明](product.md)与[架构](../ARCHITECTURE.md)。

## 2026-12-02 · 从开发开始结合简历与知识学习目标

用户明确要求将 HelmHarness 作为简历项目，从一开始考虑面试官对实现、设计取舍和相关知识点的追问。以项目为契机构建 Harness、Agent 开发与 LLM 的知识体系，开发与学习相互支撑。

重要机制结合原理、代码、替代方案和验证结果解释。项目完成情况与用户理解分别确认，材料组织见[知识学习与面试准备](learning.md)。

## 2026-12-02 · 工程方法沿用全局规则与现有技能

用户明确希望开发使用 engineering-practice 和 pstack，并指出已有全局 AGENTS.md 与技能承载通用纪律。项目沿用这些入口，不再复制一套通用协作与工程流程。

本仓库承载具体架构、接口、有效决定、命令、测试和证据。多 Agent 及 Codex 与 DeepSeek Harness 协作开发时，沿用全局规则与 work-coordination；具体约定随真实任务维护。开发协作方式不改变当前单 Agent 的产品范围。

## 2026-12-02 · 项目命名为 HelmHarness

用户要求采用“xxxHarness”形式的名称。项目命名为 HelmHarness，与 TimeHelm 的名称呼应；独立目录由 `harness` 更名为 `HelmHarness`，单 Agent 的目标与范围保持不变。

## 2026-12-02 · 从 TimeHelm 拆出独立 Harness 项目

用户明确：“单独把 harness 的部分拆出来先做一个项目再说。”本项目因此采用独立工程目录和 Git 仓库，当前目标是可直接使用的单 Agent Harness。

TimeHelm 的长期目标是类似用户所举 Super-agent、Grok Bot、Muse 的多 Agent 系统，研究怎样管理1000个 Agent。本项目先建设单 Agent 的运行与使用，管理层后续再做。该规模方向不等于同时运行量或本项目性能指标。

此前“首版完整工作台”的说法已由本次进一步澄清：当前交付是单 Agent Harness，不包括管理角色、多个工作 Agent、日历协调等整套 TimeHelm 功能。

## 2026-12-02 · 研究与源码的承接

迁入原 TimeHelm 的31份 DeepSeek Harness 桌面与运行研究，每篇增加来源和适用范围说明，原项目副本保留为历史快照。新项目的研究入口负责后续引用，历史 TimeHelm 应用推导不作为本项目要求。

初始化时，本机已有 DeepSeek Harness 源码作为研究输入，未修改或搬走该目录。当时源码采用方式尚未确定，后续用户已明确独立实现边界，见本页“参考成熟项目并独立实现”的决定。
