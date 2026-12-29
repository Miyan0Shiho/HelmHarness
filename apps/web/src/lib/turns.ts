import type {
  HistoryMessage,
  RunObservabilityTrace,
  SessionObservabilityView,
  StageCheckpointView,
  ToolCallTrace,
  ToolContentBlock,
} from '../api/types.ts';
import type { LiveSubcall, LiveToolEntry } from '../stores/sessions-store.ts';
import { formatDuration } from './format.ts';
import { batchReceipts, FILE_READ_TOOLS, FILE_WRITE_TOOLS } from './tool-receipts.ts';

type Receipt = Extract<HistoryMessage, { role: 'tool' }>;
type Assistant = Extract<HistoryMessage, { role: 'assistant' }>;

// The server appends a file manifest to the submitted prompt. A new
// branch cannot resolve these session-scoped IDs or reuse image blocks.
// Only remove a well-formed generated suffix from the editable copy.
export function branchPrompt(message: Extract<HistoryMessage, { role: 'user' }>) {
  const marker = '\n\n[本轮附加文件]\n';
  const at = message.content.lastIndexOf(marker);
  const manifest = at < 0 ? '' : message.content.slice(at + marker.length);
  const descriptor = /^- fileId=[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12} name="[^"\r\n]+" format=\S+ mime=\S+ size=\d+B(?: path="[^"\r\n]+")?$/;
  const generated = manifest.startsWith('- fileId=') && manifest.split('\n').every(line => descriptor.test(line));
  return {
    text: generated ? message.content.slice(0, at) : message.content,
    review: Boolean(message.contentBlocks?.length) || manifest.startsWith('- fileId='),
  };
}

export interface ToolTimelineNode {
  readonly id: string;
  readonly name: string;
  readonly input?: unknown;
  readonly argumentsJson?: string;
  readonly status: 'running' | 'done' | 'error' | 'pending';
  readonly startedAt?: number | null;
  readonly durationMs: number | null;
  readonly result?: Receipt;
  readonly subcalls: readonly LiveSubcall[];
}

export type ProcessStep =
  | {
    readonly kind: 'assistant_step';
    readonly messageIndex: number;
    readonly message: Assistant;
    readonly tools: readonly ToolTimelineNode[];
  }
  | {
    readonly kind: 'automation';
    readonly messageIndex: number;
    readonly content: string;
    readonly label?: string;
  };

export interface WorkProcessStats {
  readonly totalActions: number;
  readonly toolCallCount: number;
  readonly subcallCount: number;
  readonly errorCount: number;
  readonly unconfirmedCount: number;
  readonly automationRounds: number;
  readonly summaryLabel: string;
}

/** First stage in the turn. The complete restore range is resolved on demand. */
export interface TurnRewindInfo {
  readonly checkpointId: string;
  readonly runId: string;
}

export interface ConversationTurn {
  readonly id: string;
  readonly startIndex: number;
  /** Exclusive end, including the last tool receipt on interrupted turns. */
  readonly endIndex: number;
  readonly userMessage: Extract<HistoryMessage, { role: 'user' }> | null;
  readonly processSteps: readonly ProcessStep[];
  readonly finalReport: {
    readonly messageIndex: number;
    readonly message: Extract<HistoryMessage, { role: 'assistant' }>;
  } | null;
  readonly stats: WorkProcessStats;
  readonly rewind: TurnRewindInfo | null;
  readonly images: readonly Extract<ToolContentBlock, { type: 'image' }>[];
  readonly durationMs: number | null;
  readonly completedAt: number | null;
}

const READ_TOOLS = new Set([
  ...FILE_READ_TOOLS,
  'list',
  'glob',
  'grep',
  'list_dir',
  'search_files',
  'grep_search',
  'lsp_workspace_symbols',
  'list_session_files',
  'memory_read',
  'memory_search',
]);

const COMMAND_TOOLS = new Set(['run_shell', 'shell', 'task_start']);
const PROCESS_TOOLS = new Set(['task_wait', 'task_read', 'task_status', 'task_list', 'task_input', 'task_stop', 'task_resize']);

const WEB_TOOLS = new Set(['web_search', 'web_fetch']);

