# 开发与验证

## 当前环境

项目已在清理后基线 f7730e5 上恢复开发。系统默认 Node 为 23.11.0；本机已核实隔离 Node 26.14.0 位于 `/Users/liuminxuan/.npm/_npx/467e8368f001f19b/node_modules/node/bin/node`，pnpm 位于 `/opt/homebrew/bin/pnpm`。该路径仅是本机已验证环境，不是安装说明。

工程使用 Node 26.14、pnpm 11.7、TypeScript 6、Fastify、better-sqlite3 与独立 Runtime。真实 DSH 发布前端使用已验证的 React 18.3.1/Vite 6.4.3，在 `apps/web` 保留独立 workspace 与锁文件，避免把历史预选版本写成当前事实。

## 安装、构建与检查

在 Node 26 环境运行：

```bash
pnpm bootstrap
pnpm check
pnpm check:compat
```

`bootstrap` 安装根 workspace 和前端各自的锁定依赖，并构建 Runtime 与真实前端。`check` 运行内核、服务端行为测试，双方与前端的类型检查、架构正负检查及文档检查；`check:compat` 在本地 fixture 上验证真实 DSH 聊天壳的浏览器行为。这些命令不调用真实模型。

当前整合检查包含内核36项、服务端40项行为测试和1项架构负对照测试。自动预算压缩、生产wire与完整应用浏览器验收仍在接续，最终数量与被测版本见工作状态。单独重跑服务端需先 `pnpm --filter @helmharness/runtime build`，再 `pnpm --filter @helmharness/server test`。`node scripts/check-runtime.mjs` 拒绝不支持的 Node。

`python3 scripts/check_repository.py` 只检查文档结构、入口长度与本地链接。前端隔离检查与根架构检查是静态模块边检查，不代表任意程序不会联网。

## 配置与数据

`.env.example` 列出配置变量；正常入口加载根 `.env`，key 只按已经绑定的 origin 使用，不读取 OPENAI_API_KEY 作猜测。首版 DeepSeek Chat Completions 显式采用配置的 effort 和输出预算，默认 low/8192。应用公开设置从不返回密钥。

新实现使用数据目录中的 `settings-v1.json` 与 `harness-v2.sqlite`，不覆盖清理前的旧 settings.json/harness.sqlite。启动顺序是实例锁、业务库、恢复、监听；不要删除 instance-lock.sqlite 以绕过单实例保护。显式 demo 使用独立默认目录 `.helmharness-demo` 且不加载根 `.env`，受控模型结果不作为真实 API 验收。

生产启动入口与浏览器验收正在整合；本页不把兼容 fixture 的 start 命令当产品启动命令。实际启动、端口与关闭方法在入口验证后补齐。

## 状态与来源

有效行为见[产品说明](product.md)，模块边界见[架构](../ARCHITECTURE.md)，当前分工、版本和证据见[工作状态](work/current.md)，协作与验收约定见[实施](work/implementation.md)。旧验收与机制材料保留为历史，不自动代表新实现通过。

真实 API 验收与受控测试分开。首轮不读取本地凭据，不作真实模型调用；新增付费/外部范围先明确授权与上限。日志、trace、截图与运行库不含密钥，也不提交依赖和生成垃圾。
