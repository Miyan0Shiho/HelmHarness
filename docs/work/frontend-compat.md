# 前端复用与运行验证（frontend-compat）

更新日期：2026-12-03。分支 `codex/frontend-compat`，基线
`f7730e53d9c4792007d76a45dc988732e1ce9c7f`，工作树
`.worktrees/HelmHarness/frontend`。本次工作提交见 `git log -1`；
回滚点即基线提交。

## 结论

B 候选成立：浏览器中运行的是真实 DeepSeek Harness 前端
（`@deepseek-ai/dsh-client-web`、Cordis Loader、client module system、
connection 与 26 个 client 插件），本地后端只实现 wire 边界与脚本 fixture。
独立验收已在新 detached worktree 复跑 install/build/verify 并查看截图；本轮按
反馈整改，不重做调查、不切 A。

浏览器闭环：打开聊天 → 输入“你好，请演示至少三片流式回复。”→ 用户回显 →
5 个 `text-delta` 帧（页面采样 4 个不同中间态）→ `turn/end` 后
“已完成”、流式指示归零。窄屏 390×844 无横向溢出；跨站 Origin 在 HTTP 与
WebSocket 上均被 403；受控 RPC 失败显示 `role=alert` 且不产生回复。

## 本轮整改（对应验收反馈）

1. **隔离门禁反例**：`scripts/check-isolation.ts` 改用 TypeScript AST 遍历
   `ImportDeclaration`（含 side-effect import）、`ExportDeclaration`、
   `ImportEqualsDeclaration`、动态 `import()` 与 `require()`；
   server 源码不再只做字符串 regex。新增
   `scripts/isolation-negative.ts`：把 server、脚本、package.json、dist 与
   node_modules 复制/链接到临时目录，先证明副本通过，再注入
   `import '@deepseek-ai/dsh-agent';`，断言门禁以
   “forbidden module edge”非零退出。结论限定为“静态模块边 + Vite source map
   扫描范围”，不声称证明运行时无外联。
2. **JSON 边界与类型**：删除 `type Json = any`；`server/contracts.ts`
   提供递归 `JsonValue`、RPC/mux envelope、package manifest、Session event/
   projection/summary 类型与 fixture payload 的 Zod schema。HTTP body、mux
   帧、package.json、Vite source map、E2E host log 全部经 Zod 解析；fixture 的
   返回值用 `JsonValue`/`JsonObject` 与具名 wire 类型承载。项目自写
   TS 中不再有 `any` 或未校验 JSON cast。
3. **品牌**：新增本地 client 插件 `apps/web/src/brand/client.js`，用上游
   支持的 `sidebar.brand.mark` 与 `sidebar.brand.name` slot 渲染
   HelmHarness 名称与简单舵轮标记。未修改 node_modules/npm 缓存；未重画聊天界面。
   E2E 断言页面出现 `HelmHarness` 且不再出现“DSH 本地构建”。
4. **传输边界**：新增 `server/frontend.ts` 的
   `createWebFrontend({distDir,packageRoot,backend,allowRequest?,onEvent?})`，
   返回 `handleHttp(req,res)`、`attach(server)`（挂
   `/api/remote.mux` upgrade）、`close()`；另暴露 `graph/packages`
   供测试与门禁读取。Backend 仅是
   `call(method,payload,{signal})` /
   `openStream(method,payload,{emit,end,signal})`，每个方法在 fixture backend
   自己解析 payload。`createFakeHost` 用同一传输 + 显式 fixture backend 组合，
   原 E2E 继续通过。`onEvent` 是唯一新增的可选证据钩子（不承载业务），
   以便记录 HTTP/plugin/WS/stream 生命周期；主 server 可忽略。

## 复用了什么

- 壳：`apps/web/src/main.ts` 只做与上游 `apps/web` 相同的
  `AppWebEntry` 启动；Vite 将 `@deepseek-ai/dsh-client-web` 与静态模块表
  编入 `dist/`。
- 插件：`server/boot-graph.ts` 从已安装包的 `dsh.client` 声明组合 26 行
  启动图，覆盖 8 个必需 entry 的 inject 闭包，并按包自己的
  `exports["./client"]` 提供 `lib/client.js` 或
  `lib/client.browser.js`；不读取 Host 半 `lib/index.js`。
