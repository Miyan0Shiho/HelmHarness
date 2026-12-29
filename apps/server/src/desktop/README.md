# macOS 桌面工具模块

本目录只承载 macOS 桌面能力的服务端适配：一个会话拥有一个 helper 连接和一个
`ToolRegistry`。运行时仍由 `@helmharness/runtime` 统一负责回合、审批、取消和结果
持久化；这里不自建 Agent 执行循环，也不依赖 DSH Host/agent/LLM 内核。

## 选型：复用成熟独立 helper，而不是薄 Swift 替身

比较过两条路：

1. 写一个只实现“点一下/打一段字”的薄 Swift 可执行文件；
2. 选择性 vendor 成熟的独立原生 helper。

选择第 2 条。桌面能力真正困难的是 AX 树遍历与失效处理、窗口所有权/几何校验、
按进程投递输入、按住键鼠的清理、取消与超时的部分副作用，以及 macOS TCC 归属；
这些在成熟 helper 中已经实现并有独立测试。自行重写键鼠投递只会得到更脆的替身。

来源与许可见 `vendor/macos-desktop/NOTICE.md` 与 `upstream.json`：固定本地来源
`4b399c39a6d1479cd84ca591b4d7c88e24d38a96`，其中 adapted 输入/AX 行为来自
`trycua/cua` cua-driver（MIT，`LICENSE.cua-driver` 完整保留）。只 vendor 原生
运行时源码，不含上游测试、图标和打包脚本；没有导入 DSH Host/agent/LLM 代码。

品牌、bundle ID 与运行目录均归 HelmHarness：

- helper：`HelmHarness Desktop Helper.app`
- bundle ID：`com.helmharness.desktop-helper`
- 可执行文件：`helmharness-desktop-native`
- helper socket：`/tmp/helmharness-desktop-<uid>`
- 权限归属是该 helper 自己，不是终端、Node、DSH 或其他应用。

## 集成契约

```ts
import { createDesktopSession } from '../desktop/index.ts';

const desktop = createDesktopSession({
  sessionId,
  workspace,
  artifactsDir,          // 截图落盘目录（建议在会话数据目录下）
  helper: {              // 可选；默认查找 vendor/macos-desktop/bin/darwin-<arch>/
    executablePath: '.../HelmHarness Desktop Helper.app/Contents/MacOS/helmharness-desktop-native',
  },
});
// desktop.tools 实现 ToolRegistry：list / prepare / execute
// 会话结束时必须显式 await desktop.close()
```

- 每个会话一个 `DesktopController`，一个 helper 连接，一个 `DesktopToolRegistry`。
- 正常服务接线应使用应用级 `DesktopManager`（见下节），而不是直接为每个会话创建一个孤立控制器；物理桌面是共享的。
- `prepare` 只做 schema 校验与归一化，不启动 helper、不读桌面。
- `execute` 先校验 `context.sessionId` 属于该 controller，再执行；跨会话调用返回
  `DESKTOP_SESSION_MISMATCH`。
- 工具名、描述与审批要求见 `tools.ts`；所有会改变桌面状态的动作
  `requiresApproval: true`，只读观察不需要。
- 服务关闭顺序由整合方负责：先停止回合，再 `close()`。`close()` 会中止在途动作、
  尝试释放按住键鼠并关闭 helper 连接；释放 RPC 失败或超时也会断开 socket，交给
  helper 的断连清理。`close()` 不返回释放确认；共享 helper 进程在最后一个连接清理后自行退出。


## 应用级协调器（DesktopManager）

多个会话各有一个 `DesktopController`，但它们共享同一块物理 macOS 桌面。单独的控制器无法阻止 A 会话的人类接管后 B 会话继续输入，也无法保证一个会话的 terminal 释放不会越过另一个在途操作。`coordinator.ts` 在控制器之上增加两层应用级约束：

