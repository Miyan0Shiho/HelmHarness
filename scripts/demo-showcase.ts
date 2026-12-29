import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import type { Provider, ToolCall } from '@helmharness/runtime';
import { createApplication } from '../apps/server/src/application.ts';
import { createShowcaseDirectory } from './demo-showcase-directory.ts';

const projectRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const webRoot = join(projectRoot, 'apps', 'web');
const goalObjective = '列出引擎层预算计算需要补充的边界测试';
const goalRequest = `请提议一个持续目标，${goalObjective}。等我批准后最多自主推进 1 轮。`;

// Tiny valid 160x96 PNG banner (generated procedurally without external deps via raw zlib)
import { deflateSync } from 'node:zlib';

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crc]);
}

function makeSamplePng(width = 320, height = 180): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width * 3 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const idx = rowStart + 1 + x * 3;
      const isBar = y > 32 && y < 148 && (
        (x > 36 && x < 76 && y > 96) ||
        (x > 96 && x < 136 && y > 68) ||
        (x > 156 && x < 196 && y > 50) ||
        (x > 216 && x < 256 && y > 40)
      );
      if (isBar) {
        raw[idx] = 15;
        raw[idx + 1] = 98 + Math.floor((x / width) * 60);
        raw[idx + 2] = 117 + Math.floor((x / width) * 60);
      } else if (y === 148 && x > 24 && x < 296) {
        raw[idx] = 180; raw[idx + 1] = 180; raw[idx + 2] = 178;
      } else {
        raw[idx] = 248; raw[idx + 1] = 247; raw[idx + 2] = 244;
      }
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function setupWorkspaces(wsApp: string, wsPaper: string): void {
  mkdirSync(join(wsApp, 'src', 'engine'), { recursive: true });
  mkdirSync(join(wsApp, 'docs'), { recursive: true });
  mkdirSync(join(wsApp, 'assets'), { recursive: true });
  mkdirSync(join(wsApp, '.agents', 'skills', 'code-audit'), { recursive: true });
  mkdirSync(join(wsApp, '.agents', 'skills', 'paper-review'), { recursive: true });
  mkdirSync(join(wsApp, '.agents', 'skills', 'release-checklist'), { recursive: true });
  mkdirSync(join(wsApp, '.helmharness'), { recursive: true });
  mkdirSync(join(wsPaper, 'sections'), { recursive: true });
  mkdirSync(join(wsPaper, 'figures'), { recursive: true });

  writeFileSync(join(wsApp, 'README.md'), `# HelmHarness Showcase Workspace

这是一个专门用于全功能交互验收的本地演示项目。

## 交互指令提示（在任意会话输入框中发送即可体验）
- 发送 \`审批\`：触发 \`write_file\` 停靠审批卡（可批准/拒绝）
- 发送 \`代码编排\`：触发 \`run_code\` + 嵌套子调用时间线分支
- 发送 \`读图\`：触发 \`read_image\` 展示工具内嵌富媒体图片与灯箱放大
- 发送 \`慢任务\`：进入 15 秒流式运行态，用于测试 **无弹窗 Steer 引导** 与 **停止**
- 发送 \`报错\`：演示工具错误与失败回退展示
- 输入 \`/\` 呼出指令与技能补全；输入 \`@\` 补全并引用工作区文件
`, 'utf8');

  writeFileSync(join(wsApp, 'AGENTS.md'), `# 项目开发规范（演示）

1. 所有外部输入必须在模块边界通过 Zod 校验。
2. 文件写入前必须走受控路径检查，不静默覆盖用户未提交修改。
3. 改动影响协议或行为时同步更新架构与验收记录。
`, 'utf8');

  writeFileSync(join(wsApp, 'src', 'engine', 'budget.ts'), `export interface BudgetConfig {
  readonly contextWindow: number;
  readonly reservedOutput: number;
  readonly safetyMargin: number;
}

export function availableInputTokens(cfg: BudgetConfig): number {
  return Math.max(0, cfg.contextWindow - cfg.reservedOutput - cfg.safetyMargin);
}

export function utilizationRatio(inputTokens: number, cfg: BudgetConfig): number {
  const avail = availableInputTokens(cfg);
  return avail === 0 ? 1 : Number((inputTokens / avail).toFixed(4));
}
`, 'utf8');

  writeFileSync(join(wsApp, 'src', 'engine', 'router.ts'), `export type RouteMode = 'standard' | 'review' | 'compaction';

export function resolveToolWhitelist(mode: RouteMode): readonly string[] {
  if (mode === 'review') return ['read_file', 'list_dir', 'grep_search', 'lsp_definition', 'lsp_references'];
  if (mode === 'compaction') return [];
  return ['*'];
}
`, 'utf8');

  writeFileSync(join(wsApp, 'docs', 'architecture-notes.md'), `# 上下文预算与压缩说明

- **完整历史持久保留**：SQLite 中的 \`messages\` 表永不丢弃原始消息。
- **可见投影截断**：压缩检查点仅更新 \`cutIndex\` 之前的模型可见摘要。
- **预算公式**：

$$
T_{\\text{avail}} = T_{\\text{window}} - T_{\\text{output}} - T_{\\text{margin}}
$$
`, 'utf8');

  writeFileSync(join(wsApp, 'assets', 'benchmark-chart.png'), makeSamplePng());

  writeFileSync(join(wsApp, '.agents', 'skills', 'code-audit', 'SKILL.md'), `---
name: code-audit
description: 对工作区未提交变更执行只读边界检查、并发竞态排查与安全审计
---
# Code Audit Skill
按风险优先级输出结构化审查结论，附带精确文件路径与行号。
`, 'utf8');

  writeFileSync(join(wsApp, '.agents', 'skills', 'paper-review', 'SKILL.md'), `---
name: paper-review
description: 对照审稿意见逐条检查论文逻辑、公式一致性与实验证据边界
---
# Paper Review Skill
输出逐条 Rebuttal 清单与修订定位。
`, 'utf8');

  writeFileSync(join(wsApp, '.agents', 'skills', 'release-checklist', 'SKILL.md'), `---
name: release-checklist
description: 发布前核对单元测试、类型检查、架构门禁、真实浏览器验收与文档同步
---
# Release Checklist Skill
核对所有门禁并明确未验证范围。
`, 'utf8');

  const extraSkills: readonly [string, string][] = [
    ['api-contract-check', '核对 HTTP / SSE 协议字段、Zod 校验与前后端类型契约一致性'],
    ['perf-profiler', '定位前端渲染卡顿、长列表重排与后端热点延迟'],
    ['sql-migration', '检查 SQLite Schema 变更的向前兼容性与事务回滚安全性'],
    ['security-threat-model', '梳理信任边界、越权路径、路径穿越与注入面缓解方案'],
    ['ui-polish-review', '按极简工程美学审查信息层级、间距节奏、亮暗对比与微交互'],
    ['doc-sync-audit', '核对 README、架构文档与实际代码及运行命令之间的漂移'],
    ['test-flake-triage', '排查异步竞态、端口占用与 Playwright 选择器偶发失败'],
    ['git-worktree-flow', '管理多分支 worktree 隔离开发、变基与干净合并'],
    ['prompt-eval-bench', '构建受控对照数据集评估 Agent 工具调用稳定性与 Token 成本'],
  ];
  for (const [name, desc] of extraSkills) {
    mkdirSync(join(wsApp, '.agents', 'skills', name), { recursive: true });
    writeFileSync(join(wsApp, '.agents', 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n---\n# ${name}\n${desc}\n`, 'utf8');
  }

  writeFileSync(join(wsApp, '.helmharness', 'hooks.json'), JSON.stringify({
    version: 1,
    hooks: [
      {
        id: 'pre-tool-audit',
        name: '工具调用前合规审计',
        event: 'PreToolUse',
        toolMatcher: 'write_file,shell',
        command: 'echo "{\\"decision\\":\\"allow\\"}"',
        mode: 'sync',
        timeoutMs: 3000,
        enabled: true,
      },
      {
        id: 'post-compact-notify',
        name: '压缩完成记录',
        event: 'PostCompact',
        command: 'echo "compacted"',
        mode: 'async',
        timeoutMs: 3000,
        enabled: true,
      },
    ],
  }, null, 2), 'utf8');

  // Initialize git repo in wsApp so Fork/Worktree and Code Review work for real!
  execFileSync('git', ['init', '-b', 'main'], { cwd: wsApp, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'HelmHarness Demo'], { cwd: wsApp, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'demo@helmharness.local'], { cwd: wsApp, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: wsApp, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'chore: initial showcase workspace'], { cwd: wsApp, stdio: 'ignore' });

  // Create a realistic uncommitted change in wsApp for the Code Review session
  writeFileSync(join(wsApp, 'src', 'engine', 'budget.ts'), `export interface BudgetConfig {
  readonly contextWindow: number;
  readonly reservedOutput: number;
  readonly safetyMargin: number;
}

export function availableInputTokens(cfg: BudgetConfig): number {
  // Added explicit guard against negative margins
  const margin = Math.max(512, cfg.safetyMargin);
  return Math.max(0, cfg.contextWindow - cfg.reservedOutput - margin);
}

export function utilizationRatio(inputTokens: number, cfg: BudgetConfig): number {
  const avail = availableInputTokens(cfg);
  return avail === 0 ? 1 : Math.min(1, Number((inputTokens / avail).toFixed(4)));
}
`, 'utf8');

  // Second workspace (paper-revision)
  writeFileSync(join(wsPaper, 'sections', 'abstract.tex'), `\\begin{abstract}
We present HelmHarness, a standalone single-agent execution harness featuring durable event-sourced state,
explicit approval boundaries, rolling context compaction, and two-stage cross-session memory consolidation.
\\end{abstract}
`, 'utf8');
  writeFileSync(join(wsPaper, 'sections', 'experiments.csv'), `scenario,baseline_tokens,codemode_tokens,delta_steps
8_file_filter,94210,10339,-7
single_file_edit,2840,3610,+1
memory_recall,14200,11800,-2
`, 'utf8');
  writeFileSync(join(wsPaper, 'figures', 'ablation-plot.png'), makeSamplePng(360, 200));
  writeFileSync(join(wsPaper, 'rebuttal-notes.md'), `# 审稿意见回应草稿\n\n- **Reviewer #1**：补充 Code Mode 在单文件小任务下的负向开销说明。\n- **Reviewer #2**：明确区分 Provider 实测 Token 与本地估算值。\n`, 'utf8');
}

function makeShowcaseProvider(): Provider {
  return {
    id: 'helmharness-rich-showcase',
    async *stream(request, { signal }) {
      signal.throwIfAborted();
      const last = request.messages.at(-1);

      // Compaction summary prompt
      if (/compact|summary|摘要/i.test(request.instructions) && request.tools.length === 0) {
        const summary = `### 会话上下文摘要（自动压缩）\n\n- **当前工作区**：\`showcase-app\`（核心模块 \`src/engine/budget.ts\`、\`src/engine/router.ts\`）\n- **已完成操作**：浏览目录结构、读取预算计算代码、验证了上下文预算公式并更新示例配置。\n- **约束保留**：仅在显式授权下修改工作区文件，保留未提交更改的 Checkpoint 快照。`;
        yield { type: 'content', delta: summary };
        yield {
          type: 'turn',
          message: { role: 'assistant', content: summary, reasoning: '', toolCalls: [], finishReason: 'stop' },
          usage: { promptTokens: 1620, completionTokens: 145, totalTokens: 1765, cachedPromptTokens: 640 },
        };
        return;
      }

      // Long-horizon multi-round continuous work demo (6 sequential model rounds -> 14+ tool calls -> 1 Final Report)
      const hasLongWorkPrompt = request.messages.some(
        m => m.role === 'user' && typeof m.content === 'string' && (m.content.includes('__SEED_LONG_WORK__') || /长周期|长任务/i.test(m.content)),
      );
      if (hasLongWorkPrompt) {
        const lastUserIdx = [...request.messages].map((m, i) => (m.role === 'user' ? i : -1)).filter(i => i >= 0).at(-1) ?? 0;
        const sinceUser = request.messages.slice(lastUserIdx + 1);
        const toolTurnsDone = sinceUser.filter(m => m.role === 'assistant' && m.toolCalls.length > 0).length;

        if (toolTurnsDone === 0) {
          const reasoning = '第 1 阶段：先扫描工作区目录结构，摸清模块分布与规范文件。';
          const content = '开始全面巡检工作区，先扫描目录与核心规范。';
          yield { type: 'reasoning', delta: reasoning };
          yield { type: 'content', delta: content };
          yield {
            type: 'turn',
            message: {
              role: 'assistant',
              content,
              reasoning,
              toolCalls: [
                { id: `lw_dir_${randomUUID().slice(0, 6)}`, name: 'list_dir', argumentsJson: JSON.stringify({ path: '.' }) },
                { id: `lw_agents_${randomUUID().slice(0, 6)}`, name: 'read_file', argumentsJson: JSON.stringify({ path: 'AGENTS.md' }) },
                { id: `lw_readme_${randomUUID().slice(0, 6)}`, name: 'read_file', argumentsJson: JSON.stringify({ path: 'README.md' }) },
              ],
              finishReason: 'tool_calls',
            },
            usage: { promptTokens: 980, completionTokens: 78, totalTokens: 1058, cachedPromptTokens: 420 },
          };
          return;
        }
        if (toolTurnsDone === 1) {
          const reasoning = '第 2 阶段：深入阅读引擎层源码 src/engine/budget.ts 与 router.ts，检查边界条件。';
          const content = '继续核对引擎核心模块实现。';
          yield { type: 'reasoning', delta: reasoning };
          yield { type: 'content', delta: content };
          yield {
            type: 'turn',
            message: {
              role: 'assistant',
              content,
              reasoning,
              toolCalls: [
                { id: `lw_budget_${randomUUID().slice(0, 6)}`, name: 'read_file', argumentsJson: JSON.stringify({ path: 'src/engine/budget.ts' }) },
                { id: `lw_router_${randomUUID().slice(0, 6)}`, name: 'read_file', argumentsJson: JSON.stringify({ path: 'src/engine/router.ts' }) },
                { id: `lw_arch_${randomUUID().slice(0, 6)}`, name: 'read_file', argumentsJson: JSON.stringify({ path: 'docs/architecture-notes.md' }) },
              ],
              finishReason: 'tool_calls',
            },
            usage: { promptTokens: 1420, completionTokens: 82, totalTokens: 1502, cachedPromptTokens: 860 },
          };
          return;
        }
        if (toolTurnsDone === 2) {
          const reasoning = '第 3 阶段：使用 grep_search 全局检索关键符号与导出接口，核对是否存在未收敛边界。';
          const content = '检索引擎层关键导出符号与调用点。';
          yield { type: 'reasoning', delta: reasoning };
          yield { type: 'content', delta: content };
          yield {
            type: 'turn',
            message: {
              role: 'assistant',
              content,
              reasoning,
              toolCalls: [
                { id: `lw_grep1_${randomUUID().slice(0, 6)}`, name: 'grep_search', argumentsJson: JSON.stringify({ pattern: 'utilizationRatio' }) },
                { id: `lw_grep2_${randomUUID().slice(0, 6)}`, name: 'grep_search', argumentsJson: JSON.stringify({ pattern: 'resolveToolWhitelist' }) },
                { id: `lw_dir2_${randomUUID().slice(0, 6)}`, name: 'list_dir', argumentsJson: JSON.stringify({ path: '.agents/skills' }) },
              ],
              finishReason: 'tool_calls',
            },
            usage: { promptTokens: 1860, completionTokens: 76, totalTokens: 1936, cachedPromptTokens: 1210 },
          };
          return;
        }
        if (toolTurnsDone === 3) {
          const reasoning = '第 4 阶段：通过 run_code 批量核算所有源文件行数与边界配置，减少反复调用往返。';
          const content = '通过代码编排批量汇总指标。';
          yield { type: 'reasoning', delta: reasoning };
          yield { type: 'content', delta: content };
          yield {
            type: 'turn',
            message: {
              role: 'assistant',
              content,
              reasoning,
              toolCalls: [
                {
                  id: `lw_code_${randomUUID().slice(0, 6)}`,
                  name: 'run_code',
                  argumentsJson: JSON.stringify({
                    code: `const b = await tools.read_file({ path: 'src/engine/budget.ts' });\nconst r = await tools.read_file({ path: 'src/engine/router.ts' });\nreturn { budgetLines: b.split('\\n').length, routerLines: r.split('\\n').length, hasGuard: b.includes('Math.max(512') };`,
                  }),
                },
                { id: `lw_skill_${randomUUID().slice(0, 6)}`, name: 'read_file', argumentsJson: JSON.stringify({ path: '.agents/skills/code-audit/SKILL.md' }) },
              ],
              finishReason: 'tool_calls',
            },
            usage: { promptTokens: 2180, completionTokens: 96, totalTokens: 2276, cachedPromptTokens: 1580 },
          };
          return;
        }
        if (toolTurnsDone === 4) {
          const reasoning = '第 5 阶段：将完整巡检结论落盘到 docs/continuous-audit-report.md，自动生成可回退的文件快照。';
          const content = '正在生成持久化审计报告 `docs/continuous-audit-report.md`。';
          yield { type: 'reasoning', delta: reasoning };
          yield { type: 'content', delta: content };
          yield {
            type: 'turn',
            message: {
              role: 'assistant',
              content,
              reasoning,
              toolCalls: [
                {
                  id: `lw_write_${randomUUID().slice(0, 6)}`,
                  name: 'write_file',
                  argumentsJson: JSON.stringify({
                    path: 'docs/continuous-audit-report.md',
                    content: '# 工作区持续巡检报告\n\n- 模块覆盖：`src/engine/budget.ts`、`src/engine/router.ts`、`docs/architecture-notes.md`\n- 风险项：`utilizationRatio` 夹紧逻辑建议上移到展示层。\n- 结论：可安全发布。\n',
                  }),
                },
              ],
              finishReason: 'tool_calls',
            },
            usage: { promptTokens: 2490, completionTokens: 112, totalTokens: 2602, cachedPromptTokens: 1920 },
          };
          return;
        }

        // Final Executive Report (toolCalls: [])
        const finalReasoning = '5 轮连续巡检与报告落盘已全部完成，收口输出面向用户的最终汇报。';
        const finalReport = `### 工作区全量巡检 · 最终汇报

已完成对 \`showcase-app\` 核心模块、规范文档与技能配置的连续巡检，并将完整记录落盘至 \`docs/continuous-audit-report.md\`。

#### 核心结论
1. **预算安全余量（\`src/engine/budget.ts:8\`）**：\`availableInputTokens\` 已强制下限 \`512\`，但 \`utilizationRatio\` 在计算层做了 \`Math.min(1, ...)\` 夹紧，建议保留原始比值供超限告警使用，仅在进度条层夹紧。
2. **模式白名单（\`src/engine/router.ts:3\`）**：\`review\` 只读白名单与 \`compaction\` 空工具集边界清晰，无写权限泄漏。
3. **项目规范与技能（\`AGENTS.md\` / \`.agents/skills/code-audit/SKILL.md\`）**：已配置 3 项项目技能与 2 条 Hook 规则，协议设计参考 https://modelcontextprotocol.io/specification/2025-03-26/basic/transports 。

#### 产物与回退
- 已生成报告：\`docs/continuous-audit-report.md\`（若不需要该修改，直接点击下方 **回退** 即可一键撤销本轮写入）
- 若需复查中间 12 步工具调用与思考轨迹，点击上方摘要行随时展开。`;
        yield { type: 'reasoning', delta: finalReasoning };
        yield { type: 'content', delta: finalReport };
        yield {
          type: 'turn',
          message: { role: 'assistant', content: finalReport, reasoning: finalReasoning, toolCalls: [], finishReason: 'stop' },
          usage: { promptTokens: 2740, completionTokens: 245, totalTokens: 2985, cachedPromptTokens: 2150, reasoningTokens: 46 },
        };
        return;
      }

      // Tool result follow-up
      if (last?.role === 'tool') {
        if (last.toolCallId.startsWith('call_goal_')) {
          const content = last.isError
            ? '本次持续目标提案未成功执行。拒绝提案不会启动自主推进。'
            : '创建工具已返回结果，请在持续目标面板核对实际状态和已用轮次。';
          yield { type: 'content', delta: content };
          yield {
            type: 'turn',
            message: { role: 'assistant', content, reasoning: '', toolCalls: [], finishReason: 'stop' },
            usage: null,
          };
          return;
        }
        const isImg = last.contentBlocks?.some(b => b.type === 'image');
        const isAskResult = (() => {
          try {
            const parsed = JSON.parse(last.content) as { status?: string; answers?: { id: string; question: string; selected: string[]; customText?: string }[] };
            if (parsed && (parsed.status === 'answered' || parsed.status === 'dismissed')) return parsed;
          } catch { /* not ask_user JSON */ }
          return null;
        })();

        if (isAskResult) {
          const reasoning = '已收到用户通过多问题交互卡片提交的结构化选择，立即据此汇总执行方案。';
          const content = isAskResult.status === 'dismissed'
            ? '已收到你的跳过指令，我会按默认推荐方案推进，并在修改 `src/engine/budget.ts:8` 前再次向你确认。'
            : `已收到你的全部决定，后续将严格按以下方案执行：\n\n${(isAskResult.answers ?? []).map((a, idx) => {
              const picks = a.selected.length > 0 ? a.selected.map(s => `**${s}**`).join('、') : '未勾选预设项';
              const extra = a.customText ? `（补充：${a.customText}）` : '';
              return `${idx + 1}. **${a.question}** → ${picks}${extra}`;
            }).join('\n')}\n\n相关入口已关联：\`src/engine/budget.ts:8\`、\`docs/architecture-notes.md\` 与 \`.agents/skills/code-audit/SKILL.md\`，参考协议规范见 https://modelcontextprotocol.io/specification/2025-03-26/basic/transports 。`;
          yield { type: 'reasoning', delta: reasoning };
          yield { type: 'content', delta: content };
          yield {
            type: 'turn',
            message: { role: 'assistant', content, reasoning, toolCalls: [], finishReason: 'stop' },
            usage: { promptTokens: 1120, completionTokens: 180, totalTokens: 1300, cachedPromptTokens: 610 },
          };
          return;
        }
        const reasoning = last.isError
          ? '工具返回了错误结果，如实向用户报告错误细节与可行排查方案，不掩盖失败。'
          : '已收到真实工具执行结果，将其整理成清晰的 Markdown 结论返回。';
        const content = last.isError
          ? `工具执行未通过，后端返回如下信息：\n\n\`\`\`text\n${last.content}\n\`\`\`\n\n你可以检查路径权限或调整参数后重试。`
          : isImg
            ? `已读取图片并展示在上方工具时间线中（点击缩略图可打开灯箱放大查看）。\n\n- 来源：\`assets/benchmark-chart.png\`\n- 图表展示了 4 组基准对照柱状趋势。`
            : `工具执行已完成。关键观察如下：\n\n| 检查项 | 状态 | 说明 |\n| :--- | :--- | :--- |\n| 工具返回 | ✅ 成功 | 已持久化至 SQLite 历史与右侧观测面板 |\n| 文件恢复点 | ✅ 已追踪 | 如涉及写入，可在右侧「恢复点」查看 Diff 与安全回滚 |\n\n你可以继续输入需求，或输入 \`审批\` / \`代码编排\` / \`读图\` / \`慢任务\` 体验更多场景。`;

        yield { type: 'reasoning', delta: reasoning };
        for (const chunk of content.match(/[\s\S]{1,24}/g) ?? []) {
          signal.throwIfAborted();
          yield { type: 'content', delta: chunk };
          await delay(12, undefined, { signal });
        }
        yield {
          type: 'turn',
          message: { role: 'assistant', content, reasoning, toolCalls: [], finishReason: 'stop' },
          usage: { promptTokens: 1840, completionTokens: 210, totalTokens: 2050, cachedPromptTokens: 980, reasoningTokens: 48 },
        };
        return;
      }

      const text = typeof last?.content === 'string' ? last.content : '';
      const toolCalls: ToolCall[] = [];

      // Seeded trigger: multi-step read + write demo
      if (text.includes('__SEED_FULL_PIPELINE__')) {
        const reasoning = '先调用只读文件读取和目录列举检查工作区结构，再总结核心架构。';
        toolCalls.push(
          { id: `call_read_${randomUUID().slice(0, 6)}`, name: 'read_file', argumentsJson: JSON.stringify({ path: 'src/engine/budget.ts' }) },
          { id: `call_read_${randomUUID().slice(0, 6)}`, name: 'read_file', argumentsJson: JSON.stringify({ path: 'src/engine/router.ts' }) },
        );
        const content = '我先并行读取 `src/engine/budget.ts` 与 `src/engine/router.ts`，确认预算计算与工具白名单逻辑。';
        yield { type: 'reasoning', delta: reasoning };
        yield { type: 'content', delta: content };
        yield {
          type: 'turn',
          message: { role: 'assistant', content, reasoning, toolCalls, finishReason: 'tool_calls' },
          usage: { promptTokens: 920, completionTokens: 86, totalTokens: 1006, cachedPromptTokens: 320, reasoningTokens: 32 },
        };
        return;
      }

      if (text.includes('__SEED_CODEMODE__') || /代码编排|\bCODE\b/i.test(text)) {
        const reasoning = '使用 run_code（QuickJS 沙箱）在一次工具调用中编排多个子工具读取并统计代码行数，大幅减少往返上下文开销。';
        toolCalls.push({
          id: `call_code_${randomUUID().slice(0, 6)}`,
          name: 'run_code',
          argumentsJson: JSON.stringify({
            code: `const b = await tools.read_file({ path: 'src/engine/budget.ts' });\nconst r = await tools.read_file({ path: 'src/engine/router.ts' });\nreturn { budgetLines: b.split('\\n').length, routerLines: r.split('\\n').length };`,
          }),
        });
        const content = '正在通过 `run_code` 编排子工具批量分析 `src/engine/` 下的源文件（下方工具时间线可展开二级子调用分支）。';
        yield { type: 'reasoning', delta: reasoning };
        yield { type: 'content', delta: content };
        yield {
          type: 'turn',
          message: { role: 'assistant', content, reasoning, toolCalls, finishReason: 'tool_calls' },
          usage: { promptTokens: 1120, completionTokens: 98, totalTokens: 1218, cachedPromptTokens: 540 },
        };
        return;
      }

      if (text.includes('__SEED_ASK_USER__') || /询问|提问|\bASK\b/i.test(text)) {
        const reasoning = '该需求涉及 3 个关键设计决策，一次性通过 ask_user 同时向用户提出，避免反复多轮追问。';
        toolCalls.push({
          id: `call_ask_${randomUUID().slice(0, 6)}`,
          name: 'ask_user',
          argumentsJson: JSON.stringify({
            title: '请确认本次重构的 3 项关键选择',
            questions: [
              {
                id: 'storage',
                header: '持久化方案',
                question: '会话与观测数据希望采用哪种持久化方式？',
                multiSelect: false,
                options: [
                  { label: 'SQLite 本地单文件', description: '零外部依赖，适合个人桌面与本地 Web', recommended: true },
                  { label: 'PostgreSQL 独立服务', description: '适合后续扩展多用户协作与集中查询' },
                ],
              },
              {
                id: 'verify',
                header: '验收范围',
                question: '提交前需要同步跑哪些自动化验证？（可多选）',
                multiSelect: true,
                options: [
                  { label: '核心单元测试', description: '工具边界、权限与恢复点测试', recommended: true },
                  { label: '真实 Chrome E2E', description: '完整交互链路与 390px 窄屏检查', recommended: true },
                  { label: '暗色模式视觉对比', description: '逐页检查亮/暗双主题对比度' },
                ],
              },
              {
                id: 'rollout',
                header: '交付方式',
                question: '完成后希望如何交付？',
                multiSelect: false,
                options: [
                  { label: '仅本地提交到当前分支', description: '便于你先在浏览器人工体验', recommended: true },
                  { label: '同步更新架构与决定记录文档', description: '保持文档与代码完全一致' },
                ],
              },
            ],
          }),
        });
        const content = '在修改 `src/engine/budget.ts:8` 与 `.agents/skills/code-audit/SKILL.md` 之前，请先在下方确认这 3 项选择。';
        yield { type: 'reasoning', delta: reasoning };
        yield { type: 'content', delta: content };
        yield {
          type: 'turn',
          message: { role: 'assistant', content, reasoning, toolCalls, finishReason: 'tool_calls' },
          usage: { promptTokens: 840, completionTokens: 112, totalTokens: 952, cachedPromptTokens: 410 },
        };
        return;
      }

      if (text.includes('__SEED_APPROVAL__') || /审批|^WRITE /i.test(text)) {
        const reasoning = '写入工作区文件属于有副作用操作，发起 write_file 工具调用并交由底部停靠审批条等待用户显式确认。';
        toolCalls.push({
          id: `call_write_${randomUUID().slice(0, 6)}`,
          name: 'write_file',
          argumentsJson: JSON.stringify({
            path: 'docs/demo-generated-note.md',
            content: `# 审批写入演示文件\n\n生成时间：${new Date().toISOString()}\n\n该文件在用户点击「允许一次」后才真正写入磁盘，并自动生成 Checkpoint 快照。\n`,
          }),
        });
        const content = '我准备写入 `docs/demo-generated-note.md`。请查看下方停靠审批栏的完整参数，然后选择 **允许一次** 或 **拒绝**。';
        yield { type: 'reasoning', delta: reasoning };
        yield { type: 'content', delta: content };
        yield {
          type: 'turn',
          message: { role: 'assistant', content, reasoning, toolCalls, finishReason: 'tool_calls' },
          usage: { promptTokens: 860, completionTokens: 92, totalTokens: 952, cachedPromptTokens: 400 },
        };
        return;
      }

      if (text.includes('__SEED_IMAGE__') || /读图|\bIMAGE\b/i.test(text)) {
        const reasoning = '调用 read_image 读取工作区内的基准图表 PNG，验证富媒体图片块渲染与灯箱查看。';
        toolCalls.push({
          id: `call_img_${randomUUID().slice(0, 6)}`,
          name: 'read_image',
          argumentsJson: JSON.stringify({ path: 'assets/benchmark-chart.png' }),
        });
        const content = '正在读取 `assets/benchmark-chart.png`，稍后图片缩略图会直接出现在工具时间线节点下方。';
        yield { type: 'reasoning', delta: reasoning };
        yield { type: 'content', delta: content };
        yield {
          type: 'turn',
          message: { role: 'assistant', content, reasoning, toolCalls, finishReason: 'tool_calls' },
          usage: { promptTokens: 780, completionTokens: 64, totalTokens: 844, cachedPromptTokens: 280 },
        };
        return;
      }

      if (/报错|\bERROR\b/i.test(text)) {
        const reasoning = '刻意读取一个不存在的文件路径以演示工具错误态（红色节点与结构化错误信息）。';
        toolCalls.push({
          id: `call_err_${randomUUID().slice(0, 6)}`,
          name: 'read_file',
          argumentsJson: JSON.stringify({ path: 'src/does-not-exist-demo.ts' }),
        });
        const content = '尝试读取 `src/does-not-exist-demo.ts` 以演示工具失败反馈。';
        yield { type: 'reasoning', delta: reasoning };
        yield { type: 'content', delta: content };
        yield {
          type: 'turn',
          message: { role: 'assistant', content, reasoning, toolCalls, finishReason: 'tool_calls' },
          usage: { promptTokens: 710, completionTokens: 48, totalTokens: 758 },
        };
        return;
      }

      if (/慢任务|\bSLOW\b/i.test(text)) {
        const reasoning = '模拟耗时较长的多阶段分析任务，期间输入框自动切入 Steer 引导模式，右侧出现红色停止按钮。';
        yield { type: 'reasoning', delta: reasoning };
        const steps = [
          '### 正在执行长耗时分析（演示 Steer 与停止）\n\n',
          '1. 正在扫描工作区模块依赖图…\n',
          '2. 正在核对上下游接口契约与错误码映射…\n',
          '3. 正在汇总上下文预算占用与缓存命中率…\n',
          '4. 此时你可以**直接在下方输入框输入新要求（Steer）**，或点击红色 **停止** 按钮验证部分正文保留…\n',
        ];
        let acc = '';
        for (const part of steps) {
          for (const ch of part.match(/[\s\S]{1,8}/g) ?? []) {
            signal.throwIfAborted();
            acc += ch;
            yield { type: 'content', delta: ch };
            await delay(140, undefined, { signal });
          }
        }
        yield {
          type: 'turn',
          message: { role: 'assistant', content: acc, reasoning, toolCalls: [], finishReason: 'stop' },
          usage: { promptTokens: 980, completionTokens: 160, totalTokens: 1140, cachedPromptTokens: 490 },
        };
        return;
      }

      if (last?.role === 'user' && !last.origin && text === goalRequest) {
        const reasoning = '先提交目标和轮次上限供用户审批。';
        toolCalls.push({
          id: `call_goal_${randomUUID().slice(0, 6)}`,
          name: 'create_goal',
          argumentsJson: JSON.stringify({
            objective: goalObjective,
            userRequest: goalRequest,
            maxRounds: 1,
          }),
        });
        const content = '持续目标尚未创建。请在审批卡中核对目标和上限。允许后最多自主推进 1 轮，拒绝则不创建。';
        yield { type: 'reasoning', delta: reasoning };
        yield { type: 'content', delta: content };
        yield {
          type: 'turn',
          message: { role: 'assistant', content, reasoning, toolCalls, finishReason: 'tool_calls' },
          usage: { promptTokens: 890, completionTokens: 74, totalTokens: 964 },
        };
        return;
      }

      if (/Review|审查|code review/i.test(text)) {
        const reasoning = '只读审查会话：检查 diff 中的边界条件、数值截断与测试覆盖情况。';
        const content = `### 只读代码审查结论（\`src/engine/budget.ts\`）

> 本会话处于 **只读审查模式**，工具白名单仅开放文件读取、搜索与 LSP 导航，禁止写入与 Shell 执行。

#### 发现项
1. **[P2 · 边界条件]** \`Math.max(512, cfg.safetyMargin)\` 硬编码了下限 512，若调用方传入自定义低预算测试配置可能导致预期偏差，建议同步更新文档注释或显式校验报错。
2. **[P3 · 语义清晰]** \`utilizationRatio\` 使用 \`Math.min(1, ...)\` 夹紧后，观测端将无法分辨“刚好 100%”与“已超限 120%”，建议保留原始比值而在 UI 进度条处夹紧。

\`\`\`ts
// 建议：返回真实比值，让观测与自动压缩阈值判断更准确
export function utilizationRatio(inputTokens: number, cfg: BudgetConfig): number {
  const avail = availableInputTokens(cfg);
  return avail === 0 ? 1 : Number((inputTokens / avail).toFixed(4));
}
\`\`\``;
        yield { type: 'reasoning', delta: reasoning };
        yield { type: 'content', delta: content };
        yield {
          type: 'turn',
          message: { role: 'assistant', content, reasoning, toolCalls: [], finishReason: 'stop' },
          usage: { promptTokens: 1320, completionTokens: 240, totalTokens: 1560, cachedPromptTokens: 660 },
        };
        return;
      }

      // Default rich Markdown + Code + KaTeX reply
      const reasoning = '整理结构化示例回复，覆盖 Markdown、代码块高亮、数学公式与交互触发词提示。';
      const content = `已收到你的消息：「${text}」

这里展示 **HelmHarness v0.5.0** 的富文本与排版效果：

- **公式渲染（KaTeX）**：上下文可用预算满足 $$T_{\\text{avail}} = T_{\\text{window}} - T_{\\text{out}} - 512$$
- **代码高亮（Shiki，亮/暗自适应）**：

\`\`\`typescript
export async function steerRun(sessionId: string, runId: string, note: string) {
  return fetch(\`/api/sessions/\${sessionId}/steer\`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ runId, requestId: crypto.randomUUID(), text: note }),
  });
}
\`\`\`

> 💡 **快速触发更多交互演示**：直接发送 \`审批\`、\`代码编排\`、\`读图\`、\`慢任务\` 或 \`报错\`；也可以输入 \`/\` 试斜杠技能补全，输入 \`@\` 试工作区文件引用。`;

      yield { type: 'reasoning', delta: reasoning };
      for (const chunk of content.match(/[\s\S]{1,28}/g) ?? []) {
        signal.throwIfAborted();
        yield { type: 'content', delta: chunk };
        await delay(10, undefined, { signal });
      }
      yield {
        type: 'turn',
        message: { role: 'assistant', content, reasoning, toolCalls: [], finishReason: 'stop' },
        usage: { promptTokens: 760, completionTokens: 195, totalTokens: 955, cachedPromptTokens: 380, reasoningTokens: 42 },
      };
    },
  };
}

async function waitIdle(address: string, headers: Record<string, string>, sessionId: string): Promise<void> {
  for (let i = 0; i < 120; i += 1) {
    const res = await fetch(`${address}/api/sessions/${sessionId}`, { headers });
    const view = (await res.json()) as { activity: { kind: string } };
    if (view.activity.kind === 'idle') return;
    await delay(40);
  }
}

async function seedShowcase(address: string, wsApp: string, wsPaper: string): Promise<void> {
  const host = new URL(address).host;
  const headers = { host, 'content-type': 'application/json' };
  const getHeaders = { host };

  const post = async (path: string, body: unknown) => {
    const res = await fetch(`${address}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
    if (!res.ok) {
      throw new Error(`POST ${path} failed with ${res.status}: ${await res.text()}`);
    }
    return res.json();
  };
  const put = async (path: string, body: unknown) => {
    const res = await fetch(`${address}${path}`, { method: 'PUT', headers, body: JSON.stringify(body) });
    if (!res.ok) {
      throw new Error(`PUT ${path} failed with ${res.status}: ${await res.text()}`);
    }
    return res.json();
  };

  // 1. Seed MCP Servers (1 trusted stdio + 1 untrusted HTTP)
  const mcp1 = (await post('/api/mcp/servers', {
    id: 'local-docs',
    label: '本地文档检索 MCP',
    transport: { type: 'stdio', command: 'node', args: ['-e', 'setInterval(() => {}, 1000)'] },
  })) as { servers: { id: string; fingerprint: string }[] };
  const docSrv = mcp1.servers.find(s => s.id === 'local-docs');
  if (docSrv) {
    await post(`/api/mcp/servers/${docSrv.id}/trust`, { trusted: true, expectedFingerprint: docSrv.fingerprint });
  }
  await post('/api/mcp/servers', {
    id: 'remote-metrics',
    label: '远端指标查询（待审核）',
    transport: { type: 'http', url: 'http://127.0.0.1:9999/mcp' },
  });

  // 2. Enable Long-Term Memory + add realistic notes
  await put('/api/memory/config', { enabled: true, generate: true, use: true });
  await post('/api/memory/notes', {
    projectScope: wsApp,
    kind: 'remember',
    text: '用户偏好：前端保持与 Codex / DeepSeek Harness 一致的三栏逻辑，禁止过度自我创新，优先合理性与清晰度。',
  });
  await post('/api/memory/notes', {
    projectScope: wsApp,
    kind: 'correct',
    text: '预算工具 utilizationRatio 应保留真实比值用于观测告警，仅在 UI 进度条层做 0–100% 夹紧。',
  });

  // 3. Session 1: Full Showcase (Tools + Code Mode + Image + Write/Checkpoint + Compaction + Files + Artifact)
  const s1 = (await post('/api/sessions', { cwd: wsApp, title: '① 全功能综合演示（工具·代码编排·图片·压缩·成果）' })) as { sessionId: string };
  await post(`/api/sessions/${s1.sessionId}/messages`, { requestId: randomUUID(), text: '请分析核心引擎文件 __SEED_FULL_PIPELINE__' });
  await waitIdle(address, getHeaders, s1.sessionId);

  await post(`/api/sessions/${s1.sessionId}/messages`, { requestId: randomUUID(), text: '运行代码编排统计行数 __SEED_CODEMODE__' });
  await waitIdle(address, getHeaders, s1.sessionId);

  await post(`/api/sessions/${s1.sessionId}/messages`, { requestId: randomUUID(), text: '查看基准图表 __SEED_IMAGE__' });
  await waitIdle(address, getHeaders, s1.sessionId);

  // Trigger a write_file and approve it so Checkpoints tab has a real snapshot + diff!
  await post(`/api/sessions/${s1.sessionId}/messages`, { requestId: randomUUID(), text: '生成说明文档 __SEED_APPROVAL__' });
  for (let i = 0; i < 60; i += 1) {
    const view = (await (await fetch(`${address}/api/sessions/${s1.sessionId}`, { headers: getHeaders })).json()) as {
      approvals: { approvalId: string }[];
    };
    if (view.approvals.length > 0) {
      await post(`/api/approvals/${view.approvals[0]!.approvalId}`, { decision: 'approve' });
      break;
    }
    await delay(40);
  }
  await waitIdle(address, getHeaders, s1.sessionId);

  // Compact context so Compaction Divider appears, then continue 1 turn!
  await post(`/api/sessions/${s1.sessionId}/compact`, { requestId: randomUUID() });
  await waitIdle(address, getHeaders, s1.sessionId);
  await post(`/api/sessions/${s1.sessionId}/messages`, {
    requestId: randomUUID(),
    text: '压缩之后请用公式和代码示例总结一下当前上下文预算设计。',
  });
  await waitIdle(address, getHeaders, s1.sessionId);

  // Attach workspace files + publish an Artifact with PNG preview!
  await post(`/api/sessions/${s1.sessionId}/files`, {
    items: [
      { kind: 'workspace_ref', path: 'README.md' },
      { kind: 'workspace_ref', path: 'src/engine/budget.ts' },
    ],
  });
  await post(`/api/sessions/${s1.sessionId}/artifacts`, {
    path: 'assets/benchmark-chart.png',
    title: 'v0.5.0 基准对照图表（演示交付成果）',
    changeSummary: '包含 4 组对照基准数据趋势图，支持右栏直接预览与导出下载。',
    renderPreview: true,
  });
  await post(`/api/sessions/${s1.sessionId}/artifacts`, {
    path: 'docs/architecture-notes.md',
    title: '上下文预算与压缩架构说明',
    changeSummary: '记录完整历史保留、可见投影截断与安全余量公式。',
    renderPreview: false,
  });

  // 4. Session 2: Live Pending Approval (ready for user to click Allow / Deny right away!)
  const s2 = (await post('/api/sessions', { cwd: wsApp, title: '② 待审批授权演示（点进去可直接允许/拒绝）' })) as { sessionId: string };
  await post(`/api/sessions/${s2.sessionId}/messages`, {
    requestId: randomUUID(),
    text: '请写入一份变更说明到 docs/demo-generated-note.md __SEED_APPROVAL__',
  });
  // Wait until approval is actually pending
  for (let i = 0; i < 60; i += 1) {
    const view = (await (await fetch(`${address}/api/sessions/${s2.sessionId}`, { headers: getHeaders })).json()) as {
      approvals: { approvalId: string }[];
    };
    if (view.approvals.length > 0) break;
    await delay(40);
  }

  // 5. Leave the goal proposal for the user. Seeding must never arm autonomous work.
  const s3 = (await post('/api/sessions', { cwd: wsApp, title: '③ 持续目标提案与轮次审批' })) as { sessionId: string };
  await post(`/api/sessions/${s3.sessionId}/messages`, { requestId: randomUUID(), text: goalRequest });
  for (let i = 0; ; i += 1) {
    const view = await (await fetch(`${address}/api/sessions/${s3.sessionId}`, { headers: getHeaders })).json() as {
      approvals: { toolName: string }[];
    };
    if (view.approvals.some(a => a.toolName === 'create_goal')) break;
    if (i >= 120) throw new Error('Showcase goal proposal did not reach approval.');
    await delay(40);
  }

  // 6. Session 4: Read-only Code Review Session
  await post(`/api/sessions/${s1.sessionId}/review`, { target: { kind: 'uncommitted' } });

  // 7. Session 5: Forked Session with 409 External Modification Conflict in Checkpoints!
  const s5 = (await post(`/api/sessions/${s1.sessionId}/fork`, {
    title: '④ 分叉会话 & 外部编辑 409 冲突保护演示',
    worktree: false,
  })) as { sessionId: string };
  // Trigger a write_file on s5, approve it, then externally modify the file on disk!
  await post(`/api/sessions/${s5.sessionId}/messages`, { requestId: randomUUID(), text: '写入检查点测试文件 __SEED_APPROVAL__' });
  for (let i = 0; i < 60; i += 1) {
    const view = (await (await fetch(`${address}/api/sessions/${s5.sessionId}`, { headers: getHeaders })).json()) as {
      approvals: { approvalId: string }[];
    };
    if (view.approvals.length > 0) {
      await post(`/api/approvals/${view.approvals[0]!.approvalId}`, { decision: 'approve' });
      break;
    }
    await delay(40);
  }
  await waitIdle(address, getHeaders, s5.sessionId);
  // Externally edit docs/demo-generated-note.md so restoring in Checkpoints tab shows 409 conflict!
  writeFileSync(join(wsApp, 'docs', 'demo-generated-note.md'), '# 已被用户在外部编辑器修改\n\n点击恢复时系统会检测 SHA-256 不匹配并报 409 冲突，拒绝静默覆盖！\n', 'utf8');

  // 8. Session 6: Second Workspace (Paper Revision — multi-workspace grouping + LaTeX/CSV/PNG preview)
  const s6 = (await post('/api/sessions', { cwd: wsPaper, title: '⑤ 科研论文修订（第二工作区 · LaTeX/CSV/图片）' })) as { sessionId: string };
  await post(`/api/sessions/${s6.sessionId}/messages`, {
    requestId: randomUUID(),
    text: '整理一下当前 paper-revision 工作区的审稿意见与消融实验数据。',
  });
  await waitIdle(address, getHeaders, s6.sessionId);
  await post(`/api/sessions/${s6.sessionId}/files`, {
    items: [
      { kind: 'workspace_ref', path: 'rebuttal-notes.md' },
      { kind: 'workspace_ref', path: 'sections/experiments.csv' },
    ],
  });

  // 9. Session 7: Long-Horizon Continuous Work Compression + Inline Rewind Demo
  const s7 = (await post('/api/sessions', { cwd: wsApp, title: '⑥ 长周期持续工作演示（多轮过程折叠 · 行内回退）' })) as { sessionId: string };
  await post(`/api/sessions/${s7.sessionId}/messages`, {
    requestId: randomUUID(),
    text: '请对当前工作区执行全量持续巡检，梳理风险并生成持久化审计报告。 __SEED_LONG_WORK__',
  });
  // Approve the write_file step mid-run so the full 12-step continuous pipeline completes cleanly with a checkpoint!
  for (let i = 0; i < 120; i += 1) {
    const view = (await (await fetch(`${address}/api/sessions/${s7.sessionId}`, { headers: getHeaders })).json()) as {
      activity: { kind: string };
      approvals: { approvalId: string }[];
    };
    if (view.approvals.length > 0) {
      await post(`/api/approvals/${view.approvals[0]!.approvalId}`, { decision: 'approve' });
    }
    if (view.activity.kind === 'idle') break;
    await delay(50);
  }
  await waitIdle(address, getHeaders, s7.sessionId);

  // 10. Session 8: Live Multi-Question Interactive Prompt (ready for user to click through 3 simultaneous questions!)
  const s8 = (await post('/api/sessions', { cwd: wsApp, title: '⑦ 多问题交互询问演示（单选·多选·直接提交）' })) as { sessionId: string };
  await post(`/api/sessions/${s8.sessionId}/messages`, {
    requestId: randomUUID(),
    text: '准备基于 @src/engine/budget.ts 和 /code-audit 做一轮重构，请先确认方案 __SEED_ASK_USER__',
  });
  for (let i = 0; i < 60; i += 1) {
    const qRes = (await (await fetch(`${address}/api/sessions/${s8.sessionId}/questions`, { headers: getHeaders })).json()) as {
      questions: { questionId: string }[];
    };
    if (qRes.questions.length > 0) break;
    await delay(40);
  }
}

async function main() {
  const showcaseRoot = createShowcaseDirectory(join(projectRoot, 'output'));
  console.log(`本次演示的工作区和会话数据保存在 ${showcaseRoot}`);
  const wsApp = join(showcaseRoot, 'showcase-app');
  const wsPaper = join(showcaseRoot, 'paper-revision');
  setupWorkspaces(wsApp, wsPaper);
  const port = Number(process.env.HELMHARNESS_PORT ?? 4319);
  const app = await createApplication({
    dataDir: join(showcaseRoot, 'data'),
    workspace: wsApp,
    webRoot,
    demo: true,
    providerFactory: () => makeShowcaseProvider(),
  });
  const url = await app.listen(port);
  await seedShowcase(url, wsApp, wsPaper);
  console.log(`HelmHarness v0.5.0 Interactive Showcase ready at: ${url}`);
  console.log('Seeded 8 sessions across 2 workspaces, MCP servers, Skills/AGENTS, Hooks, Shadow-Git Checkpoints, Artifacts & Memory.');
  const stop = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', () => { void stop(); });
  process.on('SIGTERM', () => { void stop(); });
}

main().catch(err => {
  console.error('Showcase startup failed:', err);
  process.exit(1);
});
