# 19 TimeHelm 管理 Agent 与执行 Agent 的边界

> 迁入说明（2026-12-02）：本文保留原研究日期和固定源码基线。文中的 TimeHelm 需求、纯管理 super agent、多 Agent 及日历结论属于原项目背景，不作为本项目要求。当前范围以[单 Agent Harness 产品说明](../../product.md)为准。

固定源码基线：官方 Harness `4b399c39a6d1479cd84ca591b4d7c88e24d38a96`，分析日期 2026-11-22。静态分析，未运行权限对抗测试。TimeHelm 的目标是单用户、一个管理 super agent，执行交给工作 Agent 或群组；管理会话只接收摘要、状态、风险与证据引用。

## 现成能力与关键差异

| 能力 | Harness 现状 | TimeHelm 需要额外保证 |
| --- | --- | --- |
| 委派 | `subagent` 创建受管理 activation，立即返回名称；本地可继续 child 有独立 Session，外部执行通常为一次性 | 任务 ID、持久归属、交付期限及跨任务业务状态 |
| 子级组合 | 本地 spawn 可选择独立 preset；省略时加入父方当前 preset 代际，fork 与外部后端的选择条件不同 | 白名单式注册工作者角色；验证工具与父作用域的实际组合 |
| 工作上下文 | 本地 spawn 是新状态；fork 使用父方已完成轮次前缀 | 明确选择 spawn/fork，并控制任务材料、文件和引用的授权范围 |
| 完成反馈 | 默认向在线直接父级发送含子级最终非空文本的通知，可附结构化输出和安全诊断 | 默认完整收尾文本不等于有界摘要；需定义并执行摘要和证据协议 |
| 群组协作 | Team 使用可继续 subagent、共享任务投影、成员消息；任务更新本身不唤醒等待方 | 面向用户的统一时间线、deadline 风险、跨树和跨重启调度 |
| 管理工具约束 | 作用域工具过滤、执行前策略、单调 guard、沙箱与 Remote access 是不同层 | 不依赖单一提示词或单一工具过滤器，需检查作用域注册、间接能力和动态变更 |

