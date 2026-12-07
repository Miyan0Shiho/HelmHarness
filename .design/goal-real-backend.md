# 持续目标真实后端验收

日期：2026-12-07。角色：整合路径验证；未修改产品 UI、Service、Runtime 或目标存储实现。使用原生 DSH 控件和真实生产应用，只替换 Provider 为明确有界的脚本。

## 实例与证据

- 隔离工作树：`codex/v02-goal-real`。生产基线 `eb14a4f`，其中应用关闭实现等价于主提交 `79e7ee6`；测试源码的实际字节由证据中 `sourceFiles[].sha256` 绑定。
- Node 26.14.0、pnpm11.7.0、锁定依赖、真实 Google Chrome headless，单实例串行操作；1280×900，中文 locale。
- 最终证据：`apps/web/test-results/goal-real-backend/2026-12-07T06-51-10-808Z/real-evidence.json`。同目录有 Provider JSONL、7张截图、`before-restart-trace.zip` 和 `final-trace.zip`；生成物不进入 Git。
- 两个真实应用进程：PID27361 → PID27432；共用脚本创建的临时 SQLite 目录，关闭后清理。隔离数据和测试窗口之外没有操作。
- Provider 共9次受控步骤，包含真正的 `create_goal`、`get_goal`、`update_goal` 工具请求和结果回填；零产品模型/搜索/抓取/余额请求，未读根 `.env`，未访问正常4317。

## 任务与结果

| 实际路径 | 观测与结果 |
| --- | --- |
| 新会话读取、缺失目标控制 | 目标和driver均null，读取无Provider请求；正常404/GOAL_NOT_FOUND |
| 真实对话明确要求持续工作 | `create_goal`实际执行一次，sourceRequest与对话请求一致；首轮结束后driver派发第1续行 |
| 原生控件暂停 | goal变paused、armed=false、pendingRunId=null，真实Provider收到AbortSignal，运行回到idle |
| 恢复与预算 | 点击恢复派发第2续行，保存预算后真实目标库maxRounds=9 |
| 停止 | paused、armed=false、lastAction=stopped；短观察窗口内无迟到模型轮次 |
| 页面刷新 | 重新从REST读取真实保存的2/9和暂停状态 |
| 活跃目标下服务重启 | 第3续行运行时关闭进程；新PID从SQLite恢复active、3/9，但armed=false、无pending；查看和刷新均不请求模型 |
| 显式恢复后完成 | 第4续行经真实get_goal与update_goal写完成摘要和ui-runtime-sqlite证据；UI展示complete/4/9，无进一步执行控制 |
| 界面与资源 | 页面错误0、console error0、外部browser资源请求0；图像人工查看后确认Modal最终状态可读 |

这9项均通过。它们证明该受控输入和实际操作序列的组合机制，不证明真实模型意图识别、任意并发时序或其他工具审批。

## 验证入口与检查

先安装并构建Runtime与前端，然后在`apps/web`执行 `node tests/goal-real-backend.ts` 或 `pnpm test:goals:real`。本轮独立 frozen install、Runtime build、前端 build和`pnpm --dir apps/web typecheck`通过。

第一次行为验收已通过，但截图抓到了Modal进场的透明中间帧；它不适合作为最终视觉证据。测试改为等待实际有限动画结束，再采纳应用关闭修复并完整复测；上述最终目录取代首次目录。没有为截图禁掉产品动效或修改样式。

## 待主判断的体验问题

真实driver的整段英文continuation prompt（goalId、revision与内部控制要求）目前以普通user气泡完整出现在聊天里。最终完成截图的背景可以复查；本任务只记录，不改生产投影。建议整体交互审查判断是否向用户呈现更简洁的续行记录，同时保留真实模型上下文和审计历史。

窄屏、深浅主题、键盘、409与断网恢复仍以目标控件专项验收为依据；本轮没有替代独立设计A/B审查，也没有新增这些范围的完成声明。
