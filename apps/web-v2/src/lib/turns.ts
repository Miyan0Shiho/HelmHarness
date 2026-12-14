import type {
  FileCheckpointView,
  HistoryMessage,
  NonRecoverableOp,
  StageCheckpointView,
  ToolContentBlock,
} from '../api/types.ts';
import type { LiveToolEntry } from '../stores/sessions-store.ts';

export type ProcessStep =
  | {
    readonly kind: 'assistant_step';
    readonly messageIndex: number;
    readonly message: Extract<HistoryMessage, { role: 'assistant' }>;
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
  readonly automationRounds: number;
  readonly summaryLabel: string;
}

export interface TurnRewindInfo {
  /** Checkpoints in newest-first order so restoring sequentially returns to pre-turn state */
  readonly checkpoints: readonly StageCheckpointView[];
  /** Deduplicated affected files (reflecting the earliest pre-turn state) */
  readonly files: readonly FileCheckpointView[];
  readonly nonRecoverableOps: readonly NonRecoverableOp[];
  readonly hasExternallyModified: boolean;
}

export interface ConversationTurn {
  readonly id: string;
  readonly startIndex: number;
  readonly userMessage: Extract<HistoryMessage, { role: 'user' }> | null;
  readonly processSteps: readonly ProcessStep[];
  readonly finalReport: {
    readonly messageIndex: number;
    readonly message: Extract<HistoryMessage, { role: 'assistant' }>;
  } | null;
  readonly stats: WorkProcessStats;
  readonly rewind: TurnRewindInfo | null;
  readonly images: readonly Extract<ToolContentBlock, { type: 'image' }>[];
}

const READ_TOOLS = new Set([
  'read_file',
  'list_dir',
  'search_files',
  'grep_search',
  'read_image',
  'doc_inspect',
  'doc_read',
  'lsp_definition',
  'lsp_references',
  'lsp_implementation',
  'lsp_hover',
  'memory_read',
  'memory_search',
]);

const WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'apply_patch',
  'doc_generate',
  'doc_edit',
  'latex_compile',
]);

const COMMAND_TOOLS = new Set([
  'run_shell',
  'shell',
  'task_start',
  'task_wait',
  'task_read',
  'task_input',
  'task_stop',
]);

const WEB_TOOLS = new Set(['web_search', 'web_fetch']);

function computeStats(
  steps: readonly ProcessStep[],
  toolResultMap: Map<string, Extract<HistoryMessage, { role: 'tool' }>>,
  liveTools: Record<string, LiveToolEntry>,
): WorkProcessStats {
  let toolCallCount = 0;
  let subcallCount = 0;
  let errorCount = 0;
  let automationRounds = 0;
  let readCount = 0;
  let writeCount = 0;
  let commandCount = 0;
  let webCount = 0;
  let codeModeCount = 0;
  let otherToolCount = 0;
  let pureAssistantSteps = 0;

  for (const step of steps) {
    if (step.kind === 'automation') {
      automationRounds += 1;
      continue;
    }
    const calls = step.message.toolCalls;
    if (calls.length === 0) {
      pureAssistantSteps += 1;
      continue;
    }
    for (const call of calls) {
      toolCallCount += 1;
      const result = toolResultMap.get(call.id) ?? liveTools[call.id]?.message;
      const live = liveTools[call.id];
      if (result?.isError || live?.status === 'error') errorCount += 1;
      if (live && live.subcalls.length > 0) subcallCount += live.subcalls.length;

      if (READ_TOOLS.has(call.name)) readCount += 1;
      else if (WRITE_TOOLS.has(call.name)) writeCount += 1;
      else if (COMMAND_TOOLS.has(call.name)) commandCount += 1;
      else if (WEB_TOOLS.has(call.name) || call.name.startsWith('browser_')) webCount += 1;
      else if (call.name === 'run_code') codeModeCount += 1;
      else otherToolCount += 1;
    }
  }

  const totalActions = toolCallCount + pureAssistantSteps;
  const parts: string[] = [];

  if (automationRounds > 0) parts.push(`历经 ${automationRounds + 1} 轮推进`);
  if (readCount > 0) parts.push(`查阅 ${readCount} 次`);
  if (writeCount > 0) parts.push(`修改 ${writeCount} 处`);
  if (commandCount > 0) parts.push(`运行 ${commandCount} 次命令`);
  if (codeModeCount > 0) parts.push(`编排 ${codeModeCount} 次代码`);
  if (webCount > 0) parts.push(`网页操作 ${webCount} 次`);
  if (otherToolCount > 0 && parts.length < 3) parts.push(`其他操作 ${otherToolCount} 次`);

  const headline =
    toolCallCount > 0
      ? `已完成 ${toolCallCount} 步操作`
      : automationRounds > 0
        ? `已完成 ${automationRounds + 1} 轮持续工作`
        : `已完成 ${pureAssistantSteps} 段中间分析`;

  const summaryLabel = parts.length > 0 ? `${headline} · ${parts.slice(0, 3).join(' · ')}` : headline;

  return {
    totalActions,
    toolCallCount,
    subcallCount,
    errorCount,
    automationRounds,
    summaryLabel,
  };
}

