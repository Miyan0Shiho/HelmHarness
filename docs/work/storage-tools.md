# SQLite 存储与本地工具适配

更新：2026-12-03。工作树 `/Users/liuminxuan/Desktop/job-prep/02-projects/.worktrees/HelmHarness/adapters`，分支 `codex/storage-tools`，输入 `b1952f6a64622778e6e42fb25402a4c6f8e49d1d`（含设置检查点 `1a829e5` 与 Runtime 端口提交 `828d2f7` 的 ancestry），并已合并 Runtime 实现提交 `b2df78e`。Runtime 领域类型与实现来自该合并；本轮没有手写或修改 `packages/runtime` 的领域类型，只在 server 适配层兼容新增事件。

## 1. 交付范围

| 成果 | 文件 | 可验收结果 |
| --- | --- | --- |
| SQLite Runtime Store | `apps/server/src/storage/**`、`apps/server/tests/storage.test.ts` | Store 端口实现、会话/运行/事件/审批便捷入口、实例锁与启动恢复 |
| 本地工具适配 | `apps/server/src/tools/**`、`apps/server/tests/tools.test.ts` | 按会话工作目录构造的 `list/read_file/write_file/shell` |
| 依赖 | `apps/server/package.json`、根 `pnpm-lock.yaml` | `better-sqlite3@13.2.0`、`@types/better-sqlite3@9.6.0`、`fastify@5.12.8`、Runtime `workspace:*` |

`fastify` 已加入清单但本轮没有写 HTTP 路由；由主整合者接入时直接使用该版本，不需要再次改 server 清单。

## 2. 主整合者导出与调用方式

### 2.1 启动、所有权与恢复

```ts
import { openHarnessStore } from './storage/index.ts';

const handle = await openHarnessStore({ dataDir });
const store = handle.store; // implements @helmharness/runtime Store

// 关闭时：先关业务库，再释放实例锁；close 可重复调用。
handle.close();
```

启动顺序由 `openHarnessStore` 固定为：`acquireInstanceLock(dataDir)` → 打开新业务库 → `recover()` → 返回 handle。任一失败都会关闭已打开资源并释放锁。第二实例在第一步得到 `InstanceLockedError`（`code = 'INSTANCE_LOCKED'`），不会在恢复阶段把第一实例的运行标成 interrupted。

- 默认业务库：`dataDir/harness-v2.sqlite`。旧 `harness.sqlite` 不会被读取、覆盖或迁移。
- 锁库：`dataDir/instance-lock.sqlite`。使用独立 SQLite 文件、rollback journal（`journal_mode = DELETE`）、`busy_timeout = 0`，成功后持续持有 `BEGIN EXCLUSIVE`；释放只做 `ROLLBACK` + `close`。进程崩溃由操作系统释放文件锁，不做 PID 检查或删除锁文件。
- 业务库使用 WAL、`synchronous = FULL`、`foreign_keys = ON`、`busy_timeout = 5000`；业务文件权限设为 `0600`。
- 遇到已存在但 `PRAGMA user_version` 未知、或 `user_version = 0` 且已有表的文件，明确拒绝，不覆盖。

### 2.2 Store 端口与 API 便捷入口

```ts
class SqliteStore implements Store {
  static open(options: { filePath: string; now?: () => number }): SqliteStore;

  // Runtime Store 端口
  loadSession(sessionId: string): Promise<SessionSnapshot>;
  reserveRun(input: ReserveRunInput): Promise<ReserveRunResult>;
  appendEvent(event: RuntimeEvent): Promise<StoredRuntimeEvent>;

  // API 层便捷入口
  createSession(input: {
    sessionId?: string; cwd: string; title?: string | null; at?: number;
  }): Promise<SessionRecord>;
  listSessions(options?: { limit?: number }): Promise<SessionRecord[]>;
  getSession(sessionId: string): Promise<SessionRecord | null>;
  getRun(runId: string): Promise<RunRecord | null>;
  getRunOutcome(runId: string): Promise<RunOutcome | null>;
  listEvents(options: {
    sessionId: string; afterSeq?: number; limit?: number;
  }): Promise<StoredRuntimeEvent[]>;
  listPendingApprovals(sessionId?: string): Promise<ApprovalRequest[]>;

  recover(): Promise<RecoveryReport>;
  close(): void;
}

interface SessionRecord {
  sessionId: string;
  cwd: string;
  title: string | null;
  createdAt: number;
  updatedAt: number;
}

interface RecoveryReport {
  interruptedRuns: readonly string[];
  closedToolCalls: readonly string[];
  expiredApprovals: readonly string[];
}
```

