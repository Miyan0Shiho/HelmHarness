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

`task_start` 默认继续使用管道；`pty: true` 可配 `cols/rows`（默认80/24，范围1–1000），通过 `task_resize` 更新尺寸。PTY 的 stdout/stderr 合并为真实终端流，保留终端控制码。`task_input` 原样写入，`eof` 向 PTY 发送 EOT（Ctrl-D），不能声称半关闭终端。取消等待不杀后台任务；停止、超时和 registry close 回收执行组。交互式 shell 的 job-control 组在第一次信号前通过进程树快照纳入清理；进程正常退出也清理剩余普通后台子组。

验证入口：在项目要求的 Node 26 环境运行 `node --test --test-concurrency=1 apps/server/tests/execution-policy.test.ts apps/server/tests/sandbox-execution.test.ts apps/server/tests/pty-process.test.ts`。OS测试只用临时目录、测试自有进程和随机 loopback 端口，覆盖正常操作与真实权限拒绝；不调用模型、不读取根 `.env`，不连接用户现有服务。
