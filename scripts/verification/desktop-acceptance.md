# v0.2 桌面完整服务验收

2026-12-11 14:28:56–14:29:04 UTC，主源码 `fd81ed2dcafba04971e71f951576c06a7dfe2776`。使用独立树 `v02-verification` 的已构建真实 DSH 前端，实际启动 Service、Runtime、SQLite、全局桌面协调器和已授权的 macOS helper。Provider 为有界脚本，没有真实模型或外部 API 请求。

入口：[desktop-real-backend.ts](../../apps/web/tests/desktop-real-backend.ts)。脚本 SHA-256 为 `45dde523b17690b7f627b0148d13c3313c65b575883fc9db3f875642cd09d5aa`；helper SHA-256 为 `8245ac12b4f863d1094ec4e3f81c4e402b16fcad5d4f14ba894081b66e85a9b3`。本次没有重编或重签 helper。

## 实际行为

11 项 checks 全部通过，15 次受控 Provider 步骤、4 次 DSH 明确审批，页面和 console 错误为空：

- 只读桌面 GET 保持未连接；显式权限检查得到辅助功能、屏幕录制均已授权。
- 仅发现脚本自行启动的 fixture PID `88160` 和窗口。实际 AX 观察后，批准按钮动作，窗口计数 0→1。
- `desktop_screenshot` 产生 1040×776 PNG。canonical 图片进入下一 Provider 请求，并在真实 DSH 工具行中解码；页面正文没有图片 base64。截图 `01b-native-image-visible.png` 已人工查看。
- DSH“桌面”详情接管实际全局协调器。再次批准 `desktop_invoke`，仍被 `DESKTOP_HUMAN_CONTROL` 阻止，原生计数保持 1。
- DSH 归还后重新观察同一窗口，批准按钮动作使计数 1→2；批准设置输入值，实际 fixture 状态和 AX 树都回读 `desktop-after-return`。
- 原生结果和被阻止的工具调用保存在完整历史。关闭应用、Chrome 和自建窗口后，确认 fixture PID 不存在，清理断言通过。

证据目录：仓库根 `apps/web/test-results/desktop-real-backend/2026-12-11T14-28-56.301Z/`，含 `evidence.json`、trace 和 5 张截图。证据是本地生成物，不提交运行库或二进制。

## 失败与修正

前两轮证据分别保留在同级 `2026-12-10T02-08-10.074Z` 和 `2026-12-10T02-10-00.668Z`，均不标成最终通过。首轮脚本错误地要求 AXTextField 有 title；实际 AppKit 用树内 label，title 为 null，现按同次观察内唯一文本框与标签定位。第二轮全部功能断言通过，但脚本只用 exitCode 判断 SIGTERM 后退出，误报清理失败；现同时检查 signalCode 与实际 PID 消失。第三轮保留原有业务断言并新增真实截图解码，完整通过。

取消后的真实 keyUp/mouseUp 是另一条原生验收：`output/desktop-native/evidence-2026-12-09T07-05-42-584Z.json`，绑定 `e58d3f6` 和其脚本 hash。不能把本脚本的按钮/文本动作写成再次覆盖长按取消；释放失败隔离及跨会话租约另由服务端行为测试覆盖。

## 复跑条件

按[验证入口](README.md)准备 Node 26、依赖与前端构建，先构建项目自有 fixture，并让准确路径的 helper 获得用户授权。本脚本不会自行重建 helper、操作个人应用或修改权限数据库；缺少实机权限会失败，不能用协议 fixture 冒充通过。

本次实测证明本机 macOS、当前 helper 与自建 AppKit 窗口的路径，不证明所有应用的 AX 支持、真实模型视觉理解或其他操作系统。