补充约定：

- 先 `createSession`，再 `reserveRun/appendEvent`；未创建会话不会被隐式创建。
- `loadSession` 对不存在的会话抛 `RuntimeError('INVALID_INPUT')`，API 层应把未知会话映射为 404 或 400，而不是空会话。
- `ReserveRunResult` 保持 Runtime 的三态：`created` / `existing` / `busy`。`(sessionId, requestId)` 命中时优先返回 `existing`，即使该 run 已结束；这是请求重放的幂等身份。
- `appendEvent` 成功返回时事务已提交；重复 `event.id` 返回第一次的 `seq`，不重复投影；同一 id、不同内容抛 `STORE_FAILURE`。
- `listSessions` 只按 `updated_at DESC` 返回最新 N 条，当前没有 cursor 分页；标题更新与会话删除尚未提供。
- `listPendingApprovals` 只返回 `decision IS NULL` 的审批；审批的解决仍由 Runtime 追加 `approval.resolved` 驱动。

### 2.3 数据表与投影

`user_version = 1`，表为 `sessions/runs/events/messages/checkpoints/approvals`。关键约束：

- `runs(session_id, request_id)` 唯一；部分唯一索引 `runs_one_active_per_session` 只允许每个会话一个 `running/awaiting_approval` run。
- `events(session_id, seq)` 唯一，`event_id` 全局唯一；`seq` 在事务内按会话取 `MAX(seq) + 1`。
- `messages` 保存完整历史，不因压缩删除；`sessions.latest_checkpoint_id` 指向最新检查点。模型可见投影仍由 Runtime 用 `[summary, ...messages.slice(cutIndex)]` 计算。
- `appendEvent` 的投影：`run.status` → `runs`；`message.user`、`message.assistant`、`tool.finished` → `messages`；`approval.requested/resolved` → `approvals`；`compaction.completed` → `checkpoints` + 会话指针。新增的 `compaction.skipped`（`compactionId`、`reason`）只持久化事件并刷新会话时间，不修改历史或检查点；`compaction.started/failed/cancelled` 同样只记录事件。
- 终态 run 不能再改成其他状态；同一终态重复事件只刷新 `updated_at`。迟到的不同状态会被拒绝，不会把失败/取消伪装成成功。
- 所有事件、消息、检查点、审批输入和 DB 内 JSON 在写入与读出时都经过 `zod` 运行时校验；未知字段被拒绝。没有把未校验值用 `as unknown` 装成领域类型。

### 2.4 启动恢复

`recover()` 在一个 `BEGIN IMMEDIATE` 事务内完成，顺序为：

1. 对每个 `running/awaiting_approval` run，扫描该会话完整历史，为没有对应 tool 结果消息的 assistant tool call 追加 `tool.finished`（`isError: true`，内容说明重启时未记录结果、未重放）。
2. 追加 `run.status = interrupted`，`reason = 'recovered_after_restart'`，`error.code = 'interrupted'`。
3. 把所有仍 `decision IS NULL` 的审批追加 `approval.resolved = cancelled`，`reason = 'expired_after_restart'`。

整个过程不调用工具、不重放外部动作。任一步失败整体回滚；重复调用是幂等空操作，返回空列表。`openHarnessStore` 在返回 handle 前已经执行一次；直接 `SqliteStore.open` 的调用方必须自己先取锁再调用 `recover()`。

## 3. 本地工具

### 3.1 构造与签名

