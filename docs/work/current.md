# 工作状态

更新：2026-12-11。主仓库 `/Users/liuminxuan/Desktop/job-prep/02-projects/HelmHarness`，开发分支 `codex/v0.2.0`；v0.1.0 标签保留，无远端、未推送或发布。

## v0.2.0 当前工作

持续目标：扩展 Agent 的执行工具、Skills、MCP、网络、代码导航、浏览器/桌面、应用内浏览器面板和持续目标。完整要求见 [v0.2.0 开发与验收](v0.2.0.md)。前期模块由 DeepSeek Harness 交付；2026-12-07 用户改由主 Codex 和原生子 Agent 完成后续，不再向 DeepSeek Harness 派活。当前处于完整路径与最终界面验收，整个版本仍未宣告完成，尚未改版本号或打 v0.2.0 标签。

### 已整合与证据边界

应用能力装配基线 `1f19644`。后续已采纳目标来源 `a34b224`、浏览器/目标可读性 `85c99cf`、桌面释放失败隔离 `e58d3f6`、桌面未知状态表达 `e80d268`；机制与文档已同步。报告与源码关联按下列入口核对，受控 Provider 不证明真实模型规划。

| 能力 | 当前实现与已观察行为 | 收尾或明确边界 |
| --- | --- | --- |
| 规则与 Skills | 每步骤规则快照共用于预算/请求，目录→正文→资源渐进加载；生产 receipt，完整历史恢复成功激活。代码/压缩组合已实际通过 | 文件更新按当前配置重读，失败或移除不冒充激活 |
| 本地工具/进程 | 编辑、patch、搜索、read_image、task_* 已生产组合；真实代码修改→审批→后台检查→产物回读通过，原 PID 跨目标暂停/压缩/恢复 | stdin 管道，非 PTY；任务和日志不跨服务重启 |
| 网络与 LSP | 真实 loopback Search/Fetch → 来源 → Chrome 动态 DOM → 引用产物，404 脱敏/HTTP 取消；真实 TS 跨文件代码任务。TS/JS/Python修改后导航另有模块证据 | 未调用本版付费供应商；Python implementation 明确不支持 |
| 持续目标 | 真实 DSH/Service/Runtime/SQLite/driver 11项，含重启 disarmed、显式恢复、有证据完成；另有后台任务+真实压缩组合。自动续行持久可信来源，聊天显示“继续目标” | 没有用户请求不创建目标；停止不暗中续行；后台任务不随目标暂停而结束 |
| MCP | 配置/指纹信任/会话显式连接、协议工具/资源/模板/富结果、审批和回合快照；真实设置→信任→stdio进程已验证 | 任意 MCP 名图片实际解码、刷新恢复和同名后续文本/错误通过；重启不自动连接 |
| 浏览器与面板 | 同会话受控 Chrome、DOM/面板共享标签和cookie，接管排空/归还观察，当前revision截图；100%尺度+本地移动已合入 | 完整生产面板→真实点击/输入/Enter保存→归还后同page/cookie续接通过；最终整合版本再核对 |
| macOS 桌面 | 全局接管/run输入租约/取消释放/失败隔离，生产HTTP和工具已接；自有窗口实机AX、截图、按钮、文字/Return、取消后真实keyUp/mouseUp已观察 | 完整DSH审批→原生动作→UI接管阻止输入→归还继续及截图显示11项通过，fixture PID退出已确认 |
| 界面与说明 | 浏览器/目标独立A后已返工；桌面A两P1已修：关闭详情入口中性、未知控制首屏待确认/重读，成功轮询清旧错误；原生DSH fixture通过 | 独立B已完成6条实际路径，正在补四格式图片解码；最终全量检查通过Runtime75/server280/类型/架构/文档 |

### 复查入口

