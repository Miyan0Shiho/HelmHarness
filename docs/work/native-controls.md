# 原生审批与设置（native-controls）

更新：2026-12-03。工作树 `native-controls`，分支 `codex/native-controls`，已 `git merge --ff-only` 到主分支 HEAD `9bf91b68a23f92165a76daa8ec2cffbebe07c74b`（含 `08c868d4` 的 waterfall/reason 后端更新）。本文件记录前端实现、原生挂载契约、后端接口需要、验证证据与待审建议。主工作区 / 用户全局配置未改。

## 范围与结论

本轮只做审批与设置的原生化，不扩展文件树、审查、终端或浏览器。旧 `shell.overlay` 控制面板、重复审批/设置和常驻“Harness 控制”按钮已移除；停止使用原生 composer stop 并新增会话 header 停止入口，压缩在会话 header utilities，创建工作目录在 header leading 的原生 Modal；审批使用发布包 `@deepseek-ai/dsh-client-ui-approval` 的原生 composer 卡，设置进入发布包 `@deepseek-ai/dsh-client-ui-settings-general` 的原生设置导航/页面。数据仍走冻结 REST；没有新造浮窗冒充原生。

受控浏览器验收已通过，覆盖原生审批显示/批准/拒绝/待审取消/跨会话/重连重发/审批时无 tool-call 的 REST 详情、设置保存/清除/origin 变更后 key 失效提示、虚构 key 不泄漏、390 宽长内容独立滚动、normal 无 key 窄屏引导，以及压缩通知的本次 id 过滤、历史重放抑制和 HTTP 返回前竞态。真实生产服务+SQLite+工具验收仍由主 Codex 独立完成，本轮没有读取真实 key、没有请求产品模型或余额。

## 原生挂载契约

- `@deepseek-ai/dsh-client-ui-settings` 是设置域基础包（配置表单、槽类型、`configForms`），不是容器。
- `@deepseek-ai/dsh-client-ui-settings-general` 才是真正的设置容器/壳：占用 `sidebar.settings`，渲染设置导航、面板、General，并声明 `settings.section` / `settings.notice` 等槽。
- `@deepseek-ai/dsh-client-ui-settings-shell` 是 shell 命令超时/输出上限的设置页，不是设置容器；本轮没有用它冒充。
- HelmHarness 模型页注册为 `settings.section`：`id=helmharness-models`，`order=20`，label `HelmHarness 模型`。无 key 引导注册为 `settings.notice`，点击直接 `openSettings('helmharness-models')`。
- 设置壳的挂载受 `remoteAccess.whenAccess('settings/describe')` 门控。产品 index 的 boot injection 现在是保守的 `window.__DSH_REMOTE_ACCESS__={type:'baseline',owner:false,grants:[]}`，**不再伪造 owner**；设置壳和受控动作必须等待 Host 的 `remoteAccess/follow` 授权 baseline 后才挂载。fixture 返回 `owner:false` + 有效 grants：global `settings/describe`、session `session/prompt`/`session/cancel`/`fileUploads/upload`、workspace `session/create`；未实现 rename/delete/pin/fork 不授权，UI 不显示这些动作。将来 owner 不应被当作工具权限，授权看 grants。

## 前端实现

修改文件：

- `apps/web/package.json` / `apps/web/pnpm-lock.yaml`：新增 `@deepseek-ai/dsh-client-ui-approval` 与 `@deepseek-ai/dsh-client-ui-settings-general`，版本 `0.2.3-alpha.2`，保留 MIT 许可。
- `apps/web/server/boot-graph.ts`：两行发布包加入 boot graph（29 个 npm 行 + 2 个本地插件）；注入保守 `owner:false,grants:[]` 基线，等待真实 `remoteAccess/follow` 授权。
- `apps/web/src/production/client.tsx`：本地插件改为原生控件集合：
  - `settings.section`：HelmHarness 模型页，origin/key/model/effort/context/output，key 只写不回显，保存/清除走 `PUT /api/settings`。
  - `settings.notice`：无 key 时在原生设置入口上方显示引导；保存/清除后通过窗口事件即时刷新。
  - `conversation.approval.detail`（`priority: -1`）：覆盖 ui-chat 默认的“只显示 command”详情。**主数据源是审批所属 sessionId + callId 的 `GET /api/sessions/:id` → `approvals[].input`**，因为 Runtime 在 tool.started 之前请求审批；chat `tool/call` 只作为有效兜底。加载/失败/abort/切会话均有状态，不拿当前选中会话代替审批所属会话。
  - 会话 SSE 先 `getSession` 取可选 `lastSeq`，再 `new EventSource(streamPath(sessionId, lastSeq ?? 0))`；fixture 未提供 lastSeq 时仍从 0 补流，compactionId 过滤保证不误报。
  - `conversation.session.header.utilities`：`停止`（运行时可见，调用 `POST /api/sessions/:id/cancel`，同时撤回待审批）与 `压缩`（调用 `POST /api/sessions/:id/compact`，仅对本次返回的 compactionId 显示通知）。
  - `conversation.header.leading`：`新建会话…` 打开原生 `Modal`，填写工作目录（cwd）与可选标题，调用 `POST /api/sessions` 后通过 `ctx.uiWorkspace.openSession` 打开。
  - `conversation.input.dock`（≤767px、normal 无 key、非 demo）：从 `settings.notice` 捕获设置壳的 `openSettings`，在原生 composer dock 显示“尚未配置模型 · 打开设置”。宽屏仍用 `settings.notice`，不重复入口，不加浮层。
