# 研究入口

- [Freefall 桌面执行原理与改造前验证](freefall.md)

- [v0.3.0 长期记忆技术调研](long-term-memory/README.md)

## DeepSeek Harness 历史研究

## 来源和使用范围

2026-12-02 从 TimeHelm 迁入31份 DeepSeek Harness 专题，原路径为 `timehelm/research/deepseek-harness-desktop/`。原项目副本保留为历史快照；本项目按需要继续使用这些资料。每篇正文前保留迁入说明，原研究内容未改写。

这些材料主要是2026-11-22的固定提交静态研究，不是本项目运行或发布验收。文中的 TimeHelm、纯管理 super agent、日历和群组要求只表示原应用背景；本项目范围见[产品说明](../product.md)。

Harness 内核继续独立实现，不 fork 或以整个上游为底座。2026-12-03 最新要求明确首个可运行版本前端优先基于 DeepSeek Harness 前端二次开发，采用时核对当前源码、接口与许可。历史研究中的源码复用评估仅保留为原项目资料，当前实现边界见[决定记录](../decisions.md)。

## 阅读入口

- [本项目技术栈与兼容预实验](../technology.md)
- [原研究总览与固定源码基线](deepseek-harness/README.md)
- [源码地图](deepseek-harness/01-源码地图与提纲.md)
- [桌面与启动结构](deepseek-harness/02-桌面架构.md)
- [单 Agent 核心与可靠性](deepseek-harness/07-Agent核心.md)
- [会话与通信](deepseek-harness/14-通信协议与会话同步.md)
- [持久化与恢复](deepseek-harness/20-数据持久化与恢复.md)
- [模型服务与凭据](deepseek-harness/21-模型供应商与凭据.md)
- [插件、Skills 与 MCP 装配](deepseek-harness/22-插件Skills与MCP装配.md)
- [会话搜索与定位](deepseek-harness/26-会话搜索数据与权限.md)
- [成果评论返回对话的补充研究](deepseek-harness/30-OpenMotion反馈进入对话.md)

全部专题经原研究总览及上述补充入口可达。采用具体机制时读取对应原始代码，并在开发中验证适用性。

## 参考源码与来源

本机参考源码：`/Users/liuminxuan/Desktop/job-prep/02-projects/deepseek-harness`。研究迁入时只读核对的 HEAD 为 `4b399c39a6d1479cd84ca591b4d7c88e24d38a96`，当次未在参考源码目录安装或修改文件。

- [DeepSeek Harness 官方仓库](https://github.com/deepseek-ai/deepseek-harness)
- [固定基线架构说明](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/docs/architecture.zh.md)

迁入清单和原文校验值见 `migration-manifest.json`。旧版本状态不代表当前远端最新版本。
