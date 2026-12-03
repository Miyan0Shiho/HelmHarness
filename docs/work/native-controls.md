# 原生审批与设置（native-controls）

> 本文主体是前端分支13d7fe9/e31d30f交付时的记录；其中“主后端待接”的条目保留历史语境。主线已补齐owner访问快照、会话阅读投影、原生审批重连语义和会话header压缩生命周期，并用真实服务/SQLite/文件工具完成整合验收。当前版本与最终证据以[工作状态](current.md)为准。

更新：2026-12-03。工作树 `native-controls`，分支 `codex/native-controls`，干净基线 `35a266e`。本文件记录前端实现、原生挂载契约、后端接口需要、验证证据与待审建议。主工作区 / 用户全局配置未改。

## 范围与结论

本轮只做审批与设置的原生化，不扩展文件树、审查、终端或浏览器。旧 `shell.overlay` 控制面板、重复审批/设置和常驻“Harness 控制”按钮已移除；停止使用原生 composer stop 并新增会话 header 停止入口，压缩在会话 header utilities，创建工作目录在 header leading 的原生 Modal；审批使用发布包 `@deepseek-ai/dsh-client-ui-approval` 的原生 composer 卡，设置进入发布包 `@deepseek-ai/dsh-client-ui-settings-general` 的原生设置导航/页面。数据仍走冻结 REST；没有新造浮窗冒充原生。

受控浏览器验收已通过，覆盖原生审批显示/批准/拒绝/待审取消/跨会话/重连重发，设置保存/清除、虚构 key 不泄漏、390 宽，以及压缩检查点。真实生产后端与真实服务验收仍由主 Codex 完成，本轮没有读取真实 key、没有请求产品模型或余额。

## 原生挂载契约

- `@deepseek-ai/dsh-client-ui-settings` 是设置域基础包（配置表单、槽类型、`configForms`），不是容器。
- `@deepseek-ai/dsh-client-ui-settings-general` 才是真正的设置容器/壳：占用 `sidebar.settings`，渲染设置导航、面板、General，并声明 `settings.section` / `settings.notice` 等槽。
- `@deepseek-ai/dsh-client-ui-settings-shell` 是 shell 命令超时/输出上限的设置页，不是设置容器；本轮没有用它冒充。
- HelmHarness 模型页注册为 `settings.section`：`id=helmharness-models`，`order=20`，label `HelmHarness 模型`。无 key 引导注册为 `settings.notice`，点击直接 `openSettings('helmharness-models')`。
- 设置壳的挂载受 `remoteAccess.whenAccess('settings/describe')` 门控。本机单用户 Host 在 boot injection 注入 `window.__DSH_REMOTE_ACCESS__={type:'baseline',owner:true}`（与上游 Host 的 owner baseline 相同）。发布包 `dsh-api-remote-access` 仍会打开 `remoteAccess/follow` 快照流；生产后端需要返回 owner baseline，否则 owner 答案虽由注入兜底，流失败会留下 console error。

## 前端实现

修改文件：

- `apps/web/package.json` / `apps/web/pnpm-lock.yaml`：新增 `@deepseek-ai/dsh-client-ui-approval` 与 `@deepseek-ai/dsh-client-ui-settings-general`，版本 `0.2.3-alpha.2`，保留 MIT 许可。
- `apps/web/server/boot-graph.ts`：两行发布包加入 boot graph（29 个 npm 行 + 2 个本地插件）；注入 owner 访问基线。
- `apps/web/src/production/client.tsx`：本地插件改为原生控件集合：
  - `settings.section`：HelmHarness 模型页，origin/key/model/effort/context/output，key 只写不回显，保存/清除走 `PUT /api/settings`。
  - `settings.notice`：无 key 时在原生设置入口上方显示引导；保存/清除后通过窗口事件即时刷新。
  - `conversation.approval.detail`（`priority: -1`）：覆盖 ui-chat 默认的“只显示 command”详情，从当前会话 `tool/call` 参数渲染工具名与完整 JSON 字段（path/content 等）。
  - `conversation.session.header.utilities`：`停止`（运行时可见，调用 `POST /api/sessions/:id/cancel`，同时撤回待审批）与 `压缩`（调用 `POST /api/sessions/:id/compact`，成功后显示“已压缩”）。
  - `conversation.header.leading`：`新建会话…` 打开原生 `Modal`，填写工作目录（cwd）与可选标题，调用 `POST /api/sessions` 后通过 `ctx.uiWorkspace.openSession` 打开。
