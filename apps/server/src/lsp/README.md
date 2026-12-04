# LSP 代码导航适配器

本目录把真实语言服务器组合成 Runtime 的只读 `ToolRegistry`，不进入内核，也不经由 shell 或正则搜索伪造语义。

## 对外接口

```ts
import { createLspTools } from './lsp/index.ts';

const lsp = createLspTools({
  workspace: sessionCwd,
  protectedPaths: [dataDir, '.env', '.helmharness'],
});

// 可选预热；返回每个 (server, project root) 的真实状态。
await lsp.connect({ path: 'src/main.ts' });
// 或 await lsp.connect({ language: 'python' });

// 与本地文件/进程工具共同组成一个 ToolRegistry 后交给 Runtime。
lsp.list();        // lsp_definition / lsp_references / lsp_implementation / lsp_hover
lsp.status();      // serverId, version, compilerVersion, root, state, pid, restarts, error
await lsp.close(); // 发送 didClose/shutdown/exit，超时后终止子进程；幂等
```

`prepare` 只做参数、路径、语言与服务定义校验，不启动进程；`execute` 才惰性连接。会话/服务关闭时必须调用 `close()`。

## 工具

| 名称 | 语义 |
| --- | --- |
| `lsp_definition` | `textDocument/definition`；导入别名会再向同一 server 查一次源定义 |
| `lsp_references` | `textDocument/references`，默认包含声明 |
| `lsp_implementation` | `textDocument/implementation`；server 未声明该能力时明确返回不支持 |
| `lsp_hover` | `textDocument/hover`，markdown/plaintext 转文本 |

输入：`path`（workspace 相对或绝对）、`line`/`character`（0 基、UTF-16，和 LSP 一致）。输出使用 1 基显示位置，包含 workspace 相对路径和受守卫的单行片段；位置范围为 `startLine:startCharacter-endLine:endCharacter`。

## 服务器与项目根

- 内建固定 server：`typescript-language-server` 6.0.1 + TypeScript 6.0.3、`pyright` 1.1.414。用 `process.execPath` 加包内入口启动，不依赖全局 PATH，也不允许项目文件指定命令。`status()` 的 `version`/`compilerVersion` 来自已安装包。
- TypeScript 内建默认通过 `initializationOptions.tsserver.path` 固定使用 host 安装的 TypeScript 6.0.3 的 `lib/tsserver.js`；不会执行 workspace `node_modules/typescript` 的入口。`disableAutomaticTypingAcquisition: true` 关闭隐式 npm 获取类型。项目内 TypeScript 仅能由显式 trusted custom server 配置选用。
- 项目根按文件上溯查找固定标记：TS/JS 为 `tsconfig.json`、`jsconfig.json`、`package.json`；Python 为 `pyrightconfig.json`、`pyproject.toml`、`setup.py`、`setup.cfg`、`requirements.txt`。标记只做存在性检查，不执行内容。
- 每个 `(server, root)` 一个 stdio 连接；同一 root 首次查询会预打开最多 200 个受支持源文件（跳过 `node_modules`、`.git`、构建目录和符号链接），以保证跨文件结果不依赖查询顺序。
- 文档同步使用 full-text `didOpen`/`didChange`/`didClose`；每次查询重新读取查询文件，并刷新已记录依赖的 mtime 变化，因此修改后的内容与位置会反映到下一次结果。

## 生命周期与边界

- 请求超时和取消都使用 `vscode-jsonrpc` 的 `CancellationToken`，服务器未响应时客户端主动 `$/cancelRequest`；超时不杀 server。
- 意外退出会拒绝在途请求并记录 stderr 尾部；下一次查询最多重启 `maxRestarts` 次（默认 3），超过后返回明确错误。
- `close()` 先对已打开文档发送 `didClose`，再 `shutdown`/`exit`，最后按超时 SIGTERM/SIGKILL。
- 输入路径必须落在 workspace 内且不在 protectedPaths；结果位置可以指向 workspace 外或受保护路径，但只报告位置和 URI，不读取字节。
- 自动项目配置只能提供静态标记，不能启动任意 command。显式传入的 `servers` 视为可信配置，仅供调用方/测试使用。

## 已知限制

- Pyright 1.1.414 未声明 `implementationProvider`，所以 Python 的 `lsp_implementation` 返回不支持，不用 references 猜实现。
- 预打开上限 200 个文件；超大 monorepo 只覆盖部分文件，仍可查询，但不保证所有依赖已打开。
- 当前只覆盖 definition/references/implementation/hover，没有 diagnostics、rename、symbols、代码操作。
- 内建 TypeScript 有意忽略 workspace TypeScript；需要项目 TS 的调用方必须显式传入 trusted server 定义（例如 `tsserver.path` 或 `--tsserver-path`）。
- 内建 TypeScript 依赖 server 生产依赖中固定的 `typescript` 6.0.3；安装不完整时 LSP 模块启动会明确失败。

## 验证

在 Node 26 下：

```bash
cd apps/server
node --test tests/lsp-real.test.ts tests/lsp-lifecycle.test.ts
```

`lsp-real.test.ts` 使用临时真实 TS 跨文件项目和 Python 跨文件项目，实际启动两个语言 server 并验证 definition/hover/references/implementation（Python implementation 明确不支持）、修改文件后的新位置与新引用；另用一个会在执行时写 marker 的伪 workspace TypeScript 项目，验证内建导航不会执行该入口。`lsp-lifecycle.test.ts` 用受控 fixture server 验证 timeout、`$/cancelRequest`、server 退出/重启、启动失败、外部/受保护目标不读内容、URI 含空格和 close 清理。