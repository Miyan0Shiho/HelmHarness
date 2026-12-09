# 应用内浏览器面板（UI）

浏览器面板是 DSH 原生右侧栏的一个本地客户端插件，只负责显示受控页面帧、转发人类输入和呈现状态；它不启动 Chromium、不访问远程网页 DOM，也不使用 iframe。

## 入口

- `client.tsx`：注册 `helmharness-browser` 页签类型、guide 入口、正文与标题 slot；按 `sessionId` 重挂载，防止切换会话时残留旧面板。
- `BrowserPanel.tsx`：面板布局、取景框、接管/交还、地址/页签/历史、鼠标/键盘/IME/滚动桥、空态/启动/失败/重连。
- `use-browser-session.ts`：GET 快照 + SSE `state`/`frame`、串行动作队列、stale 刷新、本地收帧新鲜度门槛。
- `browser-api.ts`：纯 fetch 客户端；失败即终态，不自动重试输入。
- `browser-ui.ts`：可单测的纯映射（坐标、缩放、地址、文案）。
- `styles.ts`：注入式样式，使用 DSH 主题变量；无 CSS loader。

权威线格式在 [`../../shared/browser-contract.ts`](../../shared/browser-contract.ts)，改动与后端缺口见 [`.design/browser-panel/contract-notes.md`](../../../../.design/browser-panel/contract-notes.md)。

## 行为约定

- 只渲染通过契约校验的 JPEG/PNG 帧；帧必须匹配当前 Session、pageId、revision、viewport。
- 人类输入只在 `status=ready && control=human` 且已收到当前 revision 的新帧时启用；transitioning 时禁用并等待新状态/新帧。
- 任何动作被拒绝都不自动重放；stale 错误只触发一次状态刷新。
- 点击坐标从取景框映射回页面 CSS 像素；滚轮符号保持原生方向，数值按取景框缩放折算。
- “适应”显示全页概览；“100%”按页面 CSS 像素显示，避免窄屏微字。100%默认开启“移动画面”：拖动、滚轮、方向键只移动本地取景，不操作网页；关闭“移动画面”后恢复网页点击、输入和滚轮。远端视口与布局保持不变。
- 本地取景移动后的点击仍按图像实际边界换算；Esc 可退出移动模式。切回“适应”重置本地滚动并退出移动。
- 键盘输入经隐藏 textarea 汇聚；composition 期间不发动作，`compositionend` 一次性提交。
- 关闭 DSH 原生页签会卸载面板；浏览器后端状态由 Controller 持有，重新打开会重新取快照与最新帧。

## 验证

```bash
export PATH=/Users/liuminxuan/.npm/_npx/467e8368f001f19b/node_modules/node/bin:$PATH
pnpm --dir apps/web build
pnpm --dir apps/web test:browser
```

受控 fixture 证据在 [`.design/browser-panel/evidence`](../../../../.design/browser-panel/evidence/README.md)，本轮阅读尺度修正见 [可读性验收](../../../../.design/ui-readability/art-direction.md)。这些 UI 测试不验证生产 BrowserController。
