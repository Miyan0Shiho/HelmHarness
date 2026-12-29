# 版本记录

## 未发布

- 文件和文档工具按实际发布记录恢复点，过期预览、外部修改及缺失回执有独立处理。
- 首次安装通过 `pnpm bootstrap` 检查服务端的 SQLite 模块。共享浏览器断线后暂停键盘与鼠标控制，收到新连接的有效状态后再开放操作。
- 聊天运行只留下编号、没有保存正文时，网页保留草稿。运行中纠正与手动压缩支持在回执丢失后手动按原编号重试。
- 普通对话、手动压缩和自主续行加强重复请求保护。恢复目标或提交轮次上限前需要核对版本。目标库首次打开会升级，可先用 `--print-data-dir` 查询路径，操作前请阅读[备份与恢复说明](docs/development.md#升级与请求恢复)。
- 本地工作台增加无密钥试用引导、原件授权和交接版本核对。压缩后可在授权、已读版本和预算允许时补回原行。
- 样例演示每次使用新目录，保留上一次的会话和文件。

## v0.5.0

- 整合至 `653ebaa`，加入 DeepSeek 图片输入、并行只读工具、费用观测、四档权限、Shadow Git 工作区恢复、对话分支与 IDE 工作台。
- 本版以本地受控验证为依据。真实 API 评测尚未完成，详见[工作状态](docs/work/current.md)。

## v0.4.0

- `d0db181` 完成独立 Web 前端切换，移除旧 DSH 前端和适配层，加入多问题交互、技能选择与文件引用。

## v0.3.0 — 2026-12-14

面向长期日常使用、科研与开发工作流，在独立单 Agent Runtime 与原生 DSH 前端基础上交付六项核心/配套模块（M1–M6），并完成六项执行工作流扩展（E1–E6）的统一集成回归。

- **M1 长期记忆系统**：独立模块与 `memories.sqlite`（WAL + FTS5 + 子串混合检索）、两阶段提取/巩固流水线（租约/退避/哈希 diff）、`(userId, agentId, projectScope)` 确定性隔离与 worktree 归并、原话追溯、删除防回流及原生“设置 → 长期记忆”管理页。
- **M2 Hooks 生命周期扩展**：`packages/runtime` 零外部依赖 `LifecycleHookPort` 覆盖全部 10 个事件（`SessionStart`/`SessionEnd`/`UserPromptSubmit`/`PreToolUse`/`PostToolUse`/`PostToolUseFailure`/`PreCompact`/`PostCompact`/`Stop`/`Notification`），统一拦截普通工具与 Code Mode 子调用；支持用户级与项目级 `.helmharness/hooks.json` SHA-256 信任管理、同步/异步执行、进程组超时/取消清理、持久化日志及原生“设置 → Hooks 生命周期”页。
- **M3 文件处理与成果交付**：支持多文件上传、拖拽、粘贴图片、工作区引用与重启恢复；通过本地 Python/CLI worker 复用 PyMuPDF/ReportLab/python-docx/python-pptx/Pillow/lxml/Poppler/LibreOffice/Tesseract/Pandoc/TeX Live，覆盖 PDF（文本/表格/OCR/生成）、DOCX（含真实 OOXML `w:del`/`w:ins` 修订与格式保留）、XLSX（公式/嵌入式图表/统计）、PPTX（读写/渲染）、图片、Markdown、CSV/JSON 与 LaTeX 编译；成果持久化至 `files.sqlite`，支持图片/PDF/Office 渲染预览与导出。
- **M4 Checkpoint 与操作恢复**：透明包装可追踪文件变更工具，在修改前保存内容寻址快照，保护用户原有未提交修改；支持差异查看、单文件与阶段恢复、外部并发编辑 409 冲突阻断，并显式记录 Shell/浏览器/桌面/MCP 等不可恢复副作用。
- **M5 上下文、Token 与运行观测**：Runtime 扩展缓存命中/推理 Token、每步耗时与上下文预算分解；服务端提供 `/api/sessions/:id/observability`，严格区分提供方实测/本地估算/缺失用量，串联工具失败重试、压缩触发与记忆“检索命中 vs 实际注入 vs 可观察引用”（不凭注入推断采纳）及 Hook 耗时；前端挂载会话顶部“观测”面板。
- **M6 Agent 行为评估**：建立可复跑受控评估框架（`pnpm eval:baseline` / `pnpm eval:run`），保存开发前基线与终版报告（8/8 场景全通过），完成记忆开关、压缩前后、Code Mode 批量过滤与单文件小任务开销的 4 组对照实验（保留负向/开销发现）。

全量验证：`pnpm check`（Runtime 79/79、Server 332/332、类型、161 源文件架构门禁、文档）、`pnpm check:compat`、`pnpm verify:v030`（6/6）、`pnpm verify:workflows`（7/7）、`pnpm verify:release`（15/15）、`goal-real-backend.ts`（11/11）全部通过。本轮全部使用受控 Provider，零付费真实模型 API 调用，未引入 Subagent、常驻 Agent 或多 Agent 组织管理。

## v0.2.0 — 2026-12-11

扩展单 Agent 的实际工作能力，保留独立 Runtime 与固定 DSH 前端。

- 文件搜索、精确编辑、原子补丁校验与后台任务句柄；输出有界分页，取消等待与停止进程分开。图片读取支持 PNG/JPEG/WebP/GIF。
- AGENTS 每步指令与预算共用快照，Skills 按目录、正文、资源渐进加载；激活跨压缩、模型配置和持久历史恢复。
- MCP stdio/Streamable HTTP、工具/资源/模板/prompt、只写凭据、指纹信任、显式会话连接与回合目录快照；外部执行经统一审批。
- 搜索/抓取、来源与错误/取消处理；固定 TS/JS、Python 语言服务的跨文件导航与变更同步。
- 受控 Chrome 的导航、DOM、标签、截图、下载；应用内面板共享同一实例和 cookie，接管排空、归还重观察，100% 阅读与本地移动。
- macOS 原生 helper、AX/截图/键鼠工具、全局控制权和 run 租约；取消释放按住输入，释放结果未知时隔离而非假报成功。详情关闭恢复中性入口，未知控制权在首屏明确重读。
- 持久目标、多轮续行、进展/阻塞/完成证据、预算与暂停/停止/恢复；重启默认不自动续跑。自动续行保留可信来源，聊天显示简明“继续目标”。
- canonical 富结果贯通 Runtime、SQLite、Provider 与 DSH 图片卡；任意产图 MCP 名称、刷新恢复、同名文本/错误均实际验证。

最终 Runtime75、server280、类型/架构/文档、前端构建与兼容回归通过。完整代码/研究/目标组合19项、目标重启11项、共享浏览器/MCP11项、原生桌面11项及旧版回归15项通过；独立界面A→修正→B收口。[最终报告](scripts/verification/v02-acceptance.md)记录被测版本、原始证据与边界。

本版 Provider 和 Search/Fetch 供应商对端受控，没有新增真实付费 API。后台任务非PTY且不跨服务重启；MCP需显式连接，目标重启需显式恢复；Python implementation 不支持时明确返回。已批准 shell 和桌面动作使用本机权限，产品仍是单 Agent、本地 Web。仅保留本地版本，未推送或公开发布。

## v0.1.0 — 2026-12-03

本地 Web 单 Agent Harness，macOS 优先。执行内核独立实现，前端采用固定版本的 DeepSeek Harness 客户端。

- 流式对话、工具调用与结果回填；文件写入和 shell 需要逐次审批。
- SQLite 事件记录、会话工作目录、取消、刷新和进程重启后的历史恢复。
- 手动与自动预算压缩，保留完整历史，以摘要和近期消息继续工作。
- DSH 原生审批卡、原生设置导航和模型配置，移除独立浮层中的重复入口；停止和压缩进入会话顶部。
- 原生审批刷新后保持待决，明确批准/拒绝才解决；设置只写凭据、保存/清除后可重启恢复；压缩受理与完成分开，压缩中可停止。

本版不包含文件树/代码预览、变更审查、内嵌浏览器、交互终端、附件、队列、子 Agent 或远程部署。已有 shell 工具按本机用户权限执行，不是 OS 沙箱。Token 预算是保守估算，尚未通过真实 tokenizer 校准。

此前受控整合和4次真实 DeepSeek 核心验收已有独立证据；本轮原生界面变更只使用受控模型复验，不追加真实 API 调用。完整过程、版本和证据入口见[开发说明](docs/development.md)与[机制材料](docs/mechanisms.md)。