```ts
import { createLocalTools } from './tools/index.ts';

const tools = createLocalTools({
  workspace: session.cwd,          // 每个 Runtime 会话独立构造
  protectedPaths: [dataDir, settingsPath, credentialsPath],
  environment?: NodeJS.ProcessEnv, // 默认 process.env，shell 会剔除 provider key
  shellPath?: string,             // 默认 /bin/sh
  defaultTimeoutMs?: number,      // 默认 30000
  maxTimeoutMs?: number,          // 默认 300000
  maxOutputBytes?: number,        // 默认 1048576
});

tools.list();                      // ToolDefinition[]，write_file/shell requiresApproval=true
tools.prepare(call, input);        // 纯校验与路径解析，无副作用
tools.execute(prepared, { runId, sessionId, toolCallId, signal });
```

`ToolRegistry.prepare` 没有 session context，因此 registry 在构造时绑定 `workspace` 的 realpath；没有使用主仓库当前目录，也没有跨会话共享 registry 的假设。

### 3.2 四个工具

| 工具 | 输入 | 行为 |
| --- | --- | --- |
| `list` | `path?`（默认 `.`） | 列出目录；受保护条目被过滤，符号链接只显示名字 |
| `read_file` | `path`、`offset?`、`limit?` | 按行读取 UTF-8；拒绝 NUL 二进制和超过 2 MiB 的文件；`O_NOFOLLOW` 打开最终路径 |
| `write_file` | `path`、`content` | 同目录短随机临时名 + `O_EXCL` + `fsync` + `rename`；文件模式 0600；最多 2,000,000 字节 |
| `shell` | `command`、`cwd?`、`timeoutMs?` | `/bin/sh -c`，独立进程组；超时/取消向进程组发 SIGTERM，1 秒后 SIGKILL；输出上限默认 1 MiB |

`write_file` 与 `shell` 的 `requiresApproval` 为 true。准备阶段只做 schema 校验、realpath/保护检查，不创建目录、不写文件、不启动进程；执行阶段再次解析原路径并与 prepare 记录的 canonical 路径比较，路径或符号链接变化则拒绝。

### 3.3 路径保护

`PathGuard` 规则：

- 以 workspace 的 realpath 为根；`path.resolve` 后对最近存在的祖先做 realpath，再拼回不存在的尾部。
- 结果必须严格位于 workspace 内（按路径分隔符判断，`/work-other` 不算 `/work` 内）。
- 拒绝受保护路径及其后代：调用方传入的 `protectedPaths`，以及 workspace 内任意路径段为 `.env`、`.env.*`（`.env.example` 除外）或 `.helmharness`。
- 执行前复查 canonical 路径与 prepare 时一致；符号链接指向 workspace 外会被 realpath 解析后拒绝；悬空链接和不存在的尾部按最近现存祖先处理。
- macOS 上路径比较大小写不敏感，Linux 大小写敏感；Windows 未验证。
- shell 的 `cwd` 也走同一保护；但 shell 命令本身不是 OS 沙箱，用户批准后可以访问主机。

### 3.4 shell 环境与取消

- 环境从调用方给的 `environment`（默认 `process.env`）复制，删除 `HELMHARNESS_API_KEY` 等已知 provider key、`*_API_KEY` 和 `*_AUTH_TOKEN`。测试只用虚构值。
- 已经 abort 的 signal 不会启动进程。
- 超时、取消、输出超限都会设置终止原因并保证最终 `isError: true`；即使命令随后 `exit 0` 也不会变成成功。
- 输出超过 `maxOutputBytes` 时停止收集、终止进程组，并在结果中说明；stdout/stderr 分段展示。
- 非零退出码返回 `isError: true`，同时保留 exit code、signal（如有）、stdout 和 stderr。

## 4. 实际验证

环境：隔离 Node `v26.14.0`（`/Users/liuminxuan/.npm/_npx/467e8368f001f19b/node_modules/node/bin/node`）、pnpm `11.7.0`（`/opt/homebrew/bin/pnpm`）。系统默认 Node 23 未用于本成果。

