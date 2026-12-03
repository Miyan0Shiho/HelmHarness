# 开发与验证

> 历史记录：2026-12-03 对应未跟踪实现、应用配置与生成物已按用户要求清理。下文的路径、命令、测试与实现状态仅对应清理前工作树，不代表当前应用或重写决定。最新要求与停点见[工作状态](work/current.md)。

技术栈已选定为全栈 TypeScript、Node.js 26 LTS、React 与 Vite、Fastify、SQLite 与 Drizzle、HTTP 与 SSE。契约校验使用 Zod，测试采用 Vitest 与 Playwright，包管理使用 pnpm 11。版本与采用依据见[技术栈](technology.md)。

首版运行目标为 macOS 本地 Web。工具调用与上下文压缩是必须交付的能力，期限与范围见[产品说明](product.md)。

## 工程方法与项目记录

沿用当前宿主的全局 AGENTS.md 与现有技能。开发按任务使用 engineering-practice 的工程约束、验证与反馈、持续维护入口，以及 pstack 的架构设计、修复和影响分析等方法。

全局规则与技能承载通用方法。本仓库的[产品说明](product.md)记录有效行为，[架构](../ARCHITECTURE.md)记录模块与接口，[决定记录](decisions.md)保留重要取舍，[工作状态](work/current.md)维护当前任务和结果。学习与面试要求见[知识学习](learning.md)。

多 Agent 及 Codex 与 DeepSeek Harness 协作时使用 work-coordination，沿用已有任务与交接记录。实际分工时确认输入版本、修改范围、资源隔离、整合责任与接手方的访问能力。具体端口、数据目录、命令和宿主适配按真实实现维护。

仓库内的运行与检查命令使用项目自身依赖。宿主技能提供开发方法，项目命令保持可独立运行。

工作以依赖和可验收成果推进，前置完成后立即开展后续工作。按 Agent 的实际执行能力安排独立并行与整合，不按人类每日工时拆分任务，也不为占满一周期限延后可完成的工作。

## 当前可运行的检查

需要 Python 3.9 或更新版本，仅使用标准库。在仓库根目录运行：

```bash
python3 scripts/check_repository.py
```

它检查基础文档是否存在、工程入口是否保持简短，以及 Markdown 普通相对链接的本地文件目标。它不执行应用、不检查外部网址、Markdown 标题锚点或文档的语义新旧。

## 应用环境

项目固定 Node 26.14.0、pnpm 11.7.0；`.node-version`、`package.json` 的 `engines` 与 `packageManager` 共同声明基线，`scripts/check-runtime.mjs` 在安装与启动时核对。以下命令对开源用户通用，不依赖本机路径。

### 通用安装

任选一个版本管理器读取 `.node-version`，再安装声明的 pnpm 版本：

```bash
# fnm
fnm install "$(cat .node-version)" && fnm use "$(cat .node-version)"

# 或 mise
mise install "node@$(cat .node-version)" && mise use "node@$(cat .node-version)"

# 或 nvm
nvm install "$(cat .node-version)" && nvm use "$(cat .node-version)"

npm install --global pnpm@11.7.0
pnpm install
```

已有 pnpm 11.7.0 时可直接运行 `pnpm install`；也可以使用已配置的 Corepack 管理同一版本。不要提交 `.env` 或真实密钥。

本机已验证环境为 macOS arm64 + Node 26.14.0 + pnpm 11.7.0；本轮使用的隔离路径是环境记录，不是项目要求：

```bash
export PATH=/Users/liuminxuan/.npm/_npx/467e8368f001f19b/node_modules/node/bin:$PATH
node /Users/liuminxuan/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/pnpm/bin/pnpm.cjs install
```

### 开发、构建与启动

```bash
pnpm dev        # Fastify 127.0.0.1:4317 + Vite 127.0.0.1:5186（/api 代理到 4317）
pnpm build      # typecheck 后构建到 dist/web
pnpm start      # 由 Fastify 直接服务 dist/web 与 API，默认 4317
```

环境变量见 `.env.example`：`HELMHARNESS_PORT`（默认 4317）、`HELMHARNESS_DATA_DIR`（默认 `.helmharness`）、`HELMHARNESS_WORKSPACE`、`HELMHARNESS_BASE_URL`、`HELMHARNESS_MODEL`；密钥可用 `HELMHARNESS_API_KEY` 或界面“模型设置”。运行时数据目录包含业务 `harness.sqlite`、`settings.json`（0600）和独立 owner 锁库 `instance-lock.sqlite`。

