# 生产前端接入（product-web）

更新日期：2026-12-03。分支 `codex/product-web`，基线
`17c0a23396554c021b8dbf169339f1982cf10a57`，工作树
`.worktrees/HelmHarness/product-web`。本次提交见 `git log -1`；
回滚点为基线提交。只改 `apps/web/**`、本文件与 `vendor/dsh-web/**`。

## 结论

在真实 `AppWebEntry` 与 DSH 聊天壳上，通过原生 `shell.overlay` slot
接入了一个生产控制面：创建/选择工作目录会话、显示当前 workspace 与模型、
查看具体审批内容并批准一次/拒绝、停止、压缩，以及显式保存 origin/key/
model/effort/context/output。控制面在 390 宽下可用；受控模式有独立标识；
正常路径只调用冻结 REST 契约，不依赖 fixture。

聊天、流式回复、工具卡片仍由 DSH 壳负责；没有重画聊天页、没有启动上游
内核、没有改 node_modules/npm 缓存。工具卡片保留 `ui-tool` client 包；
原生审批 Remote waterfall 涉及宿主执行语义，因此审批控制面走 REST，由
本插件只补控制面。

## 原生接入方式

- `src/production/client.tsx` 导出 Cordis client plugin，注册
  `shell.overlay`（list slot，显式 `id: 'helm-control'`）。没有把交互控件
  放进 `conversation.chat.aside`：实测该 aside 被聊天 viewArea 拦截指针事件，
  不适合作为可点击控制面。
- 创建会话：`POST /api/sessions` → `ctx.sessions.refresh()` →
  `ctx.uiWorkspace.openSession(sessionId)`。安装包中未发现 URL session 路由
  （无 `pushState/replaceState` 或 session pathname 解析），所以使用 native
  Session/Workspace 服务，而不是自行切页。
- 控制面跟随 native active/main-pane binding：`ctx.uiSession.adapter.current`
  的 `getSnapshot/subscribe`，通过 `useSyncExternalStore` 渲染。创建、原生新
  会话、侧栏切换、刷新都以该 binding 为准；没有本地 selected session。
  关闭面板时保留同一订阅，active session 进入 awaiting_approval 时浮层显示
  “待审批 N”入口。没有活动会话时显示“无活动会话”，停止/压缩/审批/刷新禁用。
  若存在多 pane，以该 main/focused binding 为准。
- 控制面不持有 run 状态机：唯一数据源是 `GET /api/sessions/:id` 的
  `activity/approvals/checkpoint` 投影；SSE 事件只触发一次 120ms debounce
  的投影重读，不直接按事件改本地状态。

## 控制面内容

| 区域 | 行为 |
| --- | --- |
| 会话 | 列出 REST 会话；显示 title/cwd；选择即 native open；输入 cwd/title 创建；原生目录选择器填 cwd |
| 当前会话 | 跟随 native active session；显示 cwd、model、activity（idle/run/compaction）、SSE 连接态；关闭面板仍保留订阅 |
| 审批 | `SessionView.approvals` 的 toolName 与完整 input（命令/路径/文件内容），批准一次/拒绝；关闭面板时浮层显示待审批数量 |
| 运行 | 停止（run 与 compaction 均可取消）、压缩（仅 idle 态可用）、刷新 |
| 设置 | origin/baseUrl、API key（password，只写）、model、effort（low/high/max）、contextWindow、maxOutputTokens；保存设置；清除密钥 |
| 模式 | `/api/info.demo` 为真时面板与浮层按钮旁都显示“受控模式 · demo” |

- API key 从不出现在读取响应中；输入只在组件 state 中存在，保存成功/关闭面板
  后清空，不写 localStorage/sessionStorage，不进入 DOM；E2E 断言保存后 input
  为空且页面内容不含测试 key。
- 不提供 danger-full-access 切换。停止/压缩/清除按钮按投影与凭据状态
  disabled；未支持的动作不渲染。
- 控制面使用 `@deepseek-ai/dsh-client-ui-primitives` 的 Button/Input 与
  `--dsw-alias-*` theme token，没有新建视觉系统。

## REST 映射

| 冻结端点 | 控制面用法 |
| --- | --- |
| `GET /api/info` | 模式标识、model、defaultWorkspace、configured |
| `GET/PUT /api/settings` | 表单加载；PUT provider 部分字段 + apiKey；null 清除、省略保留 |
| `GET /api/sessions` / `POST /api/sessions` | 会话列表 / 创建（cwd、title） |
| `GET /api/sessions/:id` | session/messages/checkpoint/approvals/activity 投影 |
| `POST /api/sessions/:id/cancel` | 停止 |
| `POST /api/sessions/:id/compact` | 压缩；每次点击生成 requestId |
| `POST /api/approvals/:id` | approve/deny 一次 |
| `GET /api/sessions/:id/stream?after=0` | SSE；首连 after=0，事件触发 debounce 重读；EventSource 负责重连 |

`src/production/api.ts` 对所有响应与错误体做 Zod 校验；错误以
`{error:{code,message}}` 展示。没有把 REST 字段映射进 DSH 内部 Session
hook。

## 构建与验证

Node 26.14.0、pnpm 11.7.0，工作目录 `apps/web`：