function matchTurnRewind(
  toolCallIds: readonly string[],
  checkpoints: readonly StageCheckpointView[],
): TurnRewindInfo | null {
  if (toolCallIds.length === 0 || checkpoints.length === 0) return null;
  const idSet = new Set(toolCallIds);
  const matched = checkpoints
    .filter(cp =>
      cp.files.some(f => f.toolCallId !== undefined && idSet.has(f.toolCallId)) ||
      cp.nonRecoverableOps.some(op => op.toolCallId !== undefined && idSet.has(op.toolCallId)),
    )
    .sort((a, b) => b.createdAt - a.createdAt);

  if (matched.length === 0) return null;

  // Deduplicate affected files from oldest -> newest so `beforeExists` reflects the true pre-turn state,
  // while `externallyModified` is true if the latest checkpoint detected an external edit.
  const fileMap = new Map<string, FileCheckpointView>();
  const chronological = [...matched].reverse();
  for (const cp of chronological) {
    for (const file of cp.files) {
      const existing = fileMap.get(file.relPath);
      if (!existing) {
        fileMap.set(file.relPath, file);
      } else {
        fileMap.set(file.relPath, {
          ...existing,
          afterExists: file.afterExists,
          externallyModified: existing.externallyModified || file.externallyModified,
        });
      }
    }
  }

  const files = Array.from(fileMap.values());
  if (files.length === 0) return null;

  const nonRecoverableOps: NonRecoverableOp[] = [];
  const seenOp = new Set<string>();
  for (const cp of chronological) {
    for (const op of cp.nonRecoverableOps) {
      if (!seenOp.has(op.opId)) {
        seenOp.add(op.opId);
        nonRecoverableOps.push(op);
      }
    }
  }

  return {
    checkpoints: matched,
    files,
    nonRecoverableOps,
    hasExternallyModified: files.some(f => f.externallyModified),
  };
}

function collectTurnImages(
  steps: readonly ProcessStep[],
  toolResultMap: Map<string, Extract<HistoryMessage, { role: 'tool' }>>,
  liveTools: Record<string, LiveToolEntry>,
): Extract<ToolContentBlock, { type: 'image' }>[] {
  const images: Extract<ToolContentBlock, { type: 'image' }>[] = [];
  for (const step of steps) {
    if (step.kind !== 'assistant_step') continue;
    for (const call of step.message.toolCalls) {
      const result = toolResultMap.get(call.id) ?? liveTools[call.id]?.message;
      const blocks = result?.contentBlocks;
      if (!blocks) continue;
      for (const b of blocks) {
        if (b.type === 'image') images.push(b);
      }
    }
  }
  return images;
}

interface RawTurnBuilder {
  readonly startIndex: number;
  readonly userMessage: Extract<HistoryMessage, { role: 'user' }> | null;
  readonly rawSteps: ProcessStep[];
}

function finalizeTurn(
  raw: RawTurnBuilder,
  checkpoints: readonly StageCheckpointView[],
  toolResultMap: Map<string, Extract<HistoryMessage, { role: 'tool' }>>,
  liveTools: Record<string, LiveToolEntry>,
): ConversationTurn {
  let finalReport: ConversationTurn['finalReport'] = null;
  let processSteps: ProcessStep[] = raw.rawSteps;

  const lastStep = raw.rawSteps.at(-1);
  if (lastStep && lastStep.kind === 'assistant_step' && lastStep.message.toolCalls.length === 0) {
    finalReport = {
      messageIndex: lastStep.messageIndex,
      message: lastStep.message,
    };
    processSteps = raw.rawSteps.slice(0, -1);
  }

  const toolCallIds: string[] = [];
  for (const step of raw.rawSteps) {
    if (step.kind === 'assistant_step') {
      for (const c of step.message.toolCalls) toolCallIds.push(c.id);
    }
  }

  return {
    id: `turn-${raw.startIndex}`,
    startIndex: raw.startIndex,
    userMessage: raw.userMessage,
    processSteps,
    finalReport,
    stats: computeStats(processSteps, toolResultMap, liveTools),
    rewind: matchTurnRewind(toolCallIds, checkpoints),
    images: collectTurnImages(processSteps, toolResultMap, liveTools),
  };
}

export function groupMessagesIntoTurns(
  messages: readonly HistoryMessage[],
  indexOffset: number,
  checkpoints: readonly StageCheckpointView[],
  toolResultMap: Map<string, Extract<HistoryMessage, { role: 'tool' }>>,
  liveTools: Record<string, LiveToolEntry>,
): ConversationTurn[] {
  const builders: RawTurnBuilder[] = [];
  let current: RawTurnBuilder | null = null;

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    const globalIndex = indexOffset + i;

    if (msg.role === 'tool') continue;

    if (msg.role === 'user') {
      if (msg.origin?.kind === 'automation') {
        if (!current) {
          current = { startIndex: globalIndex, userMessage: null, rawSteps: [] };
          builders.push(current);
        }
        current.rawSteps.push({
          kind: 'automation',
          messageIndex: globalIndex,
          content: msg.content,
          label: msg.origin.label,
        });
      } else {
        current = { startIndex: globalIndex, userMessage: msg, rawSteps: [] };
        builders.push(current);
      }
      continue;
    }

    if (msg.role === 'assistant') {
      if (!current) {
        current = { startIndex: globalIndex, userMessage: null, rawSteps: [] };
        builders.push(current);
      }
      current.rawSteps.push({
        kind: 'assistant_step',
        messageIndex: globalIndex,
        message: msg,
      });
    }
  }

  return builders.map(b => finalizeTurn(b, checkpoints, toolResultMap, liveTools));
}