- `apps/web/server/fixture-backend.ts`：测试用 DSH wire fixture 增加 `$events` 的 waterfall 请求/取消/重发、`$events/result` 解析、`tool/call` 种子与 `tool/result` 收尾；`remoteAccess/follow` 返回 `owner:false` + 当前 session/workspace 的最小有效 grants，并在新 session/workspace 时发 upsert。这是 fixture，不是生产 runtime。
- `apps/web/server/production-rest-fixture.ts`：受控 REST fixture 在创建会话时发出原生 `approval/request` waterfall，审批时**不**创建 tool-call，批准后才补 tool-call/result；含长 content、同步完成、历史 compaction 重放、origin 变更清 key 与 normal no-key 模式。
- `apps/web/server/fake-host.ts`：`HELM_FAKE_MODE=normal` 让受控 fixture 报告 normal、未配置服务，用于窄屏无 key 路径；仍是 fixture。
- `apps/web/src/production/api.ts`：`SessionView` 增加可选 `lastSeq`，存在时 SSE 从该 cursor 接流。
- `apps/web/tests/control-plane.ts`：原生控件验收扩展为 demo + normal 无 key 两个 fixture 实例、REST 审批详情、长内容 390、origin 变更、压缩重放/竞态。
- `vendor/dsh-web/README.md` / `vendor/dsh-web/package-set.json`：更新包集、本地插件用途和“原生审批已接线”的说明。

## 本轮四项缺陷修正

1. **审批详情不再依赖 chat tool-call。** `ApprovalDetail` 从卡自身 session 范围的 `sessionId` + `callId` 读取 REST `approvals[].input`；有 loading、错误、取消、切会话 abort。若 REST 数据暂缺，先使用 chat tool-call 的实际参数兜底；两者都没有才返回 null，不遮蔽原生空详情。保留 path/content/完整 JSON、每个字段的 byte 数，单个长字段独立滚动。fixture 已改为审批时**不**写入 `tool/call`，批准后才在 settle 阶段补上 tool-call/result，匹配 Runtime 时序。
2. **压缩通知只属于本次请求。** 点击压缩时先进入 pending buffer；SSE 的 `compaction.*` 事件只有在 HTTP 返回并给出该 compactionId 后才显示；返回前的完成事件按 compactionId 缓存，返回后匹配显示。切换会话清空 expected/buffer/notice；打开或刷新已压缩会话时历史 compaction 事件重放被忽略。fixture 增加同步完成（事件先于 HTTP 返回）和 stream 历史重放两条路径。
3. **origin 变更导致 key 失效的提示。** 保存响应 `hasApiKey` 从 true 变 false 且 origin 改变时，显示“服务地址已更改，原 API key 已失效，请重新填写 API key”；key 输入清空，不进入 DOM。标签统一为中文（服务地址/推理强度/上下文窗口/最大输出 token），API key 保留必要英文并标“只写不回显”。`credentialSource` 按 `apps/server/src/settings.ts` 实际枚举 `none | environment | saved` 处理，分别显示“未配置 / 已保存 · 环境变量 / 已保存 · 本机”。fixture 按同等语义在 origin 变更且未提交新 key 时清空凭据。
4. **窄屏 normal 无 key 引导。** 上游 `settings.notice` 在 sidebar rail/窄屏隐藏；本地插件在 `conversation.input.dock` 注册窄屏提示，只在 ≤767px、`info.configured=false` 且非 demo 时出现。它使用从 `settings.notice` 捕获的原生设置壳 `openSettings`，点击直接打开 HelmHarness 模型页；宽屏不重复入口。受控 demo 仍标 demo，不显示“未配置不可用”。

