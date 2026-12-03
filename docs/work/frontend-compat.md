# 前端复用与运行验证（frontend-compat）

更新日期：2026-12-03。分支 `codex/frontend-compat`，基线
`f7730e53d9c4792007d76a45dc988732e1ce9c7f`，工作树
`.worktrees/HelmHarness/frontend`。本次工作提交见 `git log -1`；回滚点即基线提交。

## 结论

B 候选验证通过，未收敛到 A。浏览器中运行的是真实 DeepSeek Harness 前端：
`@deepseek-ai/dsh-client-web` 的 `AppWebEntry`、Cordis Loader、
client module system、connection 与 26 个 client 插件行。本地受控假后端只实现
boot 注入、unary RPC、`/api/remote.mux` 逻辑流与一段 Session 事件脚本；
没有启动或引入上游 Host、agent loop、LLM 执行层。

浏览器闭环已实际完成：打开聊天 → 输入并发送 → 用户消息回显 → 5 片
`text-delta` 流式回复（页面观察到 4 个不同的中间态）→ `turn/end`
后 UI 显示“已完成”、流式指示归零。窄屏 390×844 无横向溢出；受控 RPC 失败显示
`role=alert` 且不产生回复。

## 复用了什么

- 壳：`apps/web/src/main.ts` 只做与上游 `apps/web` 相同的 20 行
  `AppWebEntry` 启动；Vite 把 `@deepseek-ai/dsh-client-web` 及其静态模块表
  （React、Cordis、zod、client-store、ui-slots、ui-primitives、ui-dockkit）编入
  `dist/`。
- 插件：`apps/web/server/boot-graph.ts` 从已安装包的 `dsh.client` 声明
  组合出 26 行启动图，覆盖上游 client 的 8 个必需 entry 及其 inject 闭包：
  api-gateway、api-remotes、api-session-controller、api-workspace-controller、
  client-connection、ui-chat、ui-conversation、ui-layout、ui-renderer、ui-session、
  ui-session-status、ui-sidebar、ui-settings、ui-workspace 等。
- 每个插件行按包自己的 `exports["./client"]` 提供 bundle，实际文件名是
  `lib/client.js` 或 `lib/client.browser.js`；服务端不读取
  `lib/index.js`（Host 半）。
- 版本：全部 `0.2.3-alpha.2`；Cordis `4.2.0-alpha.1`、
  loader `1.2.0-alpha.1`。来源、固定 SHA、MIT 许可与逐包版本见
  `vendor/dsh-web/`。依赖完整性由 `apps/web/pnpm-lock.yaml` 固定。

## 没有复用什么

- 没有运行 `dsh web`、`apps/cli`、上游 Fastify/WebServer、Gateway、
  Session 持久化、工具执行、压缩、模型 provider 或任何模型 API。
- 假后端只实现客户端实际调用的端点；未实现端点返回
  `fake-host/unimplemented`，不静默假装成功。
- 浏览器 bundle 里没有 `dsh-host-*`、`dsh-agent*`、`dsh-llm*`、
  `dsh-session*`、`dsh-tools*`。插件包的 Host 半不在请求路径上。
- 类型依赖与运行时依赖分开看：client 包会在 `.d.ts` 里引用 host/llm 类型，
  编译后擦除；隔离门禁检查的是 Vite source map 的运行时模块、server 的实际
  import、package.json 声明与实际提供的 bundle。

## 运行架构

```text
Chrome
  ├─ GET /                     dist/index.html + 内联 __ModuleLoader__ + __DSH_BOOT__
  ├─ GET /plugins/<pkg>/...    已发布 client bundle（真实前端代码）
  ├─ POST /api/<method>        unary RPC  {type:'client-request',rpcId,method,payload}
  └─ WS /api/remote.mux        {type:'open'|'item'|'end'|'cancel'} 逻辑流
```

- boot：Vite 壳 + 上游 `bootInjections` 等价的内联注册队列；启动 batch 指向
  `plugins/@deepseek-ai/dsh-client-modules/client.js`，其余行为
  application 单资源 combo。`window.__DSH_BOOT__` 是真实 `WebBootGraph`。
- RPC：`session/list`、`session/create`、`session/prompt`、
  `session/control`、`session/follow`、`workspace/follow`、
  `$events`、`sessionStatus/follow` 等。默认值参考上游
  `remote-default-responses.ts` 与 assembled fixture 的 projection 形状。
- 流：`session/follow` 先发 snapshot（`records` 必须是
  `{type:'event',event}` 线包络），再发 durable event；流式期间发
  `{type:'assistant-stream',frame}`，frame revision 从 1 连续递增，
  顺序为 `start → chunk… → end`。durable `assistant/message` 先到，
  `end` 再以 `outcome:{kind:'committed',eventType,seq}` 释放。
- 一次 prompt 的 durable 序列：`turn/start`、`user/message`、
  `step/start`、`assistant/message`、`step/end`、
  `turn/end`；`$events` 发 `api-session/status` 切换 running。
- 失败注入：prompt 文本等于“触发失败路径”时返回
  `{ok:false,error:{code:'fake-host/prompt-rejected'}}`，UI 以
  `role=alert` 显示，composer 保留输入。

## 可重跑命令

本机 Node 26.14.0、pnpm 11.7.0，工作目录 `apps/web`：