function computeStats(
  steps: readonly ProcessStep[],
  durationMs: number | null,
): WorkProcessStats {
  let toolCallCount = 0;
  let subcallCount = 0;
  let errorCount = 0;
  let unconfirmedCount = 0;
  let automationRounds = 0;
  let readCount = 0;
  let writeCount = 0;
  let commandCount = 0;
  let processCount = 0;
  let webCount = 0;
  let codeModeCount = 0;
  let otherToolCount = 0;
  let pureAssistantSteps = 0;

  for (const step of steps) {
    if (step.kind === 'automation') {
      automationRounds += 1;
      continue;
    }
    const calls = step.tools;
    if (calls.length === 0) {
      pureAssistantSteps += 1;
      continue;
    }
    for (const call of calls) {
      toolCallCount += 1;
      subcallCount += call.subcalls.length;
      if (call.status !== 'done') {
        if (call.status === 'error') errorCount += 1;
        else unconfirmedCount += 1;
        continue;
      }

      if (READ_TOOLS.has(call.name)) readCount += 1;
      else if (FILE_WRITE_TOOLS.has(call.name)) writeCount += 1;
      else if (COMMAND_TOOLS.has(call.name)) commandCount += 1;
      else if (PROCESS_TOOLS.has(call.name)) processCount += 1;
      else if (WEB_TOOLS.has(call.name) || call.name.startsWith('browser_')) webCount += 1;
      else if (call.name === 'run_code') codeModeCount += 1;
      else otherToolCount += 1;
    }
  }

  const totalActions = toolCallCount + pureAssistantSteps;
  const parts: string[] = [];

  if (automationRounds > 0) parts.push(`历经 ${automationRounds + 1} 轮推进`);
  if (readCount > 0) parts.push(`查阅 ${readCount} 次`);
  // A successful write can leave identical bytes or touch several files.
  if (writeCount > 0) parts.push(`写操作成功 ${writeCount} 次`);
  if (commandCount > 0) parts.push(`运行 ${commandCount} 次命令`);
  if (processCount > 0) parts.push(`进程交互 ${processCount} 次`);
  if (codeModeCount > 0) parts.push(`编排 ${codeModeCount} 次代码`);
  if (webCount > 0) parts.push(`网页操作 ${webCount} 次`);
  if (otherToolCount > 0) parts.push(`其他操作 ${otherToolCount} 次`);

  const headline =
    toolCallCount > 0
      ? `工具请求 ${toolCallCount} 项`
      : automationRounds > 0
        ? `已完成 ${automationRounds + 1} 轮持续工作`
        : `已完成 ${pureAssistantSteps} 段中间分析`;

  const durationPart = durationMs !== null && durationMs >= 100 ? `用时 ${formatDuration(durationMs)}` : null;
  const detailParts = [
    ...(durationPart ? [durationPart] : []),
    ...parts,
  ];
  const summaryLabel = detailParts.length > 0 ? `${headline} · ${detailParts.join(' · ')}` : headline;

  return {
    totalActions,
    toolCallCount,
    subcallCount,
    errorCount,
    unconfirmedCount,
    automationRounds,
    summaryLabel,
  };
}

interface RunIndex {
  first: number;
  last: number;
  readonly calls: Map<string, number>;
  readonly tools: Map<string, ToolCallTrace | null>;
  trace?: RunObservabilityTrace;
  stageIndex?: number;
}

interface ConversationInput {
  readonly messages: readonly HistoryMessage[];
  readonly messageRunIds: readonly (string | null)[];
  readonly cutIndex: number;
  readonly checkpoints: readonly StageCheckpointView[];
  readonly liveTools: Readonly<Record<string, LiveToolEntry>>;
  readonly observability: SessionObservabilityView | null;
}

// Index once across both sides of a compaction. A run may span a cut or
// multiple ordinary user messages (steering). Neither fragment owns the run.
function indexRuns(
  { messages, checkpoints, observability }: ConversationInput,
  ids: readonly (string | null)[],
): Map<string, RunIndex> {
  const runs = new Map<string, RunIndex>();
  messages.forEach((message, index) => {
    const id = ids[index];
    if (!id) return;
    let run = runs.get(id);
    if (!run) {
      run = { first: index, last: index, calls: new Map(), tools: new Map() };
      runs.set(id, run);
    }
    run.last = index;
    if (message.role === 'assistant') {
      for (const call of message.toolCalls) {
        run.calls.set(call.id, (run.calls.get(call.id) ?? 0) + 1);
      }
    }
  });
  checkpoints.forEach((stage, index) => {
    const run = runs.get(stage.runId);
    if (run) run.stageIndex ??= index;
  });
  for (const trace of observability?.runs ?? []) {
    const run = runs.get(trace.runId);
    if (!run) continue;
    run.trace = trace;
    for (const tool of trace.tools) {
      if (tool.parentToolCallId !== null) continue;
      run.tools.set(tool.toolCallId, run.tools.has(tool.toolCallId) ? null : tool);
    }
  }
  return runs;
}

interface RawTurn {
  readonly startIndex: number;
  readonly userMessage: ConversationTurn['userMessage'];
  readonly steps: ProcessStep[];
  readonly runs: Set<RunIndex>;
  unknownRun: boolean;
}

