# 工作状态

更新：2026-12-04。主仓库 `/Users/liuminxuan/Desktop/job-prep/02-projects/HelmHarness`；开发分支 `codex/v0.2.0`；无远端，未推送或发布。

## v0.2.0 当前工作

用户已明确启动持续开发，要求遵守工程纪律、做好 Git、大部分任务交给 DeepSeek Harness。全量范围与验收见 [v0.2.0 开发与验收](v0.2.0.md)。主 Codex 负责方案和接口、分工跟进、整合与独立核验。基线 a3ee04a、工作树干净；尚无 v0.2.0 能力被声明完成。先在隔离 worktree 分工工具结果边界、文件/进程工具、规则/Skills，以及浏览器/桌面的关键预实验；真实模型旧授权已耗尽，禁止沿用旧额度。

范围检查点 `080ca60` 已提交，下表九个会话均经 HUD 核实 running，创建时显式 `deepseek-account/deepseek-flash` + `low`（实际请求头尚未核实）。工作目录在 `../.worktrees/HelmHarness/` 下，前四项从 080ca60 派生，随后四项从 6a595c7 派生，desktop从4831b00派生。HUD 接受的项目目录必须按它返回的 `~/Desktop/job-prep/02-projects/HelmHarness` 原样传入；绝对路径被拒且未投递后，已用正确格式成功创建，没有重复派发。回报目标为当前聊天 `01a23fc0-4a0c-7390-9c87-5b384d0d7790`。

| 任务 | DeepSeek 会话 | worktree / 分支 | 状态 |
| --- | --- | --- | --- |
| 丰富结果、持久化和组合工具边界 | session-b07a7ef0-f853-4553-8743-b4010df4115e | v02-tool-core / codex/v02-tool-core | 已确认开工 |
| 文件搜索编辑、后台进程任务 | session-dc654de6-a3ff-4762-a28f-ac46c71a2139 | v02-local-tools / codex/v02-local-tools | 已确认开工 |
| AGENTS 与 Skills 发现/激活 | session-9c52ec11-ae97-43e4-b50a-0a859ca64865 | v02-skills / codex/v02-skills | 已确认开工 |
| 浏览器同实例、接管预实验及桌面接入核查 | session-8b62452c-5afd-4421-ab9b-1cbd9691b15d | v02-browser / codex/v02-browser | 已确认开工 |
| MCP 客户端与真实本地服务测试 | session-32ec670e-d9b9-4027-a1a5-cf69bbd883e6 | v02-mcp / codex/v02-mcp | 已确认开工 |
| 目标持久化、工具与续行 driver | session-e98e30b9-7829-4415-a0ae-6f5b6a58dae0 | v02-goals / codex/v02-goals | 已确认开工 |
| TS/JS 与 Python LSP 导航 | session-7e69f255-c995-44c4-bd50-cdaaa4fef96e | v02-lsp / codex/v02-lsp | 已确认开工 |
| 官方搜索与抓取工具 | session-9a2bc874-e9d5-4bcf-858f-4608897b5e2c | v02-web-tools / codex/v02-web-tools | 已确认开工 |
| macOS 原生桌面工具与 helper | session-f1352243-7a31-4c90-8e1e-b942ae80fed6 | v02-desktop / codex/v02-desktop | 已确认开工 |
| DSH原生浏览器面板与UI协议 | session-452e9fb3-ed63-411e-95d8-740ff951fb7e | v02-browser-panel / codex/v02-browser-panel | 已投递，待确认开工 |

Node 26 基线已完整通过 pnpm check（Runtime56+server63、类型、架构正负例与文档）。首次误用默认 Node23 的检查虽也退出0，但不作为指定运行环境的证据；已用26重跑。开发检查必须前置开发说明中已核实的隔离 Node 26 路径，已同步执行者，不改全局 Node。官方 MCP SDK 1.32.2 已固定于6a595c7；其余新依赖由主统一锁文件。

主新增动态 InstructionSource 内核端口：每个模型步骤读取当前规则和激活技能，预算/请求使用同一个快照，不写入持久历史。Node26下 Runtime59项通过（含3项新行为：激活→自动压缩→后续轮仍保留指令、指令扩张超限前阻断、指令加载期间取消不产生迟到模型请求），Runtime类型与架构正负例通过。Skills服务模块仍待独立分支交付和整合，不能把端口测试当作Skill端到端完成。

主在2026-12-04核实当前官方文档：Search/Fetch有独立`/v1/tools/search`、`/v1/tools/fetch`端点，`deepseek-flash`支持user/system/tool中的图片块。已同步丰富结果执行者补齐现有文本adapter的图像wire投影，而不是把文本fallback误记为模型不支持视觉。只查公开文档，零真实产品模型/搜索/抓取计费请求。桌面实际执行、浏览器面板、前端配置与完整路径仍未交付。

已独立阅读 Skills 模块 bb5b0f2 并以 d0594bb 整合；主已接入真实HarnessService并补齐恢复，service共6项通过：仓库根/子目录/显式用户规则、metadata目录→正文激活、模型设置替换与手动压缩后保留、跨会话隔离；压缩后关闭/重开SQLite和服务，成功激活恢复，资源读取不恢复激活，曾失败但重启前变可用的技能仍不激活。恢复匹配完整持久历史中的成功工具调用，按当前配置重新加载；缺失技能有提示，不依赖摘要中的名字猜测。Runtime构建、服务类型、架构正负例检查通过。启动配置使用`HELMHARNESS_SKILL_DIRS`和`HELMHARNESS_INSTRUCTION_FILES`绝对路径JSON数组，demo忽略。

