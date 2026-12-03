# 决定记录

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
