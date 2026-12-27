import type { TraceFields } from '@helmharness/contracts';
import { observe, type DiagnosticPort, type TraceScope } from '../diagnostics.js';
import type { CompactionCheckpoint } from '../domain/compaction.js';
import type { ContextBudgetSnapshot } from '../domain/events.js';
import type { HistoryMessage, ModelMessage } from '../domain/messages.js';
import { estimateMessagesTokens, estimateTokens } from '../internal/estimate.js';
import type { InstructionPart } from '../ports/instructions.js';
import type { CompactionPlan, CompactionPlanSuccess, RenderRanges } from './compaction.js';
import { describeMessage } from './diagnostics.js';
import type { RecentReads } from './recent-reads.js';
import type { ReadDecision } from '../loop/read-progress.js';
import type { ReadHistoryNotice } from './read-evidence.js';
import type { WriteNotice } from '../loop/write-checks.js';
import type { Recall } from './read-evidence.js';
import type { ReadLocations } from './read-locations.js';
import type { ActiveRequest, closingReminder } from './active-request.js';
import type { Calibration } from './input-calibration.js';
import type { SummarySegment } from './summary-budget.js';

export interface StepInput {
  readonly base: string;
  readonly availableTools?: readonly string[];
  readonly toolHints?: readonly string[];
  readonly instructions: string;
  readonly promptHook: string;
  readonly sources: readonly InstructionPart[];
  readonly tail: readonly ModelMessage[];
  readonly references?: ReadLocations;
}

export function noteSources(port: DiagnosticPort | undefined, scope: TraceScope, input: StepInput): void {
  observe(port, scope, 'context.sources', (e) => {
    let offset = input.base.length;
    const hints: TraceFields[] = [];
    const advice = (kind: string, names?: readonly string[]) => {
      if (!names || !input.availableTools) return;
      const offered = input.availableTools;
      hints.push({ kind, named: names.map(name => e.tool(name)),
        missing: names.filter(name => !offered.includes(name)).map(name => e.tool(name)) });
    };
    advice('base', input.toolHints);
    const sources = input.sources.map(part => {
      const start = part.text ? input.instructions.indexOf(part.text, offset) : -1;
      if (start !== -1) {
        offset = start + part.text.length;
        advice(part.kind, part.toolHints);
      }
      return {
        kind: part.kind,
        selection: start === -1 ? (part.text ? 'not_found' : part.selection ?? 'absent') : 'included',
        range: start === -1 ? null : [start, offset], estimatedTokens: estimateTokens(part.text),
        text: e.text(part.kind === 'memory' ? 'memory' : 'instructions', part.text),
        ...(part.kind === 'memory' && part.memory ? { memory: {
          state: part.memory.state, summarySelected: part.memory.summarySelected, activeNotes: part.memory.activeNotes,
          selectedNotes: part.memory.selectedNotes, clipped: part.memory.clipped, originalBytes: part.memory.originalBytes,
          boundedBytes: part.memory.boundedBytes,
        } } : {}),
        items: (part.items ?? []).map(item => ({
          id: e.ref(item.id), truncated: item.truncated ?? false, bytes: item.bytes ?? null,
          ...(item.content === undefined ? {} : { version: e.ref(item.content) }),
        })),
      };
    });
    return {
      stage: 'instructions', unit: 'utf16_code_unit', sources,
      ...(hints.length ? { toolGuidance: { available: input.availableTools!.length, parts: hints } } : {}),
      base: e.text('instructions', input.base),
      rendered: e.text('instructions', input.instructions),
      ...(input.references ? { readLocations: {
        history: input.references.positions.map(([proposal, receipt]) => [proposal, receipt]),
        range: [input.instructions.length - input.references.text.length, input.instructions.length],
        version: e.ref(input.references.text), estimatedTokens: estimateTokens(input.references.text),
      } } : {}),
      promptHook: e.text('hook', input.promptHook),
      hookTail: input.tail.map(m => e.text('hook', m.content)),
    };
  });
}

