# 浏览器面板 · 受控验收证据

本页保留12月6日受控fixture的历史记录。后续已完成100%阅读修正、独立A/B与生产同实例面板验收，当前交付见 [v0.2汇总](../../v02-delivery.md)，不以本页“待主整合”描述当前状态。

日期：2026-12-06。被测树：`codex/v02-browser-panel`（提交见最终回执），在此基础上未提交的 UI 收敛完成后重跑。
环境：macOS，Node 26.14.0，pnpm 11.7.0，Playwright 1.65.1，Chrome stable（`channel: 'chrome'`, headless），fixture 使用临时端口。非生产 Controller、非真实模型、非真实登录站点。

## 运行方式

```bash
export PATH=/Users/liuminxuan/.npm/_npx/467e8368f001f19b/node_modules/node/bin:$PATH
pnpm --dir apps/web build          # 真实 DSH 前端 shell
pnpm --dir apps/web test:browser   # 4 个纯函数测试 + 浏览器验收
```

最终运行：**PASS**，`consoleErrors: []`、`pageErrors: []`。原始指标在 [evidence.json](evidence.json)。

## 实测指标（最后一次运行，单并发）

| 指标 | 数值 | 说明 |
| --- | --- | --- |
| firstFrameMs | 3785 ms | 点击启动到首帧；同一实现跨运行 776–5955 ms，主要受 Chrome 启动影响，不作为稳定 SLA |
| takeoverMs | 308 ms | 接管点击到 `control=human` 且新帧可用；含 fixture 220 ms 转场 |
| clickToFrameMs | 140 ms | 人类点击到新帧出现 |
| maxLongTaskMs | 73 ms | 本次运行主线程最长任务；其他运行 0–98 ms，均低于 300 ms |
| browserRequests | 28 | 页面生命周期内 URL 含 `/browser` 的 Resource Timing 条目数（状态、动作与流） |
| browserTransferBytes | 968,990 B | 上述条目的 transferSize 之和；SSE 的 transferSize 由浏览器计量，非逐帧精确拆分 |
| frameBytes | 51,908 B | 单帧 JPEG（base64 长度） |

## 截图

| 文件 | 覆盖行为 |
| --- | --- |
| [01-stopped.png](01-stopped.png) | 未启动空态、启动入口、禁用导航 |
| [02-ready-agent.png](02-ready-agent.png) | Agent 控制、live 帧、地址只读、蓝色取景框轨 |
| [03-human.png](03-human.png) | 接管后人类控制、琥珀色取景框轨、地址可编辑、交还按钮 |
| [05-ime.png](05-ime.png) | 中文 composition 提交、Unicode 直接输入、Enter 保存、页面持久显示“已保存” |
| [06-scrolled.png](06-scrolled.png) | 正向 wheel 向下滚动后的新帧 |
| [09-action-error.png](09-action-error.png) | 动作被 400 拒绝后的红色错误提示；无自动重放 |
| [10-released.png](10-released.png) | 交还 Agent 后保留最后一帧、地址恢复只读 |
| [11-reconnecting.png](11-reconnecting.png) | SSE 中断横幅、旧帧保留 |
| [12-failed.png](12-failed.png) | 启动失败态、重新启动与刷新状态 |
| [13-session-switch.png](13-session-switch.png) | A 的迟到 GET 不能污染已切到的 B |
| [14-narrow.png](14-narrow.png) | 390px 整屏：地址独占一行、无水平溢出 |
| [15-narrow-360.png](15-narrow-360.png) | 360px 整屏：接管按钮整行宽、页面仍有可用宽度 |

## 已验证的完整路径

启动 → Agent 帧 → 接管（transitioning 期间输入门槛）→ 人类点击恰好一次 → 点击备注框 → 中文 composition 提交一次 `type` → 直接插入中文 → Enter 保存且页面显示“已保存” → Backspace → 正向滚轮向下 → 地址导航第二页 → 后退 → 新建页签 → 关闭当前页签 → 外部 URL 被拒并显示错误 → 交还 Agent → SSE 断开与自动重连 → 启动失败与重新启动 → 切换到另一个 Session 并注入迟到响应 → 390/360 窄屏。

## 未验证范围

- **真实 `BrowserController` 整合**：本证据的后端是 `tests/browser-fixture.ts`，它驱动真实本地 Chrome，但不是产品 Controller；真实同实例、登录态、帧节奏待主整合。
- **真实 OS 输入法**：测试在 DOM 层模拟 `compositionstart/input/compositionend` 与 `insertText`，没有驱动 macOS 原生 IME。已覆盖 UI 的 composition 状态机，不等于真实输入法候选窗验证。
- **深色主题、1200px 宽侧栏、触屏/触摸板手势**：未截图验证。
- **独立 A/B 审查**：未进行；按分工由主安排。本文件只是 UI 负责人自查与受控验收。

## 设计交付表（design-crafted-frontends 第 13 步）

| 项 | 证据 |
| --- | --- |
| 艺术指导 | [art-direction.md](../art-direction.md)：方向 A、取景框、控制权轨、窄屏重排、待试项 |
| taste 与 language | taste：先看“页面画面是证据、chrome 是仪器”，因此去掉投影与卡片感；language：把“谁在控制”转成取景框 2px 轨 + 底部短标签，而不是彩色横幅 |
| 风格与参考 | [reference-right-sidebar.png](../reference-right-sidebar.png) 与真实 648px 截图；借用原生白地面、16px 图标、发丝分隔；不迁移 guide 的居中罗盘 |
| 结构与构图依据 | 页面画面是主体，导航一轨、页签一轨、状态一轨；主体宽度占满，固定 1024×700 视口导致高度只占 57%，选择不裁切并记录为 Controller 视口协商缺口 |
| 首页起点 | 非首页任务；首屏回答“这是浏览器 / 现在停止/启动/就绪/失败 / 谁在控制 / 下一步是启动或接管” |
| 三维 | 未涉及 |
| 字体与字号 | 地址/按钮/页签 12–13px，状态 11–12.5px，等宽读数 10.5px；中文系统 UI 字体，正文对比走 DSH 变量 |
| 色彩职责 | 地面/取景区分层；Agent 蓝、人 琥珀只用于 2px 轨、状态点、接管按钮；失败红只用于错误；估算彩色面积 <5% |
| 动效 | 控制轨 140ms 过渡；启动为 1.2s 不定进度条；reduced-motion 下关闭过渡与位移；帧切换不做淡入 |
| 反默认清单 | 去掉卡片投影、重复关闭按钮、渐变/玻璃/粒子；页签“+”不再与原生“+”争右缘；未使用全站 fadeUp |
| 第一轮审查 | 未做（待主安排独立 Agent A） |
| 轮间修改 | 自查后改：去投影、取景框状态轨、页签“+”位置、去重复关闭、360px 布局、错误前缀、本地收帧时钟、地址 scheme 校验 |
| 第二轮审查 | 未做（待主安排独立 Agent B） |
| 性能 | 上表最终运行指标；长任务 78ms，click→frame 118ms，首帧 829ms |
| 真实操作 | 上节完整路径；失败/重连/切会话均实际操作 |
| 未定与未验证项 | 真实 Controller、真实 IME、深色、1200px、触屏、A/B 审查 |
