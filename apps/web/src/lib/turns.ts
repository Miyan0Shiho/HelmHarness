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
import { asRecord, batchReceipts, FILE_READ_TOOLS, FILE_WRITE_TOOLS } from './tool-receipts.ts';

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

interface DisplaySubcall extends Omit<LiveSubcall, 'status'> {
  readonly status: LiveSubcall['status'] | 'pending';
  readonly recordedOnly?: boolean;
  readonly reason?: string;
  readonly durationMs?: number | null;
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
  readonly subcalls: readonly DisplaySubcall[];
  readonly reportedSubcalls?: { readonly calls: number; readonly failedCalls: number };
  readonly incompleteChildren?: boolean;
  readonly reason?: string;
  readonly recordedOnly?: boolean;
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
  readonly subcallErrorCount: number;
  readonly incompleteChildren: boolean;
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
  let subcallErrorCount = 0;
  let incompleteChildren = false;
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
      incompleteChildren ||= Boolean(call.incompleteChildren);
      let observedErrors = 0;
      for (const child of call.subcalls) {
        if (child.status === 'error') observedErrors += 1;
        else if (child.status !== 'done') unconfirmedCount += 1;
      }
      subcallErrorCount += observedErrors;
      if (call.reportedSubcalls) {
        const missing = call.reportedSubcalls.calls - call.subcalls.length;
        const failed = call.reportedSubcalls.failedCalls - observedErrors;
        // Only fill compatible gaps. A dispatch count cannot establish success
        // or tell us which tool was invoked, even when failedCalls is zero.
        if (missing > 0 && failed >= 0 && failed <= missing) {
          subcallCount += missing;
          subcallErrorCount += failed;
          unconfirmedCount += missing - failed;
        }
      }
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

  const totalActions = toolCallCount + subcallCount + pureAssistantSteps;
  const parts: string[] = [];

  if (subcallCount > 0) parts.push(`含 ${subcallCount} 项子调用`);
  if (incompleteChildren) parts.push('子调用记录不全');
  // A journaled continuation records a request. The initial user turn can
  // be absent, and a continuation may have ended without a reply.
  const continuations = `自动续行请求 ${automationRounds} 次`;
  if (toolCallCount > 0 && automationRounds > 0) parts.push(continuations);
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
      ? `工具请求 ${toolCallCount + subcallCount} 项`
      : automationRounds > 0
        ? continuations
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
    errorCount: errorCount + subcallErrorCount,
    subcallErrorCount,
    incompleteChildren,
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
  readonly children: Map<string, Map<string, ToolCallTrace | null>>;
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
      run = { first: index, last: index, calls: new Map(), tools: new Map(), children: new Map() };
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
      let index = run.tools;
      if (tool.parentToolCallId !== null) {
        index = run.children.get(tool.parentToolCallId) ?? new Map();
        run.children.set(tool.parentToolCallId, index);
      }
      index.set(tool.toolCallId, index.has(tool.toolCallId) ? null : tool);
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

function failureReason(trace: ToolCallTrace | undefined) {
  if (!trace?.isError || trace.finishedAt === null) return;
  switch (trace.execution) {
    case 'denied': return '已拒绝';
    case 'cancelled': return '已取消';
    case 'not_started': return '未执行';
    case 'execution_error': return '执行失败';
    case 'unknown': return '错误回执，执行情况未知';
  }
}

// Child output is intentionally absent from model history. On reload a
// uniquely identified observation can explain status, never recreate output.
function displayChildren(
  live: readonly LiveSubcall[],
  observed?: ReadonlyMap<string, ToolCallTrace | null>,
): readonly DisplaySubcall[] {
  if (!observed?.size) return live;
  // A client may join mid-run. Keep journal order even if only the last
  // children have full event details in this tab.
  const received = new Map(live.map(child => [child.toolCallId, child]));
  const children: DisplaySubcall[] = [];
  for (const [id, trace] of observed) {
    const child = received.get(id);
    if (child) {
      received.delete(id);
      children.push(trace && trace.finishedAt !== null && trace.toolName === child.toolName
        && child.message?.isError === trace.isError
        ? { ...child, reason: failureReason(trace), durationMs: trace.durationMs } : child);
      continue;
    }
    if (!trace || trace.execution === 'inherited') continue;
    const status = trace.finishedAt === null ? 'pending'
      : trace.isError ? 'error' : trace.execution === 'returned' ? 'done' : 'pending';
    children.push({
      toolCallId: id, toolName: trace.toolName, status, reason: failureReason(trace), recordedOnly: true,
      startedAt: trace.startedAt, finishedAt: trace.finishedAt, durationMs: trace.durationMs, input: undefined,
    });
  }
  children.push(...received.values());
  return children;
}

function subcallCounts(receipt: Receipt | undefined) {
  const data = asRecord(receipt?.structuredContent);
  if (!data || !('calls' in data || 'failedCalls' in data)) return;
  const { calls, failedCalls } = data;
  if (typeof calls !== 'number' || !Number.isSafeInteger(calls) || calls < 0
      || typeof failedCalls !== 'number' || !Number.isSafeInteger(failedCalls)
      || failedCalls < 0 || failedCalls > calls) return null;
  return { calls, failedCalls };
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
    const observed = trace?.toolName === call.name && !run?.trace?.inherited && trace.execution !== 'inherited'
      && (!result || trace.isError === result.isError) ? trace : undefined;
    const live = unique && matching && (result ? entry.message === result : entry.status === 'running')
      ? entry : undefined;
    const children = observed && result ? run?.children.get(call.id) : undefined;
    const completeTrace = observed?.execution === 'returned' && observed.finishedAt !== null
      && (!children || [...children.values()].every(child => child && child.execution !== 'inherited'));
    const completeLive = live && live.startedAt !== null && live.finishedAt !== null;
    const subcalls = displayChildren(live?.subcalls ?? [], children);
    const reported = call.name === 'run_code' ? subcallCounts(result) : undefined;
    const incompleteChildren = reported === undefined
      ? call.name === 'run_code' && result?.isError === false && !completeTrace && !completeLive
      : reported === null || reported.calls !== subcalls.length
        || (reported.calls > 0 && !completeTrace && !completeLive)
        || reported.failedCalls !== subcalls.filter(child => child.status === 'error').length;
    const elapsed = live && live.startedAt !== null && live.finishedAt !== null
      ? Math.max(0, live.finishedAt - live.startedAt) : null;
    return {
      id: call.id,
      name: call.name,
      input: live?.input,
      // Keep large arguments unparsed until the timeline is expanded.
      argumentsJson: call.argumentsJson,
      status: result ? (result.isError ? 'error' : 'done') : live?.status === 'running' ? 'running' : 'pending',
      reason: result?.isError ? failureReason(observed) : undefined,
      startedAt: live?.startedAt,
      durationMs: (trace?.toolName === call.name ? trace.durationMs : null) ?? elapsed,
      result,
      subcalls,
      reportedSubcalls: reported ?? undefined,
      incompleteChildren,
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
