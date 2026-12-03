# 当前工作

更新：2026-12-03。主仓库：`/Users/liuminxuan/Desktop/job-prep/02-projects/HelmHarness`。

## 当前目标与授权

用户已明确：“可以开始写代码，我这里不分第几段代码。我只看结果，问题和需要我决策的点。”开发前的批准条件已满足；在现有首版范围内按依赖持续推进，不再逐批请示。不推送、不发布、不更改账户或供应商。

交付 macOS 优先、本地 Web、可直接使用的开源单 Agent Harness；真实工具闭环与压缩后继续工作；内核独立实现，前端优先基于 DeepSeek Harness 前端二次开发。原交付上限为 2026-12-09，不自动顺延。

## 输入版本与当前事实

- 清理后基线 `f7730e53d9c4792007d76a45dc988732e1ce9c7f`：53 个跟踪文件；开工前工作树干净，无远端。旧实现已移出工作树，不恢复旧源码。
- 两项只读研究已完成并在本协调聊天核对关键来源。上游固定 SHA 为 `4b399c39a6d1479cd84ca591b4d7c88e24d38a96`；前端 B（容器/协议适配）与 A（保留功能组件/薄适配）尚未实际运行，不宣称兼容。
- 前端运行验证已通过 HUD 投递到新会话 `deepseek:session-4bea3aa0-359d-4b97-a448-17b55af18b0b`，回执 delivered:true，随后 HUD 确认 running。结果必须回到当前协调聊天 `01a2398c-3a2d-7eb1-87b2-67147c14f896`。
- 当前没有经过独立验收的新应用版本。不能把研究结论、投递回执或运行状态写成产品已通过。

## 当前工作与所有权

| 工作 | 分支与 worktree | 文件范围 | 状态 |
| --- | --- | --- | --- |
| 真实 DSH 前端闭环 | `codex/frontend-compat`；`../.worktrees/HelmHarness/frontend`，由 f7730e5 派生 | `apps/web/**`、`vendor/dsh-web/**`、`docs/work/frontend-compat.md` | 新 DeepSeek 会话执行中；受控后端，不调用产品模型 API |
| 内核契约、循环与受控协议 | `codex/runtime-core`；`../.worktrees/HelmHarness/runtime`，由 8f2d3e4 派生 | `packages/runtime/**`、`docs/work/runtime.md` | 新会话 `deepseek:session-427f8c23-91a6-4755-9af1-6f5d708a1fd7`，已核对 running；端口提交 828d2f7，行为仍实现中 |
| 整合、服务端存储/工具与验收 | 主协调聊天及主仓库 | 根工程、`apps/server/**`、共享文档；不与工作 Agent 重复编辑 | 主 Agent 负责 |

接口与状态所有权见[架构](../../ARCHITECTURE.md)，执行约定见[实施](implementation.md)。工作 Agent 在自己的分支做本地提交，主负责人复验后整合；保存实际提交、命令、证据与回滚点。

## 模型、额度与真实调用边界

2026-12-03 13:22 左右 HUD 已发布快照：Codex 5h usedPercent=26（剩余约 74%），Weekly usedPercent=34（剩余约 66%）。DeepSeek 平台余额为 CNY 77.68204786；快照明确没有与该余额精确关联的本机计费来源，不能把余额视为某执行会话剩余额度或编造成本。未为探额度发送产品模型/余额请求。

常规执行使用 DeepSeek Account · DeepSeek-V4.1-Flash。HUD 可指定模型，但不能指定 reasoningEffort；low 仅是默认约定，必须用当前运行元数据核实，不改全局配置或切换供应商。两个执行会话实际 effort 尚待其脱敏证据。主 Codex 当前运行元数据为 gpt-6.1-sol / xhigh，已读取本轮 turn_context 核对。

首个兼容性验证只用本地假后端，不读取 `.env`、`.helmharness` 或调用付费模型。后续真实模型验收涉及新增付费/外部范围或凭据归属不明时，先明确 origin、请求/费用上限和所需决策；不因此停止可独立推进的本地工作。

## 当前可重跑检查与接续

根 pnpm workspace、Node 26 入口检查和服务端版本化设置已实现。当前 `pnpm check` 通过：服务端类型检查、14 项设置与事件回放行为测试与文档检查；只覆盖设置、事件回放与工程入口，不代表前端、运行内核或真实模型通过。系统 Node 23.11.0 被运行时检查以非零退出拒绝，隔离 Node 26.14.0 通过。

设置回归覆盖切换 origin、保存后重启、环境来源变化、显式清除、文件权限、错误脱敏与保存文件被改向；不访问真实凭据。事件流验证覆盖分页回放期间追加的去重、游标续接、会话隔离、慢消费者背压和取消。独立反例发现旧流 finally 会删除刚重连订阅，已通过幂等清理修正；该反例先失败后通过。应用启动、构建和其余行为命令随真实代码接入开发说明。

前端先证明真实聊天输入、用户回显、分片响应与终止，并给构建依赖和进程归属证据；内核并行验证工具、审批、取消、持久化端口和压缩续行。收到产物立即独立验收并继续整合，不为等待创建定时任务。

旧代码与生成物的恢复副本仍在 `/Users/liuminxuan/Desktop/job-prep/.backups/HelmHarness/2026-12-03-094030/`，仅供恢复/审计。历史复盘见[重启前核对](restart-review.md)。
