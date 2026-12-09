# 工作状态

更新：2026-12-09。主仓库 `/Users/liuminxuan/Desktop/job-prep/02-projects/HelmHarness`；开发分支 `codex/v0.2.0`；无远端，未推送或发布。

## v0.2.0 当前工作

持续目标：扩展 Agent 执行能力，遵守工程纪律、保留本地 Git 检查点，前期模块由 DeepSeek Harness 交付，主 Codex 负责接口、整合与独立验证；2026-12-07 用户明确改由主 Codex 与原生子 Agent 继续，不再向 DeepSeek Harness 派新任务。全量范围和验收定义见 [v0.2.0 开发与验收](v0.2.0.md)。当前处于模块交付与真实服务整合，尚未完成整个版本；v0.1.0 标签保留，无远端、未推送或发布。

### 已进入主分支

能力装配基线为 `1f19644`，当前收尾源码为 `40cd708`；工作分支保留 v0.1.0 标签。下列“已验证”均限定在所写环境与路径，尚未完成整版验收。

| 能力 | 当前产物与证据 | 仍需完成 |
| --- | --- | --- |
| 动态指令与 Skills | 每步加载 AGENTS/目录/已激活正文，预算与请求共用快照；成功激活从完整 SQLite 历史恢复，跨模型替换、压缩、重启保留；receipt 避免重复正文 | 新版工作台完整任务 |
| 工具结果与组合 | canonical text/image/resource/structuredContent 全链路；DeepSeek Flash 图片 wire、预算、SQLite 恢复；read_image 已接真实 Service/后续 ProviderRequest | UI 图片呈现与完整任务 |
| 本地文件/进程 | glob/grep/edit/patch/task_* 已接；patch 审批后才执行 git，取消结果如实；私有磁盘 spool 与 UTF-8 分页回归已修；模型替换保留任务 | 工作台代码与后台任务路径；日志不跨服务重启 |
| MCP | `1f19644` 真实 service 装配配置/信任/会话连接、远端工具与资源；写入准入围栏、回合快照；真实本地 stdio 经 Runtime 审批、模型替换保留 PID、关闭回收通过 | 合并后设置 UI 与真实 backend 完整路径；在途 connect 关服回归正在补 |
| 搜索与抓取 | 有界 canonical 结果；配置 origin 绑定；审批中换 origin 不把新 key 发往旧端；根或 /v1 gateway 前缀实测 | 工作台研究任务；本轮未发真实产品 API |
| 代码导航 | 固定 host TypeScript，禁自动类型获取；真实 TS/JS/Python 跨文件、修改后位置、恶意 workspace tsserver 不执行已测；Service 定义查询通过 | 工作台完整代码任务 |
| 持续目标 | 生产 driver/control hooks、幂等 host、REST、SQLite；实际多轮续行与证据完成、停止、重启 disarmed 已测；`8054bc6`/`9f75148` 合入原生 header 控件 | 合并后 UI 验收；活跃目标真实 UI/driver 闭环补验中 |
| 浏览器 | 同一 BrowserSession 供 Agent/REST/SSE/原生右栏；工具 signal、draining/隔离、归还观察；`e96b4a2` 修同毫秒旧帧歧义，canonical 契约唯一维护 | 新 frame gate 真实 Chrome 证据与面板/生产 backend 整合路径 |
| 桌面 | 独立原生 helper、canonical 截图、全局人类控制/跨 run 输入租约/终态释放/隔离恢复；真实 service/REST 已接 | 紧凑人类控制入口、fixture 真点击/输入/取消后释放的实机验收 |

### 当前验证与实例

