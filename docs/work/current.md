# 工作状态

更新：2026-12-04。主仓库 `/Users/liuminxuan/Desktop/job-prep/02-projects/HelmHarness`；开发分支 `codex/v0.2.0`；无远端，未推送或发布。

## v0.2.0 当前工作

持续目标：扩展 Agent 执行能力，遵守工程纪律、保留本地 Git 检查点，大部分开发由 DeepSeek Harness 承担，主 Codex 负责接口、整合与独立验证。全量范围和验收定义见 [v0.2.0 开发与验收](v0.2.0.md)。当前处于模块交付与真实服务整合，尚未完成整个版本；v0.1.0 标签保留，无远端、未推送或发布。

### 已进入主分支

| 能力 | 当前产物与证据 | 仍需完成 |
| --- | --- | --- |
| 动态指令与 Skills | 每个模型步骤加载 AGENTS/目录与已激活正文；预算和请求共用快照。成功激活从完整 SQLite 历史恢复，跨模型替换、压缩、重启保留；资源读取和失败激活不算激活。receipt 避免正文重复。Skills+service 16 项通过 | 新版工作台完整用户路径 |
| 工具结果与组合 | canonical rich result、SQLite/DSH 保留、唯一工具路由、准备对象绑定提供者；发布目录后 prepare 不刷新。Runtime 65 项全量通过；相关服务选择集 69 项通过 | 图片真实 Provider wire、请求字节与图像 token 预算；MCP/Web 映射收口 |
| 本地文件/进程 | glob/grep/edit/apply_patch 和后台任务 start/read/input/wait/stop/list。真实服务中任务跨 provider 替换保留、close 后 PID 消失，2 项整合回归通过 | 补丁审批前零进程/临时写入，补丁及等待取消，磁盘 spool 回读，由原负责人修正 |
| MCP | 官方 SDK 1.32.2；显式信任后连接 stdio/HTTP，工具、资源/模板和 prompts；beginTurn 发布目录，UI读取不改变快照。最新 MCP+goals 选择集 39 项通过 | 应用会话组合、配置/连接 UI，canonical 富结果适配 |
| 搜索与抓取 | 官方 Search/Fetch 协议、来源/时间、显式 origin 绑定凭据，超时/取消/体积/限速；原 MCP+Web 32 项本地 fixture 通过 | 当前配置的动态凭据接入、canonical structuredContent、应用路径 |
| 代码导航 | 47d3ad9/747198a 已整合；固定语言服务器入口、TS/JS/Python，4 个只读语义工具。实际语言服务器 10 项通过；真实服务跨文件定义工具回合另 1 项通过 | 内置 tsserver 固定到应用包、关闭自动类型下载；真实工作台完整代码任务 |
| 持续目标 | a10b4b4 已整合；独立 goals.sqlite、单会话一个未完成目标、CAS、证据、可见轮次预算、driver 与服务 host。重启默认 disarmed。延迟取消核对具体 runId，真实服务回归通过 | create/resume 真正接入 driver，应用控制/显示、停止不续跑、压缩和重启完整路径 |
| 浏览器基础 | dd7580a/49716bc 已整合；controller/工具 5 项通过。真实 Chrome158 独立 profile 预实验 41 项通过，验证同实例 Cookie/DOM/流视图与输入桥、接管及清理 | 在途输入取消与排空、归还先观察、完整浏览器工具；实际应用面板与同实例后端接通 |

上述计数按各次被测范围记录，存在重叠，不求和为当前全仓测试总数。初期服务端全量 74 项是较早输入；当前新增模块后仍须统一复验。文档检查只证明目录与链接，fixture 不能证明真实付费服务或模型兼容。

### 执行者与工作树

所有目录在 `../.worktrees/HelmHarness/` 下；分支均为 `codex/` 加同名目录。表中状态是最近实际回报/产物状态，不将投递当作完成。

