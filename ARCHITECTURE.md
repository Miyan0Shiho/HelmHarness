# 架构

> 历史记录：2026-12-03 对应未跟踪实现、应用配置与生成物已按用户要求清理。下文的路径、命令、测试与实现状态仅对应清理前工作树，不代表当前应用或重写决定。最新要求与停点见[工作状态](docs/work/current.md)。

## 当前事实

HelmHarness 已建立可运行的单 Agent 本地 Web 应用，代码位于 `apps/` 与 `packages/`。共享契约、执行内核、SQLite 存储、本地工具、Fastify HTTP/SSE 服务与 React 界面各自成模块。真实 DeepSeek 兼容模型只完成绑定网关的 models 认证，两个同 origin 的既有凭据在 chat 上均因余额/配额 403 阻塞；当前浏览器与协议验证使用受控 HTTP/SSE fixture。事实与未验证项见[工作状态](docs/work/current.md)。

## 技术栈

全栈 TypeScript 6、Node.js 26 LTS、React 19、Vite 8、Fastify 5、SQLite（better-sqlite3 13、Drizzle ORM 0.45）、Zod 4、OpenAI JavaScript SDK 7。模型流式传输使用 SSE，控制操作使用 HTTP。测试使用 Vitest 4 与 Playwright 1.65（本机 Chrome）。版本依据见[技术栈](docs/technology.md)。

## 模块与职责

| 模块     | 位置                                                 | 职责                                                                |
| -------- | ---------------------------------------------------- | ------------------------------------------------------------------- |
| 共享契约 | `packages/contracts`                                 | API、消息、运行、审批、事件、设置与 `activeStream` 的 Zod 边界      |
| 执行内核 | `packages/core`                                      | Agent 循环、模型适配、工具调度、取消、上下文组装与压缩              |
| 本地服务 | `apps/server`                                        | Fastify 路由、SSE、设置、实例写锁、启动与关闭、静态资源             |
| 持久化   | `apps/server/src/storage`                            | Drizzle schema、迁移、事务、事件游标、恢复与会话详情的流片段重建    |
| 本地工具 | `apps/server/src/tools`                              | 受限文件工具、原子写入、受保护路径、进程组命令与 shell 环境清理     |
| Web      | `apps/web`                                           | React 工作台、SSE 订阅、草稿、审批、设置与响应式布局                |
| 测试     | `packages/core/tests`、`apps/server/tests`、`tests/` | 内核、存储、工具、HTTP 协议集成、凭据路由、实例锁、浏览器路径与性能 |

## 运行与状态流

```text
浏览器 --HTTP--> Fastify --调用--> AgentEngine --模型--> OpenAI 兼容服务
                         |              |
                         |              +--工具--> 文件 / 本机 shell
                         |              |
                         +--SQLite <---+ 消息、运行、审批、事件、压缩检查点
浏览器 <--SSE 回放/推送-- 事件表
```

- 浏览器只观察和提交要求；运行、审批和工具副作用在服务端。刷新或断线不取消工作。
- 一次运行先持久化输入，再进入模型循环。模型返回完整终止证据后才写 assistant 消息并执行工具。
- 事件先提交数据库，再推送给订阅者；`Last-Event-ID`/游标支持重连回放。
- 压缩只追加检查点，不删除原始历史；模型上下文由检查点摘要与之后的消息组成。

## 关键不变量

1. 每个会话最多一个 `running`/`awaiting_approval` 运行，由数据库部分唯一索引保护；`requestId` 在会话内唯一去重。
2. 审批绑定运行和具体工具调用；终态运行的未决审批过期，旧审批不能作用于新运行。
3. 取消绑定 `runId`，传递到模型请求、摘要和工具进程组；已发生副作用不回滚，未知结果如实记录。
4. 工具开始与结果都先持久化；重启只修复已经提交的事实，不自动重放可能已发生的副作用。
5. 压缩边界不跨越未闭合工具组，空摘要或未减小上下文不替换检查点。
6. 数据目录写所有权由独立锁库的 SQLite `BEGIN EXCLUSIVE` 事务承担，先于恢复执行；第二实例遇到 SQLITE_BUSY 即被拒绝，崩溃由操作系统自动释放。
7. 工具不能访问数据目录或 `.env`；模型调用的 shell 不继承服务自己的 provider key。

这些不变量的行为测试与证据见[整合与验收](docs/work/deepseek-integration.md)，机制解释见[运行机制与面试追问](docs/mechanisms.md)。界面经过两轮独立审查（`A`（旧路径：`.design/review-a.md`）、`B`（旧路径：`.design/review-b.md`）），性能条件与数值见 `output/playwright/performance.json`。

## 边界与未定

- 命令工具是用户批准的本机 shell，不是操作系统沙箱；它能读取当前用户权限内的内容。
- 上下文 token 估算是保守近似，不是提供方 tokenizer；真实模型 usage 校准未完成。
- 真实 DeepSeek 模型的流式工具、`reasoning_content` 回传与压缩续行仍需有效凭据验收。
- 长期记忆、MCP、Skills、多 Agent 管理与浏览器自动化不属于当前首版实现。
- TimeHelm 后续负责大量 Agent 的组织管理，本项目保持单 Agent 边界。

## 独立实现与参考

DeepSeek Harness 的固定源码研究为 `4b399c39a6d1479cd84ca591b4d7c88e24d38a96`，位于本机独立目录。项目采用其机制研究的思路，但请求字段、事件、存储和界面独立实现。研究入口见[docs/research](docs/research/README.md)，历史结论不自动成为本仓库的已验证事实。

## 当前目录

| 路径                 | 职责                                           |
| -------------------- | ---------------------------------------------- |
| `apps/server`        | 本地 HTTP/SSE 服务、设置、实例锁、SQLite、工具 |
| `apps/web`           | React 工作台与样式                             |
| `packages/contracts` | 共享 Zod 契约                                  |
| `packages/core`      | Agent 循环、模型适配、上下文压缩               |
| `tests`              | HTTP 协议集成、浏览器 E2E、性能与支持 fixture  |
| `output/playwright`  | 浏览器截图、测量与性能数据                     |
| `docs/`              | 产品、技术、架构、决定、开发、学习与工作状态   |
| `scripts/`           | 运行时检查、开发启动与文档检查                 |
