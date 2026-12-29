# 首版技术栈与采用依据

## v0.5.0 正式采用（2026-12-15 统一工作区与架构升级）

当前工程采用统一 pnpm 11.7 四包工作区（`packages/contracts`、`packages/runtime`、`apps/server`、`apps/web`），Node 声明范围为 `^22.22.2 || >=24.0.0`，使用 TypeScript 6.0.3、Fastify 5、Zod 4、better-sqlite3 13 与 OpenAI Node SDK 7.68（聚焦 DeepSeek 原生协议）；内核使用 Vitest，服务端使用 Node test，浏览器验收使用本机 Chrome + Playwright 1.65.1。

- **共享契约层（`@helmharness/contracts`）**：单一真相源承载四档权限、审批动作、模型定价与协议 Schema，消除前后端手工类型漂移。
- **安全与时空基础设施**：macOS Keychain 凭据存储、内容寻址 `BlobStore`、Shadow-Git 裸仓工作区快照、QuickJS WASM 沙箱（56 MiB / 事件驱动唤醒 / 安全 OOM 释放）。
- **轻量高性能前端（`apps/web`）**：React 18.3.1 + Vite 6.4.3 + Tailwind CSS v4 + Radix UI + Zustand + `shiki/core`（JS 正则引擎按需加载 24 语言，零 Oniguruma WASM，生产产物 4.4 MB / 主包 93 kB gzip）+ KaTeX + ReactMarkdown。
- **传输协议**：全站单一 REST（`/api/*`）+ 会话 SSE（`/api/sessions/:id/stream`）+ 全局 SSE（`/api/stream`）。

## v0.4.0 正式采用（2026-12-15 单协议自研前端切换完成）

当前工程固定为 Node 26.14、pnpm 11.7、TypeScript 6.0.3、Fastify 5、Zod 4、better-sqlite3 13 与 OpenAI Node SDK 7.68；内核使用 Vitest，服务端使用 Node test，浏览器验收使用本机 Chrome + Playwright 1.65.1。

- **自研 Web 前端（`apps/web`，独立锁文件）**：React 18.3.1 + Vite 6.4.3 + Tailwind CSS v4 + Radix UI Primitives（Dialog / DropdownMenu / Popover / Switch / Tabs / Tooltip）+ Lucide Icons + Zustand + Shiki + KaTeX + ReactMarkdown（remark-gfm / remark-math / rehype-katex）。
- **传输协议**：彻底移除历史 `@deepseek-ai/dsh-*`、`@deepseek-ai/cordis*`、`apps/server/src/dsh/` 与 `vendor/dsh-web`，前后端收敛为单一 REST（`/api/*`）+ SSE（`/api/sessions/:id/stream`）协议，Fastify 直接托管 `apps/web/dist`。
- **v0.2.0–v0.3.0 服务端能力栈**：官方 MCP TypeScript SDK 1.32.2、yaml 2.9.1、typescript-language-server 6.0.1 / Pyright 1.1.414、Playwright 共享浏览器（支持动态 `resize`）、独立 MIT macOS 原生桌面 helper（`vendor/macos-desktop`）、Python 文档处理 worker（PyMuPDF/ReportLab/python-docx/python-pptx/Pillow/Poppler/LibreOffice/Tesseract/Pandoc/TeX Live）。

## 2026-12-03 重启后的历史过渡记录（已被 v0.4.0 替代）

当前为Node 26.14、pnpm 11.7、TypeScript 6、Fastify 5、better-sqlite3 13与OpenAI Node SDK 7.68；内核使用Vitest，服务端使用Node test，浏览器使用Playwright。前端保留DSH alpha.2已验证的React 18.3.1/Vite 6.4.3，在apps/web使用独立锁文件。没有采用Drizzle、Tailwind、ESLint/Prettier或@fastify/sse作为当前实现层；实际命令以开发说明与package清单为准。DSH聊天使用HTTP/WS，原生设置分区与header操作使用REST，状态提示另用SSE。

v0.2.0 扩展使用官方 MCP TypeScript SDK 1.32.2、yaml 2.9.1、typescript-language-server 6.0.1 / TypeScript 6.0.3、Pyright 1.1.414；浏览器使用已安装 Chrome 与 Playwright 1.65.1，桌面选择性 vendor 独立 MIT 原生 helper。协议与原生进程均留在服务适配器，不进入 Runtime。具体生命周期、能力边界与复跑依据见[架构](../ARCHITECTURE.md)、[决定记录](decisions.md)和[开发说明](development.md)。

以下为清理前的选型与预实验历史，不能覆盖本段的当前采用。