function toolsForStep(
  { messages, liveTools }: ConversationInput,
  ids: readonly (string | null)[],
  index: number,
  message: Assistant,
  run: RunIndex | undefined,
  attachedToolIds: Set<string>,
): ToolTimelineNode[] {
  if (!message.toolCalls.length) return [];
  const runId = ids[index] ?? null;
  const receipts = batchReceipts(messages, ids, index, message);
  return message.toolCalls.map((call, slot) => {
    const unique = run?.calls.get(call.id) === 1;
    const trace = unique ? run.tools.get(call.id) : null;
    const entry = Object.hasOwn(liveTools, call.id) ? liveTools[call.id] : undefined;
    const matching = runId && entry?.runId === runId && entry.toolCallId === call.id && entry.toolName === call.name;
    if (matching) attachedToolIds.add(call.id);
    // tool.finished appends the receipt to messages in the same store update.
    // A stale live entry alone must never turn a missing receipt into success.
    const result = receipts[slot];
    const live = unique && matching && (result ? entry.message === result : entry.status === 'running')
      ? entry : undefined;
    const elapsed = live && live.startedAt !== null && live.finishedAt !== null
      ? Math.max(0, live.finishedAt - live.startedAt) : null;
    return {
      id: call.id,
      name: call.name,
      input: live?.input,
      // Keep large arguments unparsed until the timeline is expanded.
      argumentsJson: call.argumentsJson,
      status: result ? (result.isError ? 'error' : 'done') : live?.status === 'running' ? 'running' : 'pending',
      startedAt: live?.startedAt,
      durationMs: (trace?.toolName === call.name ? trace.durationMs : null) ?? elapsed,
      result,
      subcalls: live?.subcalls ?? [],
    };
  });
}

function finalizeTurn(
  raw: RawTurn,
  endIndex: number,
  stages: readonly StageCheckpointView[],
): ConversationTurn {
  const { startIndex, userMessage, steps } = raw;
  const last = steps.at(-1);
  const finalReport = last?.kind === 'assistant_step' && !last.tools.length
    ? { messageIndex: last.messageIndex, message: last.message } : null;
  const processSteps = finalReport ? steps.slice(0, -1) : steps;
  const images: Extract<ToolContentBlock, { type: 'image' }>[] = [];
  for (const step of processSteps) {
    if (step.kind !== 'assistant_step') continue;
    for (const tool of step.tools) {
      for (const block of tool.result?.contentBlocks ?? []) {
        if (block.type === 'image') images.push(block);
      }
    }
  }

  let ownsRuns = !raw.unknownRun && raw.runs.size > 0;
  let allFinished = true;
  let total = 0;
  let latest = 0;
  let firstStageIndex = Infinity;
  let hasFiles = false;
  for (const run of raw.runs) {
    if (run.first < startIndex || run.last >= endIndex) ownsRuns = false;
    if (run.stageIndex !== undefined) {
      firstStageIndex = Math.min(firstStageIndex, run.stageIndex);
      hasFiles ||= stages[run.stageIndex]!.files.length > 0;
    }
    const trace = run.trace;
    if (!trace || trace.finishedAt === null) {
      allFinished = false;
      continue;
    }
    total += Math.max(0, trace.durationMs ?? (trace.finishedAt - trace.startedAt));
    latest = Math.max(latest, trace.finishedAt);
  }
  const firstStage = stages[firstStageIndex];
  const rewind = ownsRuns && userMessage && hasFiles && firstStage
    ? { checkpointId: firstStage.checkpointId, runId: firstStage.runId } : null;
  const durationMs = ownsRuns && allFinished ? total : null;
  return {
    id: `turn-${startIndex}`,
    startIndex,
    endIndex,
    userMessage,
    processSteps,
    finalReport,
    stats: computeStats(processSteps, durationMs),
    rewind,
    images,
    durationMs,
    completedAt: ownsRuns && allFinished ? latest : null,
  };
}

export function groupMessagesIntoTurns(input: ConversationInput) {
  const { messages, messageRunIds, checkpoints, cutIndex } = input;
  const ids = messageRunIds.length === messages.length ? messageRunIds : [];
  const runs = indexRuns(input, ids);
  const compactedTurns: ConversationTurn[] = [];
  const activeTurns: ConversationTurn[] = [];
  const attachedToolIds = new Set<string>();
  let current: RawTurn | undefined;
  const finish = (turn: RawTurn, endIndex: number) => {
    const turns = turn.startIndex < cutIndex ? compactedTurns : activeTurns;
    turns.push(finalizeTurn(turn, endIndex, checkpoints));
  };

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    const userMessage = msg.role === 'user' && msg.origin?.kind !== 'automation' ? msg : null;
    if (current && (userMessage || i === cutIndex)) {
      finish(current, i);
      current = undefined;
    }
    if (!current && msg.role === 'tool') continue;
    current ??= { startIndex: i, userMessage, steps: [], runs: new Set(), unknownRun: false };
    const run = runs.get(ids[i] ?? '');
    // A new run starts with a user/automation message. A stray receipt or
    // answer with another owner must not grant a rewind for either run.
    if (run && (msg.role === 'user' || i === current.startIndex || ids[i] === ids[i - 1])) {
      current.runs.add(run);
    } else {
      current.unknownRun = true;
    }
    if (msg.role === 'user' && msg.origin?.kind === 'automation') {
      current.steps.push({
        kind: 'automation', messageIndex: i, content: msg.content, label: msg.origin.label,
      });
    }
    if (msg.role === 'assistant') {
      current.steps.push({
        kind: 'assistant_step', messageIndex: i, message: msg,
        tools: toolsForStep(input, ids, i, msg, run, attachedToolIds),
      });
    }
  }
  if (current) finish(current, messages.length);
  return { compactedTurns, activeTurns, attachedToolIds };
}
