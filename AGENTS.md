# HelmHarness 工程入口

当前目标与进展见 [工作状态](docs/work/current.md)，知识导航见 [文档索引](docs/README.md)。按任务读取相关材料，不必逐份通读。

| 需要的信息               | 入口                             |
| ------------------------ | -------------------------------- |
| 项目用途、范围与预期行为 | [产品说明](docs/product.md)      |
| 知识体系与面试准备要求   | [知识学习](docs/learning.md)     |
| 当前模块、边界与未定设计 | [架构](ARCHITECTURE.md)          |
| 已选技术栈与采用依据     | [技术栈](docs/technology.md)     |
| 已采用方案与取舍         | [决定记录](docs/decisions.md)    |
| 环境、运行与验证         | [开发说明](docs/development.md)  |
| 当前工作与恢复位置       | [工作状态](docs/work/current.md) |

本地基础检查：`python3 scripts/check_repository.py`。其范围为仓库文档结构和本地链接；业务检查以开发说明中的实际命令为准。

## 当前产品边界

- 本项目独立实现开源、可直接使用的通用 Agent Harness，先做好单 Agent，用户可直接与执行 Agent 交互。
- 首版采用本地 Web，优先支持 macOS，至少交付真实工具调用与上下文压缩。期限与验收范围见[产品说明](docs/product.md)。
- 本项目是简历项目。开发从一开始就结合 Harness、Agent 开发与 LLM 的知识学习，保留重要设计、实现、取舍和验证的依据，具体要求见[知识学习](docs/learning.md)。
- TimeHelm 后续负责大规模多 Agent 管理；其纯管理 super agent、群聊、日历与1000个 Agent 的组织要求不作为本项目首版前提。
- Harness 内核独立实现，不 fork 或以整个 DeepSeek Harness 为底座。按 2026-12-03 最新要求，首个可运行版本前端优先基于 DeepSeek Harness 前端二次开发；官方 API 已提供的能力优先采用，具体边界见[产品说明](docs/product.md)。
- `docs/research/` 是迁入的历史研究，采用时核对原始代码与适用范围。

## 工程方法

沿用宿主全局 AGENTS.md 与现有技能，按任务使用 engineering-practice、pstack 和 work-coordination。多 Agent 及 Codex 与 DeepSeek Harness 协作是开发方式，独立于当前单 Agent 的产品范围。项目特有的约束、命令与证据由[架构](ARCHITECTURE.md)、[开发说明](docs/development.md)和[工作状态](docs/work/current.md)承载。

## 修改时维护

- 需求与代码冲突时核对有效要求及运行事实；旧实现不自动构成当前规范。
- 改动影响接口、运行命令或业务行为时，同步对应文档。重要取舍更新决定记录，当前状态只在工作状态中维护。
- 简单变更直接实施并作相应核对；复杂或需交接的工作在工作状态中保留目标、输入版本、关键决定、产物、验证范围和下一步。详细计划有实际需要时再建立并链接。
- 验证记录关联实际被测版本或文件状态，区分文档检查、受控测试与真实运行；缺少证据时写明未验证范围。

目录需要随真实模块演进；新增局部约定放在对应模块附近，并从本入口或文档索引建立必要导航。
