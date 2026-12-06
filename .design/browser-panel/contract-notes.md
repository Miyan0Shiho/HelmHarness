# 浏览器面板 · 契约改动与后端缺口

日期：2026-12-06。对象：`apps/web/shared/browser-contract.ts`（`browser-panel/v1`）与 UI 实际依赖。

## 本次契约改动

线格式（wire format）未变，`BROWSER_CONTRACT_VERSION` 不升级。

1. **新增 `BrowserActionKind` 类型导出**：`BrowserAction['kind']` 的派生联合，供 UI 与测试标注 pending 动作；纯类型、无运行时字段。
2. **修正 scroll 注释方向**：原注释写“positive deltas reveal content above/left”，与原生 wheel 相反。现明确：`deltaY > 0` 向下滚（露出下方内容），`deltaX > 0` 向右滚；UI 直接转发原生 wheel 值的符号，只按画面缩放比例折算数值，不反转。测试用 `wheel(0, +460)` 断言页面 `scrollY` 增加、fixture 收到的 `deltaY > 0`。

其余字段、路径、错误码、SSE 事件名均保持 `bc8a481` 已提交版本。

## UI 对 Controller/后端的行为假设

- `GET /browser` 返回完整 `BrowserView`；SSE 打开即发一条 `state`，重连后同样如此。
- 每次接受的动作返回 `view`；拒绝返回 `accepted:false + error`，HTTP 状态可非 200；UI 视为终态，不自动重放点击/键盘/滚动。
- 状态 revision 或 pageId 变化后，Controller 必须再发一帧匹配新 revision/pageId 的图片；UI 在新帧到达前禁用人类输入（新鲜度按本地收帧时间判断，不依赖服务器时钟）。
- 帧必须是合法 base64 的 JPEG/PNG，宽高等于当前 `viewport`；UI 不渲染页面 HTML、不使用 iframe。
- 人类输入只在 `control === 'human'`；`transitioning` 时双方动作都应拒绝。UI 在 transitioning 时禁用输入并等待新状态与新帧。
- `start` 与 `close` 不带 revision，需幂等；UI 可能在启动失败后重复点“重新启动”。
- 帧刷新不应自行 bump revision；revision 只表达状态变化，否则点击会因 revision 不匹配被拒绝。

## 需要 browsercore/主整合补齐的缺口（不阻塞 UI fixture 验收）

| 缺口 | UI 当前行为 | 建议 |
| --- | --- | --- |
| `BrowserView` 没有 `canGoBack` / `canGoForward` | 人类控制时后退/前进始终可点；到边界时只能由后端 no-op 或拒绝 | v1 兼容地增加可选布尔字段；未提供时 UI 保持现状 |
| 没有 hover / drag / pointermove 动作 | 只支持在坐标点击（含右键、中键、`clickCount`），不支持拖拽与悬停菜单 | 若真实网页任务需要拖拽，增补 pointer-move/drag 动作并升级小版本 |
| 没有 viewport 协商或 resize 动作 | UI 按 contain 缩放固定 viewport，宽屏页面在 648px 侧栏中只占约 57% 高度（1024×700 时） | 由 Controller 按面板尺寸设定视口，或后续增加 resize；不裁切画面 |
| 页签没有 loading / favicon / audible 状态 | 页签只显示标题，空标题回退到 URL host | 需要时增加可选 tab 字段，UI 再显示加载态 |
| 没有显式 stream resume / Last-Event-ID | 重连由 EventSource 自动完成，依赖服务端重发 state 和最新一帧 | Controller 保持“打开即发 state，必要时补最新帧” |
| 没有独立 stop；只有 close | UI 目前不发送 close，关闭由 DSH 原生页签承担 | 若需“停止但保留面板”，复用 close 或新增 stop；UI 需补入口 |
| 动作拒绝只有通用 code + message | 状态栏显示 message；stale 时触发一次 GET 刷新，不重放 | Controller 对可恢复失败给出准确 code；UI 不编造重试 |

## 仍需主整合验证

- 真实 `BrowserController`（非 fixture）的同实例 Chromium、真实登录态、页面导航后的帧节奏。
- 真实 OS 输入法（测试只模拟 composition 事件序列，见 evidence）。
- 深色主题、触屏/触摸板手势、1200px 宽侧栏。