> 历史记录：2026-12-03 对应未跟踪实现、应用配置与生成物已按用户要求清理。下文的路径、命令、测试与实现状态仅对应清理前工作树，不代表当前应用或重写决定。最新要求与停点见[工作状态](work/current.md)。

2026-12-02，为 macOS 本地 Web 首版选定全栈 TypeScript。工具调用与上下文压缩由本项目独立实现。产品范围和期限见[产品说明](product.md)。

## 已选技术栈

| 层次         | 选择                                               | 用途                                                           |
| ------------ | -------------------------------------------------- | -------------------------------------------------------------- |
| 语言         | TypeScript 6，严格类型检查                         | 前端、本地服务、Agent 内核与共享契约                           |
| 运行时       | Node.js 26 LTS                                     | 模型网络请求、流式事件、文件与进程工具                         |
| 前端         | React 19、Vite 8、Tailwind CSS 4                   | 对话、工具过程、上下文状态和成果界面                           |
| 本地服务     | Fastify 5                                          | HTTP API、应用生命周期与本地资源访问                           |
| 流式传输     | HTTP 命令与 SSE，采用 `@fastify/sse`               | 提交要求、停止执行，以及模型和运行事件推送                     |
| 契约与校验   | Zod 4                                              | API、工具和外部数据边界的解析及类型推导                        |
| 持久化       | SQLite、better-sqlite3 13、Drizzle ORM 0.45        | 会话、运行事件、工具结果和压缩记录；数据库迁移采用 Drizzle Kit |
| 模型接入     | Provider Adapter 与 OpenAI 官方 JavaScript SDK     | 首个适配器接入 OpenAI 兼容协议，包括 DeepSeek；保留提供方差异  |
| Agent 与压缩 | 自主实现的 TypeScript 模块                         | 执行循环、工具调度、上下文预算、压缩控制与状态管理             |
| 工程组织     | pnpm 11 workspace                                  | 依赖、共享契约与模块组织                                       |
| 检查与测试   | TypeScript、ESLint、Prettier、Vitest 4、Playwright | 静态检查、行为与集成测试、真实浏览器验收                       |

本次兼容预实验使用 Node 26.14.0、pnpm 11.7.0、TypeScript 6.0.3、React 19.3.1、Vite 8.4.1、Tailwind CSS 4.3.5、Fastify 5.12.8、Zod 4.6.7、better-sqlite3 13.2.0、Drizzle ORM 0.45.4、OpenAI SDK 7.68.0、Vitest 4.1.11 和 Playwright 1.65.2。完整版本和输入摘要见[预实验记录](research/stack-compatibility.json)。

这些版本是当前工程的基线，已写入 `package.json` 与 `pnpm-lock.yaml`。`scripts/check-runtime.mjs` 在安装与开发启动时核对 Node/pnpm；Drizzle Kit、ESLint、Prettier、Vitest 与 Playwright 已接入实际命令。后续升级应同时更新锁文件并复跑[开发说明](development.md)中的检查。

## 运行方式与职责

浏览器中的 React 界面调用本机 Fastify 服务。开发时由 Vite 提供前端开发服务；应用构建后，由本地服务提供前端静态文件与 API，形成一个本地访问入口。

发送要求、停止等控制操作使用 HTTP 请求。模型增量、工具过程与运行状态通过 SSE 推送。事件保存、重连补发和 Agent 生命周期由应用实现，SSE 插件提供传输机制。

Agent 内核持有执行过程，通过模型、工具与存储接口访问外部能力。Fastify 路由负责输入与传输，React 负责展示和用户输入。上下文压缩由内核中的上下文模块控制，压缩调用通过模型适配器完成。

模型 SDK 承担协议请求与流式响应。本项目编写 Agent 循环、工具调用与结果回填、状态管理、上下文组装和压缩逻辑。参考成熟 Harness 的设计后独立实现，遵循[实现边界](product.md)。

工具首先使用 Node.js 的文件和进程能力。需要 MCP 时使用官方 TypeScript SDK 接入，具体协议版本在接入时锁定。模型选择、精确 Token 计算与压缩算法继续按真实提供方能力调研，不把兼容协议视为所有行为完全相同。

## 两条可行路线的比较

| 路线                                              | 适用特点                                                                       | 本次判断                                                                                               |
| ------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| React 与 TypeScript、Node.js 服务及内核           | 共享事件与工具契约，使用同一工具链管理浏览器和本地运行过程                     | 采用。当前工作集中在模型调用、工具执行、状态、上下文与本地交互                                         |
| React 与 TypeScript、Python 与 FastAPI 服务及内核 | 便于直接集成 Python 的训练、推理与数据处理库，需要维护两套运行环境和跨语言契约 | 当前首版通过 API 调用模型，单一 TypeScript 工具链更贴近交付范围。Python 仍可作为具体工具或独立实验使用 |

