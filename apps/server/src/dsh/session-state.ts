/**
 * Deterministic projection of the persisted HelmHarness runtime log onto the
 * DSH Session wire.
 *
 * One domain event may produce several DSH events (an assistant message also
 * completes the live attempt and feeds later tool/call synthesis). Wire seq is
 * assigned by replaying the *whole* stored log in order, starting at zero, so a
 * prefix that was already streamed never changes seq when new events arrive.
 * Assistant live frames are process-local and are rebuilt from the durable
 * assistant.delta events, which makes a reconnect baseline reproducible.
 */
import { z } from 'zod';
import type {
  ApprovalRequest,
  AssistantMessage,
  JsonObject,
  JsonValue,
  RunStatusEvent,
  SerializedError,
  StoredRuntimeEvent,
  TokenUsage,
  ToolMessage,
} from '@helmharness/runtime';
import { renderToolContentText } from '@helmharness/runtime';
import type { SessionRecord } from '../storage/index.ts';
import {
  EVENT_PAGE_SIZE,
  WIRE_HEADER_VERSION,
  type AssistantStreamBaseline,
  type AssistantStreamFrame,
  type FollowSnapshot,
  type ProjectionBaseline,
  type WireEvent,
  type WireRecord,
  type WireSessionHeader,
} from './wire-types.ts';

export interface ProjectionChange {
  readonly key: string;
  readonly val: JsonValue;
}

export interface WireSessionHooks {
  onActivity(sessionId: string, at: number): void;
  onRunStatus(sessionId: string, running: boolean, error: string | null): void;
  onApprovalRequested(approval: ApprovalRequest): void;
  onApprovalResolved(approvalId: string): void;
  onProjectionChange(sessionId: string, seq: number, changes: readonly ProjectionChange[]): void;
}

export type LoadStoredEvents = (afterSeq: number) => Promise<readonly StoredRuntimeEvent[]>;

interface Follower {
  readonly onEvent: (record: WireRecord) => void;
  readonly onFrame: (frame: AssistantStreamFrame) => void;
}

interface AttemptBlock {
  readonly index: number;
  readonly type: 'reasoning' | 'text';
  text: string;
  ended: boolean;
}

interface AttemptState {
  readonly attemptId: string;
  readonly turn: number;
  readonly step: number;
  readonly startedAfterSeq: number;
  readonly stream: JsonObject[];
  chunkCount: number;
  readonly blocks: AttemptBlock[];
}

interface RunState {
  readonly runId: string;
  readonly turn: number;
  step: number;
  stepOpen: boolean;
  assistantSeq: number | null;
  assistantTools: Map<string, { readonly name: string; readonly argumentsJson: string }>;
  dangling: Set<string>;
  readonly toolCallSeqs: Map<string, number>;
  closed: boolean;
}

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

type TurnEndReason =
  | { readonly kind: 'completed' }
  | { readonly kind: 'error'; readonly error: { readonly message: string; readonly code: string } }
  | { readonly kind: 'aborted'; readonly reason: { readonly kind: 'user' } }
  | { readonly kind: 'interrupted' };

/**
 * Optional identity fields the main Runtime will persist on future events
 * (message.user.requestId; message.assistant.model/providerId). They are
 * parsed from the stored record itself so a rebuild never depends on current
 * settings or on this process's prompt bookkeeping.
 */
const persistedIdentitySchema = z.object({
  requestId: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  providerId: z.string().min(1).optional(),
}).passthrough();

/**
 * DSH tool/result content blocks. Text providers already saw the fallback;
 * the generic DSH card only accepts attachment-backed images. Keep its text
 * safe and put canonical image bytes in presentation metadata for our tool slot.
 * No duplicate fallback is emitted when it is exactly the rendered block text.
 */
