# 当前工作

更新：2026-12-03。主仓库：`/Users/liuminxuan/Desktop/job-prep/02-projects/HelmHarness`。

## 当前目标与授权

用户已明确：“可以开始写代码，我这里不分第几段代码。我只看结果，问题和需要我决策的点。”开发前的批准条件已满足；在现有首版范围内按依赖持续推进，不再逐批请示。不推送、不发布、不更改账户或供应商。

交付 macOS 优先、本地 Web、可直接使用的开源单 Agent Harness；真实工具闭环与压缩后继续工作；内核独立实现，前端优先基于 DeepSeek Harness 前端二次开发。原交付上限为 2026-12-09，不自动顺延。

## 输入版本与当前事实

- 清理后基线 `f7730e53d9c4792007d76a45dc988732e1ce9c7f`：53 个跟踪文件；开工前工作树干净，无远端。旧实现已移出工作树，不恢复旧源码。
- 两项只读研究已完成。上游研究 SHA 为 `4b399c39a6d1479cd84ca591b4d7c88e24d38a96`；实际前端采用 npm alpha.2 发布包并由锁文件固定，不能把研究 SHA 等同于发布包构建身份。B 容器路径在 cdc0e5c 的全新检出上完成 frozen install/build/verify：5 片流、4 个可观察中间态、终止/窄屏/失败通过。截图与 trace 在 review-web 工作树的 test-results/frontend-compat。
- 前端运行验证已通过 HUD 投递到新会话 `deepseek:session-4bea3aa0-359d-4b97-a448-17b55af18b0b`，回执 delivered:true，随后 HUD 确认 running。结果必须回到当前协调聊天 `01a2398c-3a2d-7eb1-87b2-67147c14f896`。
- 当前只有前端受控闭环与 Runtime 组件通过独立复验，还没有整合后的真实工具应用。Runtime 原 b2df78e 的 26 项测试通过，但主 Agent 另找到互斥、终态保存、全历史 reasoning 与请求预算四个反例；执行者修正到 59f6e10 后，在 review-runtime 重新 typecheck/build/test，36 项（含四个独立反例）通过。不能把组件证据写成产品或真实 API 已通过。
- 前端隔离检查曾放过副作用 import 的违规变体，已交原执行者修正 AST 检查并拆分通用传输与 fixture；新提交1058399、生产控制面74c513d及会话同步62d6875均在独立检出通过相应构建/浏览器复验，隔离负对照与HTTP/WS 403通过。主线程请求策略已验证 HTTP Origin/Host 拒绝与握手头策略，但生产 HTTP/WS 接入仍待整合。

## 当前工作与所有权

| 工作 | 分支与 worktree | 文件范围 | 状态 |
| --- | --- | --- | --- |
| 真实 DSH 前端闭环 | `codex/frontend-compat`；`../.worktrees/HelmHarness/frontend`，由 f7730e5 派生 | `apps/web/**`、`vendor/dsh-web/**`、`docs/work/frontend-compat.md` | 74c513d 控制面已独立 frozen install/build/verify；会话切换同步问题修正中，不调用产品模型 API |
| 内核契约、循环与受控协议 | `codex/runtime-core`；`../.worktrees/HelmHarness/runtime`，由 8f2d3e4 派生 | `packages/runtime/**`、`docs/work/runtime.md` | 新会话 `deepseek:session-427f8c23-91a6-4755-9af1-6f5d708a1fd7`，61c9ba9 自动预算压缩已独立复验56项；正在补齐持久消息身份字段 |
| SQLite 与本地工具 | `codex/storage-tools`；`../.worktrees/HelmHarness/adapters`，输入 b1952f6 | storage/tools 源码与对应测试、成果文档；server 清单和根锁文件所有权已交回主负责人 | 新会话 `deepseek:session-e404176c-06e6-4b9d-8deb-50ae68212fbe`；848bde9 已独立复验并整合；SQLite/工具真实本地行为通过，会话 idle |
| 整合、HTTP/DSH wire 与验收 | 主协调聊天及主仓库 | 根工程、其余 `apps/server` 文件、共享文档；不与执行者重叠 | 主 Agent 负责 |

接口与状态所有权见[架构](../../ARCHITECTURE.md)，执行约定见[实施](implementation.md)。生产 wire 已经 HUD 投递到新会话 `deepseek:session-5073e5fb-39cc-43d8-92fb-0690401cba26`，工作树 `../.worktrees/HelmHarness/dsh-backend`、分支 `codex/dsh-backend`，输入17c0a23，独占 `apps/server/src/dsh/**` 与对应测试。投递 delivered:true 后已核对 running。Runtime 原会话继续同一成果的自动预算压缩及事件身份补齐；前端原会话在新工作树 `../.worktrees/HelmHarness/product-web`、分支 `codex/product-web` 负责真实工具/审批/配置控制面，输入17c0a23。共享 service-contract 冻结，主负责 service/http。

工作 Agent 在自己的分支做本地提交，主负责人复验后整合；保存实际提交、命令、证据与回滚点。

## 模型、额度与真实调用边界

2026-12-03 13:22 左右 HUD 已发布快照：Codex 5h usedPercent=26（剩余约 74%），Weekly usedPercent=34（剩余约 66%）。DeepSeek 平台余额为 CNY 77.68204786；快照明确没有与该余额精确关联的本机计费来源，不能把余额视为某执行会话剩余额度或编造成本。未为探额度发送产品模型/余额请求。

