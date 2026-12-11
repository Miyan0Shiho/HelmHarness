# MCP 设置 · 交付证据

本页保留模块初次交付时的自查与未整合边界。后续已完成生产接线、真实stdio/图片和独立A/B，最终状态见 [v0.2交付](../v02-delivery.md)与[完整验收](../../scripts/verification/v02-acceptance.md)；以下自审不冒充独立审查。

## 设计交付表

| 项 | 证据（路径或数值） |
|---|---|
| 艺术指导 | .design/mcp-settings/art-direction.md：配置账本方向、放弃卡片仓库的理由、视觉/窄屏/键盘规则、保留与避免项 |
| taste 与 language | taste：用“重量/分组/色彩角色”决定连续条目 + 细线分组，状态色只占小面积；language：把“可信、可维护”转成“配置账本 + 左侧状态轨”，而不是卡片仓库或独立工作台 |
| 风格与参考 | 参考为现有 DSH 设置页与 HelmHarness 模型设置（apps/web/src/production/client.tsx、test-results/product-web/native-settings.png）；未使用外部图片。开放方向比较了“卡片仓库”，因信息可比较、编辑需就地展开而放弃 |
| 结构与构图依据 | 真实内容是 id、命令/URL、敏感项名称、信任指纹、会话、连接状态与工具数；因此主阅读带是服务器条目、次阅读带是状态与动作；编辑/审阅在条目下方展开，保持上下文 |
| 字体与字号 | 18/26 页面标题；14/1.5 条目名称；13/1.5 正文；12 辅助与 mono（命令、URL、指纹、变量名）；中文无负字距 |
| 色彩职责 | 底/正文用 DSH layer/label 变量；success=ready/已信任，warning=stale/断开，danger=失败，neutral=未连接；状态均同时有文字，颜色不单独承载语义 |
| 动效 | 无自定义入场或高度动画；原生按钮按压/悬停；编辑/审阅即时出现；状态只改文字与状态色；prefers-reduced-motion 下行为不变 |
| 反默认清单 | 未使用三列卡、卡片套卡片、渐变/光晕/玻璃、巨字 hero、假坐标/假指标、emoji 图标；条目用分隔线而非阴影；未把“科技感”落成黑底光效 |
| 第一轮审查 | .design/mcp-settings/review.md：lead 自审（本任务要求不转委派）；6 项问题：选择器高度、页头换行、审阅面板挡连接、缺少未信任提示、错误重复、缺少失败态证据 |
| 轮间修改 | review1-before-connected.png → mcp-connected.png；review1-before-narrow.png → mcp-narrow-390.png；同时新增失败态截图 mcp-connect-error.png |
| 第二轮审查 | .design/mcp-settings/review.md：修改后复看 6 张真实 DSH 截图，保留问题仅为原生 select 对长路径的截断，不影响操作 |
| 性能 | settingsOpenMs=481（headless Chrome、1280×900、本地 loopback、同进程冷进入设置；前次运行 280，范围 280–481）；pluginBundleBytes=71496；见 apps/web/test-results/product-web/mcp-settings.json |
| 运行证据 | apps/web/test-results/product-web/mcp-settings.json、mcp-host.jsonl、mcp-trace.zip、6 张截图 |

## 功能证据

| 项 | 证据 |
|---|---|
| 0600 配置 store、原子写、重载 | apps/server/tests/mcp-management.test.ts：store 测试断言 mode 0600、文件内容、重载 |
| secret 不回显、省略保留、显式清除 | 同上 store 测试 + UI 测试断言页面内容不含 secret、已保存值不回填、clear 移除名称 |
| 信任绑定指纹、配置改变失效 | 同上 substantive test：update 后 trust=stale，connect 拒绝，旧指纹 trust 拒绝 MCP_CONFIG_CHANGED |
| busy 409 | 同上 idle 测试：update/disconnect/trust 在 isSessionIdle=false 时均 MCP_SESSION_BUSY |
| 跨会话隔离 | 同上：session-a 连接后 session-b 仍 idle/0 工具 |
| 断连/重连不重放 | 同上：boom 只写一次 counter；disconnect/reconnect 后仍为 1 |
| 关闭释放 | 同上：close 后 sessionView MCP_CLOSED；closeSession 后另一会话仍可用 |
| requiresApproval 保持 | 同上：11 个 mcp__ 工具全部 requiresApproval=true |
| REST 契约 | 同上 REST adapter 测试 + shared/mcp-contract.ts + mcp-management/http.ts |
| 真实 DSH 渲染与操作 | apps/web/tests/mcp-settings.ts：native settings → 添加 stdio + secret → 审阅/信任 → 选择会话 → 连接 7 工具 → 断开 → 改配置失效 → 重新信任 → 显式清除 → 删除 → 失败连接 → 390px + Escape |

## 边界与未完成

- UI 验收使用 test-only MCP REST fixture（任务允许）；真实 manager 的 UI 复测需主在 service/http 装配后执行。装配片段见 apps/server/src/mcp-management/README.md。
- 本 worktree 不修改 service.ts / service-contract.ts / http.ts / application.ts；REST 入口为 registerMcpManagementRoutes(app, { manager })。
- 全量 server 测试 203 条中 202 通过；tests/instructions-skills.test.ts:318 仍按旧的 5 个本地工具断言，与本次改动无关（未触及 local tools），作为既有基线问题报告主处理。
- 未使用根 .env、真实模型/Search/Fetch/余额 API、用户 4317 或个人数据；未推送。