function toolResultWireContent(message: ToolMessage): JsonValue[] {
  const blocks = message.contentBlocks;
  const content: JsonValue[] = [];
  const rendered = blocks === undefined ? '' : renderToolContentText(blocks);
  if (blocks === undefined || blocks.length === 0) {
    content.push({ type: 'text', text: message.content });
  } else {
    const textOnly = blocks
      .filter(block => block.type === 'text')
      .map(block => (block.type === 'text' ? block.text : ''))
      .join('\n\n')
      .trim();
    if (
      message.content.trim() !== ''
      && message.content.trim() !== rendered.trim()
      && message.content.trim() !== textOnly
    ) {
      content.push({ type: 'text', text: message.content });
    }
    for (const block of blocks) {
      if (block.type === 'text') {
        content.push({ type: 'text', text: block.text });
      } else if (block.type === 'image') {
        content.push({ type: 'text', text: renderToolContentText([block]) });
      } else {
        const mime = block.mimeType === undefined ? '' : ` (${block.mimeType})`;
        content.push({
          type: 'text',
          text: `[resource ${block.uri}${mime}]` + (block.text === undefined ? '' : '\n' + block.text),
        });
      }
    }
    if (content.length === 0) content.push({ type: 'text', text: message.content });
  }
  if (message.structuredContent !== undefined) {
    const json = JSON.stringify(message.structuredContent) ?? '';
    const alreadyShown = content.some(block =>
      typeof block === 'object' && block !== null && !Array.isArray(block)
      && Reflect.get(block, 'type') === 'text'
      && typeof Reflect.get(block, 'text') === 'string'
      && (Reflect.get(block, 'text') as string).includes(json));
    if (!alreadyShown && json !== '') {
      content.push({ type: 'text', text: json.length > 8_000 ? json.slice(0, 8_000) + '…' : json });
    }
  }
  return content;
}

export interface PersistedIdentity {
  readonly requestId?: string;
  readonly model?: string;
  readonly providerId?: string;
}

function persistedIdentityOf(event: unknown): PersistedIdentity {
  const parsed = persistedIdentitySchema.safeParse(event);
  if (!parsed.success) return {};
  return {
    ...(parsed.data.requestId === undefined ? {} : { requestId: parsed.data.requestId }),
    ...(parsed.data.model === undefined ? {} : { model: parsed.data.model }),
    ...(parsed.data.providerId === undefined ? {} : { providerId: parsed.data.providerId }),
  };
}

/** Fixed fallback for historical events written before identity fields existed. */
const UNKNOWN_IDENTITY = 'unknown';

function usageOf(usage: TokenUsage): JsonObject {
  return {
    inputTokens: usage.promptTokens,
    outputTokens: usage.completionTokens,
    totalTokens: usage.totalTokens,
  };
}

function errorText(error: SerializedError | null): string | null {
  return error === null ? null : error.message;
}

function normalizeTitle(text: string): string {
  return text.replace(/\s+/gu, ' ').trim().slice(0, 80);
}

export class WireSession {
  readonly sessionId: string;
  private recordValue: SessionRecord;
  private readonly load: LoadStoredEvents;
  private readonly hooks: WireSessionHooks;

  private readonly followers = new Set<Follower>();
  private readonly wire: WireEvent[] = [];
  private lastStoredSeq = 0;
  private initialized = false;
  private queue: Promise<void> = Promise.resolve();

  private turnCounter = 0;
  private run: RunState | null = null;
  private readonly closedRuns = new Set<string>();
  private attempt: AttemptState | null = null;
  private attemptCounter = 0;
  private streamRevision = 0;

  private readonly pendingApprovalMap = new Map<string, ApprovalRequest>();
  private readonly requestIds = new Map<string, string>();
  private pendingRequestId: string | null = null;

  private firstUserText: string | null = null;
  private inputTokens = 0;
  private outputTokens = 0;
  private previousProjection: string | null = null;
  private running = false;

  constructor(record: SessionRecord, load: LoadStoredEvents, hooks: WireSessionHooks) {
    this.recordValue = record;
    this.sessionId = record.sessionId;
    this.load = load;
    this.hooks = hooks;
  }