export function noteBudget(
  port: DiagnosticPort | undefined, scope: TraceScope, stage: 'before' | 'after', budget: ContextBudgetSnapshot,
  history: readonly HistoryMessage[], checkpoint: CompactionCheckpoint | null, tail: readonly ModelMessage[],
  settings: { includeAllReasoning: boolean; imageTokensPerImage: number; memoryTokens: number },
  calibration?: Calibration | null, current?: ActiveRequest, recent?: RecentReads,
  reads?: { decision: ReadDecision; guide?: string }, recall?: Recall, reminder?: ReturnType<typeof closingReminder>,
  confirmed?: WriteNotice, priorReads?: ReadHistoryNotice,
) {
  observe(port, scope, 'context.budget', (e) => {
    const cut = checkpoint?.cutIndex ?? 0;
    const values = history.slice(recent?.state === 'carried' ? recent.start : cut);
    let opaqueEstimate = 0;
    for (const m of values) {
      if (m.role === 'assistant' && (settings.includeAllReasoning || m.toolCalls.length)) opaqueEstimate += estimateTokens(m.reasoning);
    }
    const tailTokens = estimateMessagesTokens(tail);
    const projectedInput = budget.inputTokens;
    const headroom = budget.availableInputTokens - budget.inputTokens;
    const fixed = budget.instructionTokens + budget.toolTokens + tailTokens;
    const cannotCompact = current?.reportGuide !== undefined || stage === 'after' || fixed >= budget.availableInputTokens;
    const action = headroom >= 0 ? 'fits' : cannotCompact ? 'reject' : 'compact';
    return {
      ...budget, stage, action, estimator: 'ascii4-wide-v1', headroom, opaqueEstimate,
      ...(calibration ? { calibration: { ...calibration,
        rawInput: projectedInput - calibration.correction, rawProjection: budget.projectionTokens - calibration.correction } } : {}),
      tailTokens, tailCounted: true, projectedInput, memoryTokens: settings.memoryTokens,
      includeAllReasoning: settings.includeAllReasoning, imageTokensPerImage: settings.imageTokensPerImage,
      historyRange: [cut, history.length], covered: [0, cut],
      historyCandidates: history.length, countProjected: values.length + (checkpoint ? 1 : 0)
        + (current?.messages.length ?? 0) + tail.length,
      ...(recent ? { recentReads: { ...recent } } : {}),
      ...(reads ? { readProgress: { ...reads.decision,
        pairs: reads.decision.pairs.slice(0, 32).map(pair => [...pair]),
        ...(reads.guide ? { guide: e.ref(reads.guide), tokens: estimateMessagesTokens([{
          role: 'system', content: reads.guide,
        }]) } : {}),
      } } : {}),
      ...(recall ? { readEvidence: {
        state: recall.state, tokens: recall.tokens, room: recall.room, omitted: recall.omitted,
        ...(recall.scan ? { scan: { ...recall.scan } } : {}),
        ...(recall.narrowed ? { narrowed: { ...recall.narrowed } } : {}),
        ...(recall.extraUserGroup ? { extraUserGroup: { ...recall.extraUserGroup } } : {}),
        ...(recall.skipped ? { skipped: recall.skipped.map(({ user, ...counts }) =>
          user ? { ...counts, user: { ...user } } : counts) } : {}),
        items: recall.items.map(h => ({ proposal: h.proposal, receipt: h.position, line: h.line,
          query: h.query, queryStart: h.queryStart, termStart: h.termStart, termChars: h.termChars,
          range: [h.offset, h.offset + h.text.length], version: e.ref(h.text) })),
        ...(recall.guide ? { guide: e.ref(recall.guide) } : {}),
        ...(recall.anchor ? { anchor: { position: recall.anchor.position,
          base: e.ref(recall.anchor.original.content), projected: e.ref(recall.anchor.projected.content),
          start: recall.anchor.original.content.length, end: recall.anchor.projected.content.length } } : {}),
      } } : {}),
      ...(confirmed ? { writeReceipts: { state: confirmed.state, pairs: confirmed.pairs.map(pair => [...pair]),
        tokens: confirmed.tokens, ...(confirmed.guide ? { guide: e.ref(confirmed.guide) } : {}) } } : {}),
      ...(priorReads ? { readHistory: { state: priorReads.state, positions: [...priorReads.positions],
        ...(priorReads.scan ? { scan: { ...priorReads.scan } } : {}),
        tokens: priorReads.tokens, ...(priorReads.guide ? { guide: e.ref(priorReads.guide) } : {}) } } : {}),
      ...(reminder ? { closingReminder: { state: reminder.state, tokens: reminder.tokens,
        ...(reminder.message ? { guide: e.ref(reminder.message.content) } : {}) } } : {}),
      ...(current?.reportGuide ? { reportGuide: e.ref(current.reportGuide) } : {}),
      ...(current && current.state !== 'retained' ? { activeRequest: {
        start: current.start, state: current.state, limit: current.limit, tokens: current.tokens,
        positions: [...current.positions],
        guide: current.messages[0] ? e.ref(current.messages[0].content) : null,
      } } : {}),
      checkpoint: checkpoint ? e.ref(checkpoint.checkpointId) : null,
      summary: checkpoint ? e.text('summary', checkpoint.summary) : null,
    };
  });
}

