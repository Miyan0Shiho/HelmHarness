# DeepSeek Harness 整合与验收

> 历史记录：2026-12-03 对应未跟踪实现、应用配置与生成物已按用户要求清理。下文的路径、命令、测试与实现状态仅对应清理前工作树，不代表当前应用或重写决定。最新要求与停点见[工作状态](current.md)。

更新：2026-12-03 02:10（Asia/Shanghai）。工作目录：`/Users/liuminxuan/Desktop/job-prep/02-projects/HelmHarness`。本文件记录整合、两轮独立界面审查、性能测量、SQLite 锁复验与真实 provider 尝试。

## 负责人与会话

- 负责人：DeepSeek Harness 会话 `deepseek:session-d6cb983e-bbf7-437a-99be-688343ea361b`（标题“HelmHarness 整合与验收”，本文件作者）。
- 实际模型与强度：界面已确认 **DeepSeek-V4.1-Flash, Low**；Agent HUD 读到的运行模型 id 为 `deepseek-flash`。沿用该配置，未转委派、未改模型。
- 协作：本会话承担工程、服务与测试整合及回归修复，必要时修核心/前端实际缺陷；主 Codex 会话 `01a2370a-2279-7ff1-bc24-ef08ef9aef26` 负责关键判断与最终验收。
- 之前 HUD 投递给旧 timehelm 会话 `9d0c4268` 并未实际开工；本次接管替代该投递。
- 授权边界：不提交、不推送、不发布、不改项目定位。

## 范围与并发

本会话写入范围：`apps/server/**`、`packages/contracts/src/index.ts`（仅新增可选字段）、`tests/**`、`playwright.config.ts`、`output/playwright/**`，以及工作状态/开发说明中本任务段落。

core 与 Web 作者已停止修改。工具/SQLite 作者的 `protectedPaths` 与 shell 环境清理改动已先落地，本会话复核、接入 `createApp` 并纳入回归；未与其并发重写同一实现。若后续仍有其它会话准备修改上述范围，应先读本文件并让出。

## 任务状态

| #   | 任务                                                                                                                                         | 状态与证据                                                                                                                                                 |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0   | 先写负责人与本任务状态，锁定范围                                                                                                             | 完成                                                                                                                                                       |
| 1   | 独立 SQLite owner 锁：先于 `recoverInterrupted`；`BEGIN EXCLUSIVE`；SQLITE_BUSY 明确拒绝；崩溃由 OS/SQLite 释放；多真实子进程与 SIGKILL 测试 | 完成：`apps/server/src/lock.ts`、`apps/server/src/app.ts`、`apps/server/tests/lock.test.ts`（5 项，含 6 进程并发与 SIGKILL 重开）                          |
| 2   | `SessionDetailSchema` 可选 `activeStream`；GET session 从持久 events 重建未完成 assistant 片段，与 `lastEventId` 同一快照                    | 完成：`packages/contracts/src/index.ts`、`apps/server/src/storage/index.ts`、`tests/integration.test.ts`（流式重建断言）                                   |
| 3   | 接入 `createLocalTools({protectedPaths:[resolve(dataDir),resolve('.env')]})`；shell 去除自身 provider key                                    | 完成：`apps/server/src/app.ts`、`apps/server/src/tools/index.ts`，`apps/server/tests/tools.test.ts` 的受保护路径与 shell 环境用例                          |
| 4   | 全库 typecheck/lint/tests/build；修实际缺陷；补凭据路由测试                                                                                  | 完成：见下方命令结果；`tests/settings.test.ts`（7 项）；`instructions.ts` 捕获异常保留 `cause`                                                             |
| 5   | 可重复浏览器真实路径验证                                                                                                                     | 完成：`tests/e2e/harness.spec.ts`（7 项），截图与测量在 `output/playwright/`；另有真实双进程启动检查（第二进程退出码 1、SIGKILL 后自动释放、正常关闭释放） |
| 6   | 用 Agent HUD 队列回报 Codex                                                                                                                  | 完成：第一轮 22:29、第二轮审查/性能/文档完成后各队列投递一次，均 `delivered: true`                                                                         |
| 7   | 两次 Harness 原生 subagent 独立审查 A/B 与轮间修改                                                                                           | 完成：A 报告 `.design/review-a.md`，B 报告 `.design/review-b.md`；均记录采纳/暂不采纳                                                                      |
| 8   | 性能测量与文档交付                                                                                                                           | 完成：`output/playwright/performance.json`；README、ARCHITECTURE、decisions、technology、development、work/current、文档索引与 `docs/mechanisms.md` 已更新 |

## 实现要点

