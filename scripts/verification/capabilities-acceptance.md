# v0.2 MCP 图片与共享浏览器完整验收

最终整合树 `85200e9075b78af53edb07c55956dac798dd8d0f` 于 2026-12-11 14:33:14–14:33:28 UTC 通过。该树的 `apps/`、`packages/` 与主源码 `fd81ed2` 相同，额外整合桌面验收说明 `20d7075`。脚本 SHA-256 为 `2dd80fa48e8f6ebbb6d0368fea70f3203df0cfae2549e5ec7b41bc248753e69a`。

入口：[capabilities-real.ts](../../apps/web/tests/capabilities-real.ts)。实际 DSH、Service、Runtime、SQLite、本地 stdio MCP、生产 BrowserSession 与 Chrome 运行；Provider 为 12 步脚本，测试网页为本地 HTTP 服务。11 项 checks 全部 true，0 页面/console 错误。

## 实际路径

1. 在 DSH 设置保存 MCP 配置和只写敏感项，保存本身不启动进程；明确审阅指纹、信任、选择会话后，实际启动 stdio 服务。
2. 通过原生审批调用任意工具名 `mcp__picturelab__capture_artifact`。canonical 图片保存到会话并进入下一 Provider 请求；真实工具卡解码图片，刷新后仍显示，正文没有 base64。
3. 同一工具随后返回纯文本和错误，卡片显示相应结果且没有旧图片。真实 `read_image` 读取工作区 PNG 并展示。
4. 在原生右栏启动生产受控浏览器，接管后导航本地页面，实际点击、输入备注、Enter 提交；页面服务器回读 `shared-browser-note`。Space 插入空格；Ctrl/Meta 组合键传到页面且不误插字母；再次 Enter 回读带末尾空格的备注。
5. 归还 Agent 后，真实 `browser_navigate` 在同一 pageId 与 cookie 下继续，面板 URL 和画面同步。真实 `browser_screenshot` 在 DSH 工具卡解码展示。
6. 结束关闭应用、两个测试 Chrome 和 MCP 子进程，stdio PID 回收断言通过。

本地原始证据位于隔离树 `../.worktrees/HelmHarness/v02-verification/output/v0.2.0/capabilities-D0JpEl/`，包括 `evidence.json`、trace、源码摘要、协议回读与 5 张截图；已人工查看人类备注保存和 Agent 续接/截图。可按[验证入口](README.md)复跑。

## 实际发现与修正

最初测试漏开 turn→工具组→工具行三层 disclosure。纠正后工具已 settled，但固定 DSH 通用卡把 inline image 当 JSON 打印，页面出现 base64；不是 Runtime 丢失结果。修复只改变 DSH 展示投影与公开 tool slot：安全文字加有界图片 metadata，Runtime、SQLite、Provider canonical 格式保持一致。任意实际产图工具名注册一次，其他工具保留原生卡；同名后续文本和错误仍完整呈现。

继续真实浏览器路径又发现 Enter 缺少 CDP 字符，无法提交表单；依已安装 Playwright 的键描述补回车/空格，并在 Ctrl/Alt/Meta 时抑制文本。原始失败保留在 `capabilities-{ZM38dP,SQ8oy0,vu9Fs9}` 及图片修复树的 `capabilities-K20gsW`；不能把失败脚本尚未到达的后半段计为通过。

此前修复树 `capabilities-tNLefI` 也已通过，本报告使用后续最终整合树的独立复跑。PNG 之外的 JPEG/WebP/GIF 解码由独立界面 B 在真实 read_image 路径另行验证；真实 macOS 图片与控制权交接见[桌面报告](desktop-acceptance.md)。

## 证据边界

这证明生产客户端协议与真实本地浏览器的动作、共享实例及图片展示，不证明真实模型自主规划、公网登录站点或远端 MCP 服务。没有调用真实产品模型、Search/Fetch、余额 API，没有读取根 `.env` 或使用正常 4317 数据。原生 IME 候选窗、触屏与读屏未在本脚本验收。
