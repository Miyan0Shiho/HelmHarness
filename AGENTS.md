# HelmHarness 工程入口

唯一长期主干为 `main`。当前目标与进展见 [工作状态](docs/work/current.md)，知识导航见 [文档索引](docs/README.md)。按任务读取相关材料，不必逐份通读。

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
- Harness 内核独立实现，不 fork 或以整个 DeepSeek Harness 为底座。首个版本曾复用 DeepSeek Harness 前端，v0.4.0 起使用独立的 apps/web；官方 API 已提供的能力优先采用，具体边界见[产品说明](docs/product.md)。
- `docs/research/` 是迁入的历史研究，采用时核对原始代码与适用范围。

## 工程方法

沿用宿主全局 AGENTS.md 与现有技能，按任务使用 engineering-practice、pstack 和 work-coordination。多 Agent 及 Codex 与 DeepSeek Harness 协作是开发方式，独立于当前单 Agent 的产品范围。项目特有的约束、命令与证据由[架构](ARCHITECTURE.md)、[开发说明](docs/development.md)和[工作状态](docs/work/current.md)承载。

## Git 协作与发布

- 主工作目录保持在 `main`。接手时先看 `git status -sb`、`git worktree list`、远端默认分支与当前提交。有网络时先 `git fetch origin --prune`，确认 `main` 可快进再执行 `git pull --ff-only`。记录基线 SHA，离线时注明未核实的远端状态。
- 每项独立任务从最新 `origin/main` 创建短期分支，如 `codex/fix-api-budget`、`feat/file-preview`、`eval/deepseek`。并行任务各用独立 worktree，记录负责人、依赖与合并目标。后续版本从已整合主干开始。依赖未合入的任务应标明父分支，合入前核对最终基线。
- 按可独立解释、验证和回滚的变更提交。提交前逐项审阅暂存差异，排除凭据、私人数据、运行库、依赖和生成物。保留已共享历史，禁止强推主干、重写共享提交或移动已发布标签。
- 依授权推送任务分支并向 `main` 提 PR，写明目的、影响、被测提交、验证结果、未覆盖项和恢复办法。主干仅经 PR 合入，保留原始提交，禁止直接推送。涉及应用行为时运行 `pnpm check` 和相关真实路径，纯文档至少运行 `python3 scripts/check_repository.py`。合入后核对远端 SHA、本地快进及原提交可达性。
- 清理前检查未提交、未跟踪、忽略文件及运行中进程，确认成果已纳入主干并备份独有资料。只清理已完成且获授权的工作树和分支。用 `git revert` 通过新 PR 回滚共享变更。
- 版本用附注标签 `vX.Y.Z` 标记验收过的主干提交，记录实际验证边界。同步 README、CHANGELOG、包版本和工作状态，按授权推送并核验标签目标。标签、GitHub Release 与正式 API 验收分别记录。

## 修改时维护

- 需求与代码冲突时核对有效要求及运行事实；旧实现不自动构成当前规范。
- 改动影响接口、运行命令或业务行为时，同步对应文档。重要取舍更新决定记录，当前状态只在工作状态中维护。
- 简单变更直接实施并作相应核对；复杂或需交接的工作在工作状态中保留目标、输入版本、关键决定、产物、验证范围和下一步。详细计划有实际需要时再建立并链接。
- 验证记录关联实际被测版本或文件状态，区分文档检查、受控测试与真实运行；缺少证据时写明未验证范围。

目录需要随真实模块演进；新增局部约定放在对应模块附近，并从本入口或文档索引建立必要导航。