### 1. 数据目录 SQLite owner 锁

`acquireInstanceLock(dataDir)` 在 `SettingsManager` 建目录和 `store.recoverInterrupted()` **之前**执行。初版“读取 JSON 锁、判断 PID/token、unlink 后重建”的实现被独立验收指出跨进程 TOCTOU：两个进程可能同时判定陈旧，其中一个删除另一个刚创建的新锁；`releaseIfOwned` 的读 token→unlink 同样不可原子。该实现已整体替换。

当前使用独立锁库 `dataDir/instance-lock.sqlite`，不占用业务 `harness.sqlite`：

1. better-sqlite3 以 `timeout: 0` 打开锁库，设置 `busy_timeout=0` 与 rollback journal（`journal_mode=DELETE`，不使用 WAL）。
2. 执行并持续持有 `BEGIN EXCLUSIVE`；成功即成为唯一 owner。打开、pragma 或取锁任一步出现 `SQLITE_BUSY` 都映射为 `INSTANCE_LOCKED`（409），不会等待或误判陈旧。
3. handle 被模块级集合强引用，避免 better-sqlite3 连接被 GC 提前关闭；释放只做 `ROLLBACK` + `close`。进程崩溃时由 SQLite/操作系统自动释放，下一次启动无需删除任何锁身份文件。
4. token、PID、hostname 仅作进程内说明元数据，不参与所有权判断；旧版 `instance.lock` JSON 文件被忽略。
5. `main.ts` 捕获 `InstanceLockError` 后只输出一行“HelmHarness 未启动：…”并以退出码 1 结束。

验证：6 个真实 node 子进程同时抢同一 dataDir，恰好 1 个 ACQUIRED、5 个 `INSTANCE_LOCKED`；对持有者 SIGKILL 后父进程可立即重新取得锁。3 个真实服务进程同时启动时仅 1 个健康检查通过，另 2 个以退出码 1 输出 SQLite 占用提示；SIGKILL 后可重启，SIGTERM 正常关闭后锁由事务回滚释放。

### 1b. 运行启动失败的内存归属清理

`AgentEngine.start` 原先在 `active.set` 之后、try 之前发布首个 run 事件；若 `appendEvent` 临时失败，内存 active 永远不会释放，provider 也未启动，但恢复存储后该会话仍会 `RUN_BUSY`。同时 catch 内的 `transition` 也可能因再次发布失败而跳过 `active.delete`。

修复：首次 `publish` 纳入 try；catch 只“尽力”把预留 run 置为 failed（transition/publish 失败被吞掉）；不依赖持久化成功的 `finally` 在 `started=false` 时删除 active。若终态持久化本身不可用，run 记录留给重启恢复，但本进程不启动 provider/tools，也不保留会话内存锁。

回归：真实 `SqliteStore` 一次性注入首次 `appendEvent` 失败（provider/tools 调用计数为 0、run 终态 failed、消息为空、随后可启动新 run 完成）；再注入首次 publish + 终态 transition publish 两次失败，验证 transition 抛错也仍清理内存并可继续。

### 2. 未完成 assistant 片段

`SessionDetailSchema` 新增可选 `activeStream: { runId: string, text: string } | null`。`SqliteStore.getSession` 在同一数据库事务中取 `lastEventId`，并针对当前活动 run 从事件尾部向前收集连续 `delta`，遇到 message/tool/approval/run 边界停止。返回的文本只包含尚未落成 assistant 消息的片段，刷新或重连后 Web 用 `restoredStream` 恢复。无活动 run 或片段时返回 `null`，字段可选，旧客户端不受影响。

### 3. 凭据与工具边界

- 文件工具对数据目录与 `.env` 同时检查词法路径和真实路径，阻止读取、列目录、写入以及符号链接别名；写文件在 rename 前再次校验父目录与目标。
- `run_command` 明确仍是已批准的本机 shell，不是操作系统沙箱；子进程环境剔除 `HELMHARNESS_API_KEY`、`DEEPSEEK_API_KEY`、`OPENAI_API_KEY`。
- 启动默认 key 只在配置的 endpoint 与 key 来源同源时采用；OpenAI-only key 不会发往 DeepSeek 端点。设置更换 provider origin 且未提供新 key 时返回 `PROVIDER_KEY_REQUIRED`，不静默沿用旧 key。

## 验证记录

被测状态：2026-12-02 23:00 前后的工作树，未提交。Node 26.14.0，pnpm 11.7.0，macOS arm64。

