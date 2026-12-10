# 桌面控制状态修正

2026-12-10，接续 `codex/v02-desktop-state-fix` 的既有四文件改动。被测状态为 `e58d3f6` 加本次源码差异，源码、专项测试、生产插件 bundle 的 SHA-256 见 [binding.json](binding.json)，浏览器断言与指标见 [evidence.json](evidence.json)。本轮沿用 DSH 原生 header、Modal、Button、主题与中文排版，只修正状态表达及恢复。

## 对应独立 A 的两项 P1

| 问题与修正 | 本轮实际检查 | 结果 |
| --- | --- | --- |
| 关闭详情后，旧 header 声称人类仍控制桌面 | A 接管并关闭；B 打开另一会话归还；A 回前台等待 2.2 秒，桌面 GET 数不变，入口文案“桌面”、title“桌面控制”；重开读取到 Agent | 通过：[中性入口](09-multi-session-neutral.png) |
| 写入已完成但响应丢失、GET 503 时仍显示旧控制者；窄屏恢复入口埋在底部 | 分别在接管与归还完成后丢弃响应；fixture 事实为 human/agent。主标题、header、连接行均变为待确认；旧交接按钮消失，释放输入禁用，重新读取位于状态旁且 390px 首屏完整可见 | 通过：[接管未知，明色](10-unknown-take-390-light.png)、[归还未知，暗色](10-unknown-release-390-dark.png) |

成功读取还会清除旧 actionError，避免后台已恢复后仍显示“请求结果尚未确认”。接管故障路径在整个 503 期间不点击重新读取，断言原始 actionError 仍在；恢复 GET 后仅靠轮询更新控制者并移除错误。归还故障路径则用 Enter 触发重新读取。[恢复后的暗色详情](11-reconciled-agent-390-dark.png) 显示 Agent 控制、正常主动作与键盘焦点。两种路径均断言只发送一次已受理的写入，不重放控制动作。

## 局部检查

四项按顺序执行，Node 26.14.0、pnpm 11.7.0，单并发。前端 typecheck 通过；[桌面 unit](unit.log) 2/2；[最终 build](build.log) 通过；[桌面 DSH fixture](fixture.log) 通过，console/pageerror 均为零。没有执行全仓或生产桌面验收。

已有相邻路径一并跑通：关闭时惰性、显式权限检查、接管/归还、重复点击仅一次、释放按住输入、409 归还失败后的重新读取、隔离重置、关闭/刷新停止读取、切换会话、B→A→B 丢弃旧权限响应、Escape 焦点返回、Tab 留在 Modal。实际查看最终的未连接、隔离、390px、明暗主题截图；页面与详情均无横向溢出。权限缺失的长内容仍允许滚动，底部诊断可能需滚动阅读；主要状态和恢复入口在首屏内。

本轮没有新增持续动画。故障后待确认状态可见耗时为 217.20/188.03ms，打开详情为 685.93ms，观测窗口 TaskDuration 增量为 228.38ms；最大 long task 为 138ms。记录的是这次真实 DSH 壳与 fixture 的整次运行，不是控件独立开销或通用性能保证。关闭后 2.2 秒窗口读取增量为零。

## 实例与边界

真实 DSH 前端及生产 DesktopControl，原生 REST 由本地 route fixture 替代。最多一个 Chrome、两个页面；临时端口 `55949`，runner PID `26020`。测试 await 关闭浏览器/host 并删除自建 workspace；[cleanup.json](cleanup.json) 与外部复核均确认端口无 listener、runner 已消失。完整 trace 和其余截图留在本工作树 `apps/web/test-results/desktop-controls/`。

未连接真实 helper，未操作原生桌面，未读取根 `.env`，未调用真实付费 API，未使用 4317，未重编 helper，未推送。未验证生产 server、原生 AX/截图/键鼠、读屏器、触屏或最终集成版工作台；独立 B 及最终整合由主负责人安排。本报告是作者局部验证证据。
