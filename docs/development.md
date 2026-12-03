# 开发与验证

## 当前环境

项目已在清理后基线 f7730e5 上恢复开发。系统默认 Node 为 23.11.0；本机已核实隔离 Node 26.14.0 位于 `/Users/liuminxuan/.npm/_npx/467e8368f001f19b/node_modules/node/bin/node`，pnpm 位于 `/opt/homebrew/bin/pnpm`。该路径仅是本机已验证环境，不是安装说明。

工程采用 TypeScript/Node、本地 Web 与 SQLite 路线。前端实际采用范围与版本由兼容验证确定；根清单和统一应用命令在整合后更新，不把旧清理前命令写成可运行。

## 当前检查

安装与检查（Node 26 环境）：

```bash
pnpm install
pnpm check
```

当前 check 运行服务端类型检查、17 项设置、事件回放和本地请求策略行为测试与文档检查。`pnpm --dir apps/server test` 独立重跑服务端测试；`node scripts/check-runtime.mjs` 会拒绝不支持的 Node。它们不证明尚在隔离工作树中的前端/Runtime 或真实模型通过。

`python3 scripts/check_repository.py`：文档结构、入口长度与本地链接；不验证应用行为。

前端和内核分别在隔离 worktree 安装与验证，只保留各自 package 清单和锁文件，不共享 node_modules。执行者在实际产物文档中记录启动、构建、测试、端口与关闭命令；主负责人独立复验后接入统一命令。

## 状态与来源

有效行为见[产品说明](product.md)，模块边界见[架构](../ARCHITECTURE.md)，当前分工、版本和证据见[工作状态](work/current.md)，协作与验收约定见[实施](work/implementation.md)。旧验收与机制材料保留为历史，不自动代表新实现通过。

真实 API 验收与受控测试分开。首轮不读取本地凭据，不作真实模型调用；新增付费/外部范围先明确授权与上限。日志、trace、截图与运行库不含密钥，也不提交依赖和生成垃圾。
