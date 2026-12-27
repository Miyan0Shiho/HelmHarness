# 进程执行边界

`LocalToolRegistry` 的前台 `shell` 与 `ProcessTaskManager` 的后台管道、PTY 均调用 `launchExecution`。模型输入不能指定或升级执行策略；宿主通过 `CreateLocalToolsOptions.executionPolicy` 提供策略，在 registry 构造时复制并冻结。旧审批始终留在原 registry 的快照中。启动前再次核对工作区的设备/inode及保护路径，替换目录或重绑定保护路径不会让旧权限跟随新目标。

```ts
createLocalTools({
  workspace,
  protectedPaths: [serviceDataDir, credentialDirectory],
  executionPolicy: { mode: 'workspace-write', network: 'off' },
});
```

策略由 `read-only`、`workspace-write`、`full-access` 三种文件写入范围及独立的 `network: 'off' | 'on'` 组成。写入范围分别为空、工作区、整个文件系统；显式策略均保留受保护路径与 `.env` / `.env.*` / `.helmharness` 的读取和写入禁令。因此终端也不能读取 `.env.example`。后台日志由宿主写入，程序不能因此获得数据目录权限。没有额外开放公共临时目录；需要临时文件的命令应选择工作区内可写路径。

当前受限执行使用 macOS Seatbelt（`/usr/bin/sandbox-exec`）进行真实 OS 隔离。`network: 'off'` 不开放 TCP、UDP、任意 Unix socket 或本地绑定，不依赖 `HTTP_PROXY` 约定。沙箱不可用时拒绝执行，不退回普通 shell。非 macOS 暂不提供受限后端。为旧调用方保留的省略策略、无保护路径 `full-access/on` 是显式兼容入口；正常产品入口应传入策略。文件工具沿用自身的 PathGuard，审查会话另由只读工具集限制。

实现固定依赖 `@anthropic-ai/sandbox-runtime@0.0.83` 与 `node-pty@1.1.0`。前者的 [macOS profile builder](https://github.com/anthropics/sandbox-runtime/blob/main/src/sandbox/macos-sandbox-utils.ts) 使用逐调用的 read/write/network 配置，避免 `SandboxManager` 全局单例可变策略在会话间竞争。构造器位于锁定包的 `dist/sandbox/macos-sandbox-utils.js`，不是顶层导出；升级时须核对 API 并重跑实际隔离测试。PTY 使用 [node-pty](https://github.com/microsoft/node-pty) 的 `spawn/onData/onExit/write/resize/kill`。macOS 预编译 spawn-helper 的可执行权限由根安装脚本处理；分配失败明确报错，不能以管道冒充终端。

默认环境只复制 PATH、HOME、用户、locale、终端与临时目录等基础项。显式 environment 作为宿主声明的额外必要值，仍移除凭据类名称和动态加载/启动注入变量。启动器不加载 dotenv，也不读取凭据文件。

Windows 上，服务保护路径及所有显式策略继续要求 OS 沙箱，没有可用后端时在创建进程前拒绝。只有省略策略且没有保护路径的兼容入口、宿主配置或已明确信任的 Hook 可以启动普通命令。默认使用系统安装的 Git for Windows 的 `usr/bin/sh.exe`。需要直接安装的 CPython 3（标准库即可），可由宿主通过 `HELMHARNESS_SHELL_PYTHON` 指定工作区外的 `python.exe` 绝对路径。启动器使用 `-I -S -B` 运行随附脚本，先把自身加入关闭时终止子进程的 Windows Job Object，成功后才在工作区启动命令。任务 PID 为监督进程的原生 PID。Job Object 管理生命周期，不提供文件或网络隔离。Windows PTY 使用 `node-pty@1.1.0` 自带的 ConPTY DLL。正常退出后需清理该版本的私有输出 worker，升级时须复测交互、窗口尺寸、回收与进程退出。

Hook 仍从 JSON 标准输入接收事件，在可信工作目录运行。命令环境执行凭据及加载器过滤。标准输出按 UTF-8 跨块解码，上限 128 KiB。超出时终止执行并丢弃整份决策和改写结果，允许阻断的同步事件按阻断处理，避免截断后的早期允许盖过末尾拒绝。异步与仅通知事件仍只记录结果。

Windows 文件权限通过系统自带的 Windows PowerShell 和支持 DACL 的本地文件系统实现。模型配置、MCP 与 Hook 配置的原子替换、`write_file` 新文件和独立任务日志目录在写入内容前只授权当前账户、SYSTEM、Administrators。日志文件继承各自会话目录的权限。覆盖已有工作区文件时保留其访问权限，无法保持时停止写入。用户指定的上级目录权限不变。`write_file` 与 `edit` 写完同目录临时文件后核对文件身份再替换。Node 缺少带比较条件的原子替换，最终校验和改名之间仍有并发窗口。

会话主库和文件元数据库 `files.sqlite` 由 SQLite 自行创建 WAL 与共享内存文件。服务读取现有库的结构信息后，在迁移与恢复前保护主库、`-wal` 和 `-shm` 三个文件。拒绝已有的链接别名。Windows 只替换当前账户拥有且仅含继承允许项的文件 ACL，已有受保护 DACL 必须符合私有权限要求。不能确认时停止打开，保留用户自定义规则。POSIX 文件权限为 `0600`。此检查不改动上级目录，也不能撤销其他程序早已取得的打开句柄。

Windows 权限核验通过 Node Worker 连接 PowerShell 子进程的匿名标准流，同一进程在连续操作时复用，每次都重新核验。空闲 3 秒后退出。单次请求在助手内超时 12 秒，调用方最多等待 15 秒。超时或响应标识不匹配时拒绝当前操作并重建连接，不自动重放可能已完成的写入。

实例锁首次创建 Windows 数据目录时，仅对新建的最后一级目录应用私有 DACL，让后续辅助文件继承。已有数据目录权限保持原样。此时其他辅助库仍依赖宿主已有的目录权限，部署时应使用仅当前用户可访问的数据目录。

`task_start` 默认继续使用管道；`pty: true` 可配 `cols/rows`（默认80/24，范围1–1000），通过 `task_resize` 更新尺寸。PTY 的 stdout/stderr 合并为真实终端流，保留终端控制码。`task_input` 原样写入，`eof` 向 PTY 发送 EOT（Ctrl-D），不能声称半关闭终端。取消等待不杀后台任务；停止、超时和 registry close 回收执行组。交互式 shell 的 job-control 组在第一次信号前通过进程树快照纳入清理；进程正常退出也清理剩余普通后台子组。

管道输入在等待写入回调前预留 EOF，防止并发请求在这次输入后追加字节。任务结束后立即关闭日志句柄。读取已结束的任务时，先核验文件身份、链接数、长度和修改时间。完整落盘的日志释放内存副本，超出磁盘配额的任务仍保留最近最多 128 KiB。并发关闭调用等待同一次回收。清理只删除身份和状态仍匹配的日志以及已经为空的目录，其他文件留给宿主核对。

使用 Node.js 22.18 或更新版本运行 `node --test --test-concurrency=1 apps/server/tests/execution-policy.test.ts apps/server/tests/sandbox-execution.test.ts apps/server/tests/pty-process.test.ts apps/server/tests/task-lifecycle.test.ts`。OS 测试使用临时目录、测试自有进程和随机 loopback 端口，覆盖正常操作与真实权限拒绝。它们不调用模型、不读取根 `.env`、不连接用户现有服务。Windows 的实测范围与依赖缺口见[平台复核记录](../../../../docs/work/windows-platform-audit.md)。