1. **runId 输入租约**：所有 Agent 桌面输入共用一个全局租约。一个 run 首次输入时取得租约；`finishRun(runId)` / `onRunTerminal(runId)` 释放该 run 留下的按键/按钮，清理完成后才允许下一个 run 输入。等待中的 run 有界超时，返回 `DESKTOP_RUN_BUSY`，不会静默排队到无限。
2. **全应用 human 门禁**：任何会话 `take` 都是对整块桌面的接管。协调器先对全部已知会话 `drainForTakeover`，中止并排空在途输入；全部排空后才进入 human。任一 drain 失败则隔离该会话，不宣称已交给人。`release` 要求先对每个 human 会话重新观察权限/应用，失败保持 human；成功后统一开闸。`draining`/`releasing` 期间双方拒绝输入（`DESKTOP_TRANSITION`）。

`releaseHeldInputs()` 只有收到有效的 helper 数组回复才确认成功；正常的空数组表示该
连接没有待释放输入，尚未连接的惰性控制器也直接返回空数组。RPC 错误、超时、断连
或无效回复会抛出 `DESKTOP_OUTCOME_UNKNOWN`（`releaseConfirmed: false`），保留原始
错误信息并断开连接。响应解析与断连处于同一串行队列内，后续已排队输入也不会派发。
对应 controller 标为 `quarantined`，旧 handle 继续拒绝操作；必须调用 `recoverSession`
后重建 handle 才能使用。恢复只处理该会话，不解除全应用 human 门禁。

`finishRun` 在清理未获确认或 controller 已关闭时返回 `released: false`，正常确认的
空数组仍返回 `released: true`。它只处理匹配的 run/session 租约，重复 terminal 不会
释放其他 run 的输入。隔离会话完成断连后，其他健康会话仍按原有租约规则继续工作。

```ts
import { DesktopManager } from './coordinator.ts';

const desktop = new DesktopManager({
  artifactsRoot: join(dataDir, 'desktop-artifacts'),
  defaultWorkspace,
  helper: { /* executablePath/runtimeDirectory, optional */ },
});

// 惰性：只创建控制器与私有 artifact 目录，不启动 helper。
const session = desktop.session({ sessionId, cwd });
// session.tools 实现 ToolRegistry；session.controller 是该会话的控制器。
// session.view() / session.control('take'|'release'|'release_inputs') / session.close()

// service 在运行进入 terminal 时调用；释放 held inputs 和租约。
await desktop.finishRun(runId);      // 或 desktop.onRunTerminal(runId)
// 人类接管也应通过协调器，而不是直接调 controller.takeover。
await desktop.takeover(sessionId, reason);
// 隔离后的显式恢复入口；不需要重启整个服务。
await desktop.recoverSession(sessionId);
// 新会话仍可通过 desktop.session({ sessionId, cwd }) 重新建立。
await desktop.close();
```

- artifact 目录不从 sessionId 直接拼接：`artifactsRoot/<sha256(sessionId) 前 32 位>`，目录权限 0700，截图文件 0600。
- `GET /api/desktop`、`GET /api/sessions/:id/desktop`、`list()`、`prepare()` 和 `state()` 不启动 helper；只有显式权限/控制/输入操作才连接。
- 可选 HTTP 注册：`registerDesktopRoutes(app, desktop, { resolveSession })`（`desktop/http.ts`）。它提供 state、per-session view、control 与 recover；主整合方负责接入 Fastify 和 session store。
- 纯 wire 契约：`apps/web/shared/desktop-contract.ts`（无 Node/React/Runtime 依赖），包含形状、路径和结构校验。

### 协调器测试

```bash
cd apps/server
node --test --test-concurrency=1 tests/desktop-helper-client.test.ts tests/desktop-tools.test.ts tests/desktop-coordinator.test.ts tests/desktop-permissions.test.ts
```

2026-12-06 的受控 fixture 覆盖：跨 session 输入租约互斥、terminal 清理后新 run、全局 human 门禁与 transition 拒绝、drain 失败隔离与 `recoverSession`、tool `release_inputs`、关闭时释放、4 MiB 以上截图准确报错、HTTP 读取不连接 helper。它们使用真实 Unix socket 的 fake helper，不证明真实 Accessibility/Screen Recording 权限已授予，也不替代主整合方的实机验证。