| 命令                                  | 结果                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------------ |
| `pnpm typecheck`（`tsc --noEmit`）    | 通过，0 错误                                                                   |
| `pnpm lint`（`eslint .`）             | 通过，0 错误                                                                   |
| `pnpm test`（Vitest）                 | 8 个文件、79 项全部通过                                                        |
| `pnpm build`                          | 通过；`dist/web` 产出 index + CSS + 2 个 JS chunk                              |
| `python3 scripts/check_repository.py` | 通过（文档结构、入口长度、普通相对链接）                                       |
| `pnpm exec playwright test`           | 7 项浏览器路径通过（约 12s，Chrome channel，headless）；性能 spec 另跑 1 项    |
| `pnpm format:check`                   | 通过：本轮源码/配置/正文已格式化；`docs/research/` 与生成 Drizzle 迁移明确排除 |

测试覆盖要点：core 24 项（内核 15 + 模型适配 9）、存储 14、工具 20、HTTP 协议集成 7、实例锁 5、凭据路由 7、内核启动清理 2。实例锁测试包含 6 个真实子进程并发、恰好一个 owner、第二实例拒绝、SIGKILL 持有者后重开与旧 JSON 锁被忽略。集成测试使用真实本地 HTTP/SSE 协议服务，覆盖读写与 shell 逐次审批、requestId 去重、并发拒绝、取消、重启重放、压缩后继续、空摘要不替换、流式片段重建和凭据不泄漏。设置测试覆盖：无 key 保存自定义端点后以仅 OPENAI_API_KEY 重开不填充 key、同 origin 合法 env fallback、已保存 key 不被环境替换。

### 浏览器真实路径（受控协议替身）

`tests/e2e/harness.spec.ts` 使用 Playwright 与本机已安装 Google Chrome，自行启动 `tests/support/protocol-server.ts`（真实 HTTP/SSE，非真实模型）和临时数据目录，串行验证：

1. 未配置首屏先“配置模型”；界面保存 API 地址、模型与密钥，并“保存并测试连接”成功。
2. 新建会话，read-write 任务逐次批准写入与命令，工具结果落盘。
3. 运行中的“停止执行”，状态变为已停止，转录内联说明已保存内容。
4. 流式回复中刷新页面，从持久事件恢复未完成片段；随后草稿在刷新后保留。
5. 手动压缩上下文后继续追问，保留“蓝鲸”事实；压缩记录渲染在对应历史边界，而非最新审批之后。
6. 拒绝写入与命令，工具卡显示“已拒绝”并提示本回合没有副作用。
7. 390×844 窄屏与真实 200% 等效视口（720×450 CSS、DPR 2）无水平溢出；200% 下设置弹窗滚动到底后关闭按钮仍可见。

证据：`output/playwright/00-welcome-unconfigured.png` 至 `12-zoom-200-settings.png`，`measurements.json`，`report.json`；其中 `09-zoom-200.png` 是被替代的 CSS zoom 历史截图，真实 200% 证据为 `10-zoom-200-real.png` 与 `12-zoom-200-settings.png`。受控替身的测量值（页面加载约 266ms、设置保存并测试约 113ms、read-write 约 365ms、停止往返约 66ms、刷新恢复流约 77ms）只反映本地 fixture 与 UI，不代表真实模型延迟。

**这不是真实模型验收。** 受控协议替身不能证明 DeepSeek 官方端点的认证、流式工具参数、`reasoning_content` 回传、usage 和压缩续行。

### 两轮独立界面审查

按 `.design/art-direction.md` 与 crafted-design 第 10/11/13 步执行，两次 Harness 原生 subagent 均使用 `provider=deepseek-account, model=deepseek-flash, reasoning_effort=low`，未再转派。

- **审查 A**：`.design/review-a.md`。独立首见实际 Chrome 截图与状态，指出未配置首屏主操作错误、审批只给原始 JSON、运行中输入承诺与行为不符、压缩提示残留、重复“你 你”与助手头碎片化、200% 证据用 CSS zoom 无效等 6 项高优先级问题。
- **轮间修改**：未配置主操作改为配置模型；审批卡改为完整路径/字节数/原子替换并可定位；运行中输入改为真实草稿语义；压缩完成清除过程提示；同一 run 只保留一次身份头；200% 改为真实 720×450 CSS 视口；同时修复 SSE 首次 flush 导致页脚最长 10 秒停留“正在建立实时连接”的实际缺陷。
- **审查 B**：`.design/review-b.md`。独立首见当前页面并实际操作设置、新建、逐次审批（含误点拒绝）、停止、流式刷新、压缩、390px 与 200%；确认 A 的高优先级修复多数落地，新发现拒绝仍显示“已返回结果”、压缩记录错位到最新审批之后、200% 设置弹窗关闭按钮滚出视野、命令审批同义反复、窄屏隐藏安全承诺等问题。
- **第二轮修改**：拒绝状态优先显示“已拒绝”并增加本回合拒绝提示；压缩记录按历史边界渲染；弹窗改为固定标题 + 内容滚动；命令审批显示 cwd 与命令；窄屏保留“写入与命令逐次批准”。未采纳：正文列宽收窄（待真实长回复复核）、窄屏完整路径复制（新增交互超出本轮范围）、工具结果自然语言化（保留原始可核对性）。