常规执行使用 DeepSeek Account · DeepSeek-V4.1-Flash。HUD 可指定模型，但不能指定 reasoningEffort；low 仅是默认约定，必须用当前运行元数据核实，不改全局配置或切换供应商。两个执行会话实际 effort 尚待其脱敏证据。主 Codex 当前运行元数据为 gpt-6.1-sol / xhigh，已读取本轮 turn_context 核对。

首个兼容性验证只用本地假后端，不读取 `.env`、`.helmharness` 或调用付费模型。后续真实模型验收涉及新增付费/外部范围或凭据归属不明时，先明确 origin、请求/费用上限和所需决策；不因此停止可独立推进的本地工作。

## 当前可重跑检查与接续

根 pnpm workspace、Node 26 入口检查和服务端版本化设置已实现。2026-12-03 合并后 `pnpm check` 通过：内核 56 项、服务端新增整合与身份测试通过（完整汇总待重跑），双方与前端类型检查和文档检查。前端独立 pnpm workspace 保留其已验证的 React 18/Vite 6 锁文件，后端与内核使用根锁文件；`pnpm bootstrap` 负责安装两者并构建。尚未提供整合后应用运行证据或真实模型调用证据。

服务层契约已冻结在 `apps/server/src/service-contract.ts`，REST 与 DSH wire 通过该边界调用同一服务。单会话共用 Runtime 负责 submit/compact 互斥，前端适配层不得另起内核或直接改 SQLite。服务实现、REST 和显式无网络 demo provider 已接入；自动压缩按配置的 context/output/512余量接线，9轮受控服务对话验证所有请求（含摘要）均在预算内、18条完整历史仍保存。主独立发现61前的summary请求未检查预算，512窗口反例先失败，61c9ba9分段/滚动摘要后通过；中文与emoji估算避免统一按length/4折算，但仍不是精确tokenizer。新增4项整合服务测试和3项实际HTTP测试通过，覆盖真实文件审批/拒绝、请求幂等、取消、设置变更的运行隔离、压缩后续行与SSE重连。官方 Chat Completions max_tokens 上界为 393216，设置与适配器边界已对齐，默认仍为显式 low/8192；边界测试接受上界、拒绝上界加一。系统 Node 23.11.0 被检查拒绝，隔离 Node 26.14.0 通过。
设置回归覆盖切换 origin、保存后重启、环境来源变化、显式清除、文件权限、错误脱敏与保存文件被改向；不访问真实凭据。事件流验证覆盖分页回放期间追加的去重、游标续接、会话隔离、慢消费者背压和取消。独立反例发现旧流 finally 会删除刚重连订阅，已通过幂等清理修正；该反例先失败后通过。应用启动、构建和其余行为命令随真实代码接入开发说明。

前端先证明真实聊天输入、用户回显、分片响应与终止，并给构建依赖和进程归属证据；内核并行验证工具、审批、取消、持久化端口和压缩续行。收到产物立即独立验收并继续整合，不为等待创建定时任务。

旧代码与生成物的恢复副本仍在 `/Users/liuminxuan/Desktop/job-prep/.backups/HelmHarness/2026-12-03-094030/`，仅供恢复/审计。历史复盘见[重启前核对](restart-review.md)。

## 整合应用验收进行中

本机生产入口 `apps/server/src/main.ts` 已接真实DSH容器、服务、Runtime、SQLite与工具；正常 `pnpm start` 使用配置模型，`pnpm demo` 显式使用无网络provider。整合页面已实际发送文本、显示回复并在服务重启后恢复历史。尚未宣布完整应用或真实API通过。

实际浏览器发现并修正两处协议接缝：`/api/settings/describe` 被REST前缀误吞，已改精确路由并回归；未装ui-approval时waterfall默认next会自动拒绝，生产改REST审批所有权、waterfall仅显式opt-in，已有回归。控制面同时接收SSE命名record事件，并把debounce改为固定窗口合并，避免连续token使运行状态永远不刷新。当前页面已显示待审批1，文件仍不存在，接续批准/拒绝、取消、重连与压缩验收。浏览器标题保留原生会话名并替换产品后缀为HelmHarness。

主独立复验DSH c551fe0：类型检查与15项wire测试通过，新增跨Backend实例/改设置后records一致、旧事件固定fallback、REST提交身份；准备合入。服务端完整42项曾通过；其中子进程启动5秒超时暴露失败分支未回收进程，已补finally回收与有界启动等待，再跑42项通过；原失败与后续修复分别保留。

真实页面已验证：写入审批前文件不存在；批准一次后 `browser-proof.txt` 落盘52字节，原生工具树可展开write_file；明确拒绝 `rejected-proof.txt` 后文件仍不存在；REST创建第二个工作目录会话并在原生页面打开，控制面与活动会话同步。停止可终结运行，但发现持久delta在wire abandoned end后消失；原worker的3c1ed66已独立类型检查与18项wire测试通过，准备合入并再次浏览器验证。

控制面新增压缩结果反馈（短历史跳过/失败/完成/取消）、切换会话的迟到请求防护；不支持的原生目录选择按钮移除，改用明确的绝对路径创建。SQLite首次用户消息在同事务中填充空标题，保留已命名标题，避免控制面用内部ID作名称；已跑存储回归。Demo模型目录按服务configured状态可用，不要求给无网络demo填真实key。