  get record(): SessionRecord {
    return this.recordValue;
  }

  /** Merge a fresher service row without discarding event-derived timestamps. */
  updateRecord(record: SessionRecord): void {
    this.recordValue = {
      ...record,
      updatedAt: Math.max(record.updatedAt, this.recordValue.updatedAt),
    };
  }

  get lastWireSeq(): number {
    return this.wire.length - 1;
  }

  get isRunning(): boolean {
    return this.running;
  }

  get pendingApprovals(): readonly ApprovalRequest[] {
    return [...this.pendingApprovalMap.values()].sort((left, right) =>
      left.createdAt - right.createdAt || left.approvalId.localeCompare(right.approvalId));
  }

  /** Serialize loads so a follow opening and a live notification never interleave. */
  ready(): Promise<void> {
    const next = this.queue.then(() => this.refresh());
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Look at the current projection without triggering I/O. */
  snapshot(): FollowSnapshot {
    const projections: ProjectionBaseline = {
      asOfSeq: this.lastWireSeq,
      values: this.projectionValues(),
    };
    const assistantStream: AssistantStreamBaseline = {
      revision: this.streamRevision,
      ...(this.attempt === null
        ? {}
        : {
            activeAttempt: {
              attemptId: this.attempt.attemptId,
              startedAfterSeq: this.attempt.startedAfterSeq,
              turn: this.attempt.turn,
              step: this.attempt.step,
              nextIndex: this.attempt.chunkCount,
              stream: [...this.attempt.stream],
            },
          }),
    };
    return {
      type: 'snapshot',
      header: this.header(),
      cursor: this.lastWireSeq,
      records: this.wire.map(event => recordOf(event)),
      hasMore: false,
      projections,
      assistantStream,
    };
  }

  recordsAfter(seq: number): WireRecord[] {
    return this.wire.filter(event => event.seq > seq).map(event => recordOf(event));
  }

  recordOfSeq(seq: number): WireRecord | null {
    const event = this.wire[seq];
    return event === undefined ? null : recordOf(event);
  }

  allRecords(): WireRecord[] {
    return this.wire.map(event => recordOf(event));
  }

  projectionBaseline(): ProjectionBaseline {
    return { asOfSeq: this.lastWireSeq, values: this.projectionValues() };
  }

  summaryValues(): JsonObject {
    return this.projectionValues();
  }

  subscribe(follower: Follower): () => void {
    this.followers.add(follower);
    return () => {
      this.followers.delete(follower);
    };
  }

  /**
   * Retained only for the native client's request handoff. Durable projection
   * never reads this map; identity comes from persisted event fields.
   */
  expectRequestId(requestId: string): void {
    this.pendingRequestId = requestId;
  }

  bindRequestId(runId: string, requestId: string): void {
    this.requestIds.set(runId, requestId);
    if (this.pendingRequestId === requestId) this.pendingRequestId = null;
  }

  clearPendingRequest(): void {
    this.pendingRequestId = null;
  }

  private header(): WireSessionHeader {
    return {
      version: WIRE_HEADER_VERSION,
      id: this.sessionId,
      createdAt: this.recordValue.createdAt,
      ...(this.recordValue.cwd === undefined ? {} : { cwd: this.recordValue.cwd }),
      isSeeded: false,
    };
  }

  private async refresh(): Promise<void> {
    const live = this.initialized;
    for (;;) {
      const page = await this.load(this.lastStoredSeq);
      if (page.length === 0) break;
      for (const stored of page) this.apply(stored, live);
      if (page.length < EVENT_PAGE_SIZE) break;
    }
    this.initialized = true;
  }

  private apply(stored: StoredRuntimeEvent, live: boolean): void {
    if (stored.seq <= this.lastStoredSeq) return;
    if (stored.seq !== this.lastStoredSeq + 1) {
      throw new Error(
        'DSH wire replay expected stored event ' + String(this.lastStoredSeq + 1)
        + ' but received ' + String(stored.seq),
      );
    }
    const event = stored.event;
    this.recordValue = {
      ...this.recordValue,
      updatedAt: Math.max(this.recordValue.updatedAt, event.at),
    };
    switch (event.type) {
      case 'run.status':
        this.applyRunStatus(event, live);
        break;
      case 'message.user':
        this.applyUserMessage(event, live, persistedIdentityOf(event));
        break;
      case 'assistant.delta':
        this.applyAssistantDelta(event);
        break;
      case 'message.assistant':
        this.applyAssistantMessage(event, live, persistedIdentityOf(event));
        break;
      case 'tool.started':
      case 'tool.subcall.started':
        this.applyToolStarted(event);
        break;
      case 'tool.finished':
      case 'tool.subcall.finished':
        this.applyToolFinished(event);
        break;
      case 'approval.requested':
        this.pendingApprovalMap.set(event.approvalId, {
          approvalId: event.approvalId,
          runId: event.runId ?? '',
          sessionId: event.sessionId,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          input: event.input,
          createdAt: event.at,
        });
        if (live) this.safe(() => this.hooks.onApprovalRequested({
          approvalId: event.approvalId,
          runId: event.runId ?? '',
          sessionId: event.sessionId,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          input: event.input,
          createdAt: event.at,
        }));
        break;
      case 'approval.resolved':
        this.pendingApprovalMap.delete(event.approvalId);
        if (live) this.safe(() => this.hooks.onApprovalResolved(event.approvalId));
        break;
      case 'compaction.started':
      case 'compaction.completed':
      case 'compaction.skipped':
      case 'compaction.failed':
      case 'compaction.cancelled':
        // Compaction is not a DSH turn and has no wire representation here.
        break;
    }
    this.lastStoredSeq = stored.seq;
    this.emitProjectionChange(live);
  }

  private applyRunStatus(event: RunStatusEvent, live: boolean): void {
    const runId = event.runId;
    if (runId === null) return;
    if (event.status === 'running') {
      this.running = true;
      if (this.run === null || this.run.runId !== event.runId) {
        this.openTurn(runId, event.at);
      }
      if (live) this.safe(() => this.hooks.onRunStatus(this.sessionId, true, null));
      return;
    }
    if (event.status === 'awaiting_approval') {
      this.running = true;
      if (this.run === null || this.run.runId !== runId) this.openTurn(runId, event.at);
      return;
    }
    if (TERMINAL_STATUSES.has(event.status)) {
      this.running = false;
      if (this.run === null || this.run.runId !== runId) this.openTurn(runId, event.at);
      this.closeTurn(endReasonOf(event), event.at);
      if (live) this.safe(() =>
        this.hooks.onRunStatus(this.sessionId, false, errorText(event.error)));
    }
  }

  private applyUserMessage(
    event: Extract<StoredRuntimeEvent['event'], { type: 'message.user' }>,
    live: boolean,
    identity: PersistedIdentity,
  ): void {
    if (event.runId === null) return;
    const run = this.ensureRun(event.runId, event.at);
    if (run === null) return;
    const text = event.message.origin?.label ?? event.message.content;
    if (this.firstUserText === null && text.trim() !== '') this.firstUserText = text;
    const rpcId = identity.requestId;
    const data: JsonObject = {
      content: [{ type: 'text', text }],
      source: rpcId === undefined ? { kind: 'user' } : { kind: 'user', rpcId },
      role: 'user',
      id: event.id,
    };
    this.pushWire('user/message', data, event.at, 'append');
    if (live) this.safe(() => this.hooks.onActivity(this.sessionId, event.at));
  }

  private applyAssistantDelta(
    event: Extract<StoredRuntimeEvent['event'], { type: 'assistant.delta' }>,
  ): void {
    if (event.runId === null) return;
    const run = this.ensureRun(event.runId, event.at);
    if (run === null) return;
    this.ensureAssistantStep(event.at);
    const attempt = this.ensureAttempt();
    if (attempt === null) return;
    const channel = event.channel;
    const blockType = channel === 'reasoning' ? 'reasoning' : 'text';
    let block = attempt.blocks.findLast(candidate => candidate.type === blockType && !candidate.ended);
    if (block === undefined) {
      const created: AttemptBlock = {
        index: attempt.blocks.length,
        type: blockType,
        text: '',
        ended: false,
      };
      attempt.blocks.push(created);
      block = created;
      this.emitChunk(attempt, {
        type: 'block-start',
        index: created.index,
        blockType,
      }, event.at);
    }
    block.text += event.text;
    this.emitChunk(attempt, {
      type: channel === 'reasoning' ? 'reasoning-delta' : 'text-delta',
      index: block.index,
      text: event.text,
    }, event.at);
  }

  private applyAssistantMessage(
    event: Extract<StoredRuntimeEvent['event'], { type: 'message.assistant' }>,
    live: boolean,
    identity: PersistedIdentity,
  ): void {
    if (event.runId === null) return;
    const run = this.ensureRun(event.runId, event.at);
    if (run === null) return;
    if (run.assistantSeq !== null) this.closeStep(event.at);
    this.ensureStep(event.at);
    const attempt = this.ensureAttempt();
    if (attempt === null) return;

    for (const block of attempt.blocks) {
      if (block.ended) continue;
      block.ended = true;
      this.emitChunk(attempt, {
        type: 'block-end',
        index: block.index,
        block: { type: block.type, text: block.text },
      }, event.at);
    }

    const message: AssistantMessage = event.message;
    const content: JsonValue[] = [];
    if (message.reasoning !== '') content.push({ type: 'reasoning', text: message.reasoning });
    if (message.content !== '') content.push({ type: 'text', text: message.content });
    for (const call of message.toolCalls) {
      content.push({ type: 'tool-call', id: call.id, name: call.name, arguments: call.argumentsJson });
    }
    const data: JsonObject = {
      turn: run.turn,
      step: run.step,
      message: {
        id: event.id,
        role: 'assistant',
        content,
        source: {
          kind: 'model',
          provider: identity.providerId ?? UNKNOWN_IDENTITY,
          model: identity.model ?? UNKNOWN_IDENTITY,
        },
      },
      stream: [...attempt.stream],
    };
    if (event.usage !== null) data.usage = usageOf(event.usage);
    const seq = this.pushWire('assistant/message', data, event.at, 'append');

    this.endAttempt({
      type: 'end',
      attemptId: attempt.attemptId,
      revision: this.nextRevision(),
      index: attempt.chunkCount,
      outcome: { kind: 'committed', eventType: 'assistant/message', seq },
    });
    this.attempt = null;

    run.assistantSeq = seq;
    run.assistantTools = new Map(message.toolCalls.map(call => [
      call.id,
      { name: call.name, argumentsJson: call.argumentsJson },
    ]));
    run.dangling = new Set(message.toolCalls.map(call => call.id));
    if (event.usage !== null) {
      this.inputTokens += event.usage.promptTokens;
      this.outputTokens += event.usage.completionTokens;
    }
    if (live) this.safe(() => this.hooks.onActivity(this.sessionId, event.at));
  }

  private applyToolStarted(
    event: Extract<StoredRuntimeEvent['event'], { type: 'tool.started' | 'tool.subcall.started' }>,
  ): void {
    if (event.runId === null) return;
    const run = this.ensureRun(event.runId, event.at);
    if (run === null) return;
    this.ensureStep(event.at);
    this.ensureToolCall(run, event.toolCallId, event.toolName, event.input, event.at);
  }

  private applyToolFinished(
    event: Extract<StoredRuntimeEvent['event'], { type: 'tool.finished' | 'tool.subcall.finished' }>,
  ): void {
    if (event.runId === null) return;
    const run = this.ensureRun(event.runId, event.at);
    if (run === null) return;
    this.ensureStep(event.at);
    const callId = event.message.toolCallId;
    const callSeq = this.ensureToolCall(run, callId, event.toolName, {}, event.at);
    const images = event.message.contentBlocks?.filter(block => block.type === 'image');
    const data: JsonObject = {
      turn: run.turn,
      step: run.step,
      ...(images === undefined || images.length === 0 ? {} : {
        meta: { helmHarnessImages: images.map(image => ({
          type: image.type, mimeType: image.mimeType, data: image.data,
          ...(image.name === undefined ? {} : { name: image.name }),
          ...(image.alt === undefined ? {} : { alt: image.alt }),
        })) },
      }),
      message: {
        id: event.id,
        role: 'tool',
        source: { kind: 'tool', callId },
        toolCallId: callId,
        content: toolResultWireContent(event.message),
        isError: event.message.isError,
      },
    };
    this.pushWire('tool/result', data, event.at, 'append', [callSeq]);
    run.dangling.delete(callId);
  }

  private ensureRun(runId: string, at: number): RunState | null {
    if (this.closedRuns.has(runId)) return null;
    if (this.run?.runId === runId) return this.run;
    this.openTurn(runId, at);
    return this.run;
  }

  private openTurn(runId: string, at: number): void {
    if (this.run !== null && !this.run.closed) this.closeTurn({ kind: 'interrupted' }, at);
    this.turnCounter += 1;
    this.run = {
      runId,
      turn: this.turnCounter,
      step: 0,
      stepOpen: false,
      assistantSeq: null,
      assistantTools: new Map(),
      dangling: new Set(),
      toolCallSeqs: new Map(),
      closed: false,
    };
    this.pushWire('turn/start', { turn: this.turnCounter }, at);
  }

  private ensureAssistantStep(at: number): void {
    const run = this.run;
    if (run === null) return;
    if (run.assistantSeq !== null) this.closeStep(at);
    this.ensureStep(at);
  }

  private ensureStep(at: number): void {
    const run = this.run;
    if (run === null || run.stepOpen) return;
    run.step += 1;
    run.stepOpen = true;
    this.pushWire('step/start', { turn: run.turn, step: run.step }, at);
  }

  private closeStep(at: number): void {
    const run = this.run;
    if (run === null || !run.stepOpen) return;
    this.settleDangling(run, at);
    if (this.attempt !== null) {
      this.endAttempt({
        type: 'end',
        attemptId: this.attempt.attemptId,
        revision: this.nextRevision(),
        index: this.attempt.chunkCount,
        outcome: { kind: 'abandoned' },
      });
      this.attempt = null;
    }
    this.pushWire('step/end', { turn: run.turn, step: run.step }, at);
    run.stepOpen = false;
    run.assistantSeq = null;
    run.assistantTools = new Map();
    run.dangling = new Set();
    run.toolCallSeqs.clear();
  }

  private closeTurn(reason: TurnEndReason, at: number): void {
    const run = this.run;
    if (run === null || run.closed) return;
    if (this.attempt !== null) this.settleAttemptForTerminal(run, reason, at);
    this.closeStep(at);
    this.pushWire('turn/end', { turn: run.turn, reason }, at);
    run.closed = true;
    this.closedRuns.add(run.runId);
    this.run = null;
  }

  /**
   * A terminal status can arrive after deltas were persisted and before the
   * model committed an assistant message. DSH keeps that delivered prefix as
   * a durable interrupted assistant message: visible surface content without
   * tool calls, followed by a committed live-stream end. The projection never
   * writes Runtime message history; a later rebuild derives the same event
   * from the same deltas and terminal status.
   */
  private settleAttemptForTerminal(run: RunState, reason: TurnEndReason, at: number): void {
    const attempt = this.attempt;
    if (attempt === null) return;
    const content = this.partialContent(attempt);
    const keepPartial = content.length > 0
      && (reason.kind === 'aborted' || reason.kind === 'error' || reason.kind === 'interrupted');
    if (!keepPartial) {
      this.endAttempt({
        type: 'end',
        attemptId: attempt.attemptId,
        revision: this.nextRevision(),
        index: attempt.chunkCount,
        outcome: { kind: 'abandoned' },
      });
      this.attempt = null;
      return;
    }
    for (const block of attempt.blocks) {
      if (block.ended) continue;
      block.ended = true;
      this.emitChunk(attempt, {
        type: 'block-end',
        index: block.index,
        block: { type: block.type, text: block.text },
      }, at);
    }
    const data: JsonObject = {
      turn: run.turn,
      step: run.step,
      message: {
        id: 'wire-interrupted:' + run.runId + ':' + String(run.step),
        role: 'assistant',
        content,
        // No model identity was persisted on the delta events.
        source: { kind: 'model', provider: UNKNOWN_IDENTITY, model: UNKNOWN_IDENTITY },
      },
      stream: [...attempt.stream],
      interrupted: true,
    };
    const seq = this.pushWire('assistant/message', data, at, 'append');
    this.endAttempt({
      type: 'end',
      attemptId: attempt.attemptId,
      revision: this.nextRevision(),
      index: attempt.chunkCount,
      outcome: { kind: 'committed', eventType: 'assistant/message', seq },
    });
    this.attempt = null;
  }

  private partialContent(attempt: AttemptState): JsonValue[] {
    const content: JsonValue[] = [];
    for (const block of attempt.blocks) {
      if (block.text.length === 0) continue;
      content.push({ type: block.type === 'reasoning' ? 'reasoning' : 'text', text: block.text });
    }
    return content;
  }

  /** Close tool calls the runtime log left dangling when a run stopped early. */
  private settleDangling(run: RunState, at: number): void {
    for (const callId of [...run.dangling]) {
      const info = run.assistantTools.get(callId);
      if (info === undefined) continue;
      const callSeq = this.ensureToolCall(run, callId, info.name, {}, at, info.argumentsJson);
      const data: JsonObject = {
        turn: run.turn,
        step: run.step,
        message: {
          id: 'wire-tool-result:' + run.runId + ':' + callId,
          role: 'tool',
          source: { kind: 'tool', callId },
          toolCallId: callId,
          content: [{
            type: 'text',
            text: 'Tool call did not produce a persisted result before the turn ended.',
          }],
          isError: true,
        },
      };
      this.pushWire('tool/result', data, at, 'append', [callSeq]);
      run.dangling.delete(callId);
    }
  }

  private ensureToolCall(
    run: RunState,
    callId: string,
    name: string,
    input: JsonValue,
    at: number,
    knownArguments?: string,
  ): number {
    const existing = run.toolCallSeqs.get(callId);
    if (existing !== undefined) return existing;
    const info = run.assistantTools.get(callId);
    const args = knownArguments ?? info?.argumentsJson ?? JSON.stringify(input);
    const data: JsonObject = {
      turn: run.turn,
      step: run.step,
      callId,
      name,
      arguments: args,
    };
    const seq = this.pushWire('tool/call', data, at);
    run.toolCallSeqs.set(callId, seq);
    return seq;
  }

  private ensureAttempt(): AttemptState | null {
    if (this.attempt !== null) return this.attempt;
    const run = this.run;
    if (run === null) return null;
    this.attemptCounter += 1;
    const attempt: AttemptState = {
      attemptId: this.sessionId + ':' + String(this.attemptCounter),
      turn: run.turn,
      step: run.step,
      startedAfterSeq: this.lastWireSeq,
      stream: [],
      chunkCount: 0,
      blocks: [],
    };
    this.attempt = attempt;
    this.emitFrame({
      type: 'start',
      attemptId: attempt.attemptId,
      revision: this.nextRevision(),
      startedAfterSeq: attempt.startedAfterSeq,
      turn: attempt.turn,
      step: attempt.step,
    });
    return attempt;
  }

  private emitChunk(attempt: AttemptState, chunk: JsonValue, time: number): void {
    const index = attempt.chunkCount;
    attempt.chunkCount += 1;
    attempt.stream.push({ type: 'chunk', time, chunk });
    this.emitFrame({
      type: 'chunk',
      attemptId: attempt.attemptId,
      revision: this.nextRevision(),
      index,
      time,
      chunk,
    });
  }

  private endAttempt(frame: AssistantStreamFrame): void {
    this.emitFrame(frame);
  }

  private nextRevision(): number {
    this.streamRevision += 1;
    return this.streamRevision;
  }

  private pushWire(
    type: string,
    data: JsonValue,
    time: number,
    surfaceOp?: 'append',
    sourceEventSeqs?: number[],
  ): number {
    const event: WireEvent = {
      seq: this.wire.length,
      time,
      type,
      data,
      ...(surfaceOp === undefined ? {} : { surfaceOp }),
      ...(sourceEventSeqs === undefined || sourceEventSeqs.length === 0 ? {} : { sourceEventSeqs }),
    };
    this.wire.push(event);
    const record = recordOf(event);
    for (const follower of [...this.followers]) this.safe(() => follower.onEvent(record));
    return event.seq;
  }

  private emitFrame(frame: AssistantStreamFrame): void {
    for (const follower of [...this.followers]) this.safe(() => follower.onFrame(frame));
  }

  private emitProjectionChange(live: boolean): void {
    const values = this.projectionValues();
    const serialized = JSON.stringify(values);
    if (this.previousProjection === null || !live) {
      this.previousProjection = serialized;
      return;
    }
    if (this.previousProjection === serialized) return;
    const previous: unknown = JSON.parse(this.previousProjection);
    const changes: ProjectionChange[] = [];
    for (const [key, value] of Object.entries(values)) {
      const oldValue = typeof previous === 'object' && previous !== null
        ? Reflect.get(previous, key)
        : undefined;
      if (JSON.stringify(oldValue) !== JSON.stringify(value)) {
        changes.push({ key, val: value });
      }
    }
    this.previousProjection = serialized;
    if (changes.length > 0) this.hooks.onProjectionChange(this.sessionId, this.lastWireSeq, changes);
  }

  private projectionValues(): JsonObject {
    return {
      title: this.titleValue(),
      modelSelection: { lastUsed: null, next: null },
      permissions: {
        options: [{
          value: 'workspace-write',
          name: 'workspace-write',
          description: 'Read and write inside the session workspace; this runtime exposes no unrestricted mode.',
        }],
        currentValue: 'workspace-write',
      },
      tokenUsage: {
        uncachedInputTokens: this.inputTokens,
        outputTokens: this.outputTokens,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    };
  }

  private titleValue(): JsonValue {
    if (this.recordValue.title !== null && this.recordValue.title.trim() !== '') {
      return this.recordValue.title;
    }
    if (this.firstUserText === null) return null;
    return normalizeTitle(this.firstUserText);
  }

  private safe(action: () => void): void {
    try {
      action();
    } catch {
      // A transport listener must never break log projection.
    }
  }
}

function recordOf(event: WireEvent): WireRecord {
  return { type: 'event', event };
}

function endReasonOf(event: RunStatusEvent): TurnEndReason {
  switch (event.status) {
    case 'completed':
      return { kind: 'completed' };
    case 'failed':
      return {
        kind: 'error',
        error: {
          message: event.error?.message ?? 'Run failed',
          code: event.error?.code ?? 'UNKNOWN',
        },
      };
    case 'cancelled':
      return { kind: 'aborted', reason: { kind: 'user' } };
    default:
      return { kind: 'interrupted' };
  }
}
