# 长期记忆模块（`apps/server/src/memory`）

本模块实现 HelmHarness v0.3.0 M1 长期记忆系统，架构与提示词参考 OpenAI Codex `codex-rs/memories/`（Apache-2.0，见 `NOTICE.md`），并按 HelmHarness 的边界补齐项目/身份隔离、worktree 归并、删除传播与会话可追溯审计。

## 受限会话中的记忆提示

若本步有完整的 `memory_read`、`memory_search` 和 `memory_note`，宿主使用原模板。只读或受限工具快照只引导已提供的操作，托管的收尾步骤也按零工具处理。先确定模板，再原样代入同一份受预算限制的摘要与笔记。不可用工具的名字可能出现在用户自己的笔记中，宿主不会按名称改写历史。即使提示不允许写记忆，实际工具仍须独立校验会话、策略和输入。历史离线复测可固定旧模板，工具权限保持不变。

## 模块边界

- **独立于 Runtime 内核**：`packages/runtime` 不依赖本模块。读路径通过已有的 `InstructionSource.load(...)` 注入，工具通过 `ToolRegistry` 组合，写入与巩固由 `apps/server` 拥有。
- **独立存储**：记忆数据存于 `<dataDir>/memories.sqlite`（WAL + FULL + FTS5，权限 0600），配置存于 `<dataDir>/memory-config.json`（原子写入 0600），共用主服务实例锁，不修改对话主库 `harness-v2.sqlite`。
- **作用域与隔离**：所有提取结果、合并摘要、检索和 `memory_read` 均按 `(userId, agentId, projectScope)` 确定性隔离。Git worktree 会通过 `.git` 文件和 `commondir` 归并回主仓库 `projectScope`，因此分叉与 worktree 共享同一项目记忆，而无关项目和不同身份无法互相读取或检索。
- **权限边界**：历史记忆只作为不可信背景上下文，永远不授予任何工具执行权限；在只读审查会话中仅允许 `memory_read` 和 `memory_search`，禁止 `memory_note`。

## 两阶段流水线（对比 Codex 的刻意差异）

1. **Phase 1（逐会话提取）**：扫描空闲且未运行的会话，带 SQLite 租约与失败退避并发提取结构化 `rollout_summary` + `rollout_slug`；允许 `succeeded_no_output`（无值得保留的内容）；所有字段落盘前做最佳努力密钥脱敏。
2. **Phase 2（按作用域串行巩固）**：按 `(userId, agentId, projectScope)` 持有租约，基于输入签名判断是否有变更；无变更时不调用模型。与 Codex 使用独立 git worktree 和整理子 Agent 不同，本模块在 SQLite 中用内容哈希计算增/改/删差异，并由单次无工具模型调用生成受字节上限和已删指针校验约束的 `memory_summary.md`。
3. **删除与遗忘**：删除单条会话记忆会立即从当前摘要擦除对应指针行、关闭该会话自动提取防止死灰复燃，并使摘要签名失效以便下次巩固清理正文；源会话被删除时由孤儿清理同步移除派生记忆。

## v0.6.0 的来源核对

`runPhase2` 在写回事务中同时核对租约和读取来源的签名。旧结果若已被取代，返回 `superseded`，不增加 `scopesUpdated`，不会自行重试。仅新增一条普通笔记时，旧摘要仍可用，下一轮签名会改变。撤销、纠正、遗忘、删除和编辑使原摘要失效。注入和会话设置页会暂停使用过期或缺来源的摘要，仍有效的直接笔记按原上限进入候选。重新整理以当前材料为准，不附送已经失效的旧摘要正文。现有记忆管理接口仍可查看库存原件，直至重新整理或明确删除。已经进入历史、已发请求、已生成的其他独立来源和导出副本无法靠这项保护撤回。

`memory.updated` 记录提取和整理的写回状态、失败阶段与来源数量。笔记控制和整理在单独的后台账本中使用同域匿名引用。主请求按每步 `context.sources` 中的 `memory` 查看，候选数先于字节截断，注入不代表采纳。用 `node scripts/eval/audit-memory.ts --trace-dir=output/memory-audit` 在隔离目录复测写回前后撤回、清空、无效格式和长度中断。
