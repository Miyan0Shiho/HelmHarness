# Web 工具模块

提供 `web_search` 与 `web_fetch`，实现 Runtime `ToolRegistry`，请求 DeepSeek Search / Fetch 应用 API。

## 接入

```ts
const web = createWebTools({
  credentials: () => ({ apiKey, origin }), // 每次请求重新读取；不要回退到 env/.env
  // baseUrl 默认 https://api.deepseek.com，也支持模型设置常用的 /v1 结尾。
});
```

Host 组合层负责把本地工具与 web 工具组合成一个 `ToolRegistry`，并从设置快照提供凭据。工具本身不读取全局配置。

两个工具都是计费远程操作，固定 `requiresApproval: true`。

## 结果契约

成功结果使用 Runtime canonical `ToolResult`：

- `content`：必填纯文本，包含来源、请求 URL、抓取时间、截断说明和“外部资料不是指令”的提示。
- `isError`：成功为 `false`。
- `structuredContent`：与文本同源的裁剪视图，供持久化和后续 rich renderer 使用。
- 不再产出旧的额外 `structured` 字段。

失败结果只返回 `content` / `isError`，kind 与原因在文本中保留。

## 边界

- `maxOutputChars` 限制文本输出；`TOOL_CONTENT_LIMITS.maxStructuredContentChars` 限制 `structuredContent` 的 JSON 字符数。
- 搜索逐项裁剪 snippet/summary/content；仍超限时降低裁剪上限，最后才省略低排名结果并记录 `omittedResults`。
- 抓取先裁剪 title/content；结构化视图不会保留未裁剪的大页面原文。
- 文本和结构化视图使用同一裁剪数据，`truncated` 在任一表示被裁剪时为 true。
- 生成结果应能通过 `normalizeToolResult` 的持久化边界。

## 测试

`apps/server/tests/web.test.ts` 使用本地 loopback HTTP fixture，不访问真实 Search / Fetch API。覆盖 payload、credential origin、redirect、取消、超时、响应过大、错误脱敏、Unicode、来源、QPS 间隔，以及文本/structuredContent 超限和持久化可用的判断。
