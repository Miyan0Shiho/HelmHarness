# HelmHarness

HelmHarness 是开源、可直接使用的通用单 Agent Harness 项目，首版面向 macOS 本地 Web，同时用于简历准备与 Harness、Agent、LLM 知识学习。

2026-12-03，上一轮未跟踪的应用代码、测试、工程配置、依赖与生成物已按用户要求清理。当前已建立 Git 基线并获准持续开发；真实 DSH 前端验证与独立内核在隔离工作树推进，尚无经过独立验收的新应用版本。

- [上一轮问题、真实要求与清理结果](docs/work/restart-review.md)
- [当前工作与接续条件](docs/work/current.md)
- [产品目标与首版范围](docs/product.md)
- [知识学习与面试准备](docs/learning.md)
- [决定记录](docs/decisions.md)
- [文档索引](docs/README.md)

Harness 内核独立实现；按最新要求，首个可运行版本前端优先基于 DeepSeek Harness 前端二次开发，DeepSeek 官方 API 已提供的能力优先直接采用。具体采用方式在获准开发后核对。

当前可在 Node 26 下执行 `pnpm bootstrap`、`pnpm check` 和 `pnpm check:compat`，具体含义见[开发说明](docs/development.md)。完整生产入口与浏览器路径仍在整合。历史文档中的应用命令、代码路径与测试结果不表示新实现通过；实际状态以工作状态为准。