- `79e7ee6` 修应用关服：取消Service/DSH与HTTP排空并行，取消后关闭空闲连接，所有owner完成后才关SQLite；旧顺序真实回归失败，修后取消在途15秒MCP发现、回收子进程、HTTP结算及重复close通过（3.35s）。后续HTTP/权限组合选择集9/9通过。
- `96d964e` 实机入口已验证真实AX、按钮0→1、1040×776自有窗口截图、文字与回车回读，以及取消后fixture实际收到keyUp/mouseUp。证据 `output/desktop-native/evidence-2026-12-07T06-50-58-969Z.json` 绑定当时未提交脚本SHA；主已查看截图，fixture PID27230已退出。追加归属断言后的只读默认路径在96d964e通过，`evidence-2026-12-07T06-53-43-930Z.json` 明确act=false/无输入。helper SHA不变，未重建helper或操作个人窗口。
- 活跃目标真实DSH/Service/Runtime/SQLite/driver的9条路径通过，含暂停→AbortSignal、恢复/预算/停止、真实进程27361→27432重启后active+disarmed、显式恢复后有证据complete/round4。报告`.design/goal-real-backend.md`，证据在v02-goal-real的`apps/web/test-results/goal-real-backend/2026-12-07T06-51-10-808Z/real-evidence.json`。发现英文内部续行prompt暴露，正作生产修正；受控Provider不证明真实模型。
- 合并前端的原有compat、浏览器面板、MCP设置、目标控件专项均通过，零页面/console错误；浏览器fixture缺目标GET导致405的首次失败已保留，0d5e302补齐fixture后重跑通过。新frame gate的真实Chrome来源证据已核实42/42（v02-browser/output/browser-desktop/2026-12-06T09-27-01-157Z），页面操作后新revision有explicit PNG；实际生产面板/backend组合路径仍待补。
- `1f19644` 业务源码：Node 26 服务端全量 **256/256** 通过（69.997s），日志 `/tmp/helmharness-v02-server-integration.log`；根 typecheck 通过，架构110源文件与违规负对照通过。早前 Runtime 全量70项通过，后续未修改 Runtime，不重复把重叠用例相加。
- 新增 HTTP 组合回归单独 **6/6** 通过：无模型配置可读 MCP/浏览器/桌面、GET 零外部启动、不误交 DSH、外来 Origin 拒绝、未知会话404、MCP secret只写/未信任连接409。
- 合并工作台的 frozen install、Runtime build 与前端 build 已在 `codex/v02-verification` / `../.worktrees/HelmHarness/v02-verification` 完成；前端兼容与各模块 UI 路径正在串行验收。该工作树不构建或替换正常4317实例的静态资源。
- **桌面权限已生效**：2026-12-06 用户明确要求主帮助点击系统设置；通过 CUA 移除失效同名辅助功能条目，按主仓库准确路径重新加入辅助功能和录屏列表，没有修改其他应用权限、TCC数据库或系统防护。fresh helper PID11299 实测两项均 true；证据 `output/desktop/smoke-2026-12-06T09-36-05-644Z/evidence.json`。这仅证明权限与只读探测，尚不证明真实输入。helper 未重建。
- Swift release/ad-hoc 编译已于本轮完成；宿主自身有权限不等于 helper 获权。真实输入限定主启动的项目 fixture PID/window，不操作用户其他应用。

### 执行者与接续

2026-12-06 后续 DeepSeek 会话实际返回 `402 ACCOUNT_QUOTA / Insufficient Balance`；已停止该通道重试，保留所有分支与未提交草稿。用户于2026-12-07明确要求主与Codex子Agent自行完成后续工作；不再派DeepSeek。旧模块作者与SHA由Git/局部README保留，历史HUD“开工/完成”回报不重新触发已采纳的任务。

| 负责人 | 隔离分支 / 工作树 | 当前范围 |
| --- | --- | --- |
| 主 Codex | codex/v0.2.0 / 主仓库 | 组合、资源关闭、原生实机、最终统一验收与文档 |
| `/root/desktop_cleanup_finish` | codex/v02-desktop-ui / v02-desktop-ui | 显式权限端点4772e8f已以45321db采纳；原生header桌面控制UI与受控渲染 |
| `/root/origin_finish` | codex/v02-goal-real / v02-goal-real | 活跃目标真实UI/进程重启验收49ef39b已交付；继续修自动续行内部提示的持久来源与简洁DSH投影 |
| `/root/design_review_a` | 只读v02-verification | A已完成，实际操作核实P1浏览器缩微与P2目标入口缺可见状态；未参与制作 |
| `/root/readability_finish` | codex/v02-ui-refine / v02-ui-refine | 采纳A的两项反馈：浏览器可读尺度/本地移动与准确坐标，目标header可见状态词 |

A报告：`../.worktrees/HelmHarness/v02-verification/output/review-a/report.md`。键盘接管/Tab/Esc、目标回焦点已测正常，MCP未发现阻断项；疑点经实际运行排除后不列缺陷。修改前后证据由修复者保留，改后仍需另一位B实际操作；桌面新增UI尚不在该A原范围。原生子Agent此前也遇宿主额度限制。2026-12-09 核对旧线程已不在live agent清单，以上3项由新的唯一子Agent沿原隔离树接续，保留所有dirty改动，不用空闲状态冒充完成。

### 下一步与边界

1. 继续MCP/浏览器生产backend组合路径、桌面UI与改后B审查，修复后复测。目标/压缩/后台任务的组合任务不能由单个模块通过代替。
2. 采纳并验证应用关闭、原生 fixture、桌面控制入口与新 Chrome 证据；权限已经允许，真实桌面动作仍由主统一串行执行。
3. 同步机制/决定/开发入口，保留最终源码、运行实例、证据范围；全版完成前不打 v0.2.0 发布标签。

开发使用 Node 26.14.0 / pnpm11.7.0：`PATH=/Users/liuminxuan/.npm/_npx/467e8368f001f19b/node_modules/node/bin:$PATH`。8GB 本机收窄 Node/Vitest 并发1、Swift并发1–2；观测超时继续原句柄，不重复启动。旧 Node23 误跑不作指定环境证据。

**真实 API 边界：** v0.1.0 的4次授权已用尽，本版本仍零产品模型/搜索/抓取/余额请求；不读取根 `.env` 给隔离测试，不驱动正常4317会话/数据。浏览器真实实验只用本地页面，受控 Provider 不证明真实模型兼容。无远端、未推送或发布。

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
