# 架构

## 当前状态与选择

2026-12-03 已从清理后基线 f7730e5 恢复开发。当前设计是内核独立、传输适配与真实 DSH 前端复用；模块是否可运行以[工作状态](docs/work/current.md)和实际验收为准。上一轮实现可从 Git 基线查看，不作为新代码来源。

比较了两种内核结构：由 HTTP/DSH 路由分别维护运行、审批和工具状态，或由独立 Runtime 统一拥有运行状态、路由只适配命令与事件。采用后者，使取消、结果配对、恢复和压缩只有一个负责者，避免浏览器、路由与后台循环竞争状态。

前端比较 B（保留 DSH 前端容器，适配 boot/RPC/流）与 A（保留 ChatView/InputBar 等功能组件，替换服务入口）。先按依赖门禁验证 B，若有具体启动或执行内核耦合阻断，再按证据收敛到 A。两者均允许前端代码二次开发，不复制上游执行内核，不预先宣称兼容。

## 模块与写入边界

| 模块 | 职责与所有权 |
| --- | --- |
| `packages/runtime` | 核心工作 Agent：领域类型/端口、运行循环、provider 适配、压缩控制与行为测试；不依赖 DSH/React/Fastify/具体数据库 |
| `apps/server` | 主整合者：HTTP/DSH wire 适配、SQLite Store、本地工具、设置与启动；实现 Runtime 端口 |
| `apps/web`、`vendor/dsh-web` | 前端工作 Agent：实际 DSH 功能前端、受控后端/验证入口、来源许可；不接入上游执行内核 |
| 根工程与共享文档 | 主整合者：命令、依赖统一、运行说明、决定和整体验收；工作 Agent 不并发改根 lockfile |

外部输入在边界解析成类型，内部使用具名领域对象；非法状态用可区分联合表达。类型来源和具体导出由 Runtime 的单一模块承载，不再另造一套前后端并行定义。DSH wire 只在服务端适配层，不成为内核依赖。

## 内核端口约定

以下是当前并行开发的接口边界；具体签名在 Runtime 源码形成后由主负责人复核，接口变更先回报再调整调用方。

- Runtime 接受提交消息（sessionId、requestId、text）、取消（runId）、审批（approvalId、decision）与压缩/继续命令，返回运行身份并提供可等待的执行结果。
- Provider 接受已经组装的模型历史、工具定义、AbortSignal，输出正文/思考增量及完整 assistant/tool_calls 终态。协议适配器负责流式聚合/终止证据，内核在副作用前校验工具名、唯一 id、完整 JSON/schema；不执行半截工具参数。
- 历史区分 user、assistant（content/reasoning/toolCalls）与 tool（toolCallId/content），不把思考拼入正文；一组工具结果闭合后才续行。
- Store 原子保留 session/requestId 对应的 run，重复请求返回同一身份；同一会话只能有一个活跃 run。持久事件 append 先于向外发布；存储失败不能遗留内存归属或开始工具副作用。
- ToolRegistry 先 prepare/校验，再由 Runtime 审批和记录开始，最后 execute。文件写入与 shell 默认需要逐次批准；取消传递到执行器，未知副作用如实记录，不伪装撤销。
- Context/Compaction 保留完整持久历史，另建模型可见投影/检查点；只在工具配对闭合处压缩。摘要失败或没有缩小不替换原上下文；取消能中止摘要；压缩后真实继续是最终验收要求。

运行状态至少区分 running、awaiting_approval、completed、failed、cancelled、interrupted；终态不可再被迟到结果写回成功。重启标记未结束运行为 interrupted、闭合不完整结果并过期审批，不自动重放外部动作。

## 证据与外部能力

受控模型/HTTP/SSE fixture 验证边界与行为，不证明真实提供方。DeepSeek 官方提供搜索/抓取/文件解析时按需采用，不自建同类服务。其 Responses 兼容表不支持 context_management/store/conversation，不能依赖静默忽略参数获得压缩；本地负责可见历史投影和恢复。

首个前端兼容性验证不进行任何真实模型调用。工具、持久化、取消、审批和压缩的受控证据与后续真实 API 证据分别记录；未通过的范围不写完成。