```bash
export PATH=/Users/liuminxuan/.npm/_npx/467e8368f001f19b/node_modules/node/bin/:$PATH
export PNPM=/opt/homebrew/bin/pnpm

$PNPM install
$PNPM build            # build-plugins + Vite shell
$PNPM verify           # tsc + AST isolation + negative + compat E2E + control fixture
$PNPM test:control     # 单独复跑受控 REST 控制面验收
```

最近一次控制面验收（controlled REST fixture，真实 Chrome）：

- 创建会话并在原生会话视图打开；显示 run/awaiting_approval、cwd、model。
- 待审批 1 条，toolName=`write_file`，input 含
  `/tmp/helmharness-control-e2e/approval-demo.txt` 与文件内容。
- 批准一次后转 idle；拒绝后另一会话转 idle；压缩后出现检查点；
  压缩中点击停止可回到 idle；原生侧栏切换 A/B 后审批与停止作用于当前聊天，
  关闭面板时待审批入口仍可见；原生“新建会话”与页面刷新后控制面仍跟随 active。
- key 保存后 input 清空、页面不含 key；清除后凭据来源 none/未配置。
- 390 宽：面板 366px、右边界 378、横向溢出 0。
- 产物：`apps/web/test-results/product-web/control-host.jsonl`、
  `control-evidence.json`、`control-trace.zip`、
  `control-desktop.png`、`control-settings.png`、`control-390.png`。
- 兼容壳验收 `tests/e2e.ts` 仍通过：5 个 text-delta、4 个中间态、
  HTTP/WS 跨站 403；boot rows 29（26 个发布客户端 + ui-tool + 2 个本地插件）。

## 依赖与许可审计

- 运行包保持 `0.2.3-alpha.2` 固定发布源；新增
  `@deepseek-ai/dsh-client-ui-tool@0.2.3-alpha.2`（MIT）用于真实工具卡片。
- 构建新增 `esbuild@0.25.0`（MIT）及 darwin-arm64 可选二进制（MIT）；
  仅用于把本地 client plugin 打成 `window.__ModuleLoader__.load` 工厂。
- 本地插件 2 个：`@helmharness/brand`（侧边栏 slot）与
  `@helmharness/production`（控制面）。均为本仓库新代码，不改上游包。
- `apps/web/pnpm-lock.yaml` 固定新依赖；`vendor/dsh-web/package-set.json`
  新增 ui-tool、本地插件与构建工具条目；上游 MIT/第三方 notices 仍在
  `vendor/dsh-web/`。没有新增 provider SDK 或上游 Host/LLM 运行依赖。2026-12-03 的 `pnpm licenses list` 审计覆盖 295 项：新增包均为 MIT；闭包内唯一非 MIT 条目为 `caniuse-lite` 的 CC-BY-4.0 文本数据（既有传递依赖），未发现 GPL/AGPL/UNKNOWN。

## 仍失败/未整合项

- 生产 service 与 DSH wire 由主负责人整合；本轮浏览器验收使用
  `server/production-rest-fixture.ts`，不是真实服务验收。主 service 必须以
  冻结 REST 契约返回同样的 JSON，并由 DSH wire 让 REST 创建的 session 出现在
  `session/list`，否则 `ctx.sessions.refresh/openSession` 会失败并在面板显示
  错误。
- 原生 DSH 审批 waterfall 未接；审批控制面只走 REST。若主 wire 以后发送
  `approval/request`，需明确避免与 REST 审批重复，或改用 ui-approval。
- `ui-tool` 已加入 boot graph，但 fixture 没有真实 tool/call 事件；真实工具
  卡片需主 DSH wire 发出工具事件后验证。
- SSE 首连 after=0；重连依赖 EventSource `Last-Event-ID` 或服务端按游标重放；
  当前 fixture 只保持连接，不作为重连验收。
- 生产浏览器验收、真实模型调用与真实工具/审批闭环由主负责人完成；本轮
  不调用真实 API、不读取凭据、不改账户/供应商。
- 没有 URL session 路由可绑定；active 依赖 native `uiSession.adapter.current`，
  需主 DSH wire 的 mainView retention 正常（fixture 已验证侧栏切换）。

## 回滚

- `git reset --hard 17c0a23396554c021b8dbf169339f1982cf10a57`，或 revert 本次提交。
- 删除 `apps/web/src/production`、`apps/web/server/production-rest-fixture.ts`、
  `apps/web/tests/control-plane.ts` 并回退 boot graph/package 变更即可移除控制面；
  品牌插件可独立保留。
- 无根依赖/锁、server 或全局设置改动。

## 可复用工程建议

1. DSH list slot 注册必须给 `id`；否则 Cordis 报
   “list slot ... requires options.id”。single slot 不需要。
2. 交互控件优先放 `shell.overlay`，不要假设 `conversation.chat.aside` 可点击；
   实测会被聊天 viewArea 拦截指针。
3. REST 创建 + native 打开需要 `ctx.sessions.refresh()`；
   安装包内没有 URL 路由，不要自己拼 pathname。
4. SSE 只触发投影重读并 debounce；不要在事件里维护 run 状态机或 setInterval
   轮询。
5. write-only key：保存成功立即清空 input；服务端读取视图只给 hasApiKey/
   credentialSource；测试断言页面不含 key。
6. 工具卡片通过 `ui-tool` 的 wire 事件表现；控制面不要复制工具渲染，也不要
   为审批在 server 侧加耦合。