- 版本：全部 `0.2.3-alpha.2`；Cordis `4.2.0-alpha.1`、loader
  `1.2.0-alpha.1`。来源、固定 SHA、MIT 与逐包版本见
  `vendor/dsh-web/`；完整性由 `apps/web/pnpm-lock.yaml` 固定。
- 本地品牌插件是本仓库新代码，不是上游补丁；它只使用公开 slot。

## 没有复用什么

- 没有运行 `dsh web`、`apps/cli`、上游 Fastify/WebServer、Gateway、
  Session 持久化、工具执行、压缩、模型 provider 或任何模型 API。
- 浏览器 bundle 中无 `dsh-host-*`/`dsh-agent*`/`dsh-llm*`/
  `dsh-session*`/`dsh-tools*`；server 源码无 `@deepseek-ai/*`
  模块边；fixture 的固定回复不会被生产 transport 复用。
- 类型依赖与运行时依赖分开：client 包的 `.d.ts` 可引用 host/llm 类型，
  编译擦除；门禁检查实际运行时模块与 server 模块边。

## 传输与准入

```text
Chrome
  ├─ GET /                     dist/index.html + ModuleLoader + __DSH_BOOT__
  ├─ GET /plugins/<pkg>/...    已发布 client bundle（+ 本地 brand bundle）
  ├─ POST /api/<method>        unary RPC  {type:'client-request',rpcId,method,payload}
  └─ WS /api/remote.mux        {type:'open'|'item'|'end'|'cancel'} 逻辑流
```

- 默认 `allowRequest`：Host 必须是 loopback；Origin 存在时也必须是 loopback；
  `sec-fetch-site: cross-site` 拒绝。HTTP 与 WebSocket upgrade 共用同一判定；
  E2E 用 Node fetch 与 `ws` 客户端分别得到 403。主 server 可通过
  `allowRequest` 注入自己的策略。
- WS 未通过准入时直接写 403 并 destroy socket，不进入 `handleUpgrade`，
  因此不能绕过 HTTP 侧策略。
- 流式：`session/follow` snapshot 的 `records` 是
  `{type:'event',event}` 线包络；assistant 帧 revision 从 1 连续递增，
  durable settlement 先到，`end` 再以 `outcome.kind='committed'` 释放。
- 当前 backend 契约没有 uplink；收到 `item` 时 transport 返回
  `gateway/uplink-unsupported` 并关闭该流。若主 runtime 需要 steer/uplink，
  需在 Backend 契约上显式扩展，不能在 transport 里猜。
- 未实现端点抛 `BackendFailure`，transport 序列化为
  `{ok:false,error:{code,message,details}}`；fixture 不静默假装成功。

## 可重跑命令

本机 Node 26.14.0、pnpm 11.7.0，工作目录 `apps/web`：

```bash
export PATH=/Users/liuminxuan/.npm/_npx/467e8368f001f19b/node_modules/node/bin:$PATH
export PNPM=/opt/homebrew/bin/pnpm

$PNPM install                  # 依赖在 apps/web；nodeLinker=hoisted，esbuild 允许构建
$PNPM build                    # Vite 构建真实 client-web 壳到 dist/
$PNPM typecheck                # tsc --noEmit（0 错误）
$PNPM check:isolation          # TypeScript AST + source map 静态门禁
$PNPM test:isolation-negative  # 临时副本注入 side-effect import，断言门禁失败
$PNPM test:e2e                 # Playwright + 本机 Chrome，子进程假后端
$PNPM verify                   # 以上全部顺序执行
```

手工启动与关闭：

```bash
HELM_FAKE_PORT=4319 HELM_FAKE_LOG=test-results/frontend-compat/host.jsonl $PNPM start
# stdout: HELM_FAKE_HOST_READY {"url":"http://127.0.0.1:4319","port":4319,"pid":<pid>,"log":"..."}
# 关闭：Ctrl-C 或 kill -TERM <pid>；frontend.close() 关闭 WS 并 detach，随后关闭 HTTP。
# 端口占用检查：lsof -nP -iTCP:4319 -sTCP:LISTEN
```