## 后端契约（主分支 9bf91b6 已含 08c868d4，本分支 fixture 对齐）

主分支更新：生产 `main` 显式 `approvalTransport=waterfall`，native reason 含完整 JSON 工具输入；20 项 wire 测试通过。本分支已 ff 到 `9bf91b6`，真实服务+SQLite+工具验收由主独立完成。

1. `remoteAccess/follow`（stream）：主后端返回 `{ type: 'baseline', owner: false, grants: [...] }`，明确 global `settings/describe` 与已实现的 session/workspace 动作；随后保持不结束并发送 upsert/remove。产品 index 只注入 `owner:false,grants:[]`，不伪造 owner。fixture 已按此实现。
2. 审批 waterfall（Stream `$events`）：
   - 请求：`{ type: 'waterfall', event: 'approval/request', eventId, agentId: <sessionId>, request: { toolName, callId, reason } }`。
   - 回答：RPC `$events/result`，参数 `{ args: { clientId, eventId, outcome: { kind: 'result', value: 'allowed-once' | 'rejected' } } }`。
   - 只有显式 `result value='allowed-once'` 或 `value='rejected'` 才结算；`next`、框架 `rejected`、空 result 只表示未接管或视图离开，保持 pending，不能当成用户拒绝。fixture 已按此语义实现（非终态保留 pending，重连再投递）。
   - 新 `$events` client 建立时必须重发未决请求（事件 id 可重新生成；旧 id 收到结果应当被忽略或取消）。
   - 取消：向已投递 client 发 `{ type: 'cancel', eventId }`；会话停止/取消时必须撤回待审批。
   - `callId` 必须是持久化 toolCallId，前端才能关联会话 `tool/call` 渲染完整输入。
   - `reason` 建议带完整可读工具输入（path/command/content）；即使详情渲染失败，原生卡标题仍可读。
3. `settings/describe` 现有 `{ writable:false, hasDocument:false, namespaces:[] }` 足够；不需要 DSH settings 文档/凭据接口。
4. **主后端给 `GET SessionView` 增加 `lastSeq: number`**（持久 journal 当前 cursor，需在读取 history snapshot 前取，避免遗漏并发新事件）。前端已先 `getSession` 取该 cursor，再 `new EventSource(streamPath(sessionId, lastSeq))` 补流；fixture 旧实现没有该字段时默认 0。compactionId 通知守卫保留。

## 验证与证据

命令：

```bash
cd apps/web
pnpm verify
```

`verify` 顺序：esbuild 插件构建、`tsc --noEmit`、`check-isolation`、`isolation-negative`、`tests/e2e.ts`、`tests/control-plane.ts`。本轮实际通过；既有流式/停止 e2e 未回归，原生控件验收通过并写出：

- `apps/web/test-results/product-web/control-evidence.json`
- `native-settings.png`、`native-approval.png`、`native-approval-long-390.png`、`native-settings-390.png`、`native-no-key-prompt-390.png`、`native-no-key-390.png`
- `control-trace.zip`、`control-host.jsonl`、`control-normal-host.jsonl`（两个 fixture 日志，不是真实服务日志）

断言覆盖：产品 index 注入 `owner:false,grants:[]` 且不含 `owner:true`；普通页面不会自动打开设置；fixture 的授权 baseline 后原生设置才出现，workspace `session/create` grant 让原生 New Session 保持可用；原生设置导航、无 key 引导、保存/清除、origin 变更后 key 失效提示且虚构 key 不进入 DOM、审批详情来自 REST approvals[].input（审批时无 tool-call）、长内容完整且独立滚动、批准一次/拒绝、跨会话待审、reload 后重发、待审取消、压缩检查点、历史 compaction 重放不弹假通知、事件先于 HTTP 返回的竞态、390 宽无横向溢出、normal 无 key 390 提示可打开 HelmHarness 设置页、0 console/page error。demo 模式明确标“受控模式 · demo”；normal 无 key 路径使用独立受控 fixture 实例模拟，不冒充真实服务。

另做了一次受控生产入口 smoke：`HELMHARNESS_DEMO=1`、临时数据目录与临时端口（45999）启动真实生产入口，页面可打开，原生设置导航可进入 HelmHarness 模型页；没有读取真实 key，也没有发送模型请求。该 smoke 观察到一条既有 `sessionStatus/follow` 未实现引起的 console error，与本轮控件改动无关；生产审批 waterfall 已由主分支 08c868d4 切换，本分支未合并，真实服务验收仍由主完成。

