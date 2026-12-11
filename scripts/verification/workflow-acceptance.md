# v0.2 代码、研究与持续目标组合验收

最终整合树 `85200e9` 已于2026-12-11完整复跑：19项全true、39步受控Provider、1次实际压缩、2次续行、错误为空，159项生产源码hash与最终主实现一致。证据位于验证树 `apps/web/test-results/workflow-combinations/2026-12-11T14-34-34-172Z/`，详见[最终报告](v02-acceptance.md)与[摘要清单](v02-evidence.json)。以下保留首轮通过的来源与观察。

2026-12-09 完成。生产代码输入为 `85c99cf1d319b4c4d5e65f0bab5a5a509bf22db5`；最终执行提交为 `8bfa2d56de48d08e7994dd3fffa90d9425e7854a`。本分支只新增验收脚本与局部说明，没有修改生产代码、共享文档或锁文件。

## 代码任务

实际从 DSH 输入任务。Service 发现临时项目的 `AGENTS.md` 和项目 Skill catalog；首次 Provider 请求没有 Skill 正文或资源正文。随后真实 `skill` 激活正文并返回资源目录，第二次 `skill` 按需读取资源。真实 TS language server 将 `main.ts` 中的 `greet` 定位到 `types.ts`。

真实 `edit` 把 `Hello ` 改为 `Helm `，真实 `apply_patch` 把调用参数 `World` 改为 `Agent`。两次修改及后台命令均通过 DSH 原生“允许一次”；批准前核对文件和启动标记没有改变。`task_start` 执行真实 `node check.cjs`，子进程再运行实际修改后的 `main.ts`，检验输出并写入 `verification.txt`。`task_wait` 返回 completed / exit code 0，`task_read` 与 `read_file` 分别回读 `CODE_CHECK_OK Helm Agent`。

## 持续目标组合

沿用该代码会话及已激活 Skill，以真实 `create_goal` 创建目标，再通过审批启动独立后台任务。首次自动续行使用真实 `task_list`、`task_wait`、`task_read` 读取原任务。DSH 暂停取消实际 Provider 等待，同时后台命令继续产生 tick；目标暂停后没有额外模型请求。

使用 DSH 压缩按钮触发真实 Runtime 手动压缩，保存 checkpoint，cutIndex 为 29；后台进程在压缩期间仍存活且 tick 递增。显式恢复后，Provider 收到有效 AGENTS 和激活 Skill，投影保留原任务句柄；真实工具返回同一 task id 和 PID，第二次续行读取其输出。

DSH 停止将目标 disarm，没有暗中重启。后续明确的普通清理消息仍收到有效 Skill，确认原后台任务保持 running，再调用真实 `task_stop` 和 `task_read` 停止并确认终态；该清理没有重新 arm 目标。最终 SQLite 保留 paused 状态和 roundsUsed=2。本轮实际后台任务为 `task_1a8313b6-8c69-4eb3-bfaa-c18042606b9f`，PID `28848`，清理后确认 PID 不存在。

## 研究任务

真实 `web_search` 与 `web_fetch` 使用生产 Web 客户端向本地 HTTP fixture 发送 `/v1/tools/search` 与 `/v1/tools/fetch` 请求。fixture 返回来源 URL 与动态页面链接；产品受控 Chrome 真实导航、点击，再经页面 JavaScript 向 `/detail` 请求数据。`browser_wait` 和 `browser_observe` 从实际 DOM 读到 `DYNAMIC_EVIDENCE_42`。随后通过审批写入 `research.md`，再用 `read_file` 回读来源引用与动态证据。

缺失来源实际返回 HTTP 404；工具保留可识别失败并将上游错误中的 fixture 凭据脱敏。慢速抓取发起真实 HTTP 请求后，从 DSH 停止；连接实际关闭，取消错误写入 SQLite，没有再次调用 Provider。协议 fixture 只记录 credential-match 布尔值，凭据未进入结果、日志和截图。

## 证据与复跑

执行 [README](README.md) 中的入口。最终结果为 19 项行为断言通过，39 次受控 Provider 请求、1 次实际压缩、2 次自动续行。`pnpm build`、`pnpm --dir apps/web typecheck` 和 `python3 scripts/check_repository.py` 通过。DSH 控制台及页面错误为空；审批日志证明每个有审批的 `tool.started` 都发生在实际 durable approval 之后。

最终证据目录为工作树 `/Users/liuminxuan/.codex/worktrees/v02-workflow-acceptance/HelmHarness` 下的 `apps/web/test-results/workflow-combinations/2026-12-09T07-04-16-484Z/`。其中保留：

- `evidence.json`：输入提交、生产源文件清单及哈希、Provider 请求、SQLite 重开快照、任务/目标状态、协议请求与 19 项判断。
- `provider.jsonl`、`runtime-events.json`：实际模型端请求与 Runtime 工具、审批、取消、压缩事件。
- `trace.zip`、18 张截图：DSH 真实审批、代码完成、目标暂停/停止、研究完成与抓取取消。
- `main.ts`、`types.ts`、`verification.txt`、`research.md`：从被测工作区实际回读的产物。

生产源文件清单聚合 SHA-256 为 `5eacdc4e1ded577c7d70f864f2e1c9ef1897db3dacfaaa7a5548c6043e39b684`；脚本 SHA-256 为 `6392e93d18cb811ec78b110fca9423615273d27127d4fe76e5c0c4e0aaf774ac`。截图已人工检查，审批输入与暂停状态可读；最终截图等待 DSH 确认 idle。证据为本地生成文件，不提交二进制或数据库。

## 边界与未覆盖项

createApplication、Service、Runtime、SQLite、DSH waterfall 审批、文件、进程、LSP 和 Google Chrome 真实运行。Provider 是最多 64 步的有界脚本；Search/Fetch 对端是本地协议 fixture，沿用生产客户端，没有另建服务 adapter。因此不证明真实模型的自主规划质量、真实供应商和公网服务可用性。

本轮没有调用真实产品模型、余额 API、外部搜索、用户桌面或固定 4317 端口，没有读取根 `.env`，没有使用私有 setter 或修改 SQLite 代替被验收行为。应用关闭后通过公开 Store 重开并读取 SQLite；本次浏览器、进程和临时数据均已释放。

目标预算、实际服务重启和完成证据等路径复用已有 `apps/web/tests/goal-real-backend.ts`，本轮只补其后台任务与压缩的组合缺口。MCP 图片、浏览器面板及 macOS 桌面由其他验收负责。本次未发现生产缺陷；首轮脚本因进程刚返回句柄就要求首条输出而失败，补上真实 `task_wait` 后完整复跑通过，未降低产品断言。
