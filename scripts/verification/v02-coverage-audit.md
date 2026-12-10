# v0.2 需求、证据与文档一致性审计

审计输入：主工作树 `02d7556282cfdcf25d5188c9b29def73fa43acd5`。本次只读源码、验收脚本和已有本地证据，未启动 Chrome、原生 helper、产品模型或外部服务，未读取根 `.env`、正常 4317 实例或用户桌面。未修改主工作树；主正在添加的 `capabilities-real.ts`、`desktop-real-backend.ts` 不属于本审计改动。

范围依据为 `docs/work/v0.2.0.md:13-25` 与 `docs/product.md:69-71`。本审计不把 PTY、后台任务跨进程重启、MCP 自动连接、语言服务重命名/诊断或多 Agent 管理追加为本版要求。

## 需求与实际证据

| 要求 | 核对结果与证据 | 尚不能据此推出的结论 |
| --- | --- | --- |
| 工具基础、命令与进程 | `service.ts:145-165` 已组合 local/image 工具。最终组合证据真实 edit/patch 经 DSH 审批，后台命令运行修改后的代码并回读结果。参数、变更、取消、分页、会话隔离等反例存在于 `tools-search-edit.test.ts`、`tools-patch.test.ts`、`tools-process.test.ts`。 | 单元测试文件存在不代表本次重跑；全量检查仍以主整合后的实际输出为准。stdin 为管道、日志不跨服务重启是已写明边界。 |
| 指令与 Skills | `service.ts:128-142,163,182-190` 负责规则/目录、receipt 激活、每步指令和失败恢复提示；`session-instructions.ts:12-42` 从完整持久历史恢复成功激活。组合证据确认 catalog→正文→资源、压缩后继续携有效规则与已激活 Skill。 | 未把未激活技能正文注入当作验收；用户是否掌握相关机制没有由测试证明。 |
| 网络、研究任务 | 最终组合证据实际发出 loopback `/v1/tools/search`、`/v1/tools/fetch`，产品 Chrome 点击触发 `/detail`，生成并回读含来源与动态证据的 `research.md`；另有实际 404、脱敏、慢 HTTP 取消并关闭连接。 | Provider 与 Search/Fetch 对端是明确受控协议 fixture；没有真实产品模型、公网搜索或供应商账号兼容证据。现有授权本就禁止新增真实调用，此处不要求越界补验。 |
| 精确代码导航 | 组合证据的真实 TS server 把 `main.ts` 引用定位到 `types.ts`。`lsp-real.test.ts:66,172,200,228` 分别覆盖 TS 跨文件/修改、恶意 workspace server 不执行、JS 和 Python。生产服务通过 `service.ts:147,163` 组合。 | Python implementation 明确返回不支持，符合“不可用时明确说明”，不是偷换成文本搜索。没有把仅 TS 的完整代码任务冒充 Python 的完整 UI 任务。 |
| 持续目标 | 最新独立 goal-real 原始证据有 11 项全部 true，真实服务 PID 23304→23331 重启，恢复后有证据完成；组合证据补后台进程、暂停、真实压缩、恢复同 task/PID+Skill、停止无暗中续行。`service.ts:292-305,316-322,381-382` 是实际控制/driver 接线。 | 目标重启证据和后台任务组合证据来源不同，报告应分别关联被测源。不能声称后台进程跨服务重启保留。 |
| 浏览器操作 | 真实研究任务覆盖产品工具→Chrome→动态 DOM→资料落盘；独立 browser 实验覆盖导航、cookie、标签 popup、下载和接管。`browser/playwright-driver.ts:134-142` 在同一 context 捕获下载/新页面。 | `docs/work/v0.2.0.md:19` 的“弹窗”已有 target=_blank popup 证据，不据此新增 JS alert/confirm/prompt 管理要求。 |
| 应用内同实例浏览器面板 | 源码已实际组合，`service.ts:71,165`、`http.ts:46-47` 不是待接模块；面板、fixture UI、真实 Session/Chrome 各自已有证据。 | 截至本次读取，生产 DSH→面板→真实浏览器→人类输入→归还→同 page/cookie 的最终组合尚未成功到达。capabilities 三次都先卡在 MCP 图片；不能把脚本后半段“写了断言”当作已通过。 |
| macOS 桌面 | `service.ts:72,148,165,235,373` 与 `http.ts:48-51` 已接入生产；最新 native JSON 直接记录 AX、1040×776 截图、按钮 0→1、真实文字/Return 与取消后 keyUp/mouseUp。helper SHA 保持不变。 | native 入口经 `DesktopController`，不能与协议 UI fixture 相加后声称真实 DSH/Runtime/Service→native fixture→UI 接管阻止 Agent 输入→归还继续的完整路径通过。主正在补该脚本。 |
| MCP | `service.ts:73-79,149,165,171,246-254` 已组合配置/信任/会话连接及运行边界快照。capabilities 原始 JSON 已证明真实设置、信任、stdio 进程和回收。`mcp-stdio/http/resource-tools/rich-result` 测试覆盖实际协议、取消/重连、资源/模板和富结果边界。 | 最新 capabilities 的 MCP 图片解码仍超时，passed=false，只有设置/进程两项 true；尚不能宣称图片在真实 DSH 工具结果中正确显示且刷新恢复。另一个 worker 正处理，不重复分派。 |
| 使用说明、机制与检查 | `development.md:28-65` 已有 v0.2 使用说明和明确边界；本次运行 `python3 scripts/check_repository.py` 通过。 | 文档检查明确不检查语义新旧；下列事实冲突仍需修正。`mechanisms.md` 尚无 v0.2 正文；最终集成源码的行为/类型/架构与相关 UI 复测需在合入修复后记录。 |