- `apps/web/server/fixture-backend.ts`：测试用 DSH wire fixture 增加 `$events` 的 waterfall 请求/取消/重发、`$events/result` 解析、`tool/call` 种子与 `tool/result` 收尾；这是 fixture，不是生产 runtime。
- `apps/web/server/production-rest-fixture.ts`：受控 REST fixture 在创建会话时同时发出原生 `approval/request` waterfall，并把 `$events/result` 的批准/拒绝映射回 REST 会话；默认未配置 key，便于验证无 key 引导。
- `apps/web/tests/control-plane.ts`：旧 overlay 验收改为原生控件验收。
- `vendor/dsh-web/README.md` / `vendor/dsh-web/package-set.json`：更新包集、本地插件用途和“原生审批已接线”的说明。

## 后端契约（主分支 08c868d4 已实现，本分支 fixture 对齐）

主分支更新：生产 `main` 显式 `approvalTransport=waterfall`，native reason 含完整 JSON 工具输入；20 项 wire 测试通过。本分支不合并主分支，只按冻结接口继续，真实服务+SQLite+工具验收由主独立完成。

1. `remoteAccess/follow`（stream）：首帧 `{ type: 'baseline', owner: true }`，随后保持不结束；或至少以 owner baseline 正常结束。否则设置壳的 `whenAccess` 依赖的流会报错。
2. 审批 waterfall（Stream `$events`）：
   - 请求：`{ type: 'waterfall', event: 'approval/request', eventId, agentId: <sessionId>, request: { toolName, callId, reason } }`。
   - 回答：RPC `$events/result`，参数 `{ args: { clientId, eventId, outcome: { kind: 'result', value: 'allowed-once' | 'rejected' } } }`。
   - 只有显式 `result value='allowed-once'` 或 `value='rejected'` 才结算；`next`、框架 `rejected`、空 result 只表示未接管或视图离开，保持 pending，不能当成用户拒绝。fixture 已按此语义实现（非终态保留 pending，重连再投递）。
   - 新 `$events` client 建立时必须重发未决请求（事件 id 可重新生成；旧 id 收到结果应当被忽略或取消）。
   - 取消：向已投递 client 发 `{ type: 'cancel', eventId }`；会话停止/取消时必须撤回待审批。
   - `callId` 必须是持久化 toolCallId，前端才能关联会话 `tool/call` 渲染完整输入。
   - `reason` 建议带完整可读工具输入（path/command/content）；即使详情渲染失败，原生卡标题仍可读。
3. `settings/describe` 现有 `{ writable:false, hasDocument:false, namespaces:[] }` 足够；不需要 DSH settings 文档/凭据接口。

## 验证与证据

命令：

```bash
cd apps/web
pnpm verify
```

`verify` 顺序：esbuild 插件构建、`tsc --noEmit`、`check-isolation`、`isolation-negative`、`tests/e2e.ts`、`tests/control-plane.ts`。本轮实际通过；既有流式/停止 e2e 未回归，原生控件验收通过并写出：

- `apps/web/test-results/product-web/control-evidence.json`
- `native-settings.png`、`native-approval.png`、`native-approval-390.png`、`native-settings-390.png`
- `control-trace.zip`、`control-host.jsonl`（fixture 日志，不是真实服务日志）