### 性能测量

`tests/e2e/performance.spec.ts` 在相同受控 fixture、生产构建 `dist/web`、本机 Chrome 158、1440×900、无 CPU/网络节流条件下测量，详细条件与原始资源列表见 `output/playwright/performance.json`。

| 指标             | 数值                                                            |
| ---------------- | --------------------------------------------------------------- |
| 首屏请求数       | 7（document、CSS、JS、settings、sessions、session detail、SSE） |
| 首屏传输量       | 365,277 bytes（encoded 363,177 bytes）                          |
| 页面加载         | 170 ms                                                          |
| 长任务期间帧间隔 | p50 16.7 ms，p95 16.8 ms，max 33.4 ms；长任务 0 个              |
| 连续输入/滚动    | p50 16.7 ms，p95 16.8 ms，max 16.8 ms；长任务 0 个              |
| 近似帧率         | 约 60 fps                                                       |

以上是受控流式回复与本地静态资源条件，不代表真实模型首 token 延迟、真实长任务或低性能设备。

### 真实 provider 尝试（2026-12-03）

- 按授权在内存读取绑定配置引用，仅访问 `https://cloud.hongqiye.com/v1`；没有输出、保存或写入 argv/SQLite/前端的密钥。
- 先用 `HONGQIYE_API_KEY`；再只读确认 desktop profile 的 `ZZ_API_KEY` 同样绑定该 origin、且两个 key 不同，随后仅用 `ZZ_API_KEY` 做一次有界尝试。没有对同一 key 重复重试。
- 两次 `GET /models`：HTTP 200、115 个模型，包含 DeepSeek/Claude/GPT/Qwen 等；认证通过。
- 两次选择 DeepSeek 兼容的 `deepseek-v4.1-flash`，通过本项目 `createOpenAIProvider` 发起真实 chat，均返回 403 `insufficient_user_quota`（余额不足）；适配器原先把它归为“凭据被拒绝”，本轮增加 `PROVIDER_QUOTA` 分类与测试。
- 因此真实 `read_file`→`write_file`→续行、真实摘要压缩、usage 与 reasoning 回传均未执行完成。`scripts/verify-provider.ts` 已固定场景、预算和自动批准边界，凭据余额恢复后可直接重跑；不再继续尝试其它凭据或 origin。
- 脱敏 receipt：原失败保存为 `output/playwright/real-provider-receipt-hongqiye-attempt.json`；当前 `output/playwright/real-provider-receipt.json` 标记 `credentialRef=ZZ_API_KEY`。两者均只含端点、模型、请求数、错误类别、未覆盖范围与 `codeVersion`（应用 TS/配置/lockfile 的逐文件 SHA-256 与组合摘要），不含密钥；源码变化后旧 receipt 不再对应当前版本。

## 剩余项

1. **真实 DeepSeek 模型验收仍被配额阻塞**：models 认证成功，但 chat 403 `insufficient_user_quota`；需有余额的授权凭据运行 `scripts/verify-provider.ts`，完成真实工具闭环与压缩续行后再更新结论。不能用受控 fixture 代替。
2. 格式门禁已通过；`docs/research/` 与生成 Drizzle 迁移被排除，未误改历史研究。
3. 初版文件锁的 check-then-unlink TOCTOU 已由独立 SQLite `BEGIN EXCLUSIVE` 锁库替代，不再作为所有权机制；跨进程原子性由 SQLite 文件锁承担，6 进程并发与 SIGKILL 重开已测试。
4. 审查 B 记录的未验证项：真实长回复下的 820px 行长、真实 SSE 断线/重连、物理显示器 200% 与触屏、窄屏完整路径的复制/展开、工具结果的自然语言投影。当前均保留为待办，不影响受控主路径结论。
5. 两次审查均使用受控 HTTP/SSE fixture；报告里的“通过”只表示界面与本地协议路径，不表示真实 DeepSeek 模型已验证。

## 交接

产物位于工作树，未提交、未推送、未发布。复跑入口见 `docs/development.md`；主 Codex 会话可按上述命令复核，并用真实凭据补最后一项验收。