本次未发现需要另增产品功能的独立缺项。当前未闭合项仍是主已负责的 MCP 图片与生产浏览器面板、桌面完整用户路径及最终集成检查；在这些完成前，不宣称 v0.2 全版验收完成。

## 直接核对的原始证据

1. `/Users/liuminxuan/.codex/worktrees/v02-workflow-acceptance/HelmHarness/apps/web/test-results/workflow-combinations/2026-12-09T07-04-16-484Z/evidence.json`
   - `passed=true`、19 个 `checks` 全为 true、`calls=39`、`summaries=1`、`heldRounds=2`。
   - `protocol` 记录 search/fetch、`/dynamic`、`/detail`，以及慢请求 `closedEarly=true`。
   - `snapshots.sqliteGoal` 为 paused、roundsUsed=2；SQLite 重开保留实际工具结果/检查点。
   - `productionSources` 共 156 条；逐项与本审计主工作树计算 SHA256 后，仅 `desktop/README.md` 和 `desktop/controller.ts`、`desktop/coordinator.ts`、`desktop/helper-client.ts` 四项不同，其余 152 项一致。因此可复用此报告的非桌面组合结论，不能据它宣布后来的桌面改动通过。
   - 可提交报告入口为 `scripts/verification/workflow-acceptance.md:3-44`；受控边界见其 `40-44` 行。
2. `/Users/liuminxuan/Desktop/job-prep/02-projects/.worktrees/HelmHarness/v02-goal-real/apps/web/test-results/goal-real-backend/2026-12-09T06-49-49-792Z/real-evidence.json`
   - `sourceCommit=9aa802f2568cd87ee06a1bf86ae0eaaee54b9132`，11 个 checks 全为 true，console/page errors 均为空。
   - 原始 providerCalls 记录 hold 进程 23304 的取消与关闭、complete 进程 23331 的启动和显式恢复后 get_goal/update_goal；快照含 restartedDisarmed、completed。