2026-12-09 的增量反例覆盖释放 RPC 报错、超时、断连、非数组/无效条目，及其后的排队
输入、两种取消确认、terminal、显式 `release_inputs`、接管、单会话恢复和关闭失败。
11 个核心反例在修复前失败；关闭失败另核对并发/重复 close 只尝试一次释放，始终断连。
Node 26.14.0 下上述四文件串行 38 项通过，服务端类型检查通过；被测源码为本增量提交。
这些检查只运行 fake helper，不操作原生桌面、不重建 helper，也不调用真实产品 API。

## 权限

Windows 开发机可以用上述命令运行同一套本地协议夹具。只有宿主同时显式传入
`executablePath` 和 `runtimeDirectory` 时，才会在已确认私密的目录中运行自定义协议助手，
通过本机命名管道交换 JSONL。新目录在创建时设置 Windows DACL，只放行当前用户、
SYSTEM 与管理员。已有目录的权限不合要求时拒绝启动，不修改原权限。此路径用于模拟
助手，不提供 Windows 桌面控制。真实 Unix socket 仍要求本用户拥有的 0700 目录。
握手和回复均先按 UTF-8 字节数限定单行长度，完整行和跨块回复适用同一上限。

只读预检 `getCapabilities` 不会弹窗、不会改 TCC、不会打开系统设置：

- Accessibility：AX 树/元素动作/键盘/指针/激活。
- Screen Recording：窗口截图。

未授予时工具返回 `DESKTOP_PERMISSION_DENIED`，并附带精确路径：

- System Settings > Privacy & Security > Accessibility: enable "HelmHarness Desktop Helper".
- System Settings > Privacy & Security > Screen Recording: enable "HelmHarness Desktop Helper".

首次授权步骤：

1. `node scripts/desktop/build-helper.mjs`（默认 ad-hoc 签名；重建后 ad-hoc 身份变化
   可能需要重新授权）。
2. 首次运行 `node scripts/desktop/verify-native.mjs` 或真实会话，让 macOS 记录该
   helper；不要删除 helper 的 TCC 条目。
3. 按上面的路径手动开启两项权限，重启 helper 会话（`desktop_permissions` 会读到新值）。
4. 再次运行 `node scripts/desktop/verify-native.mjs --act`，验证真实窗口观察、
   截图与 fixture 按钮动作。

本模块永不调用 `requestPermission`/`openPermissionSettings`，也不写 TCC 数据库。

## 观察、revision 与过期目标

- `desktop_observe` 返回 `snapshotId`、`revision`、树、元素和窗口。
- 元素动作必须同时携带 `snapshotId` 与 `revision`；坐标动作必须携带 `revision`
  和 `windowId`。
- 新观察、离开/归还控制、截图都会推进 revision。revision 过期时工具在派发前拒绝
  并返回 `DESKTOP_STALE_OBSERVATION`，要求重新观察；不会把旧 elementId 映射到新
  快照后静默重放。
- helper 自身还会校验 app 进程身份、窗口所有权和窗口几何；`STALE_APP`、
  `STALE_SNAPSHOT`、`WINDOW_CHANGED` 等都会映射为同一个“重新观察”错误。

## 控制权与取消

- 控制经过 `agent → draining → human` 与 `human → releasing → agent`，过渡期间拒绝输入。
  `take` 中止并排空所有在途动作；排空超时则关闭连接并报告 quarantined，不宣称已交给人。
  `release` 完成权限和应用列表的重新观察后才接受 Agent 动作，失败保留 human 控制。
- 人持有控制时，只读工具仍可用；所有输入动作返回 `DESKTOP_HUMAN_CONTROL`。
- 取消会发送 `{"type":"cancel","id":...}`。若 helper 在宽限期内确认，结果是
  `DESKTOP_CANCELLED` 且明确标注“可能已部分生效”；若没有确认，结果是
  `DESKTOP_OUTCOME_UNKNOWN`。两种情况都不会自动重试，并会调用
  `releaseHeldInputs`，把确认释放到的键/按钮附在错误 details 中。释放失败时结果为
  `DESKTOP_OUTCOME_UNKNOWN`，附带 `releaseConfirmed: false`、原中断错误和释放错误，
  关闭并隔离该会话，不能用空数组表示已释放。