export function notePlan(
  port: DiagnosticPort | undefined, scope: TraceScope, plan: CompactionPlan, previous: CompactionCheckpoint | null,
  durableCount: number, maxRetained: number | null,
): void {
  observe(port, scope, 'context.compaction', e => ({
    trigger: scope.runId ? 'auto_budget' : 'manual',
    priorCheckpoint: previous ? e.ref(previous.checkpointId) : null,
    priorCut: previous?.cutIndex ?? 0, durableCount, maxRetained, planned: plan.ok,
    ...(plan.ok ? {
      prefix: [plan.cutIndex - plan.prefix.length, plan.cutIndex], retained: [plan.cutIndex, durableCount],
      estimatedBefore: plan.estimatedTokensBefore, suffixTokens: plan.estimatedSuffixTokens,
      priorSummary: plan.priorSummary ? e.text('summary', plan.priorSummary) : null,
    } : { reason: plan.reason }),
  }));
}

/** Map each input unit to its durable source before any model sees a summary request. */
export function noteRender(
  port: DiagnosticPort | undefined, scope: TraceScope, plan: CompactionPlanSuccess,
  units: readonly string[], ranges: readonly RenderRanges[], maxToolResultChars: number, baseLimit: number,
): void {
  const from = plan.cutIndex - plan.prefix.length;
  // Bound each batch even if a manual compression covers thousands of short messages.
  for (let first = 0; first < units.length; first += 32) {
    observe(port, scope, 'context.segment', e => ({
      stage: 'render', unit: 'utf16_code_unit', maxToolResultChars,
      ...(maxToolResultChars > baseLimit ? { expandedFrom: baseLimit, reason: 'fits_single_segment' } : {}),
      sources: plan.prefix.slice(first, first + 32).map((message, j): TraceFields => {
        const index = first + j;
        const content = message.content;
        const rendered = units[index] ?? '';
        const [start, stop] = ranges[index]!.contentRange;
        const end = stop - start;
        const limited = end < content.length;
        return {
          historyIndex: from + index, index, ...describeMessage(e, message),
          contentRange: ranges[index]!.contentRange, argumentRanges: ranges[index]!.argumentRanges,
          rendered: e.text(message.role === 'tool' && message.isError ? 'error' : 'summary', rendered),
          reason: limited ? 'maxToolResultChars' : null,
          included: [[0, end]], omitted: limited ? [[end, content.length]] : [],
          ...(message.role === 'assistant' ? { toolArgumentsIncluded: true, opaqueIncluded: false } : {}),
          ...(message.role !== 'assistant' && message.contentBlocks?.length ? { blocksIncluded: false } : {}),
        };
      }),
    }));
  }
}

export function noteSegment(
  port: DiagnosticPort | undefined, scope: TraceScope, segment: SummarySegment, from: number,
): void {
  observe(port, scope, 'context.segment', (e) => ({
    stage: 'segment', segment: segment.segment, unit: 'utf16_code_unit', measured: segment.measured,
    ...(segment.pendingTurn ? { pendingTurn: segment.pendingTurn } : {}),
    ...(segment.recordEnd ? { recordEnd: { ...segment.recordEnd } } : {}),
    rollingBudget: segment.rollingBudget, prior: e.text('summary', segment.prior),
    bounded: e.text('summary', segment.rolling.text), included: segment.rolling.kept, omitted: segment.rolling.omitted,
    reason: segment.rolling.omitted.length ? 'rolling_budget' : null,
    spans: segment.spans.map(span => ({
      index: span.index, historyIndex: from + span.index, from: [span.start, span.end],
      to: [span.target, span.target + span.end - span.start], continues: span.continues,
      ...(span.boundary ? { boundary: span.boundary } : {}),
    })),
  }));
}