本轮执行元数据（HUD `hud_session` 脱敏快照）：`modelName = deepseek-flash · deepseek-official`，provider tag `deepseek-official`。这证实实际走的是 DeepSeek 官方路由与 `deepseek-flash` 模型标识；HUD 没有暴露 reasoning effort，因此“DeepSeek-V4.1-Flash / low”中的 effort 与完整产品名**未核实**。本轮没有修改全局设置、模型选择或供应商。

```bash
cd /Users/liuminxuan/Desktop/job-prep/02-projects/.worktrees/HelmHarness/adapters
export PATH="/Users/liuminxuan/.npm/_npx/467e8368f001f19b/node_modules/node/bin:$PATH"

pnpm install
pnpm --filter @helmharness/runtime build
pnpm --dir apps/server typecheck
pnpm --dir apps/server test
pnpm --filter @helmharness/runtime test
pnpm test
```

实际结果：

- `pnpm install`：成功，workspace 3 个项目，101 个包，`preinstall` Node 检查通过。
- `pnpm --filter @helmharness/runtime build`：成功，生成 `packages/runtime/dist`（未提交）。
- `pnpm --dir apps/server typecheck`：成功，无输出错误。
- `pnpm --dir apps/server test`：**24 项通过，0 失败**（原有 8 项设置测试 + 本轮 16 项存储/工具测试），约 1.0 秒。真实 SQLite 临时目录、真实文件、真实子进程与真实进程终止。
- `pnpm --filter @helmharness/runtime typecheck`：成功。
- `pnpm --filter @helmharness/runtime test`：**26 项通过，0 失败**（3 个测试文件）。
- 根 `pnpm test`：**50 项通过，0 失败**（Runtime 26 + server 24），退出码 0。合并 `b2df78e` 后，根测试不再因 Runtime 没有测试文件而失败。

本轮新增测试覆盖（server 16 项）：

- 会话 create/list/get、cwd/title、时间排序、非法 cwd/重复 id/非法 limit。
- `reserveRun` 的 `created/existing/busy`、完成后重放、跨会话独立。
- 事件 seq 单调、重复 id 幂等、同 id 不同内容拒绝、非法事件拒绝、终态保护。
- 消息/审批/检查点投影、完整历史在压缩后保留、`getRunOutcome`、`compaction.skipped` 持久化且不扰动恢复。
- 恢复关闭缺失工具结果、过期审批、重复恢复幂等、失败整体回滚（SQLite trigger 注入失败）。
- 数据库 JSON 损坏时读取失败。
- 同进程第二实例拒绝、SIGKILL 持有者后重新取得锁。
- 两个真实子进程同时 `reserveRun`，结果恰为 `created + busy`。
- `openHarnessStore` 在恢复前取锁、失败释放锁、默认新库不覆盖旧 `harness.sqlite`、关闭幂等。
- 工具 prepare 无副作用、schema 越界、execute 输入篡改拒绝。
- list/read 真实文件、受保护 `.env`/`.helmharness`、二进制/大文件、`..` 与绝对路径越界、符号链接别名与越界链接。
- 原子写、0600 权限、无残留临时文件、父路径为文件、只读目录失败、符号链接换向复查。
- shell 环境剔除、非零退出、stderr、cwd 校验。
- shell 超时进程组终止（检查后台子进程消失）、取消、输出上限，以及 trap 后 exit 0 仍记为失败。

## 5. 已知边界