- 超时同样按“可能已部分生效”处理；先观察，再决定下一步。

## 资源上限

- AX：默认 800 元素/30 层，最大 2000/60；树文本截断 200k 字符。
- 文本：20,000 字节；按键名 50 字符；修饰键最多 6 个。
- 点击 hold 0–5000ms；拖拽 1–5000ms、1–240 步；滚动每轴 -10..10 且至少一轴非零。
- helper 响应上限 32MiB；截图工具上限 16MiB，写入 0600 PNG。
- helper 请求 1MiB；单操作默认 30s，截图 20s。

## 截图语义

`desktop_screenshot` 返回 PNG 路径、字节数、像素尺寸、窗口点尺寸和 sha256；4 MiB内
附带 canonical image block，文本回退不含base64。超过内联上限时保留文件并明确报错说明
没有附图。实际模型是否消费图片取决于Provider声明的视觉能力；本地fixture不证明真实模型已看图。

## 构建、测试与真实入口

```bash
# 1. 构建并签名 helper（需要 Xcode Command Line Tools / Swift 6）
node scripts/desktop/build-helper.mjs

# 2. 只读 helper 冒烟（不请求权限）
node scripts/desktop/smoke.mjs

# 3. 单元/协议测试（不需要真实权限；低资源机器串行执行文件）
node --test --test-concurrency=1 apps/server/tests/desktop-helper-client.test.ts apps/server/tests/desktop-tools.test.ts

# 4. 可 review 的真实本机入口：只启动 HelmHarness 自己的 fixture app
node scripts/desktop/verify-native.mjs
node scripts/desktop/verify-native.mjs --act   # 授权后验证截图与元素动作
```

fixture 是 `scripts/desktop/fixture/DesktopFixtureApp.swift` 构建的一个真实窗口
应用（bundle ID `com.helmharness.desktop-fixture`），只用于验证，不操作任何用户
应用或文档。

## 已验证与未验证

2026-12-09 在主源码 `e58d3f6` 上复验，使用原已签名 helper，不重建或重新签名：

- helper 自己的 Accessibility / Screen Recording 均为 true；
- 只启动项目自建 fixture，核对 PID、可见窗口与 AX，按钮 0→1；
- 自有窗口截图为 1040×776，文字写入同时由真实状态文件与 AX 回读，Return 计数 0→1；
- 通过生产 `DesktopController` 按住键、长按指针后取消，fixture 实际收到各 1 次 keyUp / mouseUp，返回 `DESKTOP_CANCELLED`；
- 截图仅为测试窗口，已人工查看，不据此声称模型读取了图片。

证据：`output/desktop-native/evidence-2026-12-09T07-05-42-584Z.json`。记录绑定
`e58d3f6` 及本次脚本 SHA256 `28eab348f8135e817d17b037189992379a2dde5c7109b57bc1d7913465000802`。
helper SHA256 保持 `8245ac12b4f863d1094ec4e3f81c4e402b16fcad5d4f14ba894081b66e85a9b3`。

前一次在文本框上长按的验收未观察到 mouseUp，保留失败证据
`evidence-2026-12-09T07-04-30-991Z.json`；将测试目标改为同一自有窗口的空白区域后，
同时观察到真实 keyUp / mouseUp。未为此改动原生 helper 或放宽释放断言。

未覆盖其他应用的输入行为、重新签名后的 TCC 授权迁移。两者不由自有 fixture 的通过推断。

## 明确边界

- 不自动修改 TCC/全局权限，不弹权限请求，不抢焦点。
- 不操作用户现有编辑器/文档；fixture 验证只针对自己创建的应用。
- 不把浏览器能力当桌面能力，也不把截图路径当成“已看图”。
- 不重放外部动作；部分输入后的未知结果如实报告。
