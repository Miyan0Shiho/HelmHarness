# 组合任务验收

本轮结果见[验收报告](workflow-acceptance.md)，执行入口为[组合任务脚本](../../apps/web/tests/workflow-combinations.ts)。

在仓库根目录、Node 26.14+ 环境下运行：

```sh
pnpm install --frozen-lockfile
pnpm --dir apps/web install --frozen-lockfile
pnpm build
node apps/web/tests/workflow-combinations.ts
```

需要已安装 Google Chrome。单次运行先后使用真实 DSH 界面 Chrome 与产品受控 Chrome，最多两个实例；不要与其他浏览器验收并发运行。

脚本按三个完整任务组织：

- 代码：真实项目 AGENTS 与 Skill 目录、按需正文和资源 → TS 跨文件 LSP 定义 → 精确编辑与补丁 → 后台命令 → 输出及文件回读。
- 持续目标：在同一代码会话中真实 `create_goal` → 后台任务 → 自动续行 → DSH 暂停 → DSH 手动压缩 → 显式恢复后读取同一任务和 PID、验证有效 Skill → 停止且无暗中续行 → 明确清理原任务。
- 研究：实际本地 HTTP Search/Fetch 协议请求 → 来源 URL → 真实 Chrome 点击触发动态请求与 DOM → 带引用文件 → 上游 HTTP 404 与凭据脱敏 → 取消实际未完成 HTTP 请求。

所有有副作用的 Agent 工具经 Runtime 审批，使用真实 DSH“允许一次”入口。REST 用于创建空会话与读取状态；不以私有 setter、修改 SQLite 或测试 adapter 替代业务操作。结束后关闭应用，通过公开 Store 重新打开 SQLite 读取历史和压缩结果。

边界：模型为至多 64 步的明确脚本；Search/Fetch 对端是遵守现有生产客户端协议的本地 HTTP fixture。文件、进程、LSP、Chrome、Service、Runtime、DSH 和 SQLite 真实运行。该验收不证明真实模型规划质量、外部搜索供应商或公网可达性；不读取根 `.env`，不使用真实产品 API、账户、用户桌面或固定 4317 端口。

每次输出到 `apps/web/test-results/workflow-combinations/<UTC时间>/`：`evidence.json`、Provider 请求记录、Runtime 事件、UI 截图、Playwright trace 及资料产物。证据绑定 Git 输入版本、验收脚本与生产源文件哈希，标明受控边界和实际失败。临时工作区、应用数据和本次子进程会清理，不提交二进制证据。

本组合补足后台任务与压缩的交叉路径；目标重启、预算等单独路径复用 `apps/web/tests/goal-real-backend.ts`，不声称在本脚本中再次覆盖。
