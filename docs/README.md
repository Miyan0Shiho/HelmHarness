# 文档索引

2026-12-03 已清理旧实现、建立 Git 基线并获准持续开发。实际版本、执行者与证据以工作状态为准。

| 需要的信息 | 入口 |
| --- | --- |
| 项目概览 | [README](../README.md) |
| 失误复盘、有效要求与清理范围 | [重启前核对](work/restart-review.md) |
| 当前状态和接续条件 | [当前工作](work/current.md) |
| 断线、回退与交接版本冲突的复验方法 | [可靠性和长任务交接验收](work/reliability-sprint.md) |
| 严格审查、性能对照与平台限制 | [严格审查与优化](work/strict-audit.md) · [Windows 平台实测](work/windows-platform-audit.md) |
| v0.6.0 长任务复盘的范围、顺序与验收 | [开发计划](work/v0.6.0-plan.md) · [诊断记录设计草案](work/v0.6.0-trace-contract.md) |
| 压缩后如何找回证据、重读为何介入、错稿如何复核 | [机制实测与离线对照](work/v0.6.0-mechanism-review.md) · [影展交接](work/v0.6.0-forward-task.md) · [独立复核](work/v0.6.0-independent-review.md) |
| 长任务复测、异常定位与待验证项 | [v0.6.0 日志复盘与对照](work/v0.6.0-trace-retest.md) |
| 单会话私密原文、离线恢复和证据核对 | [自选录制](work/v0.6.0-private-recording.md) · [改稿](work/v0.6.0-local-revisions.md) · [行数](work/v0.6.0-local-tables.md) · [错卷](work/v0.6.0-local-citations.md) · [切口](work/v0.6.0-local-splits.md) |
| 真实请求如何偏离，如何做对照 | [60 次对照](work/v0.6.0-deepseek-review.md) · [巡展与换班](work/v0.6.0-long-session.md) · [Ruff 交接](work/v0.6.0-ruff-review.md) · [字段判据](work/v0.6.0-release-grade.md) · [问题索引 JSON](work/v0.6.0-findings.json) |
| 真实摘要故障、接续执行和文字复核 | [摘要截断与错误交接](work/v0.6.0-summary-incident.md) · [交付证据](work/v0.6.0-release-delivery.md) · [交接审查](work/v0.6.0-guided-delivery.md) · [回执行数](work/v0.6.0-read-header.md) |
| 采集成本、中断恢复和平台限制 | [采集开销与写入实测](work/v0.6.0-trace-perf.md) · [开销对照](work/v0.6.0-trace-cost.md) · [Windows 验证](work/v0.6.0-windows-validation.md) |
| 产品诊断、数据保留、查询和导出 | [诊断记录](trace.md) |
| 日志缺口、逐步证据与可重复对照 | [现状审计](work/v0.6.0-observability-audit.md) · [离线命令](development.md) |
| 核心验证、API 预算与试题判分 | [v0.6.0 P0 验收与任务基线](work/v0.6.0.md) |
| 公开工作区任务、终态判分和安全约束 | [Harness-Bench](work/v0.6.0-harness-bench.md) |
| 公开题对照、计分与逐题日志 | [bAbI 与执行复核](work/v0.6.0-evidence.md) |
| v0.4.0 自研前端重构规格与迁移计划 | [v0.4.0 前端重构](work/v0.4.0.md) / [产品化打磨与产品语言](work/v0.4.0-design-polish.md) |
| 执行沙箱、PTY、steer、分叉、审查与 JavaScript 编排 | [执行与开发工作流](work/execution-workflows.md) |
| v0.3.0 需求与长期记忆 M1 范围 | [v0.3.0 开发](work/v0.3.0.md) / [长期记忆调研](research/long-term-memory/README.md) |
| v0.2.0 能力范围、依赖与验收 | [v0.2.0 开发](work/v0.2.0.md) |
| 产品目标、首版范围与项目关系 | [产品说明](product.md) |
| 简历用途、知识体系与学习材料 | [知识学习](learning.md) |
| 有效要求与历史取舍 | [决定记录](decisions.md) |
| 原始源码与机制研究 | [研究入口](research/README.md) |
| 当前模块与接口边界 | [架构](../ARCHITECTURE.md) |
| 既有技术选型与历史验证 | [技术栈](technology.md) |
| 当前运行与验证说明 | [开发说明](development.md) |
| v0.2.0 完整任务复跑与证据边界 | [验证入口](../scripts/verification/README.md) / [组合任务](../scripts/verification/workflow-acceptance.md) / [共享面板](../scripts/verification/capabilities-acceptance.md) / [桌面](../scripts/verification/desktop-acceptance.md) |
| 当前机制、反例与面试追问 | [机制说明](mechanisms.md) |
| 当前实施与历史整合记录 | [实施](work/implementation.md) / [整合与验收](work/deepseek-integration.md) |
| 项目工程入口 | [AGENTS](../AGENTS.md) |

历史实现材料中的代码路径、命令与测试结论对应清理前工作树；原文件及被删除的证据保存在仓库外恢复副本中，不表示当前存在相应实现。研究中的 TimeHelm 推导同样不自动成为本项目要求。