- Runtime `b2df78e` 的两个已知反例修复仍在 Runtime 原执行者处；本轮只验证接口兼容与已提交测试，不把这两个修复算作已验证。
- 没有 HTTP 层、SSE、服务启动入口和前端接线；`fastify` 只是加入依赖清单。`openHarnessStore` 与 `createLocalTools` 尚未被生产路由调用。
- 没有真实模型调用、付费请求、上游执行内核或浏览器验证；本成果只覆盖本地持久化与本地工具行为。
- 数据库 schema 目前只有 v1，没有迁移框架；后续改表需要先设计 `user_version` 迁移，不能靠改 `harness-v2.sqlite` 现有表。
- 会话标题更新、删除、cursor 分页、事件归档/保留策略未实现。
- `openHarnessStore` 失败路径和锁竞争已测；真实服务进程的启动/关闭生命周期尚未接入，因此“服务退出时释放锁”只有单元测试与子进程证据，不是完整应用证据。
- shell 明确不是 OS 沙箱。路径保护只约束文件工具和 shell 的 `cwd`，不约束已批准命令读取主机其他位置；用户批准是唯一控制。环境剔除覆盖常见 provider key 名称与 `*_API_KEY`/`*_AUTH_TOKEN`，不能保证命令不通过文件或其它渠道取得凭据。
- 文件工具仍存在极窄的目录换向 TOCTOU 窗口：执行前 realpath 复查与最终 `mkdir/open/rename` 之间，若同机恶意进程替换父目录，仍可能越界。最终文件读取用 `O_NOFOLLOW`，写入用同目录 rename，缩窄了路径但不能替代 `openat` 级别隔离；后续可改为目录 fd + 相对操作。
- `list` 最多 2000 条/200k 字符，`read_file` 最多 2 MiB/200k 字符，`write_file` 最多 2,000,000 字节，shell 输出默认 1 MiB；这些上限在常量中，尚未配置化。
- 只验证 macOS arm64 + Node 26；Linux/Windows、不同文件系统大小写行为和网络文件系统未验证。
- 数据库文件已 `0600`，但 WAL/SHM 的权限由 SQLite 管理，未单独断言。

## 6. 集成建议（给主 Codex）

1. 保持 Store 是唯一业务写入路径；路由不要直接写 SQL，也不要在 SSE 发布前绕过 `appendEvent`。`await appendEvent` 返回后再推送事件，才能保证“先持久化后发布”。
2. 服务启动固定为“取实例锁 → 打开业务库 → recover → 接收请求”；关闭时 `handle.close()`。不要为了“清理残留”删除 `instance-lock.sqlite`，那会重新引入竞态。
3. 每个会话用自己的 `session.cwd` 构造一个 `createLocalTools`，并把 `dataDir`、设置文件、凭据路径放进 `protectedPaths`；不要跨会话复用同一个 registry。
4. 错误映射建议：`INVALID_INPUT` → 400，`INSTANCE_LOCKED` → 409/503，`STORE_FAILURE` → 500；`loadSession` 的未知会话单独映射 404。
5. SSE 重连用 `listEvents({ sessionId, afterSeq })`；事件 id 与 `seq` 可直接作为 Last-Event-ID 语义的一部分。审批列表用 `listPendingApprovals` 恢复 UI 的待批准状态。
6. 模型可见历史必须由 Runtime 用 `checkpoint + messages` 计算；不要为了省 token 删除 `messages` 表内容，否则完整历史与恢复证据会一起丢失。
7. 加 HTTP 层时再使用已加入的 `fastify@5.12.8`，不要改 server 依赖清单；修改 schema 前先补迁移与真实旧库副本测试。
8. 测试继续用真实 SQLite 临时目录和真实子进程；不要用 mock 替换 better-sqlite3 来证明锁、事务或恢复。新增边界时优先补“失败回滚”和“重复调用”两类断言。

## 7. 提交与回滚

- 分支：`codex/storage-tools`
- 输入基线：`b1952f6a64622778e6e42fb25402a4c6f8e49d1d`
- 存储提交：`26080e8` `feat(server): add SQLite runtime store with instance ownership`
- 工具提交：`6e59f98` `feat(server): add workspace-bound local tools`
- Runtime 合并：`9a75971`（合并 `b2df78e` `feat(runtime): implement agent loop, DeepSeek adapter and compaction`）
- `compaction.skipped` 兼容：`ae44e8f` `feat(server): accept compaction.skipped runtime events`
- 文档提交：本文件所在提交，可用 `git log -1 -- docs/work/storage-tools.md` 查看。

回滚只操作本分支：`git revert 26080e8 6e59f98`，或回到输入基线。没有推送、发布或修改账户/供应商。运行库是新文件，删除 `dataDir/harness-v2.sqlite*` 可重置开发数据；不要在没有确认的情况下删除用户实际数据或旧 `harness.sqlite`。
