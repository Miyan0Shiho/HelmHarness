# 工作状态

更新：2026-12-12。主仓库 `/Users/liuminxuan/Desktop/job-prep/02-projects/HelmHarness`，开发分支 `codex/execution-workflows`；v0.1.0 标签保留，无远端、未推送或发布。

## 执行与开发工作流扩展：进行中

用户已决定实施六项扩展，范围与验收见[执行与开发工作流](execution-workflows.md)。输入 `7302e73`，开发分支 `codex/execution-workflows`。v0.2.0 标签与已验收实现保留。

用户要求先提交 Git，换新对话继续；本次保存开发检查点，**六项扩展尚未完成整体验收**。新对话直接阅读本页及[扩展范围](execution-workflows.md)，不加载、唤醒或向旧 v0.2.0 超长聊天发消息。用户已明确反对这种高上下文成本的协作；使用当前聊天或只带必要信息的新子 Agent。

### 已实现与验证

- 沙箱：shell、后台 pipe/PTY 共用启动器，macOS Seatbelt 文件/网络隔离，策略冻结及不可用拒绝；生产入口默认 workspace-write/network off。命令策略不等于所有扩展工具的全局沙箱。
- 终端：真实 node-pty，输入、resize、EOT、停止、超时和作业组清理；`task_start` 支持 pty/cols/rows，新增 `task_resize`。安装后脚本修复 macOS spawn-helper 可执行位。
- Steer：同 run 接收指令，`steering.queued` 先持久化，闭合工具组后应用；取消旧待审、跳过未开始工具，已执行动作不回滚。重启恢复保留尚未应用指令。
- 分叉：安全消息边界、压缩点和 lineage 持久化；schema v1→v2；不复制审批、目标和活动执行。worktree 使用独立 codex/ 分支，脏源树不自动搬运。
- Review：工作区/提交/基准分支快照；独立审查会话以工具白名单实施只读，重启和分叉保留审查模式。
- JavaScript：QuickJS WASM 的无状态 `run_code`，支持 await/循环/Promise.all/筛选；底层调用走 Runtime 审批与持久审计，中间结果不写入模型消息历史。子事件已接入 DSH 工具投影，尚待完成真实 UI 验收。
- 本轮 `pnpm check` 完整通过：Runtime **77/77**、server **317/317**、双方及前端类型、**120** 源文件架构检查/负例、文档检查。原始日志 `output/execution-workflows/check.log`（本地产物不入 Git）。全部模型相关验证使用受控 Provider；未读取根 `.env` 或调用真实模型/搜索/余额 API。
- 新增真实服务组合测试 `apps/server/tests/workflows-service.test.ts`，覆盖 REST steer、JS 调用、fork 后工具读取、worktree、review 只读与重启。分模块还有 QuickJS/SQLite/审批、OS 文件/网络负例、真实 PTY、Git/数据库恢复测试。

### 已发现并修正的问题

独立审查复现 P1：worktree 原先放在受保护 dataDir 内，导致 fork 后文件工具全部拒绝。已分离 worktree 与敏感状态目录，并增加 fork 后真实 Runtime/子工具 read_file 回归；全量检查通过。service 默认 worktreeRoot 为 dataDir 的兄弟目录，生产 application 默认使用 `~/Library/Application Support/HelmHarness/worktrees/<dataDir hash>/`。检查 fixture 可显式传入独立临时根。

### 新对话继续的位置

1. **完成真实前端验收及问题定位。** 新增脚本 `scripts/verification/execution-workflows-ui.ts` 已走到真实 DSH 页面、命令策略展示和 steer 接收/落盘；两次运行都停在工具展示的 `getByText('run_code', {exact:true})`。第二次已展开末尾“已完成，用时”区。需要检查原生工具行的显示名称/结构与子调用投影，不能直接放宽断言冒充通过，也不能仅据定位失败断言业务损坏。尚未跑完 UI 的 fork/review、390px 和刷新路径。
2. 失败截图与文本：`output/execution-workflows/ui-2026-12-11T16-50-41.817Z/`、`.../ui-2026-12-11T16-52-16.425Z/`。它们没有最终 evidence.json；不是通过报告。截图包括 workflow-wide、steering-accepted、failure。
3. 隔离前端完整构建成功，目录 `output/execution-workflows/checkout-ptuzgzyz/apps/web/`。它是临时源码副本，node_modules 链接现有依赖；后续修改需同步副本并重新生成 plugin。用 Node 26 直接执行该目录的 `scripts/build-plugins.ts` 与 Vite build；不要在副本直接 pnpm build（会因工作区/依赖状态触发安装）。不要覆盖正常4317的前端构建资源。
4. 复跑示例：Node26环境下 `node scripts/verification/execution-workflows-ui.ts <隔离前端绝对路径>`。`HELMHARNESS_KEEP_VERIFICATION=1` 只供审查时临时保留预览，完成后清理自己创建的服务和浏览器。脚本使用随机端口/独立数据/受控 Provider，不调用真实模型。
5. 完成 UI 与独立整合审查收口，再维护开发说明/架构/决定/机制材料中的最终行为，补真实交付证据。新脚本尚未纳入默认检查；`pnpm check:compat` 和旧 release 回归本轮尚未重跑。当前没有完整最终独立审查报告，不宣称所有问题闭合。

提交收口时未发现本轮仍运行的 UI 验收服务或 `pnpm check` 进程；原测试退出且 finally 已关闭其应用和浏览器。未推送、未发布、未创建新版本标签，正常4317未重启或发送任务。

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
