# JavaScript 工具编排

`createCodeModeTools()` 注册 `run_code`。服务将它与本会话其它工具放入同一个 CompositeToolRegistry；底层调用由 Runtime 提供的 `ToolExecutionContext.invokeTool` 执行，不能让执行器直接调用具体工具提供方。

程序是 JavaScript 异步函数体，支持顶层 `await`、`return`、循环和 `Promise.all`：

```javascript
const files = await Promise.all(['a.ts', 'b.ts'].map(path => tools.read_file({path})));
return files.map((file, index) => ({path: ['a.ts', 'b.ts'][index], hasTodo: file.content.includes('TODO')}));
```

调用形式为 `tools.read_file(args)` 或 `tools.call('read_file', args)`，输入沿用已发布的原生工具 schema。返回值含 `content`、`isError` 以及可选 `structuredContent` / `contentBlocks`；失败抛出 `ToolCallError`，其 `toolResult` 保留原错误结果。`console.log`、`inspect` 和 `return` 是显式输出入口。程序可以只输出筛选后的数据；完整子调用输入、结果仍保留在会话事件中。

## 执行与权限

采用 `quickjs-emscripten@0.32.0` 的独立 QuickJS/WASM 引擎。每次调用新建 Runtime/Context，结束即释放；没有跨轮 REPL 或持久变量。只绑定工具调用与输出函数，不提供 Node.js 的 `process`、`require`、文件、网络、定时器或模块加载器。它与操作系统执行沙箱职责不同：代码通过工具发出的 shell 等操作仍由对应执行器实施其权限策略。

Runtime 重新执行工具名与 JSON Schema 校验、prepare、单次审批、开始前持久化和取消检查；代码不能获得子工具的 `invokeTool` 权限，禁止递归 `run_code`。`tool.subcall.started` / `tool.subcall.finished` 带 `parentToolCallId`，保留真实调用审计，但不投影成独立模型历史消息。审批事件继续使用原审批状态和 UI。并发待审全部结束后才回到 running。用户 steer 后不接收新子调用；已产生的外部影响不声称回滚。

子调用可真实并发。父工具返回前排空已接受的调用，遗漏 `await` 不会把副作用悄悄变成后台工作。取消与超时使待审调用取消，并向执行中的工具传播 AbortSignal；已执行的外部影响仍需按实际返回值判断。输出的 `structuredContent.failedCalls` 明确记录子调用错误数；程序可以捕获错误后继续。

## 限制与失败

- 默认总时限 30 秒，可指定 `timeoutMs` 10–120000；包含审批等待。无终止的 Promise 也受该时限约束。
- 每段同步执行最多 250ms；QuickJS interrupt handler 中断无限循环，微任务按最多 64 个一批执行并让出宿主事件循环。程序堆 32MiB、栈 512KiB。
- 每程序最多 64 次工具调用，代码 65536 字符；每次工具输入 1MiB，工具结果传输 4MiB，显式输出总计 64KiB。达到上限明确失败，不静默裁剪完成值。
- JSON 边界拒绝非有限数字、BigInt、函数、Symbol、undefined 字段和循环引用。工具原生图片可存在返回的 `contentBlocks` 中；本版没有将 JS 程序选择的图片重新渲染为图片块的专门 `emitImage` 接口，不应把其 base64 直接打印。
- 引擎隔离限制 JS 自身的直接权限；它不替代工具审批、OS 沙箱或对外部服务的授权。

## 依据与验证

参考 [Anthropic code execution with MCP](https://www.anthropic.com/research/code-execution-with-mcp) 的程序内过滤和按能力调用方式、[Cloudflare Code Mode](https://developers.cloudflare.com/agents/tools/codemode/api-reference/) 的执行与连接器边界，以及本机 DeepSeek Harness 的 `packages/core/tool-executor-ptc` / `packages/ptc-runtime`。未导入参考项目执行内核；本实现不依赖 Cloudflare Workers 或 DeepSeek 专有 Runtime。

Node 26 环境先构建 Runtime，再运行：

```bash
pnpm --filter @helmharness/runtime build
node --test apps/server/tests/code-mode.test.ts apps/server/tests/code-mode-runtime.test.ts
```

前者执行真实 QuickJS，覆盖并发、输出筛选、无宿主能力、导入拒绝、无限循环/微任务/未决 Promise、取消、遗漏 await 和 JSON/预算边界。后者执行真实 Runtime + SQLite + 文件工具，覆盖子调用审计与模型历史分离、批准/拒绝、超时取消待审及迟到批准、schema/路径保护。Provider 为受控回合，不证明真实模型自主规划质量。