断言覆盖：原生设置导航、无 key 引导、保存/清除且虚构 key 不进入 DOM、原生审批卡完整 path/content、批准一次/拒绝、跨会话待审、reload 后重发、待审取消、压缩检查点、390 宽无横向溢出、0 console/page error。fixture 明确标记“受控模式 · demo”，与真实服务区分。

另做了一次受控生产入口 smoke：`HELMHARNESS_DEMO=1`、临时数据目录与临时端口（45999）启动真实生产入口，页面可打开，原生设置导航可进入 HelmHarness 模型页；没有读取真实 key，也没有发送模型请求。该 smoke 观察到一条既有 `sessionStatus/follow` 未实现引起的 console error，与本轮控件改动无关；生产审批 waterfall 已由主分支 08c868d4 切换，本分支未合并，真实服务验收仍由主完成。

## 已知缺口

- 本分支未合并主分支 08c868d4；本轮 fixture 只证明前端契约与受控行为，不替代真实服务+SQLite+工具验收。
- `remoteAccess/follow` owner baseline 仍建议主后端确认（本分支靠 boot injection + fixture）；如果主分支已实现，请以真实服务结果为准。
- 设置页当前是 HelmHarness 自有的 REST 模型页，不复刻上游账户/计费/凭据 onboarding；这是有意范围。
- 设置页中文文案直接写在本地插件中，未接上游 locale 字典；如需多语言应补 `ctx.locale.register`。
- 原生设置壳还带出 General（语言/外观/版本等）；其上游配置表单在 `settings/describe` 为空时只读，不影响 HelmHarness 模型页。
- 真实 key 从未读取；生产无 key 行为由受控 fixture 覆盖。

## 回滚

- 前端插件行为集中在 `apps/web/src/production/client.tsx`；回退该文件并删除 boot graph 中 `ui-approval` / `ui-settings-general` 两行即可恢复旧发布包集合。
- `apps/web/package.json` 与 `apps/web/pnpm-lock.yaml` 同步回退；不要动根清单/锁。
- 受控 fixture 改动只在 `apps/web/server/fixture-backend.ts`、`production-rest-fixture.ts` 与 `tests/control-plane.ts`，不影响生产 runtime。
- 旧 overlay 已删除，若需短期回退可取本分支父提交 `35a266e` 的 `client.tsx` 与测试，但需重新引入旧 REST 审批路径。

## 工程建议（待主 Codex 审阅）

1. 把 `approval/request` 的跨重连重发做成后端明确不变量，并用 wire 级测试验证：新连接收到同一 pending、旧 eventId 结果被拒绝、cancel 后迟到的结果被丢弃。fixture 已有可复用路径。
2. 后端要有一个“审批已投递 client”集合，不能广播给任意 `$events` 连接；本次 fixture 只做单用户简化，生产应保留 owner/资源校验。
3. `reason` 与 `conversation.approval.detail` 双保险：后端 reason 仍应包含关键输入，前端详情只是增强；不要把授权判断放进 reason 文案。
4. owner 访问基线应由 Host 注入而不是长期依赖前端 hack；当前 boot injection 是本地单用户 Host 的显式声明，生产后端补 `remoteAccess/follow` 后应保留注入并测试流失败降级。
5. `conversation.approval.detail` 的 `priority: -1` 是发布包单槽遮蔽机制，不是 fork；升级 `ui-approval` / `ui-chat` 时需重新核对槽契约和 `ToolCallBlock` 形状。
6. 窄屏下原生设置侧栏入口会隐藏，设置仍可通过 `Cmd/Ctrl+Alt+,` 原生快捷键到达；验收脚本应使用快捷键而不是寻找隐藏按钮。若要常驻窄屏入口，应由设置壳而不是 HelmHarness 插件提供。
7. 文档/包集计数随发布包变化更新；`vendor/dsh-web/package-set.json` 与 README 已加两包，后续升级需重新核对 integrity 与字体许可。
