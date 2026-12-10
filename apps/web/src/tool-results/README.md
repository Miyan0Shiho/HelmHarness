# 工具结果图片

固定的 DSH `0.2.3-alpha.2` 通用工具卡将未知图片块当 JSON 展示。其 `read_image` 专用卡要求 DSH attachment store 的引用，不能直接消费 HelmHarness 的 canonical `{type, mimeType, data}`。首次排查也发现了测试漏开内层工具行的问题；工具结果本身已处于 `ok`，没有生命周期丢失。

服务端只调整 DSH 展示投影：`message.content` 保留文本、资源和结构化输出，图片变为不含 base64 的描述；`data.meta.helmHarnessImages` 携带 Runtime 已约束的图片。Runtime、SQLite、ProviderRequest 继续使用唯一的 canonical 结果，重放持久事件会重新生成相同投影。没有 DSH Host、Agent、LLM 或 attachment store 依赖，也不从前端读取工作区文件。

`production` 插件复用现有 SessionActions 的 GET/SSE 读取，在实际图片结果出现时按工具名注册公开 `tool.call.toolview`。任意 MCP 名称、read_image、browser_screenshot、desktop_screenshot 均走同一入口；插件内共享 registry，多个会话 header 的快照和事件不会重复注册同一个 key。注册归插件 context 的原生 disposal 管理，插件卸载时释放。未产图工具继续使用原生工具卡；某名称首次产图后，其准备、运行、纯文本及错误回合由本地通用卡完整呈现。

图片卡沿用原生 DisclosureRow 与 enclosing-turn disclosure。只接收 PNG/JPEG/WebP/GIF，单图 4 MiB、总计 8 MiB、最多 64 块；坏的或旧的 metadata 降级为安全文字，不抛异常。base64 仅进入 image src，不进入卡片输出文字；解码失败保留明确提示与文字描述。图片默认随工具行收起，展开才挂载，无额外模型请求或独立后台订阅。

验证入口（仓库根，Node 26）：

```sh
node --test --test-concurrency=1 apps/web/tests/tool-images.ts apps/server/tests/dsh-backend.test.ts
pnpm --dir apps/web build:plugins
node apps/web/tests/capabilities-real.ts
```

前两组覆盖协议投影、安全 metadata 与跨会话去重；真实路径使用 DSH、Service、Runtime、SQLite、本地 stdio MCP 和 Chrome，只有 Provider 受控。它核对设置、信任、审批、图片解码、刷新恢复、同名后续文本/错误、read_image、browser_screenshot，以及共享 BrowserPanel 的导航、点击、文字/Enter、同一 page/cookie 的 Agent 续行。输出位于 `output/v0.2.0/capabilities-*`，含源码和脚本摘要、截图与 trace；生产桌面 helper 的实机路径由主验收负责。