### 应用检查与测试

```bash
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test       # Vitest：core、存储、工具、HTTP 协议集成、实例锁、凭据路由
pnpm build
python3 scripts/check_repository.py
```

浏览器真实路径验收使用已安装的 Google Chrome（Playwright `channel: 'chrome'`，不下载浏览器）：

```bash
pnpm build
pnpm test:e2e   # tests/e2e/harness.spec.ts，自行启动受控 HTTP 协议 provider 与临时数据目录
pnpm exec playwright test tests/e2e/performance.spec.ts   # 首屏、长任务与连续操作测量
```

测试输出、截图、审查报告与性能测量保存在 `output/playwright/` 与 `.design/`。`tests/support/protocol-server.ts` 是受控协议替身，证明 HTTP/SSE、审批、停止、重连和压缩路径，不代表真实模型兼容性；真实模型验收需另行使用有效凭据。性能测量条件与数值见 `output/playwright/performance.json`，解释入口见[运行机制与面试追问](mechanisms.md)。

### 真实 provider 验证（显式、计费、非日常门禁）

`scripts/verify-provider.ts` 只在显式设置 `HELMHARNESS_VERIFY_REAL=1` 时调用收费服务；默认不运行、不进入 `pnpm test`。它通过本项目的 `createOpenAIProvider`、`AgentEngine`、SQLite 与本地工具在临时目录执行：

- 先 `GET /models` 确认认证与可用模型，优先选择 DeepSeek 兼容模型，否则使用列出的 OpenAI 兼容模型并标明不能推出 DeepSeek-specific 结论；
- `read_file` 读取虚构内容，模型调用 `write_file`；只自动批准临时目录里预定的 `approved.txt`，shell 和其它路径一律拒绝；
- 真实摘要压缩后继续追问，核对事实、文件 sha256、消息前缀与完整历史；
- 默认最多 12 次模型请求、180 秒总超时；结果写到 `output/playwright/real-provider-receipt.json`，不含密钥；receipt 的 `codeVersion` 记录应用 TS、配置与 lockfile 的逐文件 SHA-256 和组合摘要，源码变化后旧 receipt 不应冒充当前版本。

```bash
HELMHARNESS_VERIFY_REAL=1 \
HELMHARNESS_API_KEY='...' \
HELMHARNESS_BASE_URL='https://your-compatible-endpoint/v1' \
HELMHARNESS_MODEL='deepseek-v4.1-flash' \
node --env-file-if-exists=.env scripts/verify-provider.ts
```

密钥只从环境读取，不要写进源码、argv、报告或 SQLite。**当前真实尝试被网关余额阻塞**：先后确认 desktop profile 的 `HONGQIYE_API_KEY` 与 `ZZ_API_KEY` 都绑定同一 `https://cloud.hongqiye.com/v1` 且两者不同，各做一次有界尝试；两次 `GET /models` 均 200/115，选择 `deepseek-v4.1-flash` 后真实 chat 均返回 403 `insufficient_user_quota`。因此工具闭环与压缩续行仍未完成。原失败 receipt 保存为 `output/playwright/real-provider-receipt-hongqiye-attempt.json`，当前 `real-provider-receipt.json` 的 `credentialRef=ZZ_API_KEY`；两者都是阻塞记录，不是通过证据。

### 并行实例与隔离

服务对数据目录持有独立锁库 `instance-lock.sqlite` 的 `BEGIN EXCLUSIVE` 事务：rollback journal（DELETE）、`busy_timeout=0`。第二实例在打开、pragma 或取锁任一步得到 SQLITE_BUSY 即明确拒绝；退出或崩溃由 ROLLBACK/close 与操作系统自动释放，不删除文件来判断所有权。并行实例必须使用各自的端口与 `HELMHARNESS_DATA_DIR`。

## 验证记录

验证结果放在 [工作状态](work/current.md) 与 [DeepSeek Harness 整合与验收](work/deepseek-integration.md)，注明被测版本或文件状态、命令、预期、实际结果与未覆盖范围；浏览器截图与测量在 `output/playwright/`。复杂功能的操作路径和证据有实际需要时再建专门文件，并由这里链接。