Skills d3c550a与1567563已分别以87622a6、df26653整合：改用yaml2.9.1解析frontmatter，支持多行/引用/嵌套metadata，限制原始大小与别名展开，诊断不回显解析内容；指令source适配器与Runtime端口对齐，主消除重复类型，服务实际使用其取消边界。e0a8b2f receipt去重已以d13bb1d整合并在真实服务启用：激活只将名称/来源/资源信息写进工具历史，正文由指令source在下一步注入；单独读资源仍返回内容。主独立重跑Skills+service16项全部通过，另加真实出站请求中的正文仅出现一次、工具持久历史不重复正文的断言后，整合路径再次通过。完整前端验收仍待新版工作台统一执行。

本次服务整合后，主在Node26以`node --test --test-concurrency=1 apps/server/tests/*.test.ts`完整复验当前服务端74项，全部通过，包含原有DSH wire/审批、HTTP准入/SSE、设置凭据、SQLite恢复/跨进程锁和文件/进程工具。当前Runtime59项通过的输入源码未再修改；服务类型、架构正负例及文档检查均通过。尚未重跑真实前端浏览器验收，待工作台接入后统一完成；没有发出真实产品模型请求。

浏览器工作树已有真实Chrome158预实验，报告`../.worktrees/HelmHarness/v02-browser/output/browser-desktop/2026-12-04T07-11-19-498Z/evidence.json`：41项全通过，涵盖独立profile、Cookie共享、DOM动作/截图/输入桥一致、iframe DENY、接管中断等待、归还后重观察和无遗留进程。报告对应该隔离工作树尚未提交的实验代码，不作为主分支功能验收。证据支持继续本地Web同实例流视图；已反馈接管未排空、归还观察窗口和实际Playwright在途输入取消的反例，需加验证。原生desktop另派，避免与browser只读核查重复。

4831b00统一固定vscode-jsonrpc10.0.2、vscode-languageserver-protocol3.18.7、typescript-language-server6.0.1与pyright1.1.414；已通知LSP执行者从安装包固定入口启动，不依赖全局PATH。尚未整合LSP实现，依赖存在不证明导航已交付。

MCP 424b7fe与Web 9b8d6d2已分别以73dde9f、0c91257整合。主独立运行本地stdio/StreamableHTTP与网络协议fixture共32项全部通过：信任前不启动、发现与默认审批、资源/模板/prompts、凭据origin/重定向、超时/取消、断开重连不重放副作用、关闭进程、搜索/抓取参数/来源/字节边界/错误与限速。服务类型和架构正负例通过。尚未接入应用工具组合/设置前端，富结果保留仍待与核心统一，不能宣称用户界面中已可用。主审查发现list_changed异步发布定义可能与Runtime本轮旧schema不一致，已反馈MCP与组合registry执行者，要求在明确回合边界发布新快照；资源型server还需模型可调用的list/read工具入口，均已委派原负责人增量。

工具边界bd86c60与本地工具96b8cae已分别以f1057a1、cfd83dd整合：丰富结果类型/校验/SQLite/DSH投影、组合registry、glob/grep/edit/apply_patch与task_start/read/input/wait/stop/list。主独立Node26 Runtime65项全过；组合/存储/DSH/本地工具/服务选择集69项全过，不将选择集称为服务端全量。主修正组合prepare重新刷新目录的问题，新增发布快照的提供者保持测试；会话资源接入local.close并跨provider替换保留manager，真实服务后台sleep进程经审批启动、换模型后仍可列出、service.close后PID不存在；两项新增整合测试通过，服务类型通过。

工具待修已由主反馈原执行者：apply_patch prepare仍启动git --check并写临时文件，需移至审批后；补丁执行与task_wait/input的取消应及时生效；不能无依据宣称git失败/取消已回滚全部文件；环形日志丢旧输出需增加有明确磁盘上限的spool回读。真实图像wire投影仍待原核心执行者，文本fallback不作为视觉能力。以上未闭合前不能通过完整工具验收。目标a10b4b4已有提交待审，浏览器dd7580a/49716bc已有提交且控制语义增量仍在开发；LSP、桌面继续隔离分支推进。

浏览器dd7580a与49716bc已分别以43b5a97、1f98b05整合，主独立运行browser.test.ts 5项通过；这仍是controller/工具边界检查，不能冒充真实应用面板验收。底层执行者继续处理接管排空/归还观察/真实输入取消及工具深度。新建browser-panel worktree从1f98b05派生，由独立DeepSeek执行者制作原生右侧栏、地址/标签/接管/输入与流视图，先交纯类型权威API契约 `apps/web/shared/browser-contract.ts` 供主接后端。允许先用协议fixture完成真实DSH渲染验证，必须标明受控UI证据，随后仍须真实BrowserController+服务复测。采用已有DSH视觉语言和界面设计技能，主安排两位不同执行者审查、轮间修改与性能/真实操作验收，不在界面未交付前声明设计流程完成。

最近HUD核对时目标、Skills和Web执行者已idle，其余底层任务running；未为等待创建定时任务或重复开工。浏览器面板为新具体任务，不复用上述长上下文做无关开发。当前主检查点36d2fb1保留工具快照修复和进程释放证据；浏览器两个提交在其后，主工作树保持可回滚。

主实际检查本机为8GB内存、并行验证时load约32；已向重编译/测试任务执行者队列同步收窄相关检查，Vitest/Node测试各并发1、Swift编译并发2。已运行命令继续观察原句柄，不因观测超时重复启动。主在模块整合后统一全仓复验。

## v0.1.0 验收结果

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