| 负责人会话（均为 deepseek: 前缀） | 目录 | 当前职责 |
| --- | --- | --- |
| session-b07a7ef0-f853-4553-8743-b4010df4115e | v02-tool-core | 已交 rich 基础；继续真实图像 wire 与预算 |
| session-dc654de6-a3ff-4762-a28f-ac46c71a2139 | v02-local-tools | 已交本地工具；继续取消/审批边界和 spool |
| session-9c52ec11-ae97-43e4-b50a-0a859ca64865 | v02-skills | 已交并整合 bb5b0f2、d3c550a、1567563、e0a8b2f；当前无需重做 |
| session-8b62452c-5afd-4421-ab9b-1cbd9691b15d | v02-browser | 已交预实验/controller；继续控制语义和工具深度 |
| session-32ec670e-d9b9-4027-a1a5-cf69bbd883e6 | v02-mcp | 已交发现/资源/快照；继续 canonical 组合和富结果 |
| session-e98e30b9-7829-4415-a0ae-6f5b6a58dae0 | v02-goals | 已交存储/driver；继续工具控制 hooks、host 幂等与 dispose |
| session-7e69f255-c995-44c4-bd50-cdaaa4fef96e | v02-lsp | 已交实际导航；继续 host tsserver 固定及反例 |
| session-9a2bc874-e9d5-4bcf-858f-4608897b5e2c | v02-web-tools | 已交网络协议；继续有界 canonical 结构结果 |
| session-f1352243-7a31-4c90-8e1e-b942ae80fed6 | v02-desktop | 独立原生 Swift helper 与桌面工具，保留 MIT 来源；不操作私人应用或改 TCC |
| session-452e9fb3-ed63-411e-95d8-740ff951fb7e | v02-browser-panel | DSH 原生右栏、权威 API 纯类型、同实例流视图与接管输入；受控 UI 验证后接真实后端 |

首四项基线 080ca60，MCP/goals/LSP/Web 从 6a595c7，desktop 从 4831b00，browser-panel 从 1f98b05 派生。首次创建均显式 Flash + low，HUD 最近显示 deepseek-flash；未独立读取请求头，不声称整个开发过程实际 effort 已逐请求核实。队列 follow-up 修正同一成果，不使用 steer 主动插话，不为等待创建定时任务。回报目标为当前 Codex 聊天 `01a23fc0-4a0c-7390-9c87-5b384d0d7790`。

### 整合顺序与恢复条件

1. 主服务已使用 canonical Composite 组合 local/Skills/LSP，统一会话资源所有权；继续接目标 driver/控制接口和 MCP/Web。资源跨 Provider 替换保留，关闭时全部尝试释放。
2. 浏览器面板先提交 `apps/web/shared/browser-contract.ts`，主据此接真实 BrowserController；共享同一实例、状态与登录，不使用远程 iframe。接管/归还不能绕过在途动作排空和观察门禁。
3. 桌面编译/自有 fixture 与权限只读探测由专人承担；宿主已有权限不证明独立 helper 获权。真实操作和必要用户授权单独记录。
4. UI 交付后按设计技能进行两位不同执行者审查、轮间修改、性能和真实输入路径验证；当前不声明 UI 或整版验收完成。
5. 模块整合后统一运行类型、架构正负例、Runtime/server 全量、前端兼容和真实用户路径，记录实际源码版本。维护机制/采用取舍/学习依据，与实现同步。

### 运行与证据边界

开发使用已核实 Node 26.14.0：`PATH=/Users/liuminxuan/.npm/_npx/467e8368f001f19b/node_modules/node/bin:$PATH`；pnpm 11.7.0。系统 Node23 的误跑不作指定环境证据。8GB 本机收窄 Node/Vitest 并发1、Swift并发2，观测超时继续原句柄，不重复启动相同命令。

浏览器预实验报告在 `../.worktrees/HelmHarness/v02-browser/output/browser-desktop/2026-12-04T07-11-19-498Z/evidence.json`，代码现已提交整合；该报告不替代实际应用面板。主已核实官方 DeepSeek Flash 支持 tool 图片块，Search/Fetch 为独立接口；模块 fixture 不调用真实产品 API。

**真实 API 边界：** v0.1.0 的4次授权已全部用尽，本版本目前零产品模型/搜索/抓取/余额请求。不读取根 `.env` 给隔离测试，不动用户正常4317实例/数据。暂无推送、发布或系统级权限改动。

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