本机 DeepSeek Harness 固定源码基线 `4b399c39a6d1479cd84ca591b4d7c88e24d38a96` 也以 TypeScript 和 React 为主要应用技术。本次只读核对架构与依赖，参考目录未修改。选择 TypeScript 便于阅读对照，其源码仍作为独立研究资料。

## 存储与传输的取舍

SQLite 适合当前本机应用的数据保存方式，用户启动应用时不需要单独管理数据库服务。Drizzle 提供类型化数据库访问与迁移工具，事务边界和事件语义由本项目设计。

better-sqlite3 使用同步数据库接口，因此数据库操作需要保持短小。启用 WAL 可以改善读写配合，SQLite 仍同时只允许一个写入者。工具进程、模型请求与长时间工作不放入数据库事务，具体实现与负载需要后续验证。[SQLite 适用范围](https://www.sqlite.org/whentouse.html)、[WAL 说明](https://www.sqlite.org/wal.html)、[Drizzle SQLite 支持](https://orm.drizzle.team/docs/sqlite/get-started-sqlite)。

首版主要需要服务端持续推送事件，控制操作可以通过 HTTP 提交，因此采用 SSE。Fastify 的 SSE 插件支持流式输出、事件标识与连接生命周期，应用负责持久化及恢复策略。[Fastify SSE](https://github.com/fastify/sse)。

## 已做的验证

### 依赖兼容预实验（2026-12-02，历史记录）

在本机 macOS arm64 的临时目录中，使用隔离 Node 26.14.0 与上述依赖完成以下预实验：

- SQLite 保存后关闭并重新打开，数据仍存在；事务回滚与 WAL 模式检查通过。
- Fastify 通过真实本地 HTTP 连接发送 SSE，客户端收到两条带事件标识的数据。
- Zod 输入解析及 JSON Schema 导出通过。
- TypeScript 严格检查通过，React、Vite、Tailwind 前端构建通过。
- Vitest 与 Playwright 的 CLI 版本命令正常；当时未执行应用测试套件或浏览器验收。
- OpenAI SDK 导入与构造通过，未发送真实模型请求。

预实验定位了本机 npm 10.9.2 的依赖解析器异常，并改用 pnpm 完成依赖准备。当时通过 `allowBuilds` 允许 better-sqlite3 的原生构建。当前锁定版本随包交付二进制，已改为[安装后实测 SQLite 读写](development.md#当前环境)。前端使用 Vite 的标准客户端类型声明。

### 当前应用验证（2026-12-02 深夜）

预实验后已建立并运行完整应用：

- `pnpm typecheck`、`pnpm lint`、`pnpm test`、`pnpm build`、`pnpm format:check` 通过；Vitest 8 个文件、79 项，包括 core 内核/模型适配、SQLite、工具、HTTP 协议集成、实例锁与凭据路由。
- `pnpm exec playwright test` 使用本机 Google Chrome（`channel: 'chrome'`，不下载浏览器）运行 7 项真实浏览器路径：未配置首屏、模型设置、新建会话、逐次审批、拒绝、停止、刷新续接与草稿、压缩后继续、390px 与真实 200% 等效视口。性能 spec 另测首屏请求/传输量与帧时间。
- 性能测量记录首屏请求/传输量、长任务与连续操作帧时间，条件与数值见 `output/playwright/performance.json`；截图见 `output/playwright/`。
- 真实 DeepSeek 兼容模型只完成到绑定网关的 `GET /models` 认证（两次 200/115 个模型）；两个同 origin 的既有凭据在 `deepseek-v4.1-flash` 上都返回 403 `insufficient_user_quota`，工具闭环、摘要续行、usage 与 reasoning 回传未完成。自动化浏览器路径仍使用受控 HTTP/SSE 替身，不能替代真实模型结论。

当前终端可通过隔离 PATH 使用 Node 26.14.0；项目在 `package.json` 的 `engines` 与 `scripts/check-runtime.mjs` 中固定并核对版本。Node 26 处于 Active LTS，[Node.js 发布计划](https://github.com/nodejs/Release)只说明支持周期，不构成本机兼容证明。

以上覆盖本机 macOS arm64 的本地开发与浏览器验证，未覆盖 Intel Mac、其他浏览器、真实模型服务或系统断电耐久性。

## 其他调研依据

- [Vite 与 React TypeScript 起点](https://vite.dev/guide/)
- [Fastify 的运行时支持策略](https://fastify.dev/docs/latest/Reference/LTS/)
- [DeepSeek 的兼容 API 与 SDK 接入](https://api-docs.deepseek.com/)
- [参考源码研究入口](research/README.md)