来源：[子代理服务](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/subagent/subagent/README.zh.md#L63) · [子级组合](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/subagent/subagent/src/child-agent.ts#L192) · [Agent Team](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/team/agent-team/README.zh.md#L67)。

## 工具限制不是简单白名单

`agent.ctx.tools.restrict({ allow, deny })` 限制从全局和祖先继承的工具，多个限制取交集；**当前作用域自己注册的工具不被自己的限制过滤**。祖先限制还可影响子作用域。实现要求在 scoped context 调用，拒绝未知名称，且不能直接把 PTC 保留传输名 `run_code` 当作受限业务工具，应限制最终能力。[工具视图](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/tools/src/index.ts#L155) · [作用域测试设计](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/tools/tests/scoped.spec.ts#L132)。

这带来两个设计影响：

1. 只给管理 Agent 写一个 `allow` 并不足以证明其自身作用域后来注册的工具也受限制；必须审计实际 tool registry、条件注册、MCP 与插件热加载，以及执行时入口。
2. 把管理 Agent 限制放在会被工作者继承的祖先作用域，可能连工作者的继承工具一起限制。需要设计角色作用域与独立 preset 的装配，再按实际 `schemas` 和调用行为验证，不能假设“父级只能管理，子级自然拥有所有执行工具”。

`tools/pre-execute` 可允许、拒绝或询问；`ctx.tools.guard` 在该事件之后提供单调拒绝，后续监听器不能把 guard 的拒绝改回允许。工具执行、沙箱文件/网络约束与 Remote 资源授权仍各自独立；已开始的操作依赖协作取消。[执行流水线](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/tools/README.zh.md#L88) · [guard 实现](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/core/tools/src/index.ts#L385)。

按需 MCP 工具恰好属于加载到调用者自己作用域的具体例子，上游明确说明 `tools.restrict` 不过滤它们；详见[插件、Skills 与 MCP 装配](22-插件Skills与MCP装配.md)。

**建议：**管理角色只注册任务、委派、状态、风险、证据导航等受控能力；额外以执行时 guard 验证发起 Agent 身份与操作类别。工作角色用独立组合获得所需执行工具，再由各自沙箱和工作区策略约束。强约束还要防止管理工具间接提供任意 shell、文件写或无边界的外部调用；这属于 TimeHelm 实现，不是仅调用 `restrict` 就自动满足。

## 父子上下文与结果投递

本地 spawn 不带父对话历史，fork 则使用已完成轮次的前缀；后者会将更多历史交给工作者。父级默认不会接收子级完整 transcript、工具输出和推理，但完成通知包含最终回答中的非空文本块以及可用的结构化结果。子级若在结束前最后发了父级消息且随后没有新输入或工具调用，通知可省略收尾文本。父级离线时不会被该完成通知自动恢复。[上下文与通知](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/subagent/subagent/README.zh.md#L189) · [输出捕获](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/subagent/subagent/src/activation.ts#L149)。

对 TimeHelm 而言，这比“全量历史共享”更接近所需方向，但**不保证摘要长度、结构、证据或离线可靠投递**。可选 `delivery: 'caller'` 把结果交给调用方而不自动通知父级，适合作为自行构建受控投影的接缝；它要求 TimeHelm 负责持久化、结果处理和重新唤醒，不能据此假定已实现可靠的离线消息队列。[投递方式](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/subagent/subagent/README.zh.md#L63)。

建议的工作结果边界：`taskId`、`workSessionId`、状态、简短摘要、风险、下一步、`evidenceIds`、成果版本和报告时间；全文、工具结果和网页细节留在工作 Session。应限制模型可读取的管理摘要内容与长度，并验证证据引用指向可授权访问的原始对象。用户主动在右栏打开工作会话是 UI 阅读行为，不意味着必须把整段内容注入管理模型。

## Team 更新、消息与唤醒

Team 的共享任务状态从 Lead 日志派生；成员通信使用 `send_message`，目标忙时作为 steer，空闲时可开始或恢复轮次。任务字段变化本身不会结束 `wait_agent` 或唤醒成员；需要继续执行时应显式投递消息。停止请求接受不等于工作已完全停稳，已接受消息也不能靠发送工具撤回。[Team 更新](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/team/agent-team/README.zh.md#L67) · [消息和等待](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/subagent/tool-subagent-control/README.zh.md#L45)。

**TimeHelm 建议：**将任务变更、定时触发和外部事件写入自己的持久事件账本，再按去重键、优先级与用户注意力策略决定是否唤醒工作者或管理者。Harness 的 Goal 和 Schedule 可以分别提供会话续行、定时投递的基础，但都不等于跨所有任务的可靠事件总线或用户验收系统。相关恢复与重复投递见[Agent 链路](11-Agent端到端链路.md)和[目标](13-持久目标与自动续行.md)。

## 验证矩阵

| 场景 | 应证明的事实 |
| --- | --- |
| 管理角色试图直接写文件、执行 shell、浏览器操作或通过 MCP 间接执行 | 实际调用被拒绝，热加载和同名 scoped 工具也不能绕过 |
| 管理者委派独立工作者 | 工作者获得指定能力；父级约束不会意外使其失能或扩大权限 |
| spawn 与 fork | 工作会话分别只得到预期的委派材料或已完成前缀 |
| 子级输出过长、含敏感信息或非预期结构 | 管理上下文只收到经校验的摘要与证据引用；完整工作记录保持受控访问 |
| 管理者离线、进程重启或结果重复 | 结果能被持久账本发现并对账；重复通知不重复产生业务动作 |
| 用户点击证据、改评或继续工作 | 能打开对应工作 Session 和固定成果版本；反馈以可追踪引用回到正确工作者 |

本矩阵是待验证的 TimeHelm 验收目标；不能把上游现有测试的存在视为这些要求已经通过。