3. `/Users/liuminxuan/Desktop/job-prep/02-projects/.worktrees/HelmHarness/v02-verification/output/v0.2.0/capabilities-{ZM38dP,vu9Fs9,SQ8oy0}/evidence.json`
   - 三份均关联 `b06f5c8`，passed=false，失败为 `Timed out: MCP image decoded in real DSH tool result`；仅 `realMcpSettingsTrustAndProcess`、`mcpProcessReaped` 为 true。
   - 对应当前脚本 `apps/web/tests/capabilities-real.ts:160-191` 先等待图片；生产面板段始于 `193` 行，失败路径没有到达该段。该脚本当时为主工作树未跟踪改动，本审计未修改。
4. 主工作树 `output/desktop-native/evidence-2026-12-09T07-05-42-584Z.json`
   - `sourceCommit=e58d3f6`，原生 checks 为实际 AX、图片、按钮、文字、Return、`DESKTOP_CANCELLED`、keyUps=1、mouseUps=1。
   - helper SHA256=`8245ac12b4f863d1094ec4e3f81c4e402b16fcad5d4f14ba894081b66e85a9b3`；未重建 helper。当前局部说明已正确写出此范围，见 `desktop/README.md:206-224`。

## 应修正文档漂移

以下以 `02d7556` 的行号定位。主可直接修改共享文档；本审计未修改它们。

### 1. Skills 被写成“刷新/重启会丢失”，且正文持久化描述混淆 standalone 与生产模式

位置：`apps/server/src/instructions/README.md:34-37,59-61,107-114`。同一文件 `5-7` 行还保留“临时依赖/待整合分支”表述。

事实：`service.ts:141` 在资源创建时调用 `restoreSessionSkills`，`session-instructions.ts:23-29` 只收集成功的非 resource 激活，`35-39` 按当前配置重新加载并保留不可用诊断；`service.ts:163` 固定使用 receipt。刷新页面没有重建服务端 SkillLibrary。`service.test.ts:66-152` 已覆盖服务重开。

最小修改：

- 把 34-37 行改为：目录只注入 name/description/source；standalone 默认 body 模式可以把正文作为工具结果返回，生产服务采用 receipt，持久历史仅保留激活回执和按需读取的资源内容，正文由 InstructionSource 每步重新注入。
- 把 59-61 与 107-114 行统一为：SkillLibrary 的激活表本身在内存中；服务在模型替换/页面刷新时复用会话资源，进程重启后从完整持久工具历史恢复成功激活，并按当前 Skill 配置重新读取。资源读取和失败激活不恢复；被移除的 Skill 明确提示正文未加载。
- 将 5-7 行改成当前 `yaml@2.9.1` 已由 server/package.json 固定，不保留已结束的分支状态。

### 2. MCP README 和源码注释仍声称 beginTurn 是唯一发布边界

位置：`apps/server/src/mcp-management/README.md:16-18`；同文件 `63-66` 行已写出正确的 `publishReadyTurn`，前后冲突。`manager.ts:72-75` 的模块注释也有相同旧说法。

事实：`manager.ts:287-295` 的 beginTurn 会做发现；`299-314` 的 publishReadyTurn 同步发布已经 staging 完成的本地快照。生产 `service.ts:168-171` 在新 run 的 list 阶段调用后者。当前决定记录 `docs/decisions.md:7` 已正确描述此选择。

最小替换：新被接受的 run 在工具 list 时由 `publishReadyTurn()` 同步发布已经就绪的完整目录快照，不发网络或等待发现；`beginTurn()` 是显式发现/刷新入口。状态读取和 prepare 不发现/发布目录，当前运行的 prepared binding 继续绑定原提供者。把“Composition (main owns these edits)”改为“当前服务装配”，保留示例但不把它写成尚未接线。

### 3. 架构仍把已经接线的浏览器/桌面写成推进中

位置：`ARCHITECTURE.md:47` 末句“浏览器和桌面的应用装配仍在推进”。

事实：`service.ts:71-72,162-165` 已拥有应用级 managers 并组合进同一 ToolRegistry；`http.ts:46-51` 已注册公开路由；`service.ts:373` 已关闭资源。