- [完整组合任务](../../scripts/verification/workflow-acceptance.md)：来源 `8bfa2d5`，19行为断言，39受控Provider请求、1实际压缩、2续行；文件/进程/LSP/Chrome/Service/Runtime/SQLite真实运行。原始证据在 `~/.codex/worktrees/v02-workflow-acceptance/HelmHarness/apps/web/test-results/workflow-combinations/2026-12-09T07-04-16-484Z/`。独立覆盖审计核对156源文件，非桌面路径152项与当时主源码同SHA。
- 目标11项来源 `9aa802f`：`../.worktrees/HelmHarness/v02-goal-real/apps/web/test-results/goal-real-backend/2026-12-09T06-49-49-792Z/real-evidence.json`，实际服务PID23304→23331重启；完整目标记录、预算、显式恢复与证据完成。没有据此声称后台进程跨重启。
- 原生桌面来源 `e58d3f6` + 实际脚本hash：`output/desktop-native/evidence-2026-12-09T07-05-42-584Z.json`，AX、1040×776截图、按钮0→1、文字/Return、取消后各1次keyUp/mouseUp。helper SHA `8245ac12b4f863d1094ec4e3f81c4e402b16fcad5d4f14ba894081b66e85a9b3` 未变，未重编。首次文本框长按未观察到mouseUp的失败证据保留，空白区域复验未放宽断言。
- [桌面完整服务报告](../../scripts/verification/desktop-acceptance.md)：主源码 `fd81ed2`，`apps/web/test-results/desktop-real-backend/2026-12-11T14-28-56.301Z/` 11项全部true、15步受控Provider，真实图片显示、审批/原生动作/接管门禁/归还继续/持久结果/实际PID清理。前两轮AX定位与SIGTERM清理判定的脚本失败均保留，没有写成passed。
- 界面A：`../.worktrees/HelmHarness/v02-verification/output/review-a/report.md` 与 `desktop-addendum/report.md`。返工来源 `e112d90` / `b2f6957`；桌面增量截图/指标在 [状态修复报告](../../.design/desktop-controls/state-fix-20261210/report.md)。作者复测不充当独立B。
- MCP图片失败保留 `v02-verification/output/v0.2.0/capabilities-{ZM38dP,SQ8oy0,vu9Fs9}`。补开嵌套disclosure确认结果settled，但泛型renderer把inline image打印为含base64 JSON；`fd81ed2`保持Runtime canonical，适配DSH图片展示。实际通过证据在 `~/.codex/worktrees/v02-tool-image/HelmHarness/output/v0.2.0/capabilities-tNLefI/evidence.json`，11项全部true、12步受控Provider、0页面/console错误，含生产共享面板全部后半段。最终整合树复跑待归档。
- [独立需求/证据审计](../../scripts/verification/v02-coverage-audit.md) 绑定 `02d7556`，5组文档漂移已随后修正；[机制与追问](../mechanisms.md)补齐v0.2。审计不替代实际最终行为检查。

### 当前负责人与下一步

| 负责人 | 唯一范围 / 状态 |
| --- | --- |
| 主 Codex | 主整合、原生自有fixture、桌面完整服务路径、最终统一检查和版本/文档；普通细节自主处理 |
| `/root/tool_image_finish` | `c8a2ff5`已采纳为`fd81ed2`；图片、MCP和共享面板11项已交付并清理，不重启完成任务 |
| `/root/final_ui_review_b` | 只读最终界面与真实操作，6路径已跑通，补四格式解码/报告；不参与制作 |
| `/root/desktop_state_finish` | `b2f6957`已采纳为`e80d268`，工作树干净、Chrome/host已清理，不重启已完成任务 |
| `/root/v02_coverage_audit` | 审计已交付，未改主、未占浏览器/桌面；结论与已知剩余路径已记录 |

按依赖继续：独立B报告→最终整合树MCP/面板证据与隔离前端检查→完整要求逐项核验、版本/本地Git归档。`pnpm check` 在 `fd81ed2` 已通过，日志 `/tmp/helmharness-v02-final-check.log`。未通过完整验收前不打v0.2.0标签。前端只在 `codex/v02-verification` 等隔离树构建，不替换正常4317实例的资源或数据。

Node26.14.0 / pnpm11.7.0：`PATH=/Users/liuminxuan/.npm/_npx/467e8368f001f19b/node_modules/node/bin:$PATH`。8GB本机单测试并发、Chrome验收排队；只操作主自行启动的项目fixture PID/window，不操作个人应用。2026-12-06用户已明确允许帮助授权helper，两项权限fresh实测均true，未改TCC数据库或其他应用权限，不重新构建已授权helper。

真实API边界：v0.1.0批准的4请求已耗尽，本版零真实产品模型/Search/Fetch/余额调用，不读根`.env`给隔离测试；不驱动正常4317数据/会话。旧DeepSeek `402 ACCOUNT_QUOTA` 不再重试，已由Codex原生子Agent接续。无远端、未推送或发布。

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
