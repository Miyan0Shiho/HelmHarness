# 开发与验证

## v0.5.0 统一工作区与验证入口（当前主线）

工程采用 pnpm 4 包工作区（`@helmharness/contracts`、`@helmharness/runtime`、`@helmharness/server` 与 `helmharness-web`）。请按下文的[当前环境](#当前环境)准备 Node 和各项工具。

**从旧版升级前**，请先[停服、核对路径并备份](#升级与请求恢复)。下方命令按需单独执行，普通服务和演示服务的默认端口相同。

```bash
pnpm bootstrap       # 安装统一 workspace 依赖，实测 SQLite 读写，再构建 contracts、runtime 与 web 前端
pnpm build           # 构建 @helmharness/contracts、@helmharness/runtime 与 apps/web 生产包
pnpm check           # 应用与脚本测试、四包类型、架构、文档。单项失败仍继续独立检查
pnpm test:scripts    # 评估与录制、离线回放、桌面验证器、架构和检查脚本的本地测试
pnpm verify:web      # 构建后串行运行受控浏览器回归，覆盖下列单项
pnpm verify:v040     # 真实 Chrome Playwright 28 项核心交互回归（受控 Provider，零付费调用）
pnpm verify:v050     # Chrome 运行权限、恢复点、分支、编辑器、MCP、Hooks、记忆等交互验收
pnpm verify:offline  # 核心流程与 20 道任务的无网络回放，使用本地合成数据
pnpm eval:run        # 运行 8 场景 + 4 对照受控评估套件（零付费调用）
pnpm start           # 启动生产入口（默认 http://127.0.0.1:4317）
pnpm demo            # 调用 --demo 启动本地受控模型，默认使用独立应用数据目录
pnpm demo:showcase   # 2 工作区 / 8 个样例会话，默认端口 4319，可通过 HELMHARNESS_PORT 指定
```

`pnpm demo:showcase` 在 `output/demo-v2-showcase-<随机后缀>` 新建样例和会话库，每次启动都会打印位置。命令需要 Git，脚本会在新样例目录中初始化仓库并创建本地提交。之前的目录和启动失败留下的目录均保留。正式工作请另选可信目录，不要把样例目录作为唯一备份。

v0.5.0 新增核心服务端接口：
- **全局同步与存储**：`GET /api/stream`（全局多会话 SSE）、`GET /api/blobs/:blobId`（内容寻址富媒体二进制）、macOS Keychain 密钥加密存储。
- **DeepSeek 设置与诊断**：`POST /api/settings/test`（连接延迟与可用模型检测）、`GET /api/settings/models`（模型目录发现）、`fastModel` 轻量副模型与 `medium` 推理强度。
- **四档权限与规则**：`GET/PUT /api/sessions/:id/permissions`、`POST /api/approvals/:id` 支持 `approve` / `approve_session` / `approve_rule` / `deny` 与可选 `rulePattern`。
- **原件与待写提案**　Web 批准时一并发送 `evidenceReview: "check"`。本轮启用过本地原件的写入提案，如有原件失效、撤权或无法复核，服务返回 `409 EVIDENCE_REVIEW_REQUIRED`。这时审批仍在等待，规则尚未保存。可返回查看原提案或拒绝并说明。只有用户确认仍要按原内容和范围执行时，才把 `error.detail.reviewId` 作为 `evidenceReview` 随原决定再提交。每项审批仅保留最近的复核编号，最长有效 5 分钟。编号绑定会话、提案、决定、规则范围、原因与当前可核实的原件状态。发生新的冲突时重新核对。
- 拒绝不需要原件访问权限。旧客户端未传 `evidenceReview` 时仍可直接表决。原件复核只提醒用户检查潜在依赖，不判断具体哪一行促成了提案，不替代写入目标的版本核对，也无法阻止其他程序在审批后改动原件。已有规则自动放行的工具不会弹出审批窗口。
  - 同一次 PUT 的模式、增删规则在持久化成功后一起生效。会话规则只在本进程内生效，持久规则跨会话。已有 `permissions-v1.json` 无法读取或不符合格式时，服务会停止启动，避免忽略已有拒绝项。先保留原件，核对数据目录权限或从可信备份恢复该文件，再重启。
  - 客户端并发答复同一审批时，只有获采纳的同意操作能新增规则。等待中改为 Plan 或增加匹配的拒绝规则时，执行前复核仍会阻止写入。规则落盘失败会返回错误，工具不执行，日志分别保留用户决定和工具结果。
  - Plan 依工具的只读分类限制写入，包括记忆、目标和后台进程。外部只读操作仍保留工具要求的审批。只有明确识别的前台只读命令可免询问，其他命令在 Plan 下拒绝，在自动编辑模式下询问。命令分类不能代替操作系统隔离。
  - 默认记住授权时，文件编辑和 Web 工具按整个工具放行。简单命令按程序名或程序与子命令的完整词前缀匹配，后续参数可以不同。复杂命令无法明确划定范围时仅支持单次决定。手工添加的路径允许规则按规范化路径匹配，`*` 和 `?` 不跨目录，`**` 可跨目录。旧版拒绝前缀仍有效。
- **Shadow-Git、DAG 与 Worktrees**：`GET /api/sessions/:id/branches`、`POST /api/sessions/:id/rewind`、`POST .../checkpoints/:cpId/restore` 支持 `force` 与 `rewindConversation`；`GET /api/worktrees`、`GET /api/worktrees/:id/diff`、`DELETE /api/worktrees/:id`。
- **IDE 工作区与终端任务**：`PUT /api/sessions/:id/workspace/file`、`GET /api/sessions/:id/workspace/{grep,git}`；`GET /api/sessions/:id/tasks`、`GET .../tasks/:taskId/output`（支持 `mode=tail` 与 `stripAnsi`）、`POST .../tasks/:taskId/{input,stop}`。
  - 保存已预览的文本时请传入 `expectedVersion`，版本不符返回 `409 WORKSPACE_FILE_CONFLICT`。省略版本时仍可直接覆盖已有文件。若首次检查时文件不存在，服务会独占创建，遇到同名并发创建时返回冲突，保留对方的文件。用 `node --test apps/server/tests/workspace-save.test.ts` 复验。
- **扩展与目标**：`POST /api/hooks/test`（钩子试运行）、`POST /api/sessions/:id/goal`（直接创建目标）与 `cancel` 动作、`GET /api/memory/{scopes,search}`。

## v0.4.0 自研前端与验证入口（历史记录）

`apps/web` 已正式切换为完全自研的单协议（REST + SSE）React 前端，旧版 DeepSeek Harness 前端壳、`apps/server/src/dsh/` 与 `vendor/dsh-web` 已清理完毕。

```bash
pnpm bootstrap       # 安装根 workspace 与 apps/web 锁定依赖，并构建 Runtime 与前端
pnpm build           # 构建 Runtime 与 apps/web 生产静态包
pnpm check           # 使用上方当前工作区的完整验证命令
pnpm verify:v040     # 真实 Chrome Playwright 28 项端到端交互验收（受控 Provider，零付费调用）
pnpm start           # 启动生产入口（默认 http://127.0.0.1:4317）
pnpm demo            # 调用 --demo 启动本地受控模型，默认使用独立应用数据目录
pnpm demo:showcase   # 启动多工作区/多会话全功能交互演示环境（可通过 HELMHARNESS_PORT 指定端口）
```

v0.4.0 新增服务端接口：`GET /api/sessions/:id/workspace/{tree,file,search}`、`PATCH/DELETE /api/sessions/:id`、`GET /api/sessions/:id/instructions`、`POST/DELETE /api/sessions/:id/skills/:name`、`GET /api/sessions/:id/questions`、`POST /api/questions/:id`、`POST /api/approvals/:id`（支持可选 `reason`）、浏览器动态 `resize` 动作。

## v0.3.0 扩展能力与验证入口（M2–M6）

- **M2 Hooks 生命周期**：用户级规则存放在 `<dataDir>/hooks-config.json`（0600 原子写），项目级配置位于 `<projectRoot>/.helmharness/hooks.json`（须在“设置 → Hooks 生命周期”或 `POST /api/hooks/trust` 显式信任当前 SHA-256 指纹后才执行），执行日志持久化在 `<dataDir>/hooks.sqlite` 并通过 `GET /api/hooks/logs` 与 M5 观测面板查看。
- **M3 文件处理与成果交付**：会话顶部“文件与成果”支持拖拽、多文件上传、剪贴板粘贴图片与工作区路径引用（单文件上限 25 MiB），REST 入口为 `/api/sessions/:id/files`、`/api/sessions/:id/artifacts` 与 `/api/files/capabilities`；Agent 通过 `doc_inspect`/`doc_read`/`doc_generate`/`doc_edit`/`latex_compile`/`artifact_publish` 处理 PDF/DOCX/XLSX/PPTX/图片/Markdown/CSV/JSON/LaTeX 并自动渲染持久化预览。缺少外部依赖（如 `soffice`/`tesseract`/`pdflatex`）时返回结构化 `MISSING_DEPENDENCY`。
  - `doc_generate`、`doc_edit`、`latex_compile` 在审批前记录输入文件的路径与文件属性、输出目标的版本。等待审批或渲染期间若检测到变化，请核对文件并重新发起操作。新建文档时如有其他进程抢先创建同名文件，工具会保留该文件，不将其登记为成果或纳入回退。替换已有文档时，最终检查和替换之间仍有并发写入窗口。若文件已写入但成果登记失败，请先检查工作区和恢复点。检查点使用工具实际发布的字节，之后用户另存的内容按外部修改处理。用 `node --test apps/server/tests/document-approval.test.ts` 复验。
  - 工具在审批前、文件管理器在启动渲染前都会核对输入和输出扩展名以及解析后的实际路径。固定格式的扩展名必须匹配，大小写不限。`.tex` 和 `.latex` 只能编译到独立的 `.pdf`。图片支持 PNG、JPEG（含 JPG）、GIF、WebP，Markdown 转换支持 HTML、DOCX、PDF 等[已列出的目标](../apps/server/src/files/document-formats.ts)。文档编辑和图片处理要原地保存时，请显式传入完全相同的 `sourcePath` 和 `outputPath`。使用文件 ID 或路径别名时请选择独立输出。
  - 替换工作区文件前、登记成果时和下载登记版本时，对 PDF、Office 文档和图片检查二进制格式特征。检测到内容与扩展名不符时返回 `422 FILE_CORRUPTED`，普通文本仍可按原扩展名发布。这个检查不能保证文档可完整解析或渲染。用 `node --test apps/server/tests/document-format.test.ts` 复验。
  - 成果下载和直接使用原文件的 PDF 预览按登记时的大小与 SHA-256 核对。文件被覆盖、回退到其他版本时返回 `409 FILE_CHANGED`。请重新发布当前文件或恢复登记版本后再下载。超过 1 MiB 的文件先完整核验，发送时在同一文件句柄上逐块复核，传输中若发现内容变化会中断。独立渲染的预览副本仍可查看，工作区引用附件仍读取当前内容。用 `node --test apps/server/tests/files-content.test.ts` 复验。
- **M4 Checkpoint 与恢复**：会话顶部“恢复点”通过 `GET /api/sessions/:id/checkpoints` 与 `POST /api/sessions/:id/checkpoints/:checkpointId/restore` 提供差异预览、单文件及阶段恢复；快照保存在 `<dataDir>/checkpoints.sqlite` 与 `checkpoints/blobs/`。检测到外部并发修改时返回 `409 CHECKPOINT_CONFLICT`，不静默覆盖用户工作。
  - 文件审批期间另存、补丁发布中断和工具结束时的并发写入，见[文件检查点与并发保存](../apps/server/src/checkpoints/README.md)。
  - `force` 只允许覆盖预检时已存在的内容冲突。快照缺失或损坏会在替换文件前返回 `CHECKPOINT_BLOB_MISSING` 或 `CHECKPOINT_BLOB_INVALID`。若报告 `CHECKPOINT_ROLLBACK_FAILED`，先核对所列文件和同目录的 `.helm-restore-*` 备份，避免盲目重试。用 `node --test apps/server/tests/checkpoint-restore.test.ts` 复验。
  - 新建文档、保存新工作区文件、恢复缺失文件或为失败补偿预留独占创建能力时，目标卷需支持硬链接。无法独占发布时会拒绝操作，避免覆盖刚刚出现的同名文件。已有文件的最终核对与替换之间仍有并发窗口，恢复期间请暂停外部编辑。
  - 阶段恢复设置 `rewindConversation: true` 时必须提供 `messageCount`，表示新分支保留的消息数。边界越界或切断工具组时返回 400，不改文件。服务取得源会话锁后核实空闲状态，先创建分支，再恢复文件，全部完成后才通知界面。文件失败时清理暂建分支，若报告 `FORK_CLEANUP_FAILED`，请按返回的 ID 检查残留分支。该流程无法覆盖进程强退或整机断电。见[联动回退测试](../apps/server/tests/checkpoint-conversation.test.ts)。
  - 复制对话前缀时，消息顺序、所属会话、运行和日志正文必须一致。跨越分支位置的运行标为 `interrupted`，不会带入后续错误或结束原因。完整复制仍保留原运行结果。工具启动记录保留原始时间，清除旧审批 ID，复制过程不调用任何工具。见[分支边界测试](../apps/server/tests/fork-boundary.test.ts)。
  - 单文件与整阶段回退可以传入预览时的会话游标 `expectedLastSeq`。服务在会话锁内比对，游标变化返回 409 和 `CHECKPOINT_HISTORY_CHANGED`。客户端需重新展示并确认范围。`force` 只覆盖文件冲突，不能跳过历史校验。省略游标的旧客户端没有这项保护。
  - 客户端也可传入预览的 `expectedFiles`，逐项给出 `relPath` 与 `currentSha256`，文件当时不存在时填 `null`。范围或磁盘内容自预览后改变会返回 `409 CHECKPOINT_FILES_CHANGED`。此时即使指定 `force`，也需要重新核对完整范围。
- **M5 观测与 M6 评估**使用 `GET /api/sessions/:id/observability` 读取会话观测。先构建当前提交，再用 `pnpm eval:baseline` 记录基线、`pnpm eval:run` 记录后续结果。两条命令均使用本地受控 Provider，不发起付费请求。每次在 `output/eval/v<包版本>/<完整提交>[-dirty]/` 创建独立目录。单个场景异常会记录为失败并继续其余场景，场景失败或对照组缺失时命令返回非零。

### M6 受控评估的可比范围

含 `suiteRevision: 2` 的报告按回执和执行证据核对恢复过程。一个文件缺失后读取另一个文件，预期一次执行失败、一次独立成功和零重试，并比对重启前后的完整历史与工具观测。旧版 v0.3.0 归档保持原样。其同名工具重试计数、未经执行证据区分的错误统计与新版不可直接比较。缺少任一主答的用量报告时，`providerTotalTokens` 为 `null`。已报告的用量来自受控输入，不含辅助摘要与记忆调用，无法据此推断真实费用或模型效果。

四组对照需要逐组核验。压缩测试仅在首轮用户消息里写入目标值，检查第 5 回合能否从对应来源取回。记忆关闭组预期找不到跨会话材料，删除后的新会话也须验证这一点。Code Mode 两组都核对每次读回执和实际送入模型的筛选结果。新版修改了样例语料、成功条件和对照判定，旧报告的成功率、提示词估计量与本轮不可直接相减。单次耗时只作观测，不能证明某个模式更快。若证据不全，对照标记为 `inconclusive`，汇总的 `allComparisonsVerified` 为假，命令返回非零。PDF 场景需要 ReportLab 和 `pdftoppm`，会核对交付文件与登记的摘要值、大小和 PNG 页面的基本结构。

### 中断后的消息和分支

恢复纠正指令时，同时核对会话、运行、消息顺序、请求编号和正文。重启不会再次调用工具。分支保留模型重复使用工具编号产生的拒绝回执，只有能证明确实没有再次执行、回执明确为错误且整组已闭合时才接受这段历史。断开的调用组仍然不可分叉。用 `node --test apps/server/tests/storage-identity.test.ts apps/server/tests/fork-boundary.test.ts` 验证。

### 工具回执与来源

聊天中的工具请求按同一运行里紧邻提议的回执组核对。重复编号按组内顺序配对，数量不符时整组同编号请求均显示「结果未确认」。模型提议的参数可能被执行前的钩子改写，不能据此给某个文件标上读写成功。工作过程分别统计写操作成功次数和进程交互次数。一次补丁能改多份文件，写入相同内容也能成功。

来源面板从成功回执中的适配器字段提取文件和网址。文本读取只识别内置工具的首行格式，无法辨认的目标会提示未确认。网页搜索只用返回的结果条目，网页抓取只列目标网址，均不推断页面中的其他链接已被访问。恢复点记录的路径单列为「有变更记录」，也包括工具失败前留下的改动。当前文件仍可能已被编辑或恢复。

本地 `write_file`、`edit`、`doc_generate`、`doc_edit` 和 `latex_compile` 回执中的路径与服务端确认发布的路径不同时，来源与工具详情优先使用 `structuredContent.workspaceRelPath`。缺少此字段的旧回执仍使用原有规则。两个不同拼写可能对应独立文件，页面不会按大小写猜测并合并，旧会话可能保留同一文件的多个拼写。详见[检查点与并发保存](../apps/server/src/checkpoints/README.md)。

构建 contracts 和 runtime 后，运行 `node --test scripts/verification/document-receipts.test.mjs`。测试在临时目录用文档工具生成 XLSX，核对两次写入间的独立保存、重开检查点后的来源和恢复内容。Windows 不区分大小写的目录验证不同拼写对应同一份文件，区分大小写的目录验证两个独立文件。

运行 `node --test apps/web/tests/tool-receipts.test.ts apps/web/tests/turns.test.ts` 核对回执分组和来源。构建后用 `pnpm verify:v040` 在临时工作区验证拒绝写入、钩子改写读取路径及刷新后的显示。脚本用受控模型驱动 Chrome 和本地工具。

`run_code` 可以捕获子调用错误并正常返回。摘要分别计入父请求和子调用，包括在启动前就被用户拒绝的子调用。断线续接后，可在当前运行的工具详情中点「原始回执」查看完整 JSON。子调用回执不插入模型消息。重新打开会话时只显示与运行、父调用和子调用唯一匹配的观测状态。明细缺失时，摘要用编排回执中可与明细相互核对的 `calls`、`failedCalls` 补足请求数和报错数，其余缺失项标为结果未确认。计数无法确定具体工具、路径或单次执行结果。计数与明细冲突时，保留明细并提示核对。构建后运行 `node scripts/verification/sse-ui.ts`，核对真实断线前后的工具回执、磁盘内容和重新加载后的状态。

### 会话快照与事件续接

普通消息提交后，若本地 HTTP 响应丢失，Web 只自动读取一次 `GET /api/sessions/:id/messages/:requestId`。返回的 `sessionId` 和 `requestId` 必须匹配。非空的 `runId` 表示本地服务已保存首条用户消息，运行结果、工具效果和模型用量仍需另查。`null` 只表示本次查询未找到运行，原请求可能仍在传输。

服务保留运行编号后才写入消息。若中途断电或写入失败，提交与查询都可能返回 HTTP 409 `MESSAGE_INCOMPLETE`。Web 保留草稿和原编号，再次点击发送仅核对回执。先检查会话记录，确定仍要发送时再编辑正文并提交。见[草稿保留回归](../apps/web/tests/prompt-receipt.test.ts)。

自定义客户端请为不同的发送、纠正和压缩操作分别生成请求编号。只有重试同一次操作时才沿用原编号。旧版客户端如果在原稿未落库时给纠正复用同一编号，核对运行与首条用户事件仍可能将纠正误认作原稿。该误判只在人工延迟并拒写旧版首条消息的组合实验中复现。原有 Web 为普通发送和纠正分别生成编号。升级遇到旧的存储失败时，请逐条复核正文。

[会话主库](../apps/server/src/storage/database.ts)使用 SQLite WAL 与 `synchronous = NORMAL`。本地确认以事务提交为准。进程重启验证不覆盖机器断电或介质故障。新事件里的会话库存储错误按已知类别给出检查建议，较早事件可能含原始错误文字。分享诊断前请检查实际内容。

无法确认时，界面保留草稿。保持原文、技能和附件不变，手动重试会先查原编号。只有查到空记录且当前会话仍可发送时才以同一编号提交。若已切换到运行中的纠正模式，原稿只做核对。重新编辑原文后再输入同一句话、在当前页面修改技能或附件都会产生新请求。未确认编号与摘要的保留范围同下文分支操作。

**刷新后仍能看到草稿，不代表原请求编号也已恢复。** 以下跨刷新行为要求同一标签页的 `sessionStorage` 能正常写入和读取。若这项存储不可用，未刷新前可用内存里的编号核对。刷新本身不会重发，但再次点击可能产生新编号，或将纠正作为普通消息发送。如果原请求曾经失联，请先检查会话记录、当前任务、文件变化和用量。浏览器两种存储均不可用时，刷新也会丢失草稿。

刷新页面会丢失附件选择。刷新后未编辑的草稿若与原请求的正文、技能或附件不匹配，点击发送只核对原编号并保留草稿。要发起新请求，请核对后先编辑正文。服务回执见[接纳与分支回归](../apps/server/tests/rewind-idempotency.test.ts)，客户端行为见[会话同步测试](../apps/web/tests/session-sync.test.ts)。

**运行中纠正和手动压缩**没有按编号查询接纳状态的只读接口。若本地 HTTP 回执丢失，Web 会显示提示并保留原请求编号，不会自动重发。手动重试会再次提交原编号。如果服务此前未接收，本次可能真正执行并产生用量。收到本地接纳回执后，仍需分别核对工具结果与模型用量。

- **纠正**只在原运行仍处于活动状态、原稿和技能未改变时允许同号重试。运行结束、服务重启或切到另一运行后，原稿不会自动作为新消息、持续目标或新一轮纠正发送。重试遇到 409 时仍保留原编号。请核对原任务的消息、文件与用量。确需另发时，先点「已核对，允许另发」，再手动发送。解除保护本身不会发送请求。
- **压缩**可点「重试压缩」沿用原编号。服务返回重复回执时，Web 刷新当前活动，不把旧压缩当作正在运行的任务。若之前已接纳但摘要失败，核对记录后才决定是否另发新请求。

两类操作分别按会话保留最近一个未确认编号。存储范围同下文的分支操作。浏览器复验使用 [provider-warning-ui.ts](../scripts/verification/provider-warning-ui.ts)，包含已接纳后丢失本地回执、重载与明确重试。

`GET /api/sessions/:id` 在同一次读取中返回 `messages`、与其逐项对齐的 `messageRunIds`、检查点、待审批列表、当前运行和 `lastSeq`。缺少可核对运行的历史行保留原位置，对应 ID 为 `null`。分叉后使用新分支自己的运行 ID。按运行选择恢复点时，不能只靠工具调用 ID 猜测。单独检查会话是否存在或取得工作目录时，服务只读取会话元数据。

游标只表示已持久化的事件位置。仍在运行时，快照可包含 `partialAssistant`，只保留同一运行最后一条正式消息之后、快照游标以内的正文和推理片段。客户端按 `runId` 恢复显示，继续消费游标后的事件，收到正式消息后替换临时前缀。前缀不写回模型历史。见[套接字测试](../apps/server/tests/http.test.ts)与[浏览器断线复测](../scripts/verification/sse-ui.ts)。

全局事件不回放。若断网期间另一页删除了会话，重连时当前会话最新主快照返回 `404 SESSION_NOT_FOUND` 后，客户端按删除事件处理，关闭旧事件流，清除该会话的审批和草稿，切到列表中的下一项或清空选择。列表缺项、局部接口报错、无明确错误码的 404 和旧请求的迟到响应都不会触发清理。见[会话同步测试](../apps/web/tests/session-sync.test.ts)。

`POST /api/sessions/:id/rewind` 从指定消息边界建立新分支。客户端可附上显示历史时的 `expectedLastSeq`，建立新分支时若游标已过期，返回 `409 CHECKPOINT_HISTORY_CHANGED`。请重新加载并核对范围。文件回退还可附上 `expectedFiles`，见上文恢复点约定。

编辑重发、重新生成与单独分叉时，为每次意图生成新的 `requestId`。响应丢失后先检查分支列表，需要核对原请求时保持相同的源会话、编号和请求体。服务将请求体摘要和分支标识与分支一起写入主库。已确认接纳的请求即使重启或源会话新增消息，也只返回原分支及对应运行的当前状态。省略编号的旧客户端每次调用都会独立建分支。相同编号改动请求体会返回 `409 REWIND_REQUEST_CONFLICT`，分支已删除时返回 `409 REWIND_BRANCH_REMOVED`。源会话删除后清除相关回执。

分支创建与后续提示或技能接纳分两步。接纳回执写入失败时，即使模型可能已经开始执行，再次提交同一请求也只返回 `409 REWIND_INCOMPLETE`。先按提示检查原分支、文件和用量。服务不会根据不完整的记录重新调用模型。见[分支重试回归](../apps/server/tests/rewind-idempotency.test.ts)。

Web 在同一标签页的 `sessionStorage` 中为每个源会话保留最近一次未确认分支请求的编号和摘要。页面刷新后手动重试相同请求仍可复用编号。关闭标签页、更换服务地址或禁用该存储后，刷新可能丢失编号。改动提示、分支位置或历史游标会生成新编号。收到有效回执后清除记录。见[浏览器分支重试验证](../scripts/verification/composer-ui.ts)。

**附件可见范围**　上传成功时文件即登记在当前会话。服务可能在后续模型步骤的 `<session_files>` 中列出整个会话的文件名、类型、大小、编号和可用路径。清除输入框中的附件只取消随消息附带，不会删除会话文件，也不能撤回已经发出的信息。需要删除时从会话文件列表处理。上述列表本身不含文件正文。原会话的附件不能直接带入新分支，已移除或归属错误的附件会返回 `409 ATTACHMENT_UNAVAILABLE`。

## 长期记忆（v0.3.0 M1）

长期记忆默认关闭（与 Codex 本地记忆一致）。可通过“设置 → 长期记忆”打开主开关，或启动时设置 `HELMHARNESS_MEMORY_ENABLED=1`，亦可经 `PUT /api/memory/config` 配置。数据存于数据目录 `memories.sqlite` 与 `memory-config.json`，沿用主实例锁与本地 loopback Origin/Host 准入。

- 后台自动巩固在回合结束后按空闲窗口（默认 6 小时，跳过活动运行）触发；设置页“立即整理”或 `POST /api/memory/consolidate`（`forceIdle: true`）可立即整理已结束的空闲会话。
- 记忆检索、读取与合并严格按 `(userId, agentId, projectScope)` 隔离，Git worktree 自动归并回主仓库作用域；历史记忆只作不可信参考，不授予工具审批权限。只读审查会话仅开放 `memory_read` / `memory_search`，禁止 `memory_note`。
- 单元测试与 M1 受控验收：`node --test --test-concurrency=1 apps/server/tests/memory-store.test.ts apps/server/tests/memory-pipeline.test.ts apps/server/tests/memory-http.test.ts`（亦包含在 `pnpm check` 中）。

## 执行与开发工作流扩展

本轮新增沙箱、PTY、steer、fork/worktree、review 与 JavaScript 编排。范围和接续位置见[当前工作](work/current.md)与[扩展说明](work/execution-workflows.md)。

生产入口默认命令沙箱为 workspace-write、network off；部署配置用 `HELMHARNESS_EXECUTION_MODE=read-only|workspace-write|full-access` 和 `HELMHARNESS_EXECUTION_NETWORK=off|on`，启动时确定，工具参数不能升级它。限制模式当前仅支持 macOS，无法建立 OS 限制时拒绝执行。文件、MCP、浏览器与桌面继续使用各自已有边界；命令沙箱不代表所有工具均由 OS 隔离。实现和反例见[执行模块](../apps/server/src/execution/README.md)。

`GET /api/info` 的 `sandboxAvailable` 表示服务启动时是否检测到可执行的 macOS 命令沙箱。服务会话始终保护数据目录，即使设置为 `full-access` 也需要该后端。缺少后端时，模型工具列表移除 `shell` 和 `task_*`，强行提出命令也不会触发审批。设置 `sandbox-auto` 返回 409 `SANDBOX_UNAVAILABLE`，同一请求内的规则变更均不保存。已有的「沙箱全自动」在此主机按「逐项确认」执行，保留原设置和显式授权规则。其他权限模式、文件工具、单独注入的测试工具及启动器的最终检查不变。

同一接口的 `configured` 在演示模式下为真。客户端须先检查 `demo`，演示使用本地固定回复。普通模式下已配置密钥只表示存在绑定，连通性由用户在「设置 → 模型与密钥」单独测试。

`run_code` 提供无状态 JavaScript 异步函数体，子调用仍需原有审批；不是宿主 Node REPL，也没有跨轮变量持久化，见[代码编排模块](../apps/server/src/code-mode/README.md)。会话顶部的“工作流”可在运行中纠正方向，空闲时分叉或开始审查。DSH 的 session/prompt 使用 steer 模式时必须提交 runId，缺失时返回 gateway/bad-request。

先 `pnpm build`，再用 `pnpm verify:v050` 和 `node scripts/verification/session-ui.ts` 在本机 Chrome 检查交互。受控测试使用临时工作区和随机端口。运行 `node --test apps/server/tests/workflows-*.test.ts apps/server/tests/worktree-session.test.ts` 检查分叉、受管工作树、只读审查和纠正指令。常规 `pnpm check` 不启动浏览器。

## 当前环境

锁定的 `better-sqlite3` 13.2.0 随包提供 macOS、Windows 和 Linux（含 musl）的 x64 与 arm64 二进制文件。工作区关闭了该依赖隐式执行的 `node-gyp rebuild`，避免在检查已有二进制之前因缺少 Python 而中止安装。其他原生依赖的安装设置不变。在已安装依赖的检出中可单独运行 `node scripts/check-sqlite.mjs`，它通过服务端的模块路径创建内存库并实测读写，不打开用户数据库。若失败，请核对 Node、系统、处理器架构和安装日志。缺少匹配二进制的平台需要自行准备兼容的原生模块，默认安装不会从源码编译 SQLite。

Node 版本范围为 `^22.22.2 || >=24.0.0`。推荐使用 `.node-version` 指定的版本。根清单指定 pnpm 11.7.0，接受 pnpm 11.x。依赖锁定的 TypeScript 语言服务器要求至少 22.22.2，Vitest 不接受 Node 23。版本范围由本地锁文件和 `.npmrc` 的严格引擎检查推导，不能据此声称每个最低版本都已经过真机验证。离线发布练习在 `scripts/eval/release-workflow.ts` 保留了 `e29cf95` 的旧清单条件，供重演当时的声明差异。

Windows 上的受保护命令执行依赖目前仅在 macOS 提供的系统隔离后端。即使选择完全访问，正式服务也会拒绝缺少后端的受保护命令。Windows 本地存储需要支持访问控制列表的文件系统与系统 Windows PowerShell。受信任 Hook 还需要 Git for Windows 和直装 CPython。需要手动指定解释器时，在启动进程前分别设置 `HELMHARNESS_SHELL_PYTHON` 与 `HELMHARNESS_PYTHON` 指向工作区外的可信 `python.exe`。不要只写入项目 `.env`。文档模块必须能由隔离模式导入。运行链接相关测试还需具备创建符号链接的权限。

## 安装、构建与检查

```bash
pnpm bootstrap
pnpm check
pnpm verify:web
```

`bootstrap` 安装工作区依赖并构建。 `check` 运行应用和离线脚本测试、四包类型检查、架构与文档门禁。`verify:web` 重新构建后用本机 Chrome 和受控 Provider 复测，覆盖 `verify:v040`、`verify:v050`、切换、断线重连、工作区、附件、记忆、压缩与诊断导出等。独立复测命令和边界见[验证入口](../scripts/verification/README.md)。

`python3 scripts/check_repository.py` 只检查文档结构、入口长度与本地链接。架构门禁是静态模块边检查，不代表任意程序不会联网。

### 会话历史对照

在两个可信本地工作树分别安装依赖并构建 contracts 和 runtime。在候选工作树运行 `node scripts/eval/benchmark-session-history.mjs --base=../baseline --runs=120 --deltas=12 --pairs=8`，将 `../baseline` 换成另一工作树的位置。脚本会加载两边的存储实现，不能传入未审查的代码目录。它只向新建的临时库写合成会话，不读取用户数据或请求模型。

先预热一对，再轮流交换执行顺序。每轮测逐事件提交、复制前四条消息和复制完整历史，计时结束后逐条核对三个会话。输出含提交号、工作树状态、原始样本与每对变化率的中位数，负值代表耗时减少。结果只衡量本地 SQLite 写入与分支，诊断采集、模型响应和服务端渲染需另测。

追加 `--branches=512` 可测试多分支查询。在同一短分支下继续创建 512 个空分支，另建无关会话。从叶节点查询五次取中位数，核对每个父子关系、当前标识、消息条数和家族总数。实现用带去重的 SQLite 递归查询沿两个方向读取有效成员，同一创建时间按插入顺序排列。删除父会话不会把子树接到其他会话。

### 删除恢复

`DELETE /api/sessions/:id` 主库删除失败时保留该会话的权限、检查点和附件。若主库已提交而附属数据清理失败，响应为 `SESSION_CLEANUP_INCOMPLETE`、`TRACE_PURGE_FAILED` 或 `PROFILE_PURGE_FAILED`，会话已从列表移除。可重试相同的 DELETE 请求或重启服务。持续失败时检查本机磁盘空间、文件占用和权限，保留数据库中的待处理标记。详见[删除顺序与恢复](decisions.md)。

文件服务按登记记录核对上传和预览目录的身份。清理不会删除引用的工作区原件。若出现未登记文件、链接或目录已被替换，会保留待处理记录。先核验并单独保存未知内容，再重试删除。

删除会话仅尝试移除位于该会话根目录的受管 Git 工作树，默认保留分支。共享工作目录、嵌套会话、已切换分支、忽略文件、未提交修改、索引隐藏的路径和身份不明确的工作树都会保留。清理期间新建该目录或其子目录的会话会返回 `WORKTREE_REMOVING`。已不存在的工作树只按登记路径注销。通过工作树接口显式指定 `force=true` 可放弃该检出的本地改动，使用前应先核对其他会话和文件。

## 配置与数据

### 本地文件权限与旧库

为服务指定独立、可信、当前用户所有的数据目录，避免将工作区或共享目录直接当作数据目录。会话、文件元数据、检查点、Hook、记忆、目标与诊断库在打开前检查主库和已有的 SQLite 日志文件，遇到链接或非普通文件时拒绝使用。读取模式后、首次写入业务数据前，主库、WAL 与共享内存文件应用私有权限。Windows 使用受保护的 DACL，POSIX 使用 `0600`。检查点新增快照经私有临时文件写入并原子替换。打开兼容库会重新限制数据库文件权限，历史快照不做批量迁移。

独立存储组件不会为调用者接管整个父目录。请先停止使用该目录的进程，保留主库、日志和快照的完整备份，再排查权限、链接和结构不匹配。不要单独删除 WAL 文件。可用 `node --test apps/server/tests/storage-permissions.test.ts apps/server/tests/auxiliary-storage.test.ts` 在临时目录复验。

### v0.2.0 项目规则与 Skills

消息和运行中的纠正可携带 `skills`。服务先读取整组选项，只有新运行获得保留位置或新纠正已写入队列时才在会话内应用。无效的第二项、失效附件、忙会话、过期纠正和重复回执不会激活新技能。分支重发在子会话中应用选择。单独创建分支和随后提交仍是两步，提交失败可能留下已创建的分支。

此处保证请求接纳时的内存状态。重启后的恢复仍取决于历史中的技能工具回执，手动启用与停用记录未全部持久化。

服务会在每次模型步骤前装载当前会话适用的 AGENTS.md，并注入技能名称、描述和来源；正文由 `skill` 工具按需激活。仓库内会话从最近的 `.git` 所在目录继承规则，子目录 AGENTS.md 排在父级之后；无 Git 标记时以会话工作目录为根。项目技能目录为项目根和会话目录的 `.agent/skills`、`.agents/skills`，标准入口为 `<技能目录>/<name>/SKILL.md`，资源通过 skill 工具按相对路径读取。

启动时可显式配置用户规则与技能目录，取值为绝对路径的 JSON 数组：

```bash
HELMHARNESS_SKILL_DIRS='["/absolute/path/to/skills"]' \
HELMHARNESS_INSTRUCTION_FILES='["/absolute/path/to/AGENTS.md"]' pnpm start
```

这两项不启动脚本或外部服务。demo 忽略它们。每个会话独立保留激活状态，切换模型设置或压缩不会使其丢失。服务重启后，根据持久历史中成功的 `skill` 工具调用恢复激活，按当前配置重新读取技能。资源读取和失败调用不会被当作激活。技能已移除或配置已变时明确提示，不能声称其正文已加载。解析与加载模块的边界见局部 README；当前验收见工作状态，v0.1.0 记录保留为历史。

### v0.2.0 代码导航与持续目标

正常会话工具目录包含 `lsp_definition`、`lsp_references`、`lsp_implementation`、`lsp_hover`，位置为0起始UTF-16行列。首次查询才启动应用安装的TypeScript语言服务或Pyright，不依赖全局语言服务器。内置TypeScript固定使用应用编译器并关闭自动类型获取；路径和读取保护与会话工作目录一致，切换模型保留进程，退出服务释放。Pyright未声明实现查询能力时返回不支持，不以文本搜索冒充语义结果。

每个会话最多一个未完成的持续目标，默认可自动续行 20 轮，最多 1000 轮。模型调用 `create_goal` 或要求 `update_goal` 的 `resume`、`edit` 时，正式服务需要用户针对本次提案确认。允许规则、自动模式和 Hook 不能代替确认，Plan 仍阻止写入。用户在界面上主动发起的目标控制操作按原有路径执行。批准自动续行可能产生额外费用。轮数上限不等于金额上限。

模型填写的 `userRequest` 是对请求的转述，不能作为授权凭据。进展、阻塞、完成说明和依据存入 `goals.sqlite`。完成条件检查结构和是否提供依据，未独立核验模型所说的测试或产物。暂停会保留目标位置，停止会暂停自动续行。服务重启后保留记录并等待显式恢复。

正式服务在派发前将自主轮次与请求编号一起写入目标库。写入失败时不派发。宿主明确在接纳前返回会话忙或压缩忙时，归还对应预留轮次。无法确认派发结果时保留已用轮次并阻塞。先检查用量和外部副作用，再决定是否恢复。中断或取消也不会自动重开。

`GET /api/sessions/:id/goal` 读取当前目标，无未完成目标时可返回最近的终态记录。读取不会启动执行。`POST /api/sessions/:id/goal/control` 接受 `goalId` 和动作 `action`。暂停、停止和取消分别使用 `pause`、`stop`、`cancel`。恢复用 `resume`，调整轮数上限用 `budget` 和 `maxRounds`。这两项都要携带界面上已核对的 `expectedRevision`。恢复未完成目标时缺少版本或版本过期返回 `409 GOAL_REVISION_CONFLICT`。请刷新后重新核对目标、进度和阻塞原因，避免自动套用新版本重试。已取消与已完成的目标不能恢复或修改预算，服务返回 `409 GOAL_TRANSITION_INVALID`。详见[目标生命周期](../apps/server/src/goals/README.md)。

`POST /api/sessions/:id/cancel` 停止当前会话活动。传入 `target` 指定界面显示的运行或手动压缩，编号已过期时返回 `409 SESSION_ACTIVITY_CHANGED`，不会暂停新目标。旧客户端省略 `target` 时，服务只取消首次取得会话锁时的活动。若暂停目标写入失败，服务仍会尝试停止该活动，等待取消结果后返回 `500 GOAL_STORE_FAILURE`。请分别刷新会话活动与目标记录，核对状态后再操作。可运行 `node --test apps/server/tests/cancel-target.test.ts` 在临时库复验。

### 升级与请求恢复

1. 记录各旧服务启动终端的 `Data directory:`、启动参数和环境，另存未发出的重要草稿。停服后备份整个数据目录和各会话的工作区。保存备份时限制访问，目录中可能含会话、附件与密钥。不要单独复制主库或丢弃日志。
2. 安装依赖并构建新版。先用 `pnpm start --help` 确认帮助中列出了 `--print-data-dir`。旧版 `e29cf95` 会忽略该参数并启动服务，新旧两版的版本号均为 0.5.0。仅在新版保持原来的启动参数和环境，用 `pnpm start --print-data-dir` 或 `pnpm demo --print-data-dir` 查看将使用的绝对路径。只查路径不会创建服务或迁移数据库，也无法找回其他历史路径。
3. 确认路径后启动。首次打开 v1、v2 的 `goals.sqlite` 时会在事务中升至 v3，保留已有目标。已用轮次取原计数与历史中可证明的已接纳自动轮数的较大值。漏记补齐后可能超出原上限，受影响的未结束目标会阻塞，先核对实际运行和用量。升级不会提高上限，缺乏可信记录的漏记无法补齐。
4. **即使启动失败也可能已经迁移。** [服务先开库再监听端口](../apps/server/src/cli.ts)。若需退回旧程序，先停服，保留现状副本，再恢复升级前同一时点的完整备份。可在 `goals.sqlite` 的副本只读执行 `PRAGMA user_version;`。旧版不接受 3，返回 1 或 2 也不能证明主库没有变化。不要手改版本号。旧备份不含升级后的新消息、审批和目标进度。程序版本回滚不会撤销工具对工作区或外部系统的影响。

**检查数据目录以外的文件。** 可在停服备份的 `harness-v2.sqlite` 副本只读执行 `SELECT DISTINCT cwd FROM sessions;` 核对会话路径。用过[托管工作树](../apps/server/src/application.ts)时，还要保存相关的 `worktrees.json`、各检出目录及原仓库（含 Git 元数据）。Windows 下默认托管根为 `%USERPROFILE%\Library\Application Support\HelmHarness\worktrees\<绝对数据目录的 SHA-256>`，与普通服务的数据目录分开。若曾修改旧版展示样例，停服后直接备份旧项目的 `output/demo-v2-showcase/`。不要重跑旧版展示命令查路径，它会先清空这个目录。

**恢复时还要核对工作区位置。** 已有会话保存了原工作区的绝对路径。只把数据目录和工作区复制到新位置，可以看到历史，却不会自动改写旧会话的工作路径。需要沿用旧会话时，先确认原路径指向要恢复的那一份文件，再执行任何工具。换位置工作时可新建会话并明确选择新目录。

| 平台 | 普通服务默认目录 | 演示服务默认目录 |
| --- | --- | --- |
| macOS | `~/Library/Application Support/HelmHarness` | `~/Library/Application Support/HelmHarness-Demo` |
| Windows | `%LOCALAPPDATA%\HelmHarness` | `%LOCALAPPDATA%\HelmHarness-Demo` |
| Linux | `$XDG_DATA_HOME/helmharness` | `$XDG_DATA_HOME/helmharness-demo` |

未设置 `XDG_DATA_HOME` 时使用 `~/.local/share`。两种模式均优先使用 `--data-dir`，相对路径从进程工作目录解析。其次为 `HELMHARNESS_DATA_DIR`，相对路径从项目根目录解析。普通服务加载项目根目录的 `.env`。演示模式跳过这个文件，仍会读取进程环境中的目录变量。为避免两种模式使用同一份数据，请在启动前检查覆盖项。

`.env.example` 的 `HELMHARNESS_DATA_DIR=.helmharness` 会让普通服务改用项目内的目录。已有用户只更新模型时应保留原配置。之前使用平台默认目录的用户请省略这一行，重启前再用 `pnpm start --print-data-dir` 复核。

Web 调整目标轮次上限时沿用开始填写时的目标版本。其他窗口已更新目标时，旧草稿不能直接保存。请核对最新轮次和文件变化，点「使用最新上限」后重新填写。提高上限不会自动恢复受阻目标，仍需明确选择「继续执行」。轮次与实际模型调用、账单金额分别核对。

对话折叠区的「自动续行请求」只统计当前这段记录里的自动输入。首条人工消息不计入，丢失回复的请求仍算一次。这个数字不能说明有几轮执行成功，目标总进度以顶部面板为准。

普通对话、压缩和自主轮默认均不重发模型请求。DeepSeek 适配器禁止 HTTP 重定向，请直接填写服务的最终地址。断连、超时、网关故障或异常响应流可能发生在上游已经接收请求之后。此时 `run.status` 或 `compaction.failed` 的 `error.details.providerOutcome` 为 `unknown`，自动压缩还会保留 `summaryCode`。同一会话重复提交相同的对话 `requestId` 可查询原运行结果，新请求可能再次计费。接入自定义 Provider、显式开启 SDK 重试或替换 fetch 时需单独核查传输行为。构建运行时后，执行 `node --test apps/server/tests/dispatch-policy.test.ts` 可使用模拟传输和本机回环服务验证。

空闲会话的 `GET /api/sessions/:id` 在最近一次运行或压缩结果未确认时返回可选 `providerWarning`。其中 `seq` 与历史游标来自同一事务，`runId` 和 `compactionId` 中只有对应的一个有值。取消或中断时另有 `reason` 字段，值为 `cancelled` 或 `interrupted`。该提示无法证明实际派发或扣费。新一轮运行或开始压缩会替换此前提示，压缩前因历史不足而跳过会保留原提示。会话分支的历史快照不会产生新的派发提示。

自定义客户端请同时检查终态和费用提示。停止恰逢摘要流断开时，内核可能先记录 `cancelled`，终态 `error` 为空，无法单凭缺少 `providerOutcome` 证明未发出请求。网页在取消时也会提醒核对用量和操作记录。仅在本地受控流中验证了这一时序，实际计费以服务商记录为准。

手动压缩在执行 Hook 和摘要请求前保存请求编号。相同会话再次提交相同编号，只返回原 `compactionId` 和 `duplicate: true`。应刷新当前活动，避免把旧编号绑定到新任务的停止按钮。若服务重启时预留记录没有终态，会补记中断。旧事件缺少编号时无法追溯去重。自定义 Store 未实现持久化接口时只在同一个 Runtime 实例中去重。详见[手动压缩请求](../packages/runtime/README.md#手动压缩请求)。

### v0.2.0 MCP、浏览器与桌面

“设置 → MCP 服务器”保存本机配置，env/header 值只写、公开视图只列名称；配置变更使旧信任失效。审核并信任当前指纹后，显式为会话连接；服务重启不自动连接。MCP 连接更新期间新任务可能返回忙，请在更新完成后重试。工具与资源调用仍经过 Runtime 审批，状态读取不会启动进程或网络。

右侧栏“浏览器”展示该会话的真实受控 Chrome 画面。启动后与 Agent 共享标签、页面和 cookie；人类接管后才能在面板中操作，归还会重新观察。浏览器状态、动作、帧流分别在 `/api/sessions/:id/browser`、`.../browser/actions`、`.../browser/stream`；关闭服务会回收实例。页面内容是截图流，不是 iframe。

macOS 桌面 helper 首次使用先运行 `node scripts/desktop/build-helper.mjs`，在系统设置的“辅助功能”和“录屏与系统录音”中添加构建出的 `vendor/macos-desktop/bin/darwin-arm64/HelmHarness Desktop Helper.app`；仅授权要使用的本机能力。`node scripts/desktop/smoke.mjs` 读取实际权限，不弹授权框。如果列表显示已开启但 fresh helper 仍报告 false，核对准确路径，移除失效同名条目后重新添加；不要通过修改 TCC 数据库解决。重建 ad-hoc helper 后可能需要重新授权。

真实桌面验收入口为 `node scripts/desktop/verify-native.mjs --act`，仅针对脚本自己创建的 fixture。桌面状态用 `GET /api/desktop` / `GET /api/sessions/:id/desktop`，控制用 `POST .../desktop/control` 的 `take/release/release_inputs`；只读 GET 不启动 helper。桌面输入在全机共享，由全局接管和 run 租约协调；不会为每个会话复制物理桌面。截图、树与输入的实际验证范围见工作状态。

### v0.2.0 图片、搜索与后台日志

`read_image`读取工作区内PNG/JPEG/WebP/GIF，按文件头识别格式，单图上限4MiB，沿用路径保护；返回图片块及文件信息，文本中不重复base64。真实 DSH 工具行展开后展示 canonical 图片，刷新从历史恢复；MCP、浏览器和桌面图片共用此入口。DeepSeek Flash的图片wire和预算已经接入；未知模型默认文本回退。图片写入工具历史不等于真实模型已识别内容，当前验证使用本地受控Provider/HTTP协议服务。

正常会话包含需要审批的`web_search`和`web_fetch`，使用模型设置中的服务地址与已绑定origin的API key；不猜测其他环境凭据。变更地址后，旧待审调用不会携新origin的key发往旧地址；下一Runtime使用新配置。网关须实现对应Search/Fetch协议，否则返回可识别错误。demo不装配这两个网络工具。v0.2.0尚未调用真实付费Search/Fetch。

`task_start/read/input/wait/stop/list`管理本会话后台进程，当前stdin为管道，不是PTY。日志位于数据目录`task-logs`下的私有会话目录，支持byte offset分页；每任务及会话有保留上限，已存开头可继续回读，超限后的输出计数但不保存，进程继续运行。取消等待不停止后台任务；明确停止或服务close结束进程，close清理本会话日志。补丁在审批后才运行git校验/应用；应用阶段取消不能保证回滚，需按返回信息检查磁盘状态。

### 先核对文档处理环境

`pnpm check:documents` 单独启动文档处理进程。探测完成后，标准输出的 JSON 给出实际 Python 版本、解释器选择方式 `pythonSelection`（`auto` 或 `HELMHARNESS_PYTHON`）、是否使用 `-I` 隔离模式（`pythonIsolated`）和各项缺少的依赖。探测本身失败时，标准错误的 JSON 用 `error.code` 区分启动失败、超时、取消和无效响应，此时没有可用的依赖清单。缺少必需项或探测失败均返回非零。探测只确认可发现性，不能代替真实文件、预览和重启验收。它与仓库文档链接检查 `pnpm check:docs` 用途不同。

- DOCX、XLSX、PPTX 转预览需要 LibreOffice 和 Poppler 的 `pdftoppm`。正文处理使用 python-docx、lxml 和 python-pptx。
- PDF 生成、读取、识别和图片处理涉及 ReportLab、PyMuPDF、Tesseract 和 Pillow。Markdown 转换需要 Pandoc，LaTeX 验收使用 `pdflatex`。
- 有多个 Python 时，用 `HELMHARNESS_PYTHON` 指向工作区外可信解释器的绝对路径。Windows 使用隔离模式，不加载用户级 site-packages。优先把所需模块装到选定的独立解释器环境。

`doc_read` 读取 PDF 时优先保留 PyMuPDF 默认识别的表格。默认结果为空且支持 `use_layout` 时，再按网格线查找。显式指定 `extractTables: true` 时，提取异常返回 `TABLE_EXTRACTION_FAILED` 和页码，缺少提取接口返回 `MISSING_DEPENDENCY`。省略该参数时仍返回可读文字，失败页附 `tableError`。设为 `false` 则跳过表格提取。

`node --test apps/server/tests/document-roundtrip.test.ts` 单独核对 DOCX 修订、表格和 XLSX 图表、公式在重启后是否保留。Office 页面渲染、OCR 与转换仍由 `apps/server/tests/files.test.ts` 两项完整验收负责。

### 模型地址、密钥与并发设置

新客户端按 `GET /api/settings` 返回的 `revision` 写入 `expectedRevision`。该值只对当前服务实例有效。其他窗口先保存或服务重启后会返回 `409 SETTINGS_CHANGED`，页面保留草稿，重新载入会丢弃本页输入。旧客户端仍可省略版本。清空副模型时提交 `fastModel: null`。

测试连接遵守保存时的来源约束。协议、主机或端口变更后必须提供该地址的新密钥。一次性测试不会更改绑定。返回的模型列表须符合协议，解码后的响应体上限为 256 KiB。演示模式禁用外部连接测试。修改地址会清除尚未保存的密钥输入。

macOS 默认使用钥匙串。新项写入并读回后才更新配置引用，失败返回 `503 KEYCHAIN_WRITE_FAILED`。非 macOS、测试或显式设置 `HELMHARNESS_SECRET_STORE=file` 时，密钥以明文保存在有访问限制的 `settings-v1.json` 中。使用环境变量可避免在此文件保存密钥。公开设置标明现有存储方式和新密钥的保存位置，均不含密钥内容。

配置已更新而旧项删除未获确认时，`credentialCleanupPending` 提醒检查钥匙串。进程内下次成功保存时重试删除。跨存储写入无法做到崩溃原子性，进程被强制终止可能留下未使用的钥匙串条目，需人工核对。常规验证用 `node --test apps/server/tests/settings.test.ts apps/server/tests/model-connection.test.ts apps/web/tests/system-settings.test.ts`，生产构建后运行 `node scripts/verification/model-settings-ui.ts` 检查双窗口冲突和清空副模型。

`.env.example` 列出配置变量；正常入口加载根 `.env`，key 只按已经绑定的 origin 使用，不读取 OPENAI_API_KEY 作猜测。首版 DeepSeek Chat Completions 显式采用配置的 effort 和输出预算，默认 low/8192。应用公开设置从不返回密钥。

新实现使用数据目录中的 `settings-v1.json` 与 `harness-v2.sqlite`，不覆盖清理前的旧 settings.json/harness.sqlite。启动时先获取实例锁，再打开业务库、恢复并监听。不要删除 instance-lock.sqlite 以绕过单实例保护。演示服务的[默认目录及覆盖规则](#升级与请求恢复)需单独核对，受控模型结果不作为真实 API 验收。

运行 `pnpm start` 启动生产入口，默认监听127.0.0.1:4317；在浏览器打开启动输出的URL。`pnpm demo` 是显式无网络示范，默认使用独立数据目录。端口用HELMHARNESS_PORT设置，Ctrl+C/SIGTERM完成取消和关闭。正常入口不会在API错误时回退成假回复。

在「设置 → 模型与密钥」中修改服务地址、密钥、推理强度和输出预算。提案出现后先核对实际动作与授权范围，再决定允许一次或拒绝。需要更换工作目录时选择「新建会话」。

## 诊断记录与单运行查询

见[诊断记录](trace.md)了解采集、保留、只读查询、单请求检查和分卷导出。[复测记录](work/v0.6.0-trace-retest.md)列出实测范围、异常与剩余缺口。以下命令用本地模拟响应和临时工作区，无需 API 密钥。开发依赖需已安装。脚本会创建新目录，换一次目录名才能再次使用同一命令。

```bash
pnpm trace:audit --out=output/check-trace
pnpm trace:endurance --sheets=2 --out=output/check-small
pnpm trace:endurance --out=output/check-inventory
pnpm trace:reader output/reader.html
node scripts/eval/audit-tool-timing.mjs --out=output/compare-waits
```

- `trace:audit` 构建两个基础包，验证阅读器，运行传输、工具、压缩、恢复、目标、记忆等对照。`captures/evidence` 是匿名应用导出，`captures/controls` 是验收记录。分析进程只能读取前者与分析脚本。先在 `sealed` 固定诊断和摘要，再交给独立对照程序。`result.json` 汇总，`checks.json` 记录各样本核对数。重跑默认集不依赖付费记录。可选 `--packets=目录` 与 `--historical=目录` 仅适用于预先核准的交接回放和固定的历史题目资料，缺少材料不能宣称复现历史样本。
- 默认交互组用 `control-retry` 验证未知失败在仍有剩余轮数时阻塞，另用 `control-resume` 验证显式恢复才发生第二轮。`handover-discarded` 保留应被丢弃的原始交接用例，并将可接受的交接与拒绝例分别判定。
- `trace:endurance` 按固定的 `pnpm-lock.yaml` 清单在一个会话里执行本地文件任务。2 批可检查入口，完整 26 批共 624 次受控请求。用量由程序生成。中途重开并重复提交，按独立传输、逐行文件结果和完整导出检查来源。见 `captures/archive.jsonl.gz`、`sealed/index.json` 和 `verified.json`。整包分析需要较多内存，建议至少留出 2 GiB 可用内存。变更锁文件前先确认清单语义与固定摘要。
- [等待归因对照](../scripts/eval/audit-tool-timing.mjs)需已构建 contracts、runtime。只在独立测试进程运行 1 批清单，将 60 ms 等待随机放入同步采集内或其后，并保留短时对照。先看 `inventory/sheet-1.json` 原件、`inference.json` 隔离判读，再揭开 `assignments.json` 和 `comparison.json`。40 ms 分类阈值仅用于注入测试。机器自身负载导致混淆时，保留原记录核查。
- `trace:reader` 生成单个可离线使用的网页，读取一份 JSON 或事件 JSONL，不需要连接本地服务。先用 `node scripts/trace/unpack.mjs` 拆分压缩归档，或将整包交给 `scripts/trace/inspect.mjs` 保留跨卷关联。

按范围回归时，先执行 `pnpm build`。浏览器验证另需本机 Chrome。性能脚本在标准输出写 JSON，不含服务商延迟。

```bash
pnpm --filter @helmharness/runtime check
node --test --test-concurrency=1 apps/server/tests/trace-store.test.ts apps/server/tests/trace-http.test.ts apps/server/tests/trace-effects.test.ts apps/server/tests/trace-memory.test.ts apps/server/tests/observability.test.ts apps/server/tests/eval-audit.test.ts apps/server/tests/goals-driver.test.ts apps/server/tests/goals-store.test.ts apps/server/tests/goals-runtime.test.ts apps/server/tests/questions.test.ts
node --test scripts/trace/reader.test.mjs
node scripts/verification/trace-ui.ts
node scripts/verification/offline-trace.mjs
node scripts/eval/benchmark-trace.ts --pairs=10
node scripts/eval/benchmark-endurance.mjs --pairs=10 --out=output/inventory-pairs
node scripts/eval/benchmark-trace-checkpoints.mjs --mode=returned --pairs=4 --sheets=26 --out=output/checkpoint-returns
```

`benchmark-endurance.mjs` 按与清单任务一致的工作负载交替采集开关。默认先预热一对，再计十对，每次使用新进程，完整 26 批，参数 `--sheets=2` 只用于快速自检。`comparison.json` 单列开关顺序、每批耗时、统计和请求规模与产物的摘要。执行时间包含审批轮询，排除导出、搭建、重启和事后查询。命令先检查请求规模、工具、模拟用量、保留数和文件结果，工作量不匹配就中止比较。

`benchmark-trace-checkpoints.mjs` 比较两种都开启元数据的本地库存运行。对照组沿用原写入行为。实验组仅在临时库存诊断库另开一个连接，`--mode=returned` 在末条记录为工具返回的提交后发信号，`--mode=paced` 每 12 笔提交发一次。原自动检查点与提交边界保留。空闲工作线程在至少 1,460 个新页帧尚未写回时尝试 PASSIVE 检查点，已有探测时合并信号。四对按 AB、BA、BA、AB 交替，不剔除首轮。建议先用 `--sheets=2 --pairs=2`。只接受新输出目录，`comparison.json` 保留工作负载摘要、各轮事务统计、尾部耗时与后台忙计数。仅用于[性能对照](work/v0.6.0-trace-perf.md)，不接受业务数据库路径，不修改服务行为。

应用变更运行 `pnpm check`。测试失败后仍执行其余独立检查，最终列出失败项并返回非零。中断或无法启动子进程时停止。首次运行 `pnpm test:scripts` 前先构建 contracts 和 runtime。Windows 可用 `py -3.12 -X utf8 scripts/check_repository.py` 单独核对文档。

### 只为指定会话保留 DeepSeek 返回的推理

普通诊断不保存推理原文。需要核实模型写过什么时，先在工作台找到会话 ID，按[单会话录制与恢复](work/v0.6.0-private-recording.md)关闭使用同一数据目录的宿主，选择下面一种命令。保留原来的工作区和数据目录参数，用实际 ID 替换 `session-01`。

```bash
pnpm trace:record --session session-01 --minutes 30
pnpm trace:record --session session-01 --minutes 30 --include-inputs
```

打开命令打印的本机 `private.html`。第一条单独记录接口实际返回的字段。第二条还会在当前请求里记录过去的对话、工具内容与历史推理，须明确接受这些数据被保存在本机。文件可能含密钥、个人信息或未公开的工作材料。不要上传、提交、外发或作为下一个模型的默认输入。正常使用模型仍会产生费用。

### 在宿主中比较上下文选项

直接嵌入 [createApplication](../apps/server/src/application.ts) 的宿主可以传入与服务层相同的 `runtimeConfig`。例如在相同录制环境先保留默认配置，再传 `{ compaction: { summarySplit: 'legacy' } }` 对照旧切分方式。见[选项与限制](trace.md)及[SDK 离线对照](../scripts/trace/local-splits-sdk.test.mjs)。仅由可信启动方配置，不从浏览器请求读取覆盖值。模型、窗口、输出上限和安全余量仍以服务的会话设置与固定配置为准。

### 在不调用模型的情况下检查本轮复盘

```bash
node scripts/eval/check-findings.mjs
node --test scripts/eval/check-findings.test.mjs scripts/eval/check-replay-evidence.test.mjs scripts/eval/release-*.test.mjs
node --test --test-concurrency=2 scripts/trace/local-*.test.mjs scripts/trace/reader.test.mjs
node scripts/verification/trace-ui.ts
```

先构建各包。第一条只核对[问题索引](work/v0.6.0-findings.json)中的版本、证据引用、计费序号与对照分组。已持有相应材料时才可另加 `--archives output/v06-source/official output/v06-field/official`，核查实际归档。用 `node scripts/eval/check-replay-evidence.mjs --diagnostics 目录` 对本机 `trace:audit` 的 `captures/evidence` 重查每条提示在其事件号能否成立。对已有私密归档做逐次截断的用法见[分段与交接对照](work/v0.6.0-ruff-review.md)、[长会话](work/v0.6.0-long-session.md)和[成本测试](work/v0.6.0-trace-cost.md)。上面的 UI 测试监听本机端口并使用受控响应。

## 长流程与观测边界的离线核对

本机保留相应授权记录时，`node scripts/eval/replay-transcript-batch.mjs <旧归档根目录> <新录制的会话目录> 22 <新建输出目录>` 可复核成批仿工具记录。第一支逐字节核对输入并回放真实响应，验证未替换旧检查点。第二支在前一步停住，核对新提示在摘要材料末尾，禁止送出新请求。两支均为离线验证，不说明模型会怎样回答修改后的输入。

压缩后的来源匹配可用 `pnpm --filter @helmharness/runtime test read-evidence` 验证。构建后再运行 `node --test scripts/eval/review-source-evidence.test.mjs`，通过服务重开、真实文件、受控 SSE 事件与私密浏览器数据核对触发词、回执和附注三者的关系。[配置与限制](trace.md#压缩后的历史原行)也适用于自建宿主。

本机已有获准的旧录制时，`node scripts/eval/mechanism-replay.mjs <旧归档根目录> scope <新建输出目录>` 在禁网下固定旧响应，对比同一步的输入。`loop` 检查旧循环，`tour` 检查旧巡展。只有前缀逐字节相同才算精确回放，后续只观察在旧动作序列下机制改变了什么。请求用途、阶段或工具集变化时停止配对。旧录制和新目录都含私密原文，只在受控本地目录使用，不随仓库分发。

新增运行时行为可用 `pnpm --filter @helmharness/runtime test read-progress` 验证。先构建，再用 `node --test scripts/eval/review-anomalies.test.mjs` 通过真实本地文件工具和受控模型流复核。重复采样与历史回放的策略见[诊断记录](trace.md#重复读取的运行时处理)。

已安装依赖时从仓库根目录运行以下命令。先构建两个包，确保服务端加载当前源码对应的产物。

```bash
pnpm --filter @helmharness/contracts build
pnpm --filter @helmharness/runtime build
node scripts/eval/audit-observability.ts
node scripts/eval/audit-long-session.ts
node scripts/eval/audit-tool-boundaries.ts
```

可给三条脚本分别追加同一个全新的 `--trace-dir=output/trace-run`。脚本将应用导出的 JSON 放在 `evidence`，文件名使用随机 ID。独立测试记录放在 `controls`，两组资料分开读取。重复使用目录会追加样本，比较两轮时请指定不同目录。

三条诊断命令没有真实模式，无需密钥。它们禁用默认 fetch，使用合成材料、隔离临时工作区和独立 SQLite，退出时清理本次临时目录。结果以 JSON 输出到标准输出。不要把模拟用量和项目真实 API 开销相加。

- `audit-observability.ts` 用本地 SSE 对照终态和已观察用量，还会检查分段压缩、重试、并行工具耗时、Hook 上下文、记忆分摊、保留上限和单运行查询返回的事件数。时间值受机器负载影响。
- `audit-tool-boundaries.ts` 分别在三次只读操作的不同位置要求审批，并设置无需审批对照，核对每个前置 Hook、策略和准备动作的次数。
- `audit-long-session.ts` 各组在同一次运行中做 64 个主步骤，用固定复制规则检查不同位置的证据能否到达末次请求。包含插话、拒签、不同写入、自动压缩、重复提交和完整分叉的用量核对。不要把复制规则解读为真实模型能力。

脚本对输入刺激和关键执行条件做断言，报告观察值，不把旧缺陷固化成必须通过的测试。变更采集或运行行为时先保存旧版结果，在同一平台重跑，并为预期的新行为另加回归用例。

## 模型验收与费用

[Harness-Bench 工作区复核](work/v0.6.0-harness-bench.md)使用专用入口 `scripts/eval/harness-bench.ts` 与 Python 离线判分，分开核对输入快照、写入产物和预算。该入口使用独立的 32,000 字节和 2,048 输出 Token 上限。下面的命令适用于早期小额验收。

先运行 `pnpm verify:offline`。已安装 Chrome 并完成生产构建时，可用 `pnpm verify:compaction-ui` 复测正常压缩、摘要截断、续行和普通回答触顶后的历史提示。[公开题复核](work/v0.6.0-evidence.md)说明离线复算与按提交分列的方法。单独验证时可执行 `node --test apps/server/tests/real-api-verification.test.ts`。真实调用必须先确认范围与预算，再显式设置进程开关。默认 `pnpm verify:real` 只做核心验收，扩展套件另加 `--suite=pilot` 或 `--suite=baseline`。三档分别最多 4、16、84 次模型请求。单独使用 `--recheck=<逗号分隔的题号>` 可复测 1–6 题，含核心校验最多 40 次。每次 JSON 最多 16,000 字节，输出最多 512 Token，SDK 与 Runtime 都不重试。具体命令、报告路径和停止条件见 [v0.6.0 验收与任务基线](work/v0.6.0.md)。历史真实请求只适用于对应提交。

## 状态与来源

有效行为见[产品说明](product.md)，模块边界见[架构](../ARCHITECTURE.md)，当前分工、版本和证据见[工作状态](work/current.md)，协作与验收约定见[实施](work/implementation.md)。旧验收与机制材料保留为历史，不自动代表新实现通过。

真实 API 验收与受控测试分开。首轮不读取本地凭据，不作真实模型调用；新增付费/外部范围先明确授权与上限。日志、trace、截图与运行库不含密钥，也不提交依赖和生成垃圾。