最小替换：浏览器与桌面已由服务组合进入会话工具和公开控制路由；浏览器由每会话实例协调人与 Agent，桌面由全应用 manager 协调物理输入。实际验收状态仍只链接工作状态，避免在架构重复维护完成清单。

### 4. 浏览器 README 把已完成的单一契约和 canonical 结果写成待迁移副本

位置：`apps/server/src/browser/README.md:9-13,123-127`。

事实：`browser/wire.ts:1-2` 已直接 re-export `apps/web/shared/browser-contract.ts`；`browser/rich-result.ts:1-5` 直接从 Runtime re-export canonical `ToolImageContentBlock`、`ToolResult`，没有并行 compat schema。

最小替换：wire 契约唯一来源为 shared/browser-contract.ts，wire.ts 只 re-export；rich-result.ts 是 Runtime canonical 类型的局部别名。删除“panel worktree”“this branch predates it”“main will integrate”等旧迁移叙述，保留来源 SHA 在 Git/研究中。

### 5. 桌面复跑代码块中的 cwd 会使后续真实入口失效

位置：`apps/server/src/desktop/README.md:187-200`，同一 shell block 在 195 行 `cd apps/server` 后，198/199 行继续使用根目录相对路径 `node scripts/desktop/verify-native.mjs`。

事实：仓库根存在 `scripts/desktop/verify-native.mjs`，`apps/server/scripts/desktop/verify-native.mjs` 不存在。这是使用说明路径错误，不需要启动桌面复现。

最小修改：整个代码块保持根目录，195 行改为 `node --test --test-concurrency=1 apps/server/tests/desktop-helper-client.test.ts apps/server/tests/desktop-tools.test.ts`，移除 cd。其他单独测试代码块可以继续明确自己的起始目录。

## 交付前必要的文档补齐

1. `docs/mechanisms.md:1-63` 仍只解释 v0.1 和基础整合，而 `docs/work/v0.2.0.md:37` 要求随开发维护机制与面试追问。无需复制验收状态，可增加一段 v0.2 导航和五个短机制：每步指令/receipt/重启恢复；canonical 富结果的文本回退/预算；MCP 目录 staging 与绑定；同实例浏览器和物理桌面的不同所有权/取消不确定结果；目标 driver 的显式 arm、epoch、精确 runId 与后台任务/压缩边界。每段连接源码、决定与当前证据，保留已发生的反例，不能把“写出追问”写成用户已理解。
2. `docs/development.md:13-22` 正确声明 verify:release 仍为 v0.1，不能把该旧命令换名后冒充 v0.2。最小补一个指向 `../scripts/verification/README.md` 的新版组合验收入口，并链接主随后交付的 MCP/面板与桌面真实路径说明；`docs/README.md` 加对应导航。复跑命令与本地 evidence 可发现，避免只靠 current.md 里的历史段落寻找。
3. 根 `README.md:1-5,34` 与 package.json 当前均为 v0.1.0，且排除项明确标了 v0.1.0，因此不是本次应提前改成 v0.2 的事实错误。可加一句“v0.2 开发中的范围与验收见…”以便发现新版能力；完整验收后再统一版本、功能简介和 CHANGELOG，不能先改完成口径。
4. `docs/product.md:57` 仍说压缩触发/算法/验证需要调研，`90` 行仍把存储/压缩机制写成继续形成，与已验收的 v0.1 事实混在“后续设计”中。最小改为历史表述，或链接架构/工作状态表示当前已实现与后续扩展；保留 69-71 行的有效 v0.2 范围，不新增长期记忆承诺。

## 本次检查范围

已完成：有效需求逐项对照、生产组合接线、局部测试覆盖入口、最终组合/goal/native 原始 JSON、capabilities 失败原始 JSON、156 项 source SHA 对照、文档语义冲突，以及仓库文档结构/相对链接检查。

未执行：新的运行验收、Chrome/原生动作、真实模型/搜索 API、全量行为与类型检查。主整合修复后沿已有真实路径复验即可，不需要重复所有旧模块实验；若最终源码改变了相关路径，应按受影响范围更新证据关联。
