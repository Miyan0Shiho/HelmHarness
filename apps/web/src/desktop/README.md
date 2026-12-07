# 桌面控制入口

`DesktopControl` 注册在真实 DSH 会话 header 的 utilities slot，order 37。它与“目标”、停止/压缩及浏览器右栏共存，不实现另一套聊天或桌面工作台。

## 操作

- 默认仅显示“桌面”；没有桌面 GET、权限探测或原生连接。已知为人类控制时显示“桌面已接管”。
- 打开详情读取全局控制权与当前会话连接状态。详情可见时每2秒刷新；隐藏页面、关闭详情或卸载后停止刷新。
- “接管桌面”和“交还 Agent”调用现有全局 coordinator。交接中禁止重复写入；失败不重放。接管影响所有会话，归还由服务端重新观察后放行。
- “释放按住的键与按钮”只在当前会话已连接时可用。它不会为了一个没有连接的会话启动 Helper。
- 隔离/关闭的连接显示“重置连接”；重置不启动原生进程，下次明确操作时重连。
- “检查权限”显式调用权限 POST；它可以启动 Helper，但只读 `getCapabilities`，不弹 macOS 授权框。尚未检查、已允许、需开启分开显示；缺少权限提供系统设置与准确 Helper 路径指引。

## 传输与竞态

契约统一在 `apps/web/shared/desktop-contract.ts`。客户端通过共享 guard 校验 JSON，写入响应必须匹配 requestId 和 sessionId。GET 只读；写入经同步 guard 合并重复点击，不自动重试。会话变化递增 generation 并使旧读/写响应失效，避免 A→B→A 后旧响应回写。关闭详情不伪装取消已发出的交接动作；再次打开读取服务事实。

| 入口 | 行为 |
| --- | --- |
| `GET /api/desktop` | 全局控制状态，不连接 Helper |
| `GET /api/sessions/:id/desktop` | 惰性会话连接状态，不连接 Helper |
| `POST .../desktop/control` | `{requestId, action: take/release/release_inputs}` |
| `POST .../desktop/recover` | `{requestId}`，回收隔离连接 |
| `POST .../desktop/permissions` | `{requestId}`，显式只读原生权限探测 |

## 验证

在项目指定的 Node26 环境、独立 worktree 中：

```bash
pnpm --dir apps/web build
pnpm --dir apps/web typecheck
cd apps/web
node --test --test-concurrency=1 tests/desktop-unit.ts
node tests/desktop-controls.ts
```

服务端权限边界测试为 `apps/server/tests/desktop-permissions.test.ts`，通过真实本地 fake-helper 的 socket/进程协议，检查只发 `getCapabilities`、未授权也如实返回 false、GET/非法/未知会话零启动。

前端验收使用真实 DSH shell 与生产组件，原生 REST 是 Playwright route fixture；证据在 `apps/web/test-results/desktop-controls/`。覆盖接管/归还、权限缺失与重新检查、重复点击、释放输入、失败归还后的刷新、隔离恢复、390px、Escape/焦点、关闭后停止轮询、刷新仍惰性、切换会话、明暗主题和减少动态。它不证明原生 AX、截图或键鼠行为；实机验收由主负责人限定在自建 fixture 中执行。

艺术指导与作者渲染记录在 `.design/desktop-controls/`；独立 A/B 审查由主负责人另行完成，作者记录不作替代。