## 已知缺口

- 本分支已 ff 到 `9bf91b6`；本轮 fixture 只证明前端契约与受控行为，不替代真实服务+SQLite+工具验收。
- `SessionView.lastSeq` 由主后端本轮补充；本分支 fixture 仍未提供该字段，前端默认 0 并依赖 compactionId 过滤。真实 cursor 补流由主服务验收。
- 产品 index 已是保守 `owner:false,grants:[]`；真实设置挂载依赖主后端实现 `remoteAccess/follow` 的有效 grants（global `settings/describe` 等）。fixture 已提供同类 baseline + upsert，真实服务结果由主验收。
- 设置页当前是 HelmHarness 自有的 REST 模型页，不复刻上游账户/计费/凭据 onboarding；这是有意范围。
- 设置页中文文案直接写在本地插件中，未接上游 locale 字典；如需多语言应补 `ctx.locale.register`。
- 原生设置壳还带出 General（语言/外观/版本等）；其上游配置表单在 `settings/describe` 为空时只读，不影响 HelmHarness 模型页。
- normal 无 key 窄屏路径是受控 fixture（`HELM_FAKE_MODE=normal`），不是真实生产服务；真实 key 从未读取。

## 回滚

- 前端插件行为集中在 `apps/web/src/production/client.tsx`；回退该文件并删除 boot graph 中 `ui-approval` / `ui-settings-general` 两行即可恢复旧发布包集合。
- `apps/web/package.json` 与 `apps/web/pnpm-lock.yaml` 同步回退；不要动根清单/锁。
- 受控 fixture 改动只在 `apps/web/server/fixture-backend.ts`、`production-rest-fixture.ts` 与 `tests/control-plane.ts`，不影响生产 runtime。
- 旧 overlay 已删除，若需短期回退可取本分支父提交 `35a266e` 的 `client.tsx` 与测试，但需重新引入旧 REST 审批路径。

## 工程建议（待主 Codex 审阅）

1. 把 `approval/request` 的跨重连重发做成后端明确不变量，并用 wire 级测试验证：新连接收到同一 pending、旧 eventId 结果被拒绝、cancel 后迟到的结果被丢弃。fixture 已有可复用路径。
2. 后端要有一个“审批已投递 client”集合，不能广播给任意 `$events` 连接；本次 fixture 只做单用户简化，生产应保留 owner/资源校验。
3. `reason` 与 `conversation.approval.detail` 双保险：后端 reason 仍应包含关键输入，前端详情只是增强；不要把授权判断放进 reason 文案。审批详情应始终以 sessionId+callId 的 REST approval 为准，chat tool-call 只作兜底；若后端未来改变审批时机，仍需保持 callId 与 approval input 同源。
4. 产品 index 只注入保守 `owner:false,grants:[]`，绝不伪造 owner；真实能力由 Host 的 `remoteAccess/follow` grants 决定。fixture 的 grants 只覆盖实际实现的动作，避免 UI 显示未实现的 rename/delete/pin/fork。
5. `conversation.approval.detail` 的 `priority: -1` 是发布包单槽遮蔽机制，不是 fork；升级 `ui-approval` / `ui-chat` 时需重新核对槽契约、slot 是否仍带 sessionId 以及 `ToolCallBlock` 形状。
6. 窄屏下原生设置侧栏入口会隐藏。当前本地插件通过 `conversation.input.dock` 提供 normal 无 key 提示，并从 `settings.notice` 捕获设置壳 `openSettings`；这是 slot owner 提供的正式动作，不是 DOM/快捷键 hack。若上游未来提供更合适的 composer 入口，应优先迁移。
7. 文档/包集计数随发布包变化更新；`vendor/dsh-web/package-set.json` 与 README 已加两包，后续升级需重新核对 integrity 与字体许可。
8. `SessionView.lastSeq` 由主后端补齐后，建议用 wire 测试锁定“在 history snapshot 前取 cursor、随后只补增量、打开已压缩会话不重放旧 compaction 事件”；前端已先 getSession 再 EventSource(lastSeq)，fixture 缺失时回退 0。
9. 从 slot owner 捕获设置打开动作时不要直接把函数传给 `useState`/状态 setter：React 会把函数当 lazy initializer/updater 调用，导致打开设置面板。本轮已用 `useState(() => opener)` / `setValue(() => opener)` 修正，并用“首屏不自动打开设置”的浏览器断言排查。
