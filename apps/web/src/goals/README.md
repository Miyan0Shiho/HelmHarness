# 持续目标控件（apps/web/src/goals）

真实 DSH 会话 header 中的紧凑目标入口，以及按需打开的详情。只读取并控制 HelmHarness 的持久目标，不重写聊天、模型、审批或右侧栏。

## 入口与状态

- 注册：`conversation.session.header.utilities`，id `helmharness-goal`，order 38；使用原生 `Button` 与 `Modal`，主题只取 `--dsw-alias-*` token。
- 无目标：header 中只有一个小"目标"入口；详情解释目标由明确请求/工具创建，读取不会启动续行。
- 目标状态：active + armed = 续行中；active + 未 armed = 未续行；roundsUsed >= maxRounds = 预算用尽；另有 paused / blocked / complete。
- header 直接显示“续行中/未续行/已暂停/已阻塞/已完成/预算用尽”；窄屏优先保留状态词，轮数放在详情，颜色与悬停说明只作补充。
- 六种状态的窄屏实拍与宽屏轮数检查见 [可读性验收](../../../../.design/ui-readability/art-direction.md)。
- 操作：resume / pause / stop；预算用 `{action:'budget', expectedRevision, maxRounds}`，1–1000。complete 不显示操作；exhausted 先要求提高预算，不提供无效的 resume。
- 证据：progress、blockers、completionSummary、evidence 用连续行账本展示；轮次用真实 roundsUsed/maxRounds 的刻度，不伪造百分比。

## 数据与输入规则

- `GET /api/sessions/:id/goal` 只读；打开详情只触发一次读取，不会 arm/resume。`POST .../goal/control` 是唯一写入。
- 会话切换用 sessionId + 请求 ticket 双重防护，迟到响应不会覆盖新会话；同一时间只允许一个写操作，快速双击只发一次。
- 400/409/网络失败直接显示，写入不自动重试。409 会安全地重新读取权威 revision，保留表单等待人工再次提交。
- 预算提交前做客户端校验；低于已用轮次给出软警告但允许，提交仍以 expectedRevision 为准。
- 可见时轮询：有目标 4s，无目标 20s；read 失败后 15s。`document.visibilityState` 隐藏时不轮询，回到可见、窗口 focus、online 时立即读取。
- 成功反馈带 revision；外部状态变化或关闭详情时清除，避免旧成功消息覆盖 blocked/complete。
- 不改 `create_goal`：创建目标只由用户在对话中明确要求后由 Agent 工具完成。

## 文件

| 文件 | 职责 |
| --- | --- |
| `../../shared/goal-contract.ts` | 纯类型、状态派生、操作可用性、预算校验；无 React/DSH/Node |
| `api.ts` | Zod 校验的 GET/control REST 客户端与错误码 |
| `display.ts` | 中文状态、驱动动作、错误文案、时间格式 |
| `useGoal.ts` | 会话/竞态/轮询/可见性/写入序列 |
| `GoalControl.tsx` | header 入口、原生 Modal 详情、轮次标尺与账本 |

测试用 `apps/web/server/goal-fixture.ts`（独立受控 REST fixture）和 `fake-host.ts` 的两行挂载；不进入生产服务。

## 验证

在 `apps/web` 且已执行 `node scripts/build-plugins.ts` / `vite build` 后：

```bash
export PATH=/Users/liuminxuan/.npm/_npx/467e8368f001f19b/node_modules/node/bin:$PATH
node --test tests/goal-unit.ts       # 纯状态/契约
node tests/goal-controls.ts          # 真实 DSH shell + 受控 goal fixture
node tests/goal-real-backend.ts      # 真实 Service/SQLite/DSH，demo provider，无产品模型
```

证据在 `test-results/goal-controls/`（截图、trace、host log、goal-evidence.json）与 `test-results/goal-real-backend/`。受控 fixture 证明 UI 状态与竞态；真 backend smoke 只覆盖无目标读取、GOAL_NOT_FOUND 与真实 shell 渲染，活跃目标的 driver 行为由服务负责人验证。