E2E 自己启动子进程、临时端口，port/pid 写入
`test-results/frontend-compat/evidence.json`；结束 SIGTERM，断言退出码 0。

## 验收证据

- `pnpm verify`：PASS。最近一次 host pid/port 见 evidence.json；
  4 个不同中间态、5 个 `text-delta` 帧、5 个 mux text-delta；跨站
  HTTP/WS 均 403；页面品牌为 HelmHarness。
- 证据文件（生成物，git 忽略）：
  `apps/web/test-results/frontend-compat/host.jsonl`、
  `evidence.json`、`isolation.json`、`isolation-negative.json`、
  `trace.zip`、`boot.png`、`desktop.png`、`narrow.png`、
  `failure.png`。
- 门禁数字：扫描 7 个 server 源文件；browser source map 中 @deepseek-ai 运行时
  包仅 cordis/cordis-plugin-loader/cosmokit、`dsh-client-*`、`dsh-util-*`；
  boot rows 27（26 个发布插件 + 1 个本地 brand 插件）。
- 负例：临时副本正例通过；注入 `import '@deepseek-ai/dsh-agent';` 后
  exit 1，错误为 “forbidden module edge”。
- 断言还覆盖：用户回显、至少 3 个部分态、流式指示出现后归零、UI 完成态、
  durable 事件顺序、assistant revision/index 连续、prompt 文本过线、
  失败态 alert、无 404/console error/pageerror。

## 仍失败或未覆盖的条件

- 组合是 26 行必需 entry 闭包，不是上游完整 web profile；模型选择、审批、
  终端、设置子页等可选行未启用。
- fixture backend 是有界脚本：固定回复、无工具调用/压缩/持久化/多 Session
  并发；它只用于验收，不是生产 Runtime。
- backend 契约无 uplink；steer/uplink 场景未接入。也没有 SSE 端点：
  该前端使用 HTTP unary + WS 逻辑流，报告不虚构 SSE。
- 仅验证安装的 Chrome（headless）与 macOS；未验证 Firefox/Safari、桌面壳、
  非根路径挂载。`handleHttp` 默认接收前端根路径，Fastify 挂载子路径时
  调用方需先剥离前缀。
- 运行时用 npm 发布版而非固定 SHA 现场构建；固定 SHA 用于协议/源码研究。
- 隔离门禁只证明指定源文件与 source map 的模块边，不证明运行时网络行为；
  动态 eval、未进入 source map 的代码不在范围内。

## 回滚

- 回到基线：`git reset --hard f7730e53d9c4792007d76a45dc988732e1ce9c7f`
  （丢弃本分支未提交改动），或 `git revert` 本次提交。
- 删除 `apps/web` 与 `vendor/dsh-web` 即完全移除试验；不涉及主仓库、
  根清单、共享状态或全局规则。
- 假后端工作区在 `/tmp/helmharness-frontend-fake-<pid>`，fixture dispose 时删除。

## 可复用工程建议

1. 用 AST 而不是 regex 检查模块边：side-effect import、export-from、动态
   import 和 require 都要覆盖；用临时副本注入违规做负例，否则门禁可能“永远绿”。
2. 外部 JSON（RPC、mux、package.json、source map、host log）全部走 Zod；
   递归 `JsonValue` 可以承载 fixture，但不能替代业务具名类型。
3. 传输与 fixture 分离：transport 只认 Backend 契约；fixture 不进入生产路径。
   Backend 的 payload 由每个方法自己解析，transport 不解释业务字段。
4. HTTP 与 WS 共用同一准入函数；WS 拒绝要发生在 upgrade 之前，不要只依赖
   应用层鉴权。
5. 品牌优先用公开 slot（`sidebar.brand.mark/name`）；不要把文本或 logo
   写进 node_modules，也不要为了标识重画整个界面。
6. 单资源 combo、snapshot 线包络、assistant revision 连续、durable settlement
   先于 end，这些协议细节比“端口通”更容易让真实前端假绿。
