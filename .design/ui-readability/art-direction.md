# 浏览器阅读尺度与目标状态修正

本轮接续独立 A 的两项问题：窄屏将 1024×700 页面缩到 374×255，正文难读；目标入口的暂停/续行状态只由颜色表达。保持 DSH 原生聊天壳与现有面板结构，在原有浏览器与目标模块内修正。

## 设计决定

- 浏览器保留“适应”全页概览，加入明确的“100%”入口。100% 按远端页面 CSS 像素显示，取景区局部滚动，不更改远端 viewport 与页面布局。
- 100% 默认开启“移动画面”，按钮以按下状态表达当前模式；拖动、滚轮与方向键只移动取景，不派发页面动作。关闭按钮或按 Esc 后恢复页面输入；底栏在模式开启时说明下一步。
- 图像、命中层与坐标映射始终共用同一实际边界。切回“适应”重置本地裁切；会话切换继续沿用按 sessionId 重挂载的隔离。
- 比例入口放在图像上方，与远端页签/地址、控制权底栏分组。工具条保持现有中性表面与短标签；缩放不增加过渡，避免过渡中的点击坐标歧义。
- 目标入口常显“续行中 / 未续行 / 已暂停 / 已阻塞 / 已完成 / 预算用尽”。宽屏保留“目标”与轮数，窄屏优先保留状态词；aria-label 与 title 继续提供完整信息。

## 前后证据

修改前：[390px 浏览器](before-browser-390.png)、[目标入口](before-goal-paused.png)，来源为独立 A 的真实 DSH + fixture 实拍。原报告位于验收隔离树 `v02-verification/output/review-a/report.md`，该目录不是本仓可移植依赖。

12 月 7 日草稿截图、browser-evidence.json 与 goal-evidence.json 原样保留在本目录；当日完整测试输出已另存于 `apps/web/test-results/ui-readability-draft-20261207/`，没有用新结果覆盖旧失败或草稿。

## 最终复验（2026-12-09）

在本树 `79e7ee6` 加本轮修正上本地重建，按顺序单并发运行测试；真实 DSH shell、headless Chrome 与本地受控 fixture。文件 SHA-256、命令结果与清理记录见 [verification.json](final-20261209/verification.json)，测试与构建日志在同目录。产品源码变更未涉及生产 client、服务、共享 fake host、desktop 或锁文件；构建生成的插件 bundle 不入库。

| 检查 | 实际结果与证据 |
| --- | --- |
| 构建 / 类型 | `pnpm --dir apps/web build`、`typecheck`，退出码均为 0 |
| 浏览器 UI | `pnpm --dir apps/web test:browser`，4 项单测及完整浏览器 fixture 通过；[browser-evidence.json](final-20261209/browser-evidence.json) |
| 阅读与取景 | 390px、360px 的 100% 图像保持 1024×700 CSS px，页面没有向外溢出；拖动、滚轮、方向键只移动本地取景，网络动作计数不变；Esc 退出移动不转送远端；回到适应清除本地裁切 |
| 点击与输入 | 本地移动后点击真实 fixture 按钮恰好一次；平移到备注框输入“100% 可读输入”，从真实本地页回读一致；关闭移动后滚轮恢复远端滚动 |
| 相邻恢复 | 原浏览器测试的接管新帧门槛、IME composition、页签/地址、动作拒绝、交还、SSE 重连与会话迟到响应隔离继续通过 |
| 目标 UI | `pnpm --dir apps/web test:goals`，5 项单测及完整目标 fixture 通过；390px 六种状态词均可见且在窗口内，1440px 保留“目标 · 状态 + 轮数”；[goal-evidence.json](final-20261209/goal-evidence.json) |
| 目标恢复 | 键盘开关与回焦、刷新读取、409 冲突恢复、网络失败不重试、会话隔离与后台停止轮询继续通过 |
| 代码与文档 | `check:isolation` 静态模块边检查、`python3 scripts/check_repository.py` 与 `git diff --check` 通过；文件变更限本次允许区域 |

### 最终截图

- 浏览器：[390px 适应](final-20261209/browser-fit-390.png)、[390px 100%](final-20261209/browser-100-390.png)、[平移后点击输入](final-20261209/browser-input-390.png)、[360px 适应](final-20261209/browser-fit-360.png)、[360px 100%](final-20261209/browser-100-360.png)。
- 目标：[续行中](final-20261209/goal-entry-state-0-390.png)、[未续行](final-20261209/goal-entry-state-1-390.png)、[已暂停](final-20261209/goal-entry-state-2-390.png)、[已阻塞](final-20261209/goal-entry-state-3-390.png)、[已完成](final-20261209/goal-entry-state-4-390.png)、[预算用尽](final-20261209/goal-entry-state-5-390.png)、[宽屏](final-20261209/goal-entry-state-wide.png)。

### 性能与资源

本次是局部阅读修正，未引入持续动效。操作过程中未观察到卡顿，浏览器最长长任务记录为 0ms，点击到新帧 155ms，接管 332ms，启动到首帧 1212ms；新增取景移动不发远端动作。完整本地移动/点击/输入/远端滚动路径共 1280ms，包含测试主动等待，不作为单次输入延迟。

旧版 12 月 6 日记录为点击到帧 140ms、接管 308ms、首帧 3785ms、最长长任务 73ms；新版是单次观察，Chrome 启动和路径均有变化，不据此声明性能提升。浏览器条目由 28 增至 34、transferSize 从 968990B 到 979208B，增加的路径包含本轮额外导航、点击、输入和滚动；单帧均为 51908B。旧数据保留在 [原证据](../browser-panel/evidence/evidence.json)。

目标本轮打开详情 55.4ms，21 条相关资源合计 20903B，后台五秒读取数为 0；12 月 7 日草稿同资源量、打开详情 110.1ms。均为单样本功能检查，不作加速比例或稳定 SLA。

### 范围与接续

浏览器 fixture 驱动真实本地 Chrome，但不是生产 BrowserController；目标 fixture 不是实际 Service/SQLite driver。本轮未访问原 4317、根 .env、真实模型/网站/MCP/计费服务或原生桌面；未测试原生 IME 候选窗、触屏手势与读屏。headless 截图及指标不能替代这些平台证据。

最终截图已实际查看，页面文字在 100% 下可读，目标状态无须 hover 即可读出；视觉判断为修正执行者自查。独立 B 由主流程另行安排，本轮不计作 B，也不声明 v0.2.0 整体验收完成。完整 traces、旧草稿与 host logs 保留在本树 `apps/web/test-results/`，测试进程已清理。