```bash
export PATH=/Users/liuminxuan/.npm/_npx/467e8368f001f19b/node_modules/node/bin:$PATH
export PNPM=/opt/homebrew/bin/pnpm

$PNPM install          # 依赖在 apps/web；nodeLinker=hoisted，esbuild 允许构建
$PNPM build            # Vite 构建真实 client-web 壳到 dist/
$PNPM typecheck        # tsc --noEmit（0 错误）
$PNPM check:isolation  # 静态隔离门禁
$PNPM test:e2e         # Playwright + 本机 Chrome，子进程假后端（临时端口）
$PNPM verify           # typecheck + 隔离 + E2E 顺序执行
```

手工启动与关闭：

```bash
HELM_FAKE_PORT=4319 HELM_FAKE_LOG=test-results/frontend-compat/host.jsonl $PNPM start
# stdout: HELM_FAKE_HOST_READY {"url":"http://127.0.0.1:4319","port":4319,"pid":<pid>,"log":"..."}
# 关闭：Ctrl-C 或 kill -TERM <pid>；进程关闭 HTTP/WS server 并删除临时工作区。
# 端口占用检查：lsof -nP -iTCP:4319 -sTCP:LISTEN
```

E2E 自己启动子进程、使用临时端口并把 port/pid 写进
`test-results/frontend-compat/evidence.json`；结束时 SIGTERM，断言退出码 0。

## 验收证据

- `pnpm typecheck`：`tsc --noEmit` 0 错误。
- `pnpm test:e2e`：PASS。最近一次：host pid/port 见 evidence.json；
  5 个 `text-delta` 帧、5 个浏览器收到的 mux text-delta、4 个不同的
  中间态、打开 `$events`/`session/control`/`session/follow`/
  `workspace/follow` 流；无 pageerror、无 console error、无 404。
- 证据文件（生成物，git 忽略）：
  `apps/web/test-results/frontend-compat/host.jsonl`（HTTP/RPC/WS/事件全量）、
  `evidence.json`、`isolation.json`、`trace.zip`、
  `boot.png`、`desktop.png`、`narrow.png`、`failure.png`。
- 断言覆盖：用户回显、至少 3 个部分态、流式指示出现后归零、最终文本、UI 完成态；
  durable 事件顺序（`turn/end` 在最后一个 chunk 之后）；assistant frame
  revision/index 连续；HTTP prompt 文本确实过线；失败态 alert 文案与错误码。
- 隔离门禁：运行时 bundle 的 @deepseek-ai 包仅
  `cordis`、`cordis-plugin-loader`、`cosmokit`、
  `dsh-client-*`、`dsh-util-*`（完整输出见 `isolation.json`）；
  server import 仅 `node:*`、`ws`、本地模块；package.json 无
  provider SDK 或上游 Host 包。
- 窄屏：390×844，composer 可见、`scrollWidth - innerWidth <= 1`。
- 失败：fresh browser context 下发送失败哨兵，alert 出现且无新 assistant 回复。

## 仍失败或未覆盖的条件

- 组合只是 26 行必需 entry 闭包，不是上游完整 web profile；模型选择、审批、
  终端、设置子页、插件市场等可选行未启用，缺的是那些 UI 能力而不是壳。
- 假后端实现的是有界端点子集；未实现端点会明确报错。没有工具调用、压缩、
  持久化、多 Session 并发、审批或子代理。
- 回复内容是固定脚本，不接模型；这是验收目标，不是产品能力。
- 只验证了安装的 Google Chrome（`channel: 'chrome'`，headless）与
  macOS；未验证 Firefox/Safari、桌面壳或非根路径挂载。
- 运行时用的是 npm 发布版 `0.2.3-alpha.2`，不是从固定 SHA 现场构建；
  固定 SHA 用于协议/源码研究，版本一致性以发布包版本和 lockfile 为准。
- `ui-theme` 的字体/静态资源走 Vite 资产路径；插件 `/assets/*`
  路由已实现，但当前组合没有触发需要它的图片资源。

## 回滚

- 回到基线：在 worktree 执行 `git reset --hard f7730e53d9c4792007d76a45dc988732e1ce9c7f`
  （会丢弃本分支未提交改动），或对本提交 `git revert`。
- 删除 `apps/web` 与 `vendor/dsh-web` 即可完全移除本次前端试验；
  不涉及主仓库、根清单、共享状态或全局规则。
- 不清理 `test-results/` 之外的任何用户数据；假后端工作区在
  `/tmp/helmharness-frontend-fake-<pid>`，进程退出时删除。

## 可复用工程建议

1. 启动图从每个包的 `dsh.client.inject` 自动求闭包并做拓扑排序；只按
   `external` 排序（inject 是 Cordis 服务依赖，允许成环），否则会误报环。
2. 直接提供包自己的 `exports["./client"]` 文件名；不要假设都叫
   `client.js`，双端包是 `client.browser.js`。
3. 单资源 combo（一个 bundle 一个 URL）是合法最小 batch；先跑通再谈预取。
4. snapshot 的 `records` 与 live event 都必须是
   `{type:'event',event}` 线包络；只发裸 event 会在恢复历史时失败。
5. assistant 流先发 snapshot 的 `assistantStream.revision`，之后 revision
   连续 +1；durable settlement 必须先到，`end` 才能释放 pending，否则
   UI 会 rebaseline 或丢流。
6. 用上游 `remote-default-responses.ts` 当端点清单，用 assembled fixture
   的 projection 形状当初始值；比自己猜协议快且准确。
7. 浏览器验收直接使用上游的稳定选择器：`[data-composer-input]`、
   `[data-streaming="true"]`、`[data-conversation-scroll]`、
   `[role="alert"]`；不要用截图相似度替代行为断言。
