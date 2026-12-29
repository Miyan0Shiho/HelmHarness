import { randomUUID } from 'node:crypto';
import { ExternalWaits } from './internal/external-waits.js';
import { linkJournal } from './journal-diagnostics.js';
import { observe, type DiagnosticPort, type TraceScope } from './diagnostics.js';
import { observeModel } from './provider/observe.js';
import type {
  ApprovalDecision,
  ApprovalRequest,
  RunOutcome,
  RunRecord,
  RunStatus,
} from './domain/run.js';
import { isTerminalStatus } from './domain/run.js';
import type { CompactionCheckpoint, CompactionOutcome, CompactionSkipReason } from './domain/compaction.js';
import { sameJsonData, type JsonObject, type JsonValue } from './domain/json.js';
import type { ToolContentBlock } from './domain/tool-content.js';
import type { ContextBudgetSnapshot, RuntimeEvent, StoredRuntimeEvent } from './domain/events.js';
import type {
  AssistantMessage,
  FinishReason,
  HistoryMessage,
  ModelMessage,
  ToolCall,
  ToolMessage,
  UserMessage,
  UserMessageOrigin,
} from './domain/messages.js';
import { UserMessageOriginSchema } from './domain/messages.js';
import { UsageReports } from './domain/token-usage.js';
import { ProviderError, RuntimeError, isAbortError, serializeError } from './domain/errors.js';
import { assertAssistantMessage } from './domain/assistant-turn.js';
import type { SessionSnapshot, Store } from './ports/store.js';
import type { Provider, ProviderRequest } from './ports/provider.js';
import { providerImageTokensPerImage } from './ports/provider.js';
import type { ToolDefinition, ToolRegistry, PreparedToolCall, ToolResult } from './ports/tools.js';
import type { InstructionPart, InstructionSource } from './ports/instructions.js';
import type { LifecycleHookPort, PostToolHookDecision } from './ports/hooks.js';
import type { PermissionGatePort } from './ports/permissions.js';
import type { Clock, IdFactory } from './ports/clock.js';
import { systemClock, systemIds } from './ports/clock.js';
import {
  DEFAULT_COMPACTION_CONFIG,
  SHORT_SUMMARY_INSTRUCTIONS,
  planCompaction,
  type CompactionConfig, type CompactionPlanSuccess,
} from './context/compaction.js';
import { readLocations } from './context/read-locations.js';
import type { ReadEvidence, ReadInspection } from './context/read-index.js';
import { closingReadHistory, recallEvidence } from './context/read-evidence.js';
import { recentReads } from './context/recent-reads.js';
import { activeRequest, closingReminder, forFinalReport, type ActiveRequest } from './context/active-request.js';
import { buildModelMessages, summaryMessage } from './context/projection.js';
import { summarizeBounded } from './context/summary-budget.js';
import { noteSummaryOutput, quoteTranscript, startsUnverifiedExchange } from './context/summary-evidence.js';
import { InputCalibration, inputIdentity, usablePromptCount } from './context/input-calibration.js';
import { noteBudget, notePlan, noteRender, noteSegment, noteSources, type StepInput } from './context/provenance.js';
import {
  estimateMessagesTokens,
  estimateTokens,
  estimateToolDefinitionsTokens,
} from './internal/estimate.js';
import {
  checkedHookInput,
  collectHistoricalToolCallIds,
  type ValidatedToolCall,
  validateToolCalls,
} from './loop/tool-validation.js';
import { normalizeToolResult } from './loop/tool-result.js';
import { ToolObservation } from './loop/tool-observation.js';
import { ReadBatch, ReadProgress, type ReadPolicy } from './loop/read-progress.js';

type ReadyTool = {
  item: ValidatedToolCall;
  effectiveInput: JsonValue;
  prepared: PreparedToolCall;
  ask: boolean;
  allowedByHook: boolean;
};
type ToolAdmission = ReadyTool | { item: ValidatedToolCall; result: ToolResult };

export interface RuntimeConfig {
  readonly model: string;
  /** Optional dedicated fast/cheap model for compaction summaries; defaults to `model`. */
  readonly compactionModel?: string | undefined;
  readonly systemPrompt: string;
  readonly maxSteps: number;
  /** Extra attempts when the adapter explicitly allows automatic replay. Defaults to zero. */
  readonly maxProviderRetries: number;
  /** Cancel waits this long for in-flight tools, then finalizes anyway. */
  readonly cancelTimeoutMs: number;
  /** Provider context window used for the automatic compaction guard. */
  readonly contextWindowTokens: number;
  /** Output budget reserved inside the context window. */
  readonly reservedOutputTokens: number;
  /** Extra headroom kept for estimation error and protocol overhead. */
  readonly contextSafetyMarginTokens: number;
  readonly compaction: CompactionConfig;
}

export interface RuntimeConfigOverrides {
  readonly model?: string;
  readonly compactionModel?: string | undefined;
  readonly systemPrompt?: string;
  readonly maxSteps?: number;
  readonly maxProviderRetries?: number;
  readonly cancelTimeoutMs?: number;
  readonly contextWindowTokens?: number;
  readonly reservedOutputTokens?: number;
  readonly contextSafetyMarginTokens?: number;
  /** Use a previous prompt measurement on a matching, growing history (default for DeepSeek). */
  readonly calibrateInputTokens?: boolean;
  /** Keep short, current-run user instructions when an automatic checkpoint covers them. */
  readonly preserveActiveRequest?: boolean;
  /** Opt-in: show one recently summarized read-only batch to the next answer, when it fits. */
  readonly preserveRecentReads?: boolean;
  /** Opt in to a tool-free handoff on the last step of a multi-step tool run. */
  readonly reserveFinalReport?: boolean;
  /** Reinforce the transition from a tool receipt to a terminal reply. Disable for historical replay. */
  readonly remindAfterTools?: boolean;
  /** Corroborate a hidden write when its matching full read is still in context. */
  readonly writeReceiptPolicy?: 'off' | 'handoff' | 'auto';
  /** Observe actual local reader results. Use 'guide' for intentional polling or 'off' for exact legacy playback. */
  readonly readLoopPolicy?: ReadPolicy;
  /** Offer evidence checks after failed lookups or a verified readback. Set false for older projections. */
  readonly contextualReadAdvice?: boolean;
  /** Opaque historical tools need source verification. Only a host grant can also recover text. */
  readonly contextEvidence?: 'off' | 'notice' | 'recover';
  /** Optional host allowlist of immutable, non-private sources. Empty by default.
   * This does not grant tool access or expose anything from the diagnostics store. */
  readonly immutableReadReferences?: readonly string[];
  readonly compaction?: Partial<CompactionConfig>;
}

export const DEFAULT_RUNTIME_CONFIG: RuntimeConfig = {
  model: 'deepseek-flash',
  systemPrompt:
    'You are HelmHarness, a local general-purpose agent. Use tools when they are useful, keep answers concise and accurate, and never claim a tool succeeded unless its result says so.',
  maxSteps: 32,
  maxProviderRetries: 0,
  cancelTimeoutMs: 10_000,
  // Current DeepSeek defaults used by the application settings; callers that
  // select another model must pass its context window explicitly.
  contextWindowTokens: 1_048_576,
  reservedOutputTokens: 8_192,
  contextSafetyMarginTokens: 512,
  compaction: DEFAULT_COMPACTION_CONFIG,
};

export interface SubmitInput {
  readonly sessionId: string;
  readonly requestId: string;
  readonly text: string;
  /** Trusted host metadata; external transports must not forward caller-supplied origins. */
  readonly origin?: UserMessageOrigin;
  /** A host may suppress Runtime retries for one run. This does not configure the provider's SDK. */
  readonly disableProviderRetries?: true;
  /** Optional multimodal blocks (images/resources) attached to the user message. */
  readonly contentBlocks?: readonly ToolContentBlock[] | undefined;
}

export interface SteerInput {
  readonly sessionId: string;
  readonly runId: string;
  readonly requestId: string;
  readonly text: string;
}

export interface RunHandle {
  readonly runId: string;
  readonly sessionId: string;
  readonly requestId: string;
  /** True when (sessionId, requestId) was already reserved. */
  readonly duplicate: boolean;
  /** False when the duplicate belongs to another process and cannot be awaited locally. */
  readonly owned: boolean;
  /** Local handles only. A reservation precedes the initial message append.
   * False means its acknowledgement is missing, not proof of absence. */
  readonly initialPrompt?: Promise<boolean>;
  readonly done: Promise<RunOutcome>;
}

export interface CompactInput {
  readonly sessionId: string;
  readonly requestId: string;
}

export interface CompactionHandle {
  readonly compactionId: string;
  readonly sessionId: string;
  /** A replay never acquires control over a different active compaction. */
  readonly duplicate?: true;
  readonly done: Promise<CompactionOutcome>;
}

export interface ApprovalResolution {
  readonly approvalId: string;
  readonly decision: 'approve' | 'deny';
  readonly reason?: string | null;
}

export type RuntimeEventListener = (event: StoredRuntimeEvent) => void;

export interface RuntimeDeps {
  readonly store: Store;
  readonly provider: Provider;
  readonly diagnostics?: DiagnosticPort;
  readonly tools: ToolRegistry;
  readonly instructions?: InstructionSource;
  readonly hooks?: LifecycleHookPort;
  readonly permissions?: PermissionGatePort;
  readonly clock?: Clock;
  readonly ids?: IdFactory;
  readonly config?: RuntimeConfigOverrides;
  /** Explicit, in-memory host authority for public, immutable sources. Never configured by a model. */
  readonly readEvidence?: ReadEvidence;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolver) => {
    resolve = resolver;
  });
  return { promise, resolve };
}

interface ApprovalDecisionResult {
  readonly approvalId: string | null;
  readonly decision: ApprovalDecision;
  readonly reason: string | null;
}

interface PendingApproval {
  readonly request: ApprovalRequest;
  readonly run: ActiveRun;
  decided: boolean;
  reply?: {
    readonly onAccepted: (() => void) | undefined;
    readonly accept: () => void;
    readonly reject: (error: unknown) => void;
  };
  readonly resolve: (result: { decision: ApprovalDecision; reason: string | null }) => void;
}

interface ActiveRun {
  readonly external: ExternalWaits;
  readonly maxProviderRetries: number;
  unclosedToolGroup?: boolean;
  unresolvedSteering?: boolean;
  /** Keep one mixed-source reminder per cut, even if the latest full read replaces its index entry. */
  sourceComparisonCut?: number;
  readonly initialPrompt: Deferred<boolean>;
  currentStep?: number;
  currentCallId?: string | undefined;
  readonly runId: string;
  readonly sessionId: string;
  readonly requestId: string;
  readonly createdAt: number;
  status: RunStatus;
  terminal: boolean;
  stopRequested: boolean;
  readonly abort: AbortController;
  readonly completion: Promise<RunOutcome>;
  readonly resolveCompletion: (outcome: RunOutcome) => void;
  eventCounter: number;
  finishReason: FinishReason | null;
  error: import('./domain/errors.js').SerializedError | null;
  readonly pendingApprovals: Map<string, PendingApproval>;
  readonly steering: Array<{ readonly requestId: string; readonly message: UserMessage; readonly persisted: Promise<void> }>;
  readonly steeringIds: Map<string, string>;
  readonly promptHookContexts: string[];
  readonly toolHookContexts: string[];
}

interface CompactionEventState {
  terminalJournalUnknown?: boolean;
  readonly triggerRunId?: string;
  readonly triggerStep?: number | null;
  readonly compactionId: string;
  readonly sessionId: string;
  readonly requestId: string;
  readonly abort: AbortController;
  eventCounter: number;
  terminal: boolean;
}

interface CompactionState extends CompactionEventState {
  readonly external: ExternalWaits;
  readonly completion: Promise<CompactionOutcome>;
  readonly resolveCompletion: (outcome: CompactionOutcome) => void;
}

type ContextBudget = ContextBudgetSnapshot;
interface PreparedContext {
  readonly checkpoint: CompactionCheckpoint | null;
  readonly project: () => BudgetedCall;
}
interface BudgetedCall {
  readonly budget: ContextBudget;
  readonly raw: ContextBudget;
  readonly identity: string;
  readonly tailTokens: number;
  readonly transientTokens: number;
  readonly messages: readonly ModelMessage[];
  readonly scoped: boolean;
}

/**
 * Owns every run's lifecycle: reserve/dedupe, provider streaming, tool
 * approval and execution, cancellation and compaction. Transports (HTTP/SSE)
 * only invoke these methods and observe published events.
 */
export class AgentRuntime {
  private closed = false;
  private readonly store: Store;
  private readonly provider: Provider;
  private readonly diagnostics: DiagnosticPort | undefined;
  private readonly tools: ToolRegistry;
  private readonly instructions: InstructionSource | undefined;
  private readonly hooks: LifecycleHookPort | undefined;
  private readonly permissions: PermissionGatePort | undefined;
  private readonly clock: Clock;
  private readonly ids: IdFactory;
  private readonly config: RuntimeConfig;
  private readonly fitShortTails: boolean;
  private readonly calibration: InputCalibration | undefined;
  private readonly preserveActiveRequest: boolean;
  private readonly preserveRecentReads: boolean;
  private readonly reserveFinalReport: boolean;
  private readonly remindAfterTools: boolean;
  private readonly writeReceiptPolicy: 'off' | 'handoff' | 'auto';
  private readonly readLoopPolicy: ReadPolicy;
  private readonly contextualReadAdvice: boolean;
  private readonly readEvidence: ReadEvidence | undefined;
  private readonly contextEvidence: 'off' | 'notice' | 'recover';
  private readonly immutableReadReferences: ReadonlySet<string>;

  private readonly runs = new Map<string, ActiveRun>();
  private readonly activeBySession = new Map<string, ActiveRun>();
  private readonly requestIndex = new Map<string, string>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly listeners = new Set<RuntimeEventListener>();
  private readonly sessionLocks = new Map<string, Promise<void>>();

  private readonly compactions = new Map<string, CompactionState>();
  private readonly activeCompactionBySession = new Map<string, string>();
  private readonly compactionByRequest = new Map<string, CompactionHandle>();

  constructor(deps: RuntimeDeps) {
    this.store = deps.store;
    this.provider = deps.provider;
    this.diagnostics = deps.diagnostics;
    this.tools = deps.tools;
    this.instructions = deps.instructions;
    this.hooks = deps.hooks;
    this.permissions = deps.permissions;
    this.clock = deps.clock ?? systemClock;
    this.ids = deps.ids ?? systemIds;
    const overrides = deps.config ?? {};
    this.preserveActiveRequest = overrides.preserveActiveRequest ?? true;
    this.preserveRecentReads = overrides.preserveRecentReads === true;
    this.reserveFinalReport = overrides.reserveFinalReport === true;
    this.remindAfterTools = overrides.remindAfterTools ?? true;
    this.writeReceiptPolicy = overrides.writeReceiptPolicy ?? 'auto';
    this.readLoopPolicy = overrides.readLoopPolicy ?? 'guard';
    this.contextualReadAdvice = overrides.contextualReadAdvice ?? true;
    this.readEvidence = deps.readEvidence;
    this.contextEvidence = overrides.contextEvidence ?? (deps.readEvidence ? 'recover' : 'notice');
    // Never let the older, path-only hint bypass a current version grant.
    this.immutableReadReferences = new Set(this.readEvidence ? [] : overrides.immutableReadReferences ?? []);
    this.fitShortTails = overrides.compaction?.maxToolResultChars === undefined;
    this.calibration = (overrides.calibrateInputTokens ?? (this.provider.id === 'deepseek-chat-completions'))
      ? new InputCalibration() : undefined;
    const reservedOutputTokens = overrides.reservedOutputTokens ?? DEFAULT_RUNTIME_CONFIG.reservedOutputTokens;
    this.config = {
      model: overrides.model ?? DEFAULT_RUNTIME_CONFIG.model,
      ...(overrides.compactionModel === undefined ? {} : { compactionModel: overrides.compactionModel }),
      systemPrompt: overrides.systemPrompt ?? DEFAULT_RUNTIME_CONFIG.systemPrompt,
      maxSteps: overrides.maxSteps ?? DEFAULT_RUNTIME_CONFIG.maxSteps,
      maxProviderRetries: overrides.maxProviderRetries ?? DEFAULT_RUNTIME_CONFIG.maxProviderRetries,
      cancelTimeoutMs: overrides.cancelTimeoutMs ?? DEFAULT_RUNTIME_CONFIG.cancelTimeoutMs,
      contextWindowTokens:
        overrides.contextWindowTokens ?? DEFAULT_RUNTIME_CONFIG.contextWindowTokens,
      reservedOutputTokens,
      contextSafetyMarginTokens:
        overrides.contextSafetyMarginTokens ?? DEFAULT_RUNTIME_CONFIG.contextSafetyMarginTokens,
      compaction: {
        ...DEFAULT_COMPACTION_CONFIG,
        ...(reservedOutputTokens > 0 && reservedOutputTokens <= 512
          ? { summaryInstructions: SHORT_SUMMARY_INSTRUCTIONS } : {}),
        ...overrides.compaction,
      },
    };
    validateRuntimeConfig(this.config);
  }

  private assertOpen(): void {
    if (this.closed) throw new RuntimeError('INVALID_INPUT', 'Runtime is closed.');
  }

  subscribe(listener: RuntimeEventListener): () => void {
    this.assertOpen();
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getRun(runId: string): RunRecord | null {
    const run = this.runs.get(runId);
    if (run === undefined) return null;
    return {
      runId: run.runId,
      sessionId: run.sessionId,
      requestId: run.requestId,
      status: run.status,
      createdAt: run.createdAt,
      updatedAt: this.clock.now(),
      error: run.error,
      finishReason: run.finishReason,
    };
  }

  /** The optional host callback publishes prevalidated, in-memory state only
   * for a new reservation, before this run can read its first instructions. */
  async submit(input: SubmitInput, onAdmitted?: () => void): Promise<RunHandle> {
    this.assertOpen();
    requireNonEmpty(input.sessionId, 'sessionId');
    requireNonEmpty(input.requestId, 'requestId');
    requireNonEmpty(input.text, 'text');
    const maxProviderRetries = input.disableProviderRetries ? 0 : this.config.maxProviderRetries;
    const parsedOrigin = input.origin === undefined ? undefined : UserMessageOriginSchema.safeParse(input.origin);
    if (parsedOrigin !== undefined && !parsedOrigin.success) {
      throw new RuntimeError('INVALID_INPUT', 'Message origin must have a bounded automation label.');
    }
    const userMessage: UserMessage = {
      role: 'user',
      content: input.text,
      ...(parsedOrigin?.success ? { origin: parsedOrigin.data } : {}),
      ...(input.contentBlocks !== undefined && input.contentBlocks.length > 0
        ? { contentBlocks: input.contentBlocks }
        : {}),
    };
    const sessionId = input.sessionId;
    const requestId = input.requestId;

    return this.withSessionLock(sessionId, async () => {
      this.assertOpen();
      const key = requestKey(sessionId, requestId);
      const indexed = this.requestIndex.get(key);
      if (indexed !== undefined) {
        const existing = this.runs.get(indexed);
        if (existing !== undefined) {
          this.noteDuplicate(sessionId, existing.runId, requestId, 'local');
          return this.handleFor(existing, true);
        }
      }

      const busy = this.activeBySession.get(sessionId);
      if (busy !== undefined) {
        throw new RuntimeError('SESSION_BUSY', `Session "${sessionId}" already has an active run`, {
          activeRunId: busy.runId,
        });
      }

      const activeCompaction = this.activeCompactionBySession.get(sessionId);
      if (activeCompaction !== undefined) {
        throw new RuntimeError(
          'COMPACTION_BUSY',
          `Session "${sessionId}" is being compacted; wait for compaction to finish`,
          { compactionId: activeCompaction },
        );
      }

      // The Store snapshot is authoritative across processes. A run created by
      // another owner must never be shadowed by a local run, and a matching
      // requestId still returns that run's identity instead of starting again.
      const snapshot = await this.loadSession(sessionId);
      this.assertOpen();
      const storeActive = snapshot.activeRun;
      if (storeActive !== null && !isTerminalStatus(storeActive.status)) {
        if (storeActive.requestId === requestId) {
          this.noteDuplicate(sessionId, storeActive.runId, requestId, 'active');
          return {
            runId: storeActive.runId,
            sessionId,
            requestId,
            duplicate: true,
            owned: false,
            done: Promise.resolve(outcomeFromRecord(storeActive)),
          };
        }
        throw new RuntimeError(
          'SESSION_BUSY',
          `Session "${sessionId}" has an active run that is not owned by this runtime`,
          { activeRunId: storeActive.runId },
        );
      }

      const runId = this.ids.runId();
      const at = this.clock.now();
      let reservation;
      try {
        reservation = await this.store.reserveRun({ runId, sessionId, requestId, at });
      } catch (error) {
        throw new RuntimeError(
          'STORE_FAILURE',
          `Failed to reserve run: ${messageOf(error)}`,
          null,
        );
      }

      if (reservation.kind === 'busy') {
        throw new RuntimeError('SESSION_BUSY', `Session "${sessionId}" already has an active run`, {
          activeRunId: reservation.activeRun.runId,
        });
      }

      if (reservation.kind === 'existing') {
        this.noteDuplicate(sessionId, reservation.run.runId, requestId, 'stored');
        const local = this.runs.get(reservation.run.runId);
        if (local !== undefined) return this.handleFor(local, true);
        return {
          runId: reservation.run.runId,
          sessionId,
          requestId,
          duplicate: true,
          owned: false,
          done: Promise.resolve(outcomeFromRecord(reservation.run)),
        };
      }

      const run = this.createActiveRun(reservation.run, maxProviderRetries);
      // A reservation can commit while close is waiting. Retain its identity
      // and user message, then close it without starting any external work.
      if (this.closed) {
        run.stopRequested = true;
        run.abort.abort();
      }
      this.runs.set(run.runId, run);
      this.activeBySession.set(sessionId, run);
      this.requestIndex.set(key, run.runId);

      void this.executeRun(run, userMessage, snapshot, onAdmitted).catch((error: unknown) => {
        if (run.terminal) return;
        void this.finish(run, 'failed', serializeError(error), null, 'internal_error');
      });

      return this.handleFor(run, false);
    });
  }

  async steer(input: SteerInput, onAdmitted?: () => void): Promise<{ readonly runId: string; readonly duplicate: boolean }> {
    requireNonEmpty(input.sessionId, 'sessionId');
    requireNonEmpty(input.runId, 'runId');
    requireNonEmpty(input.requestId, 'requestId');
    requireNonEmpty(input.text, 'text');
    if (input.text.length > 1_000_000) throw new RuntimeError('INVALID_INPUT', 'Steering text is too large.');
    return this.withSessionLock(input.sessionId, async () => {
      const run = this.activeBySession.get(input.sessionId);
      if (run === undefined || run.runId !== input.runId || run.terminal || run.stopRequested) {
        throw new RuntimeError('RUN_ALREADY_FINISHED', 'The targeted run is no longer active. Send a new turn.');
      }
      const previous = run.steeringIds.get(input.requestId);
      if (previous !== undefined) {
        if (previous !== input.text) throw new RuntimeError('INVALID_INPUT', 'Steering requestId already has different text.');
        this.noteDuplicate(run.sessionId, run.runId, input.requestId, 'steering');
        return { runId: run.runId, duplicate: true };
      }
      if (run.steering.length >= 32) throw new RuntimeError('INVALID_INPUT', 'Too many pending steering messages.');
      const message: UserMessage = { role: 'user', content: input.text };
      // Reserve before awaiting persistence so the loop cannot complete over an accepted instruction.
      const persistence = createDeferred<void>();
      const item = { requestId: input.requestId, message, persisted: persistence.promise };
      run.steering.push(item);
      let writing = false;
      try {
        // A queued correction may share the original prompt's request ID.
        // Recovery looks forward from the queue event for its application,
        // so that event must never precede the original message.
        if (!await run.initialPrompt.promise) {
          throw new RuntimeError('STORE_FAILURE', 'The initial user message was not acknowledged.');
        }
        writing = true;
        await this.appendRunEvent(run, {
          ...this.runEventBase(run), type: 'steering.queued', requestId: input.requestId, message,
        });
        run.steeringIds.set(input.requestId, input.text);
        onAdmitted?.();
      } catch (error) {
        const index = run.steering.indexOf(item);
        if (index >= 0) run.steering.splice(index, 1);
        if (writing) {
          // The session snapshot cannot tell us whether a queue event alone
          // committed. Stop stale work and let the adapter inspect its journal.
          run.unresolvedSteering = true;
          void this.cancel(run.runId);
        }
        throw error;
      } finally { persistence.resolve(); }
      this.resolvePendingApprovals(run, 'cancelled', 'Superseded by a new user instruction.');
      return { runId: run.runId, duplicate: false };
    });
  }

  private hasPendingSteering(run: ActiveRun): boolean { return run.steering.length > 0; }

  private async applySteering(run: ActiveRun, history: HistoryMessage[], preserveOnly = false): Promise<void> {
    while (run.steering.length > 0 && (!run.stopRequested || preserveOnly)) {
      const item = run.steering[0];
      if (item === undefined) return;
      await item.persisted;
      if (run.steering[0] !== item) continue;
      try {
        await this.appendRunEvent(run, {
          ...this.runEventBase(run), type: 'message.user', requestId: item.requestId, message: item.message,
        });
      } catch (error) {
        const state = await this.messageWriteState(run, history.length, item.message);
        // Only a proven absence may be retried by finalization. An applied
        // correction must not be appended again if its acknowledgement failed.
        if (state === 'persisted') run.steering.shift();
        if (state === 'unknown') run.unresolvedSteering = true;
        throw error;
      }
      history.push(item.message);
      run.steering.shift();
    }
  }

  async cancel(runId: string): Promise<RunOutcome> {
    const run = this.runs.get(runId);
    if (run === undefined) {
      throw new RuntimeError('RUN_NOT_FOUND', `Run "${runId}" was not created by this runtime`);
    }
    if (run.terminal || run.stopRequested) {
      return run.completion;
    }

    observe(this.diagnostics, { sessionId: run.sessionId, runId, step: run.currentStep ?? null },
      'control.changed', () => ({ control: 'cancel', stage: 'requested', pendingApprovals: run.pendingApprovals.size }));
    run.stopRequested = true;
    run.abort.abort();
    this.resolvePendingApprovals(run, 'cancelled', 'Run cancelled');
    run.pendingApprovals.clear();

    const timedOut = await raceWithTimeout(run.completion, this.config.cancelTimeoutMs);
    if (timedOut === TIMED_OUT && !run.terminal) {
      // Leave the journal and group cleanup under the run loop's ownership.
      // A second finalizer could otherwise race or orphan in-flight receipts.
      observe(this.diagnostics, { sessionId: run.sessionId, runId, step: run.currentStep ?? null }, 'control.changed',
        () => ({ control: 'cancel', stage: 'timeout', timeoutMs: this.config.cancelTimeoutMs, externalEffect: 'unknown' }));
      run.external.interrupt();
    }
    return run.completion;
  }

  /** The winning vote waits for the durable receipt. A synchronous grant runs
   * once on an approved, still-current action, before dispatch. */
  async resolveApproval(input: ApprovalResolution, onAccepted?: () => void): Promise<void> {
    requireNonEmpty(input.approvalId, 'approvalId');
    const pending = this.pendingApprovals.get(input.approvalId);
    if (pending === undefined) {
      throw new RuntimeError('APPROVAL_NOT_FOUND', `Approval "${input.approvalId}" is not pending`);
    }
    if (pending.decided) {
      throw new RuntimeError(
        'APPROVAL_ALREADY_RESOLVED',
        `Approval "${input.approvalId}" was already resolved`,
      );
    }
    if (pending.run.terminal) {
      throw new RuntimeError(
        'RUN_ALREADY_FINISHED',
        `Run "${pending.run.runId}" has already finished`,
      );
    }
    if (input.decision !== 'approve' && input.decision !== 'deny') {
      throw new RuntimeError('INVALID_INPUT', 'Unknown approval decision.');
    }
    return new Promise<void>((accept, reject) => {
      pending.decided = true;
      pending.reply = { onAccepted, accept, reject };
      pending.resolve({
        decision: input.decision === 'approve' ? 'approved' : 'denied',
        reason: input.reason ?? null,
      });
    });
  }

  async compact(input: CompactInput): Promise<CompactionHandle> {
    this.assertOpen();
    requireNonEmpty(input.sessionId, 'sessionId');
    requireNonEmpty(input.requestId, 'requestId');
    const sessionId = input.sessionId;
    const requestId = input.requestId;

    return this.withSessionLock(sessionId, async () => {
      this.assertOpen();
      const key = requestKey(sessionId, requestId);
      const existing = this.compactionByRequest.get(key);
      if (existing !== undefined) return { ...existing, duplicate: true };

      if (this.activeBySession.has(sessionId)) {
        throw new RuntimeError(
          'COMPACTION_BUSY',
          `Session "${sessionId}" has an active run; compaction must wait until it finishes`,
        );
      }
      if (this.activeCompactionBySession.has(sessionId)) {
        throw new RuntimeError(
          'COMPACTION_BUSY',
          `Session "${sessionId}" already has an active compaction`,
        );
      }

      const snapshot = await this.loadSession(sessionId);
      this.assertOpen();
      if (snapshot.activeRun !== null && !isTerminalStatus(snapshot.activeRun.status)) {
        throw new RuntimeError(
          'COMPACTION_BUSY',
          `Session "${sessionId}" has an active run; compaction must wait until it finishes`,
          { activeRunId: snapshot.activeRun.runId },
        );
      }

      const compactionId = this.ids.compactionId();
      if (this.store.reserveCompaction) {
        let reservation;
        try {
          reservation = await this.store.reserveCompaction({
            sessionId, requestId, compactionId, at: this.clock.now(),
          });
        } catch (error) {
          if (error instanceof RuntimeError) throw error;
          throw new RuntimeError('STORE_FAILURE', 'Could not reserve manual compaction.');
        }
        if (reservation.kind === 'busy') {
          throw new RuntimeError('COMPACTION_BUSY', 'Manual compaction has no recorded outcome yet.',
            { compactionId: reservation.compactionId });
        }
        if (reservation.kind === 'existing') {
          return {
            sessionId, compactionId: reservation.outcome.compactionId,
            duplicate: true, done: Promise.resolve(reservation.outcome),
          };
        }
      }
      const abort = new AbortController();
      const deferred = createDeferred<CompactionOutcome>();
      const state: CompactionState = {
        external: new ExternalWaits(),
        compactionId,
        sessionId,
        requestId,
        abort,
        completion: deferred.promise,
        resolveCompletion: deferred.resolve,
        eventCounter: 0,
        terminal: false,
      };
      this.compactions.set(compactionId, state);
      this.activeCompactionBySession.set(sessionId, compactionId);
      const handle: CompactionHandle = {
        compactionId,
        sessionId,
        done: deferred.promise,
      };
      this.compactionByRequest.set(key, handle);

      // close() may have started while the reservation was committing.
      if (this.closed) {
        await this.finishCompactionCancelled(state);
        return handle;
      }
      void this.executeCompaction(state, snapshot).catch(() => {
        // executeCompaction resolves its completion in all normal paths; this
        // guards only against an unexpected throw after resolution.
        if (!state.terminal) {
          this.completeCompaction(state, {
            status: 'failed',
            compactionId,
            sessionId,
            error: serializeError(new RuntimeError('INTERNAL', 'Compaction failed unexpectedly')),
          });
        }
      });

      return handle;
    });
  }

  async cancelCompaction(compactionId: string): Promise<CompactionOutcome> {
    const state = this.compactions.get(compactionId);
    if (state === undefined) {
      throw new RuntimeError(
        'COMPACTION_NOT_FOUND',
        `Compaction "${compactionId}" was not created by this runtime`,
      );
    }
    if (!state.terminal && !state.abort.signal.aborted) {
      state.abort.abort();
      const timedOut = await raceWithTimeout(state.completion, this.config.cancelTimeoutMs);
      if (timedOut === TIMED_OUT && !state.terminal) state.external.interrupt();
    }
    return state.completion;
  }

  async close(): Promise<void> {
    this.closed = true;
    const runOutcomes = [...this.activeBySession.values()].map(run => this.cancel(run.runId));
    const cuts = [...this.activeCompactionBySession.values()].map(id => this.cancelCompaction(id));
    await Promise.allSettled([...this.sessionLocks.values(), ...runOutcomes, ...cuts]);
    // Reservations and final status writes use the session lock. Drain any
    // run that crossed the reservation boundary just before shutdown.
    await Promise.allSettled([
      ...this.sessionLocks.values(), ...[...this.activeBySession.values()].map(run => run.completion),
    ]);
    this.listeners.clear();
  }

  // -------------------------------------------------------------------------
  // Run lifecycle

  private createActiveRun(record: RunRecord, maxProviderRetries: number): ActiveRun {
    const deferred = createDeferred<RunOutcome>();
    return {
      external: new ExternalWaits(),
      maxProviderRetries,
      initialPrompt: createDeferred<boolean>(),
      runId: record.runId,
      sessionId: record.sessionId,
      requestId: record.requestId,
      createdAt: record.createdAt,
      status: record.status,
      terminal: false,
      stopRequested: false,
      abort: new AbortController(),
      completion: deferred.promise,
      resolveCompletion: deferred.resolve,
      eventCounter: 0,
      finishReason: null,
      error: null,
      pendingApprovals: new Map(),
      steering: [],
      steeringIds: new Map(),
      promptHookContexts: [],
      toolHookContexts: [],
    };
  }

  private addHookContext(run: ActiveRun, text: string | null | undefined, scope: 'prompt' | 'tool' = 'tool'): void {
    if (typeof text !== 'string') return;
    const trimmed = text.trim();
    const target = scope === 'prompt' ? run.promptHookContexts : run.toolHookContexts;
    if (trimmed === '' || target.length >= 16) return;
    const bounded = trimmed.length > 2048 ? trimmed.slice(0, 2048) + '…' : trimmed;
    target.push(bounded);
  }

  private handleFor(run: ActiveRun, duplicate: boolean): RunHandle {
    return {
      runId: run.runId,
      sessionId: run.sessionId,
      requestId: run.requestId,
      duplicate,
      owned: true,
      initialPrompt: run.initialPrompt.promise,
      done: run.completion,
    };
  }

  private async executeRun(
    run: ActiveRun,
    userMessage: UserMessage,
    snapshot: SessionSnapshot,
    onAdmitted?: () => void,
  ): Promise<void> {
    try {
      if (!run.stopRequested) onAdmitted?.();
      await this.transition(run, 'running', 'submitted');
      await this.appendRunEvent(run, {
        ...this.runEventBase(run),
        type: 'message.user',
        requestId: run.requestId,
        message: userMessage,
      });
      run.initialPrompt.resolve(true);
      if (run.stopRequested) {
        await this.finish(run, 'cancelled', null, null, 'cancelled_by_user');
        return;
      }
      if (this.hooks?.beforeUserPrompt !== undefined) {
        const decision = await run.external.wait(this.hooks.beforeUserPrompt({
          sessionId: run.sessionId,
          runId: run.runId,
          requestId: run.requestId,
          text: userMessage.content,
          signal: run.abort.signal,
        }));
        if (run.stopRequested || run.abort.signal.aborted) {
          await this.finish(run, 'cancelled', null, null, 'cancelled_by_user');
          return;
        }
        this.addHookContext(run, decision.additionalContext, 'prompt');
        if (decision.decision === 'block') {
          const reason = decision.reason?.trim() || 'Blocked by UserPromptSubmit hook.';
          await this.finish(
            run,
            'failed',
            serializeError(new RuntimeError('INVALID_INPUT', reason, { hookBlocked: true })),
            null,
            'hook_blocked',
          );
          return;
        }
      }
      // The snapshot was loaded under the same session lock as the atomic
      // reservation, so appending the user message locally matches the store.
      const runSnapshot: SessionSnapshot = {
        ...snapshot,
        messages: [...snapshot.messages, userMessage],
        activeRun: null,
      };
      await this.runLoop(run, runSnapshot);
    } catch (error) {
      run.initialPrompt.resolve(false);
      if (run.terminal) return;
      if (!run.stopRequested) run.abort.abort();
      if (run.stopRequested) {
        await this.finish(run, 'cancelled', null, null, 'cancelled_by_user');
      } else {
        await this.finish(run, 'failed', serializeError(error), null, 'run_failed');
      }
    }
  }

  private async runLoop(run: ActiveRun, snapshot: SessionSnapshot): Promise<void> {
    const tools = this.tools.list();
    const names = Object.freeze(tools.map(t => t.name));
    const history: HistoryMessage[] = [...snapshot.messages];
    let checkpoint = snapshot.checkpoint;
    // This snapshot already includes the new submission. Steering is appended during the run.
    const requestStart = history.length - 1;
    // A bounded, run-local index over past successful read receipts. Do not
    // recompute it against each newly generated response or across steering.
    const locations = checkpoint && tools.some(t => t.name === 'read_file') && this.immutableReadReferences.size
      ? readLocations(history, requestStart, checkpoint.cutIndex, checkpoint.summary, this.immutableReadReferences)
      : undefined;
    const locationLimit = Math.min(512, Math.floor(this.summaryInputBudget() / 16));
    const existingToolCallIds = collectHistoricalToolCallIds(history);
    const progress = this.readLoopPolicy !== 'off' && names.includes('read_file')
      ? new ReadProgress(this.readLoopPolicy, this.contextualReadAdvice) : undefined;

    for (let dispatched = 0; dispatched < this.config.maxSteps;) {
      const step = dispatched;
      run.currentStep = step;
      run.currentCallId = undefined;
      if (run.stopRequested) {
        await this.finish(run, 'cancelled', null, null, 'cancelled_by_user');
        return;
      }

      const beforeSteering = history.length;
      await this.applySteering(run, history);
      if (history.length !== beforeSteering) progress?.reset('steering');
      if (run.stopRequested || this.hasPendingSteering(run)) continue;
      // Take one snapshot for both the hard budget and this request. A skill
      // activated by the preceding tool is visible immediately on the next step.
      const stalled = progress?.stalled === true;
      const reportOnly = stalled || (this.reserveFinalReport && tools.length > 0 && step > 0 && step === this.config.maxSteps - 1);
      const allowed = reportOnly ? [] : tools;
      const availableTools = reportOnly ? Object.freeze([]) : names;
      const rendered = this.instructions?.base?.(availableTools);
      const base = rendered?.text ?? this.config.systemPrompt;
      const sources: InstructionPart[] = [];
      const additional = await run.external.wait(this.instructions?.load({
        sessionId: run.sessionId, runId: run.runId, signal: run.abort.signal, step,
        availableTools, report: part => { sources.push(part); },
      }));
      if (run.stopRequested) {
        await this.finish(run, 'cancelled', null, null, 'cancelled_by_user');
        return;
      }
      // The snapshot has not been sent. Rebuild the same model step instead
      // of spending it, or even starting compaction, on obsolete instructions.
      if (this.hasPendingSteering(run)) continue;
      const promptHookBlock = run.promptHookContexts.length > 0
        ? `[Hook context]\n${run.promptHookContexts.join('\n')}`
        : '';
      const references = locations && !run.steeringIds.size && estimateTokens(locations.text) <= locationLimit
        ? locations : undefined;
      const extraParts = [additional, promptHookBlock, references?.text].filter((p): p is string => Boolean(p && p.trim() !== ''));
      const instructions = extraParts.length > 0
        ? `${base}\n\n${extraParts.join('\n\n')}`
        : base;
      // Capture exactly one snapshot of dynamic instruction and hook inputs.
      const tail: ModelMessage[] = run.toolHookContexts.length > 0
        ? [{ role: 'system', content: `[Hook context]\n${run.toolHookContexts.join('\n')}` }] : [];
      const input: StepInput = { base, instructions, promptHook: promptHookBlock, sources, tail, availableTools,
        ...(rendered ? { toolHints: rendered.toolHints } : {}),
        ...(references ? { references } : {}) };
      noteSources(this.diagnostics, { sessionId: run.sessionId, runId: run.runId, step, purpose: 'answer' }, input);
      const prepared = await this.ensureContextBudget(run, history, checkpoint, tools, input, requestStart, reportOnly, progress);
      // A correction can arrive while summarizing. Keep any committed cut
      // even when the rest of the pre-dispatch context has gone stale.
      checkpoint = prepared.checkpoint;
      if (run.stopRequested || this.hasPendingSteering(run)) continue;
      // Check authority after *all* compaction awaits, immediately before use.
      const checked = prepared.project();
      const budget = checked.budget;
      const messages = checked.messages;
      dispatched += 1;
      const turn = await this.consumeProvider(
        run,
        history.length,
        {
          model: this.config.model,
          instructions,
          messages,
          tools: allowed,
        },
        { step, budget, reportOnly, scoped: checked.scoped },
      );
      // A correction superseded an attempted call during retry backoff.
      // Rebuild instructions, permissions and context as a new model step.
      if (turn === null) continue;
      if (!reportOnly) this.calibration?.record(run.sessionId, checked.identity, history.length, turn.message, turn.callId,
        checked.raw, checked.tailTokens, turn.actual, checked.transientTokens);
      history.push(turn.message);

      if (turn.message.toolCalls.length === 0) {
        const { finishReason, content } = turn.message;
        // The terminal message and usage are already durable. An interrupted answer
        // is still useful for inspection, but must not trigger success hooks or retries.
        if (finishReason !== 'stop') {
          const error = new RuntimeError('INCOMPLETE_RESPONSE',
            'Assistant response did not finish normally (' + finishReason + ').',
            { finishReason, outputEmpty: content.trim().length === 0 });
          await this.finish(run, 'failed', serializeError(error), finishReason, 'incomplete_response');
          return;
        }
        if (reportOnly) {
          if (stalled && this.hasPendingSteering(run)) continue;
          const error = new RuntimeError('TOOL_LOOP_LIMIT',
            stalled ? 'Repeated unchanged reads led to a handoff. Completion is unverified.'
              : 'The last model step was reserved for a handoff. Completion is unverified.',
            { reportOnly: true, outputEmpty: content.trim().length === 0, ...(stalled ? { stalledReads: true } : {}) });
          await this.finish(run, 'failed', serializeError(error), finishReason, stalled ? 'read_stalled' : 'max_steps');
          return;
        }
        if (this.hasPendingSteering(run)) continue;
        if (await this.finish(run, 'completed', null, finishReason, 'completed')) return;
        continue;
      }

      // Reject even unsolicited calls on a closed step using normal validation
      // and durable error receipts. Never dispatch against the original tools.
      const batch = progress?.batch() ?? (this.readEvidence ? new ReadBatch() : undefined);
      const beforeHooks = run.toolHookContexts.length;
      await this.executeToolGroup(run, turn.message, allowed, history, existingToolCallIds, batch);
      if (batch) {
        if (run.toolHookContexts.length !== beforeHooks) batch.uncertain = true;
        progress?.accept(batch, turn.message.toolCalls.length);
      }
      if (stalled && !this.hasPendingSteering(run) && !run.stopRequested) {
        const error = new RuntimeError('TOOL_LOOP_LIMIT', 'Tools are unavailable during a read loop handoff.',
          { reportOnly: true, stalledReads: true });
        await this.finish(run, 'failed', serializeError(error), turn.message.finishReason, 'read_stalled');
        return;
      }
    }

    throw new RuntimeError(
      'TOOL_LOOP_LIMIT',
      `Run exceeded the configured limit of ${this.config.maxSteps} model steps`,
    );
  }

  /**
   * Hard context guard run before every provider call. It measures the
   * model-visible projection plus system instructions and tool schemas,
   * reserves output tokens plus a safety margin, and allows at most one
   * automatic compaction attempt. Failing to get under budget fails the run
   * instead of sending an oversized request.
   */
  private async ensureContextBudget(
    run: ActiveRun,
    history: readonly HistoryMessage[],
    checkpoint: CompactionCheckpoint | null,
    tools: readonly ToolDefinition[],
    input: StepInput,
    requestStart: number,
    reportOnly: boolean,
    progress?: ReadProgress,
  ): Promise<PreparedContext> {
    const { instructions, tail } = input;
    const tailTokens = estimateMessagesTokens(tail);
    const scope = { sessionId: run.sessionId, runId: run.runId, step: run.currentStep ?? null, purpose: 'answer' as const };
    const settings = {
      includeAllReasoning: tools.length > 0, imageTokensPerImage: this.imageTokensPerImage(),
      memoryTokens: input.sources.reduce((total, part) =>
        part.kind === 'memory' && part.text && instructions.includes(part.text) ? total + estimateTokens(part.text) : total, 0),
    };
    const currentAt = (cut: number) => activeRequest(history, requestStart, cut,
      this.summaryInputBudget(), this.preserveActiveRequest);
    const layout = (c: CompactionCheckpoint | null, continuation: readonly ModelMessage[]) => this.calibration
      ? inputIdentity(this.config.model, c?.checkpointId ?? null, instructions, tools, [...continuation, ...tail]) : '';
    const current = currentAt(checkpoint?.cutIndex ?? 0);
    const identity = layout(checkpoint, current.messages);
    const raw = this.measureContextBudget(history, checkpoint, tools, input, tailTokens, current.messages);
    const correction = this.calibration?.take(run.sessionId, identity, history, raw, tailTokens);
    const budget = correction ? { ...raw, projectionTokens: raw.projectionTokens + correction.correction,
      inputTokens: raw.inputTokens + correction.correction } : raw;
    // Preserve the ordinary compaction decision and its inputs. The guide
    // cannot start another summary or spend an extra answer step. Remeasure
    // the actual, tool-free projection without reusing a tool-call calibration.
    let inspection: ReadInspection | undefined;
    const complete = (
      at: CompactionCheckpoint | null, request: ActiveRequest, measured: ContextBudget, unadjusted: ContextBudget,
      continuation: readonly ModelMessage[], recent?: ReturnType<typeof recentReads>,
    ): BudgetedCall => {
      const stage = at === checkpoint ? 'before' : 'after';
      const sample = !reportOnly && stage === 'before' ? correction : null;
      const context = reportOnly ? { ...settings, includeAllReasoning: false } : settings;
      if (measured.inputTokens > measured.availableInputTokens) {
        noteBudget(this.diagnostics, scope, stage, measured, history, at, tail, context, sample, request, recent);
        throw this.budgetError('still_over', measured, { previousInputTokens: budget.inputTokens });
      }

      // Optional aids can use spare room but cannot trigger compaction or displace
      // a retained turn. Count every projected token, including a separate margin.
      const room = measured.availableInputTokens - measured.inputTokens;
      const visible = recent?.state === 'carried' ? recent.start : at?.cutIndex ?? 0;
      const guideCost = (content: string) => estimateMessagesTokens([{ role: 'system', content }]);
      const read = progress?.project(visible, text => guideCost(text) + 32 <= room, reportOnly);
      const progressCost = read?.guide ? guideCost(read.guide) : 0;
      const withReads = tools.some(t => t.name === 'read_file');
      const recall = this.contextEvidence !== 'off' && withReads && !reportOnly
        ? recallEvidence({ sessionId: run.sessionId, history, start: requestStart, visible, inspection,
          room: room - progressCost, available: measured.availableInputTokens,
          warn: stage === 'after' || run.currentStep === 0,
          suppressComparison: run.sourceComparisonCut === visible || !!read?.guide
            || !!read?.decision.readbacks?.length || read?.decision.state === 'repeat',
          blocked: run.stopRequested || this.hasPendingSteering(run) || !!run.steeringIds.size
            || request.state !== 'retained' && request.state !== 'carried',
          evidence: this.contextEvidence === 'recover' ? this.readEvidence : undefined })
        : undefined;
      const reminder = reportOnly && this.remindAfterTools && visible < history.length && history.at(-1)?.role === 'tool'
        ? closingReminder(room - progressCost) : undefined;
      const reserved = progressCost + (recall?.tokens ?? 0) + (reminder?.tokens ?? 0);
      const canReportWrites = this.writeReceiptPolicy === 'auto' || (reportOnly && this.writeReceiptPolicy === 'handoff');
      const confirmed = canReportWrites && !run.stopRequested && !this.hasPendingSteering(run)
        && (request.state === 'retained' || request.state === 'carried')
        ? progress?.writeNotice(visible, reportOnly, room - reserved) : undefined;
      const afterWrites = reserved + (confirmed?.tokens ?? 0);
      const priorReads = reportOnly && withReads && this.contextEvidence === 'recover'
        ? closingReadHistory({ sessionId: run.sessionId, history, start: requestStart, visible, inspection,
          room: room - afterWrites, evidence: this.readEvidence,
          blocked: run.stopRequested || this.hasPendingSteering(run) || !!run.steeringIds.size
            || request.state !== 'retained' && request.state !== 'carried' })
        : undefined;
      const extra = afterWrites + (priorReads?.tokens ?? 0);
      const notes: ModelMessage[] = [];
      if (read?.guide) notes.push({ role: 'system', content: read.guide });
      if (recall?.guide) {
        if (recall.state === 'lines') run.sourceComparisonCut = visible;
        notes.push({ role: 'system', content: recall.guide });
      }
      if (confirmed?.guide) notes.push({ role: 'system', content: confirmed.guide });
      if (priorReads?.guide) notes.push({ role: 'system', content: priorReads.guide });
      if (reminder?.message) notes.push(reminder.message);
      // Post-tool hooks keep the final slot and their original precedence.
      const actualTail = notes.length ? [...notes, ...tail] : tail;
      const add = (b: ContextBudget) => !extra ? b : { ...b, projectionTokens: b.projectionTokens + extra,
        inputTokens: b.inputTokens + extra };
      const final = add(measured);
      const messages = buildModelMessages(history, at, continuation);
      if (recall?.anchor) {
        const { position, original, projected } = recall.anchor;
        const slot = messages.length - history.length + position;
        if (messages[slot] !== original) throw new RuntimeError('INTERNAL', 'Read evidence projection is misaligned.');
        messages[slot] = projected;
      }
      messages.push(...actualTail);
      noteBudget(this.diagnostics, scope, stage, final, history, at, actualTail, context, sample,
        request, recent, read, recall, reminder, confirmed, priorReads);
      const scoped = recall?.state === 'lines' || recall?.state === 'locations' || priorReads?.state === 'included'
        || (recent?.state === 'carried' && this.readEvidence !== undefined);
      // The comparison key covers the stable projection (including hooks
      // and carried turns). Optional, fully measured material expires here.
      return { budget: final, raw: add(unadjusted), messages, scoped,
        tailTokens, transientTokens: extra,
        identity: reportOnly ? '' : at === checkpoint ? identity : layout(at, continuation) };
    };
    const close = (at: CompactionCheckpoint | null, request: ActiveRequest, recent?: ReturnType<typeof recentReads>) => {
      const final = forFinalReport(request, progress?.stalled);
      const continuation = recent?.state === 'carried'
        ? [...final.messages, ...history.slice(recent.start, recent.end)] : final.messages;
      const measured = this.measureContextBudget(history, at, [], input, tailTokens, continuation);
      return complete(at, final, measured, measured, continuation, recent);
    };
    if (budget.inputTokens <= budget.availableInputTokens) {
      return { checkpoint,
        project: () => reportOnly ? close(checkpoint, current) : complete(checkpoint, current, budget, raw, current.messages) };
    }
    noteBudget(this.diagnostics, scope, 'before', budget, history, checkpoint, tail, settings, correction, current);

    const availableProjectionTokens =
      budget.availableInputTokens - budget.instructionTokens - budget.toolTokens - tailTokens;
    if (availableProjectionTokens <= 0) {
      throw this.budgetError('no_projection_budget', budget, {});
    }
    // Keep roughly half of the remaining projection budget for the retained
    // tail and leave the rest to the summary itself. The exact after-size is
    // measured below; a summary that is still too large fails cleanly.
    const maxRetainedTokens = Math.max(0, Math.floor(availableProjectionTokens / 2));
    const next = await this.autoCompact(
      run,
      history,
      checkpoint,
      tools,
      budget,
      maxRetainedTokens,
      currentAt,
    );
    const resumed = currentAt(next.cutIndex);
    const base = this.measureContextBudget(history, next, tools, input, tailTokens, resumed.messages);
    // Check host authority synchronously in the final projection, after all
    // compaction and budget awaits. Withhold the entire group on any gap.
    const project = () => {
      const evidence = this.readEvidence;
      const currentSources = evidence && (() => {
        inspection = evidence.index.inspect(run.sessionId, history, evidence.authorize);
        return inspection.sources;
      });
      const recent = this.preserveRecentReads && resumed.state === 'carried' && tools.some(t => t.name === 'read_file')
        ? recentReads(history, requestStart, next.cutIndex, base.availableInputTokens - base.inputTokens, currentSources) : undefined;
      if (reportOnly) return close(next, resumed, recent);
      const continuation = recent?.state === 'carried'
        ? [...resumed.messages, ...history.slice(recent.start, recent.end)] : resumed.messages;
      // This continuation is never journalled and is deliberately excluded from
      // subsequent steps. Include it in the calibration identity for that reason.
      const after = continuation === resumed.messages ? base
        : this.measureContextBudget(history, next, tools, input, tailTokens, continuation);
      return complete(next, resumed, after, after, continuation, recent);
    };
    return { checkpoint: next, project };
  }

  /** Zero unless the provider declares image input for the selected model. */
  private imageTokensPerImage(): number {
    return providerImageTokensPerImage(this.provider.capabilities, this.config.model);
  }

  private measureContextBudget(
    history: readonly HistoryMessage[],
    checkpoint: CompactionCheckpoint | null,
    tools: readonly ToolDefinition[],
    input: StepInput,
    tailTokens: number,
    continuation: readonly ModelMessage[],
  ): ContextBudget {
    const projection = buildModelMessages(history, checkpoint, continuation);
    const includeAllReasoning = tools.length > 0;
    // Post-tool notes are real messages, outside the history slice that a summary can shrink.
    const projectionTokens = tailTokens + estimateMessagesTokens(projection, {
      includeAllReasoning,
      imageTokensPerImage: this.imageTokensPerImage(),
    });
    const instructionTokens = estimateTokens(input.instructions);
    const baseSystemTokens = estimateTokens(input.base);
    const additionalInstructionTokens = Math.max(0, instructionTokens - baseSystemTokens);
    const toolTokens = estimateToolDefinitionsTokens(tools);
    const inputTokens = projectionTokens + instructionTokens + toolTokens;
    const availableInputTokens =
      this.config.contextWindowTokens
      - this.config.reservedOutputTokens
      - this.config.contextSafetyMarginTokens;
    return {
      projectionTokens,
      instructionTokens,
      baseSystemTokens,
      additionalInstructionTokens,
      toolTokens,
      inputTokens,
      availableInputTokens,
      contextWindowTokens: this.config.contextWindowTokens,
      reservedOutputTokens: this.config.reservedOutputTokens,
      safetyMarginTokens: this.config.contextSafetyMarginTokens,
    };
  }

  private async autoCompact(
    run: ActiveRun,
    history: readonly HistoryMessage[],
    checkpoint: CompactionCheckpoint | null,
    tools: readonly ToolDefinition[],
    budget: ContextBudget,
    maxRetainedTokens: number,
    currentAt: (cut: number) => ActiveRequest,
  ): Promise<CompactionCheckpoint> {
    if (run.stopRequested) {
      throw new RuntimeError('INTERNAL', 'Run cancelled before automatic compaction');
    }
    const compactionId = this.ids.compactionId();
    const state = this.createAutoCompactionState(run, compactionId);
    const selected = planCompaction(history, checkpoint, this.config.compaction, {
      allowEmptyTail: true,
      maxRetainedTokens,
      includeAllReasoning: tools.length > 0,
      imageTokensPerImage: this.imageTokensPerImage(),
    });

    // Compare the actual projection on both sides of the cut. A carried
    // instruction is not an extra history record or another user submission.
    const resumeTokens = selected.ok ? currentAt(selected.cutIndex).tokens : 0;
    const plan = !selected.ok ? selected : {
      ...selected,
      estimatedTokensBefore: selected.estimatedTokensBefore + currentAt(checkpoint?.cutIndex ?? 0).tokens,
      estimatedTokensAfterSummaryPlaceholder: selected.estimatedTokensAfterSummaryPlaceholder + resumeTokens,
      estimatedSuffixTokens: selected.estimatedSuffixTokens + resumeTokens,
    };
    notePlan(this.diagnostics, this.summaryScope(state), plan, checkpoint, history.length, maxRetainedTokens);
    if (!plan.ok) {
      await this.emitCompactionEvent(state, {
        ...this.compactionEventBase(state),
        type: 'compaction.skipped',
        compactionId,
        reason: plan.reason,
      });
      throw this.budgetError('compaction_unavailable', budget, {
        compactionId,
        planReason: plan.reason,
      });
    }

    if (this.hooks?.beforeCompact !== undefined) {
      const gate = await run.external.wait(this.hooks.beforeCompact({
        sessionId: run.sessionId,
        runId: run.runId,
        compactionId,
        trigger: 'auto_budget',
        durableMessages: history.length,
        estimatedTokens: plan.estimatedTokensBefore,
        signal: run.abort.signal,
      }));
      if (run.stopRequested) {
        throw new RuntimeError('INTERNAL', 'Run cancelled during PreCompact hook');
      }
      if (gate.decision === 'block') {
        await this.emitCompactionEvent(state, {
          ...this.compactionEventBase(state),
          type: 'compaction.skipped',
          compactionId,
          reason: 'hook_blocked',
        });
        await run.external.optional(() => this.hooks?.afterCompact?.({
          sessionId: run.sessionId,
          runId: run.runId,
          compactionId,
          trigger: 'auto_budget',
          status: 'skipped',
          skipReason: 'hook_blocked',
          reason: gate.reason ?? null,
          signal: run.abort.signal,
        }), undefined);
        throw this.budgetError('hook_blocked', budget, {
          compactionId,
          reason: gate.reason ?? 'Blocked by PreCompact hook',
        });
      }
    }

    await this.emitCompactionEvent(state, {
      ...this.compactionEventBase(state),
      type: 'compaction.started',
      compactionId,
      durableMessages: history.length,
      estimatedTokens: plan.estimatedTokensBefore,
      trigger: 'auto_budget',
      budget,
    });

    let summary: string;
    try {
      summary = await run.external.wait(this.summarizeForCompaction(state, plan));
    } catch (error) {
      if (run.stopRequested) {
        await this.emitAutoCompactionCancelled(state);
        throw new RuntimeError('INTERNAL', 'Run cancelled during automatic compaction');
      }
      const serialized = serializeError(error);
      const outcomeUnknown = serialized.details?.['providerOutcome'] === 'unknown';
      const summaryDetails = {
        compactionId,
        summaryCode: serialized.code,
        ...(outcomeUnknown ? { providerOutcome: 'unknown' } : {}),
      };
      try {
        await this.emitCompactionEvent(state, {
          ...this.compactionEventBase(state),
          type: 'compaction.failed',
          compactionId,
          reason: serialized.message,
          error: serialized,
        });
      } catch (journalError) {
        if (!(journalError instanceof RuntimeError && journalError.code === 'STORE_FAILURE')) throw journalError;
        // The write may have committed. Preserve both failures on the run without
        // replaying the event or forwarding the store's raw error message.
        throw new RuntimeError(
          'STORE_FAILURE',
          '自动压缩失败，已保留原上下文。无法确认失败记录是否已保存。'
            + (outcomeUnknown ? '摘要请求结果未确认，可能已产生费用。请先核对用量，再决定是否手动重试。' : ''),
          summaryDetails,
        );
      }
      const summaryBudget =
        error instanceof RuntimeError && error.code === 'CONTEXT_BUDGET_EXCEEDED';
      throw this.budgetError(summaryBudget ? 'summary_budget' : 'summary_failed', budget, {
        ...summaryDetails,
        summaryMessage: serialized.message,
      });
    }

    if (run.stopRequested) {
      await this.emitAutoCompactionCancelled(state);
      throw new RuntimeError('INTERNAL', 'Run cancelled during automatic compaction');
    }

    if (summary.trim() === '') {
      await this.emitCompactionEvent(state, {
        ...this.compactionEventBase(state),
        type: 'compaction.skipped',
        compactionId,
        reason: 'empty_summary',
      });
      throw this.budgetError('empty_summary', budget, { compactionId });
    }

    const estimatedTokensAfter = this.measureCompaction(state, plan, summary);
    if (estimatedTokensAfter >= plan.estimatedTokensBefore) {
      await this.emitCompactionEvent(state, {
        ...this.compactionEventBase(state),
        type: 'compaction.skipped',
        compactionId,
        reason: 'no_shrink',
      });
      throw this.budgetError('no_shrink', budget, {
        compactionId,
        estimatedTokensBefore: plan.estimatedTokensBefore,
        estimatedTokensAfter,
      });
    }

    const nextCheckpoint: CompactionCheckpoint = {
      checkpointId: this.ids.checkpointId(),
      sessionId: run.sessionId,
      summary,
      cutIndex: plan.cutIndex,
      coveredMessages: plan.cutIndex,
      createdAt: this.clock.now(),
      estimatedTokensBefore: plan.estimatedTokensBefore,
      estimatedTokensAfter,
    };

    await this.commitCheckpoint(state, nextCheckpoint, checkpoint);
    await run.external.optional(() => this.hooks?.afterCompact?.({
      sessionId: run.sessionId,
      runId: run.runId,
      compactionId,
      trigger: 'auto_budget',
      status: 'completed',
      checkpoint: { ...nextCheckpoint },
      signal: run.abort.signal,
    }), undefined);
    await run.external.optional(() => this.hooks?.onNotification?.({
      sessionId: run.sessionId,
      runId: run.runId,
      kind: 'compaction.completed',
      message: `Compacted ${nextCheckpoint.estimatedTokensBefore} -> ${nextCheckpoint.estimatedTokensAfter} tokens.`,
    }), undefined);
    return nextCheckpoint;
  }

  private createAutoCompactionState(
    run: ActiveRun,
    compactionId: string,
  ): CompactionEventState {
    return {
      compactionId,
      sessionId: run.sessionId,
      triggerRunId: run.runId,
      triggerStep: run.currentStep ?? null,
      requestId: `auto:${run.runId}`,
      // The run's controller is the single cancellation owner: cancelling the
      // run aborts the summary call as well.
      abort: run.abort,
      eventCounter: 0,
      terminal: false,
    };
  }

  private async emitAutoCompactionCancelled(state: CompactionEventState): Promise<void> {
    await this.emitCompactionEvent(state, {
      ...this.compactionEventBase(state),
      type: 'compaction.cancelled',
      compactionId: state.compactionId,
    });
  }

  private budgetError(
    reason: string,
    budget: ContextBudget,
    extra: JsonObject,
  ): RuntimeError {
    // The terminal run error may be all the user sees after reconnecting.
    const message = extra['providerOutcome'] === 'unknown' && typeof extra['summaryMessage'] === 'string'
      ? '自动压缩失败，已保留原上下文。' + extra['summaryMessage']
      : `Context budget exceeded and automatic compaction did not produce a sendable projection (${reason})`;
    return new RuntimeError(
      'CONTEXT_BUDGET_EXCEEDED', message,
      {
        reason,
        contextWindowTokens: budget.contextWindowTokens,
        reservedOutputTokens: budget.reservedOutputTokens,
        safetyMarginTokens: budget.safetyMarginTokens,
        availableInputTokens: budget.availableInputTokens,
        inputTokens: budget.inputTokens,
        projectionTokens: budget.projectionTokens,
        instructionTokens: budget.instructionTokens,
        toolTokens: budget.toolTokens,
        ...extra,
      },
    );
  }

  private async consumeProvider(
    run: ActiveRun,
    historyLength: number,
    request: ProviderRequest,
    telemetry: { readonly step: number; readonly budget: ContextBudget; readonly reportOnly: boolean; readonly scoped: boolean },
  ): Promise<{ readonly message: AssistantMessage; readonly callId: string; readonly actual: number | null } | null> {
    const modelCallId = randomUUID();
    run.currentCallId = modelCallId;
    for (let attempt = 0; ; attempt += 1) {
      if (run.stopRequested || run.abort.signal.aborted) throw new RuntimeError('INTERNAL', 'Run cancelled');
      if (attempt > 0 && this.hasPendingSteering(run)) return null;
      const startedAt = this.clock.now();
      let terminal: AssistantMessage | null = null;
      const reports = new UsageReports();
      let responseStarted = false;
      const iterator = observeModel(this.diagnostics, {
        sessionId: run.sessionId, runId: run.runId, step: telemetry.step, purpose: 'answer',
        modelCallId, attemptIndex: attempt, reserve: telemetry.budget.availableInputTokens,
      }, this.provider, request, run.abort.signal)[Symbol.asyncIterator]();

      try {
        while (true) {
          const next = await run.external.wait(iterator.next());
          if (run.stopRequested) throw new RuntimeError('INTERNAL', 'Run cancelled');
          if (next.done) break;
          const event = next.value;
          if (terminal !== null) {
            throw new ProviderError('provider_protocol', 'Provider emitted an event after its terminal turn');
          }
          // An adapter may emit usage or a complete turn without any prior
          // deltas. Even an error while draining that stream cannot undo it.
          responseStarted = true;
          switch (event.type) {
            case 'content':
              if (event.delta.length > 0) {
                await this.appendRunEvent(run, {
                  ...this.runEventBase(run),
                  type: 'assistant.delta',
                  channel: 'content',
                  text: event.delta,
                });
              }
              break;
            case 'reasoning':
              if (event.delta.length > 0) {
                await this.appendRunEvent(run, {
                  ...this.runEventBase(run),
                  type: 'assistant.delta',
                  channel: 'reasoning',
                  text: event.delta,
                });
              }
              break;
            case 'tool_call_delta':
              break;
            case 'usage':
              reports.add(event.usage);
              break;
            case 'turn':
              terminal = assertAssistantMessage(event.message);
              if (event.usage !== null) reports.add(event.usage);
              break;
          }
        }
      } catch (error) {
        try { await run.external.wait(iterator.return?.()); }
        catch { /* Preserve the original stream error. */ }
        // A later attempt could fall outside a short-lived source grant.
        const canRetry = !telemetry.scoped && !telemetry.reportOnly && !responseStarted
          && !run.stopRequested
          && !run.abort.signal.aborted
          && attempt < run.maxProviderRetries
          && error instanceof ProviderError
          && error.retriable;
        if (canRetry) {
          if (this.hasPendingSteering(run)) return null;
          const baseDelay = Math.min(8_000, 400 * (2 ** attempt));
          const jitter = Math.floor(Math.random() * 250);
          const delayMs = baseDelay + jitter;
          await this.appendRunEvent(run, {
            ...this.runEventBase(run),
            type: 'provider.retrying',
            attempt: attempt + 1,
            maxAttempts: run.maxProviderRetries,
            delayMs,
            reason: error.message,
          });
          await sleepWithAbort(delayMs, run.abort.signal);
          continue;
        }
        throw error;
      }

      if (run.stopRequested) throw new RuntimeError('INTERNAL', 'Run cancelled');
      if (terminal === null) {
        throw new ProviderError('provider_protocol', 'Provider stream ended without a terminal turn');
      }

      const latencyMs = Math.max(0, this.clock.now() - startedAt);
      const usage = reports.value;
      try {
        await this.appendRunEvent(run, {
          ...this.runEventBase(run),
          type: 'message.assistant',
          model: this.config.model,
          providerId: this.provider.id,
          step: telemetry.step,
          latencyMs,
          budget: telemetry.budget,
          message: terminal,
          usage,
        });
      } catch (error) {
        // If the proposal might be durable, only recovery can safely close
        // its orphan calls. Never dispatch tools on an unacknowledged turn.
        if (terminal.toolCalls.length > 0 && await this.messageWriteState(run, historyLength, terminal) !== 'absent') {
          run.unclosedToolGroup = true;
        }
        throw error;
      }
      return { message: terminal, callId: modelCallId, actual: usablePromptCount(usage) };
    }
  }

  private toolObservation(run: ActiveRun, parent: string | null = null) {
    return new ToolObservation(this.diagnostics, {
      sessionId: run.sessionId, runId: run.runId, step: run.currentStep ?? null,
      ...(run.currentCallId ? { modelCallId: run.currentCallId } : {}),
    }, parent);
  }

  /** Direct calls and Code Mode children share a gate. A trusted hook can
   * override an approval prompt, never the input schema or a policy denial. */
  private async admitTool(
    run: ActiveRun,
    item: ValidatedToolCall,
    timing: ToolObservation,
    signal: AbortSignal,
    parentToolCallId: string | null,
    onHookChange?: () => void,
  ): Promise<ToolAdmission> {
    const { call, definition } = item;
    const stopped = () => signal.aborted || run.stopRequested || run.terminal || this.hasPendingSteering(run);
    const reject = (content: string): ToolAdmission => ({ item, result: { content, isError: true } });
    if (stopped()) return this.cancelTool(run, item, timing);

    let effectiveInput = item.input;
    let hookPerm: 'allow' | 'deny' | 'ask' | undefined;
    if (this.hooks?.beforeToolUse !== undefined) {
      const gate = await run.external.wait(this.hooks.beforeToolUse({
        sessionId: run.sessionId, runId: run.runId, toolCallId: call.id,
        parentToolCallId, toolName: call.name, input: structuredClone(item.input), signal,
      }));
      if (gate.updatedInput !== undefined || gate.additionalContext || gate.permissionDecision) onHookChange?.();
      hookPerm = gate.permissionDecision;
      timing.decision(call, 'pre_hook', gate.decision, {
        changed: gate.updatedInput !== undefined,
        input: gate.updatedInput === undefined ? effectiveInput : gate.updatedInput,
        extraChars: gate.additionalContext?.length ?? 0,
      });
      if (stopped()) return this.cancelTool(run, item, timing);
      this.addHookContext(run, gate.additionalContext);
      if (gate.decision === 'block' || hookPerm === 'deny') {
        timing.decision(call, 'permission', 'deny', { source: 'hook' });
        return reject('Tool execution blocked by hook: ' + (gate.reason?.trim() || 'Blocked by PreToolUse hook.'));
      }
      if (gate.updatedInput !== undefined) {
        const checked = checkedHookInput(definition, gate.updatedInput);
        timing.decision(call, 'validate', 'reason' in checked ? 'rejected' : 'valid', { source: 'hook' });
        if ('reason' in checked) return reject('Tool call rejected after PreToolUse hook: ' + checked.reason);
        effectiveInput = checked.input;
      }
    }

    const policy = this.permissions
      ? await run.external.wait(this.permissions.evaluate({
          sessionId: run.sessionId, runId: run.runId, toolCallId: call.id, toolName: call.name,
          input: effectiveInput, definitionRequiresApproval: definition.requiresApproval,
        }))
      : undefined;
    if (policy?.kind === 'deny') {
      timing.decision(call, 'permission', 'deny', { source: 'policy' });
      return reject('Tool execution denied by permission policy: ' + policy.reason);
    }
    // A policy may reserve this decision to the user even when a trusted hook allows it.
    const userOnly = policy?.kind === 'ask' && policy.userOnly === true;
    const permission = userOnly ? 'ask' : hookPerm ?? policy?.kind ?? (definition.requiresApproval ? 'ask' : 'allow');
    timing.decision(call, 'permission', permission, {
      source: !userOnly && hookPerm ? 'hook' : this.permissions ? 'policy' : 'definition',
    });
    if (stopped()) return this.cancelTool(run, item, timing);
    try {
      const prepared = await run.external.wait(this.tools.prepare(call, effectiveInput));
      if (prepared.call.id !== call.id || prepared.call.name !== call.name) {
        throw new Error('ToolRegistry.prepare returned a different tool call');
      }
      timing.decision(call, 'prepare', 'ready', { input: prepared.input });
      if (stopped()) return this.cancelTool(run, item, timing);
      return { item, effectiveInput, prepared, ask: permission === 'ask', allowedByHook: !userOnly && hookPerm === 'allow' };
    } catch (error) {
      timing.decision(call, 'prepare', 'rejected');
      return reject('Tool call was rejected before execution: ' + messageOf(error));
    }
  }

  private cancelTool(run: ActiveRun, item: ValidatedToolCall, timing: ToolObservation) {
    const superseded = this.hasPendingSteering(run);
    timing.decision(item.call, 'admission', superseded ? 'superseded' : 'cancelled');
    return { item, result: {
      content: superseded
        ? 'Tool execution superseded by new user instructions before start.'
        : 'Tool execution cancelled before start.',
      isError: true,
    } };
  }

  private async executeToolGroup(
    run: ActiveRun,
    assistant: AssistantMessage,
    tools: readonly ToolDefinition[],
    history: HistoryMessage[],
    existingToolCallIds: Set<string>,
    reads?: ReadBatch,
  ): Promise<void> {
    const timing = this.toolObservation(run);
    const proposal = history.length - 1;
    const excluded = new Set<ToolCall>();
    const validation = validateToolCalls(assistant.toolCalls, tools, existingToolCallIds);
    for (const call of assistant.toolCalls) {
      timing.decision(call, 'validate', validation.fatal ? 'fatal' : validation.invalid.has(call.id) ? 'rejected' : 'valid');
    }
    for (const call of assistant.toolCalls) existingToolCallIds.add(call.id);

    const closed = new Set<ToolCall>();
    const dispatched = new Set<ToolCall>();
    const progress = new Map<ToolCall, Promise<void>>();
    const close = async (call: ToolCall, result: ToolResult): Promise<void> => {
      // Drain admitted chunks even when a sibling's journal failure prevents
      // this receipt. Never let pending progress outlive the run.
      const writes = progress.get(call);
      if (writes) await writes;
      if (closed.has(call) || run.unclosedToolGroup) return;
      closed.add(call);
      if (run.terminal) return;
      const message: ToolMessage = {
        role: 'tool',
        toolCallId: call.id,
        content: result.content,
        isError: result.isError,
        ...(result.contentBlocks === undefined ? {} : { contentBlocks: result.contentBlocks }),
        ...(result.structuredContent === undefined
          ? {}
          : { structuredContent: result.structuredContent }),
      };
      const event: RuntimeEvent = {
        ...this.runEventBase(run),
        type: 'tool.finished',
        toolName: call.name,
        message,
      };
      let stored: StoredRuntimeEvent | undefined;
      try {
        stored = await this.appendRunEvent(run, event);
      } catch (error) {
        // A failed acknowledgement does not tell us whether the result is
        // durable. Repair only a proven absence at this exact message offset.
        // Never replay the tool or convert a journal failure into run success.
        try {
          const state = await this.messageWriteState(run, history.length, message);
          if (state === 'absent') {
            const repaired = await this.appendRunEvent(run, event);
            if (!repaired) throw new Error('Run ended before the result could be recorded.');
            timing.delivered(call, repaired.seq);
          } else if (state !== 'persisted') {
            throw new Error('Unexpected message at the pending tool result offset.');
          }
          history.push(message);
        } catch {
          run.unclosedToolGroup = true;
        }
        throw error;
      }
      timing.delivered(call, stored?.seq);
      if (!run.terminal) {
        reads?.delivered(call, message, history.length);
        if (this.readEvidence && reads && call.name === 'read_file') {
          this.readEvidence.index.record(run.sessionId, proposal, history.length, call, message, reads.snapshot(call),
            !excluded.has(call) && !run.stopRequested && !this.hasPendingSteering(run));
        }
        history.push(message);
      }
    };

    const executePreparedItem = async (
      entry: ReadyTool,
      approvalId: string | null,
      batch?: string,
    ): Promise<ToolResult> => {
      const { item, effectiveInput, prepared } = entry;
      await this.appendRunEvent(run, {
        ...this.runEventBase(run),
        type: 'tool.started',
        toolCallId: item.call.id,
        toolName: item.call.name,
        input: effectiveInput,
        approvalId,
      });
      // The journal may yield or synchronously notify a subscriber that stops
      // the run. A committed intent does not authorize a now-stale dispatch.
      if (superseded()) return cancelled(item).result;
      const denied = this.recheckPermission(run, item, effectiveInput, approvalId !== null, entry.allowedByHook);
      if (denied) return { content: denied, isError: true };

      let result: ToolResult;
      let subcallSequence = 0;
      let callbacksClosed = false;
      let childPersistenceFailure: RuntimeError | null = null;
      const childAbort = new AbortController();
      const children = new Set<Promise<ToolResult>>();
      timing.start(prepared, effectiveInput, approvalId, batch);
      reads?.executing(item.call, effectiveInput, prepared);
      const observer = timing.fileRead(item.call);
      const onRead = reads ? reads.tap(item.call, observer) : observer;
      if (reads && approvalId !== null && item.call.name !== 'write_file') {
        reads.uncertain = true;
        excluded.add(item.call);
      }
      try {
        dispatched.add(item.call);
        result = await run.external.wait(this.tools.execute(prepared, {
          runId: run.runId,
          sessionId: run.sessionId,
          toolCallId: item.call.id,
          signal: run.abort.signal,
          onFileRead: onRead && (snapshot => {
            if (!callbacksClosed && !run.stopRequested && !run.terminal) onRead(snapshot);
          }),
          onProgress: chunk => {
            if (callbacksClosed || run.stopRequested || run.terminal || !chunk.text) return;
            const event: RuntimeEvent = {
              ...this.runEventBase(run),
              type: 'tool.progress',
              toolCallId: item.call.id,
              toolName: item.call.name,
              stream: chunk.stream ?? 'stdout',
              text: chunk.text.length > 8192 ? chunk.text.slice(0, 8192) : chunk.text,
            };
            // Adapters emit synchronously; the store is allowed to yield.
            // Serialize only this call's writes. Progress stays best-effort.
            const preceding = progress.get(item.call) ?? Promise.resolve();
            progress.set(item.call, preceding.then(async () => {
              try { await this.appendRunEvent(run, event); }
              catch {
                observe(this.diagnostics, { sessionId: run.sessionId, runId: run.runId }, 'capture.gap',
                  () => ({ reason: 'progress_persistence', lostKind: event.type }));
              }
            }));
          },
          invokeTool: (name, input, options) => {
            excluded.add(item.call);
            if (reads) reads.uncertain = true;
            if (callbacksClosed || childPersistenceFailure !== null || run.stopRequested || run.terminal || this.hasPendingSteering(run)) {
              return Promise.reject(new Error('Parent tool is no longer accepting calls.'));
            }
            subcallSequence += 1;
            if (subcallSequence > 64) return Promise.reject(new Error('Programmatic tool call limit exceeded (64).'));
            let childId = `${item.call.id}:sub:${subcallSequence}`;
            while (existingToolCallIds.has(childId)) childId += ':child';
            existingToolCallIds.add(childId);
            const childSignal = options?.signal === undefined ? childAbort.signal : AbortSignal.any([childAbort.signal, options.signal]);
            const child = this.executeSubcall(run, item.call.id, childId, name, input, tools, childSignal);
            children.add(child);
            void child.then(() => children.delete(child), error => {
              children.delete(child);
              if (error instanceof RuntimeError && error.code === 'STORE_FAILURE') {
                childPersistenceFailure = error;
                childAbort.abort();
              }
            });
            return child;
          },
        }));
        timing.returned(item.call, result, run.abort.signal.aborted);
      } catch (error) {
        if (!run.external.interruptedWith(error)) timing.returned(item.call, null, run.abort.signal.aborted || isAbortError(error));
        if (run.stopRequested || isAbortError(error)) {
          result = {
            content:
              'Tool execution was cancelled; any partial external effect is unknown and is not rolled back.',
            isError: true,
          };
        } else {
          result = { content: `Tool execution failed: ${messageOf(error)}`, isError: true };
        }
      } finally {
        callbacksClosed = true;
        await Promise.allSettled([...children]);
      }

      if (childPersistenceFailure !== null) throw childPersistenceFailure;

      if (!run.stopRequested) {
        try {
          result = normalizeToolResult(item.call.name, result);
        } catch (error) {
          result = { content: messageOf(error), isError: true };
        }
      }

      if (run.stopRequested) {
        result = {
          content:
            'Tool execution was cancelled; any partial external effect is unknown and is not rolled back.',
          isError: true,
        };
      } else if (this.hooks?.afterToolUse !== undefined && !run.terminal) {
        const post = await run.external.optional<PostToolHookDecision>(() => this.hooks?.afterToolUse?.({
          sessionId: run.sessionId,
          runId: run.runId,
          toolCallId: item.call.id,
          parentToolCallId: null,
          toolName: item.call.name,
          input: effectiveInput,
          result,
          signal: run.abort.signal,
        }) ?? {}, {});
        timing.decision(item.call, 'post_hook', 'processed', {
          feedback: !!post.feedback, extraChars: post.additionalContext?.length ?? 0,
        });
        this.addHookContext(run, post.additionalContext);
        if (post.additionalContext || post.feedback) excluded.add(item.call);
        if (typeof post.feedback === 'string' && post.feedback.trim() !== '') {
          if (reads) reads.uncertain = true;
          result = {
            ...result,
            content: `${result.content}\n\n[Hook feedback] ${post.feedback.trim().slice(0, 2048)}`,
          };
        }
      }
      timing.ready(item.call);
      return result;
    };

    const superseded = () => run.stopRequested || run.terminal || this.hasPendingSteering(run);
    const cancelled = (item: ValidatedToolCall) => this.cancelTool(run, item, timing);

    // Admit each proposal exactly once. A prompt closes the preceding batch
    // without replaying PreToolUse, policy checks or prepare on any member.
    const admit = (item: ValidatedToolCall) =>
      this.admitTool(run, item, timing, run.abort.signal, null, () => excluded.add(item.call));

    const execute = async (entry: ToolAdmission, batchId?: string): Promise<ToolResult> => {
      if ('result' in entry) return entry.result;
      const { item, effectiveInput, ask } = entry;
      let approvalId: string | null = null;
      if (ask) {
        const approval = await this.requestApproval(run, item, effectiveInput);
        approvalId = approval.approvalId;
        if (approval.decision === 'cancelled') {
          return { content: approval.reason ?? 'Tool execution cancelled while awaiting approval.', isError: true };
        }
        if (approval.decision === 'denied') {
          return {
            content: approval.reason ? 'Tool execution denied by the user: ' + approval.reason : 'Tool execution denied by the user.',
            isError: true,
          };
        }
      }
      if (superseded()) return cancelled(item).result;
      return executePreparedItem(entry, approvalId, batchId);
    };

    const queue: ToolAdmission[] = [];
    const drain = async (): Promise<void> => {
      if (!queue.length) return;
      const batch = queue.splice(0);
      const batchId = batch.length > 1 ? randomUUID() : undefined;
      // Await all children even on a journal failure. A concurrent sibling
      // must not be mistaken for an unstarted tool by the abort cleanup.
      const results = await Promise.allSettled(batch.map(entry => execute(entry, batchId)));
      let failure: PromiseRejectedResult | undefined;
      for (const [index, settled] of results.entries()) {
        if (settled.status === 'rejected') {
          failure ??= settled;
          continue;
        }
        try {
          await close(batch[index]!.item.call, settled.value);
        } catch (reason) {
          failure ??= { status: 'rejected', reason };
        }
      }
      if (failure) throw failure.reason;
    };
    try {
      if (validation.fatal !== null) throw validation.fatal;
      for (const call of assistant.toolCalls) {
        const reason = validation.invalid.get(call.id);
        if (reason !== undefined) {
          await close(call, {
            content: `Tool call was rejected before execution: ${reason}`,
            isError: true,
          });
        }
      }
      for (const item of validation.valid) {
        const parallel = item.definition.concurrency === 'read_only_parallel';
        if (!parallel) await drain();
        const entry = await admit(item);
        if (!parallel || ('ask' in entry && entry.ask)) {
          await drain();
          await close(item.call, await execute(entry));
        } else {
          queue.push(entry);
          if (queue.length === 8) await drain();
        }
      }
      await drain();
    } finally {
      if (!run.terminal) {
        for (const call of assistant.toolCalls) {
          if (!closed.has(call)) {
            try {
              await close(call, {
                content: dispatched.has(call)
                  ? 'Tool execution was interrupted. External effects are unknown and are not rolled back.'
                  : 'Tool call was not executed because the run aborted.',
                isError: true,
              });
            } catch {
              // Storage is already failing; the adapter's recovery path must
              // close any remaining dangling tool calls at next startup.
            }
          }
        }
      }
    }
  }

  private async executeSubcall(
    run: ActiveRun,
    parentToolCallId: string,
    childId: string,
    name: string,
    input: import('./domain/json.js').JsonValue,
    tools: readonly ToolDefinition[],
    childSignal?: AbortSignal,
  ): Promise<ToolResult> {
    const signal = childSignal === undefined ? run.abort.signal : AbortSignal.any([run.abort.signal, childSignal]);
    const call: ToolCall = { id: childId, name, argumentsJson: JSON.stringify(input) };
    const timing = this.toolObservation(run, parentToolCallId);
    timing.decision(call, 'propose', 'child', { input });
    const finish = async (result: ToolResult): Promise<ToolResult> => {
      const normalized = normalizeToolResult(name, result);
      timing.ready(call);
      const stored = await this.appendRunEvent(run, {
        ...this.runEventBase(run), type: 'tool.subcall.finished', parentToolCallId, toolName: name,
        message: { role: 'tool', toolCallId: call.id, ...normalized },
      });
      timing.delivered(call, stored?.seq);
      return normalized;
    };
    if (name === 'run_code') return finish({ content: 'Recursive run_code calls are not allowed.', isError: true });
    if (call.argumentsJson.length > 1_048_576) return finish({ content: 'Programmatic tool arguments exceed 1 MiB.', isError: true });
    const checked = validateToolCalls([call], tools, new Set());
    if (checked.fatal !== null) throw checked.fatal;
    const item = checked.valid[0];
    timing.decision(call, 'validate', item ? 'valid' : 'rejected');
    if (item === undefined) return finish({ content: checked.invalid.get(call.id) ?? 'Invalid programmatic tool call.', isError: true });
    const entry = await this.admitTool(run, item, timing, signal, parentToolCallId);
    if ('result' in entry) return finish(entry.result);
    const { effectiveInput, prepared, ask } = entry;
    let approvalId: string | null = null;
    if (ask && !signal.aborted && !run.stopRequested) {
      const approval = await this.requestApproval(run, item, effectiveInput, signal);
      approvalId = approval.approvalId;
      if (approval.decision === 'cancelled' && approval.reason) return finish({ content: approval.reason, isError: true });
      if (approval.decision !== 'approved') return finish({ content: `Tool execution ${approval.decision} by the user or execution cancellation.`, isError: true });
    }
    if (signal.aborted || run.stopRequested || run.terminal || this.hasPendingSteering(run)) return finish({ content: 'Programmatic tool call cancelled or superseded before execution.', isError: true });
    await this.appendRunEvent(run, {
      ...this.runEventBase(run), type: 'tool.subcall.started', parentToolCallId,
      toolCallId: call.id, toolName: name, input: effectiveInput, approvalId,
    });
    if (signal.aborted || run.stopRequested || run.terminal || this.hasPendingSteering(run)) {
      timing.decision(call, 'admission', this.hasPendingSteering(run) ? 'superseded' : 'cancelled');
      return finish({ content: 'Programmatic tool call cancelled or superseded before execution.', isError: true });
    }
    const denied = this.recheckPermission(run, item, effectiveInput, approvalId !== null, entry.allowedByHook);
    if (denied) return finish({ content: denied, isError: true });
    let result: ToolResult;
    timing.start(prepared, effectiveInput, approvalId);
    try {
      result = await run.external.wait(this.tools.execute(prepared, {
        runId: run.runId, sessionId: run.sessionId, toolCallId: call.id, signal, onFileRead: timing.fileRead(call),
      }));
      timing.returned(call, result, signal.aborted);
      result = normalizeToolResult(name, result);
    } catch (error) {
      if (!run.external.interruptedWith(error)) timing.returned(call, null, signal.aborted || isAbortError(error));
      result = { content: `Tool execution failed: ${messageOf(error)}`, isError: true };
    }
    if (signal.aborted || run.stopRequested) result = { content: 'Tool cancelled; partial external effects are unknown and are not rolled back.', isError: true };
    else if (this.hooks?.afterToolUse !== undefined && !run.terminal) {
      const post = await run.external.optional<PostToolHookDecision>(() => this.hooks?.afterToolUse?.({
        sessionId: run.sessionId,
        runId: run.runId,
        toolCallId: call.id,
        parentToolCallId,
        toolName: name,
        input: effectiveInput,
        result,
        signal,
      }) ?? {}, {});
      timing.decision(call, 'post_hook', 'processed', {
        feedback: !!post.feedback, extraChars: post.additionalContext?.length ?? 0,
      });
      this.addHookContext(run, post.additionalContext);
      if (typeof post.feedback === 'string' && post.feedback.trim() !== '') {
        result = {
          ...result,
          content: `${result.content}\n\n[Hook feedback] ${post.feedback.trim().slice(0, 2048)}`,
        };
      }
    }
    return finish(result);
  }

  private recheckPermission(
    run: ActiveRun, item: ValidatedToolCall, input: JsonValue, hasApproval: boolean, allowedByHook = false,
  ): string | null {
    if (!this.permissions?.recheck) return null;
    try {
      const current = this.permissions.recheck({
        sessionId: run.sessionId, runId: run.runId, toolCallId: item.call.id, toolName: item.call.name,
        input, definitionRequiresApproval: item.definition.requiresApproval,
      });
      if (current.kind === 'allow') return null;
      if (current.kind === 'ask') return hasApproval || (allowedByHook && !current.userOnly)
        ? null : 'Tool execution cancelled because the current policy requires approval.';
      if (current.kind === 'deny') return 'Tool execution denied by current permission policy: ' + current.reason;
    } catch {
      // If current authority cannot be established, the old grant cannot be used.
    }
    return 'Tool execution cancelled because the current permission policy could not be verified.';
  }

  private async requestApproval(
    run: ActiveRun,
    item: ValidatedToolCall,
    input: JsonValue,
    signal?: AbortSignal,
  ): Promise<ApprovalDecisionResult> {
    // Steering or cancellation may have cleared pending approvals while prepare was awaiting.
    // Keep this check and pending registration in the same synchronous turn.
    if (run.stopRequested || run.terminal || signal?.aborted || this.hasPendingSteering(run)) {
      return { approvalId: null, decision: 'cancelled', reason: 'Cancelled before approval registration.' };
    }
    const { call } = item;
    const approvalId = this.ids.approvalId();
    const requestedAt = performance.now();
    const request: ApprovalRequest = {
      approvalId,
      runId: run.runId,
      sessionId: run.sessionId,
      toolCallId: call.id,
      toolName: call.name,
      input,
      createdAt: this.clock.now(),
    };
    const deferred = createDeferred<{ decision: ApprovalDecision; reason: string | null }>();
    const pending: PendingApproval = {
      request,
      run,
      decided: false,
      resolve: deferred.resolve,
    };
    run.pendingApprovals.set(approvalId, pending);
    this.pendingApprovals.set(approvalId, pending);

    const abortApproval = () => {
      if (pending.decided) return;
      pending.decided = true;
      pending.resolve({ decision: 'cancelled', reason: 'Programmatic execution cancelled.' });
    };
    signal?.addEventListener('abort', abortApproval, { once: true });
    const stale = () => run.stopRequested || run.terminal || signal?.aborted || this.hasPendingSteering(run);
    const revoked = () => stale()
      ? 'Tool execution cancelled or superseded while awaiting approval.'
      : this.recheckPermission(run, item, input, true);
    const cancel = (reason: string): ApprovalDecisionResult => {
      pending.reply?.reject(new RuntimeError('APPROVAL_ALREADY_RESOLVED', reason));
      return { approvalId, decision: 'cancelled', reason };
    };

    try {
      await this.transition(run, 'awaiting_approval', 'approval_requested');
      await this.appendRunEvent(run, {
        ...this.runEventBase(run),
        type: 'approval.requested',
        approvalId,
        toolCallId: call.id,
        toolName: call.name,
        input,
      });
      if (!stale()) {
        try {
          void this.hooks?.onNotification?.({
            sessionId: run.sessionId,
            runId: run.runId,
            kind: 'approval.requested',
            message: `Approval requested for tool ${call.name}`,
            detail: { approvalId, toolCallId: call.id, toolName: call.name },
          }).catch(() => {});
        } catch {
          // Notification adapters cannot consume or break an approval.
        }
      }

      const vote = await deferred.promise;
      const reason = vote.decision === 'approved' ? revoked() : null;
      const result = reason === null ? vote : { decision: 'cancelled' as const, reason };
      this.toolObservation(run).decision(call, 'approval', result.decision, {
        approvalId, durationMs: performance.now() - requestedAt,
      });
      const receipt = await this.appendRunEvent(run, {
        ...this.runEventBase(run),
        type: 'approval.resolved',
        approvalId,
        decision: result.decision,
        reason: result.reason,
      });
      if (!receipt) return cancel('The run ended before the approval was recorded.');

      if (!run.terminal && !run.stopRequested && run.pendingApprovals.size === 1) {
        await this.transition(
          run,
          'running',
          result.decision === 'approved' ? 'approval_granted' : 'approval_denied',
        );
      }

      if (reason !== null) return cancel(reason);
      if (result.decision === 'approved') {
        // The receipt and transition may yield to cancellation, steering, a
        // child timeout or a policy update. No await between this and the grant.
        const expired = revoked();
        if (expired !== null) return cancel(expired);
        try {
          pending.reply?.onAccepted?.();
        } catch (error) {
          pending.reply?.reject(error);
          return { approvalId, decision: 'cancelled', reason: 'Tool execution cancelled because the approval could not be applied.' };
        }
      }
      pending.reply?.accept();
      return { approvalId, decision: result.decision, reason: result.reason };
    } catch (error) {
      pending.reply?.reject(error);
      throw error;
    } finally {
      signal?.removeEventListener('abort', abortApproval);
      run.pendingApprovals.delete(approvalId);
      this.pendingApprovals.delete(approvalId);
    }
  }

  // -------------------------------------------------------------------------
  // Compaction

  private async executeCompaction(
    state: CompactionState,
    snapshot: SessionSnapshot,
  ): Promise<void> {
    try {
      const plan = planCompaction(snapshot.messages, snapshot.checkpoint, this.config.compaction, {
        includeAllReasoning: this.tools.list().length > 0,
        imageTokensPerImage: this.imageTokensPerImage(),
      });
      notePlan(this.diagnostics, this.summaryScope(state), plan, snapshot.checkpoint, snapshot.messages.length, null);
      if (!plan.ok) {
        await this.emitCompactionEvent(state, {
          ...this.compactionEventBase(state),
          type: 'compaction.skipped',
          compactionId: state.compactionId,
          reason: plan.reason,
        });
        this.completeCompaction(state, {
          status: 'skipped',
          compactionId: state.compactionId,
          sessionId: state.sessionId,
          reason: plan.reason,
        });
        return;
      }

      if (this.hooks?.beforeCompact !== undefined) {
        const gate = await state.external.wait(this.hooks.beforeCompact({
          sessionId: state.sessionId,
          runId: null,
          compactionId: state.compactionId,
          trigger: 'manual',
          durableMessages: snapshot.messages.length,
          estimatedTokens: plan.estimatedTokensBefore,
          signal: state.abort.signal,
        }));
        if (state.abort.signal.aborted) {
          await this.finishCompactionCancelled(state);
          return;
        }
        if (gate.decision === 'block') {
          await this.skipCompaction(state, 'hook_blocked');
          await state.external.optional(() => this.hooks?.afterCompact?.({
            sessionId: state.sessionId,
            runId: null,
            compactionId: state.compactionId,
            trigger: 'manual',
            status: 'skipped',
            skipReason: 'hook_blocked',
            reason: gate.reason ?? null,
            signal: state.abort.signal,
          }), undefined);
          return;
        }
      }

      await this.emitCompactionEvent(state, {
        ...this.compactionEventBase(state),
        type: 'compaction.started',
        compactionId: state.compactionId,
        durableMessages: snapshot.messages.length,
        estimatedTokens: plan.estimatedTokensBefore,
        trigger: 'manual',
      });

      const summary = await state.external.wait(this.summarizeForCompaction(state, plan));

      if (state.abort.signal.aborted) {
        await this.finishCompactionCancelled(state);
        return;
      }

      if (summary.trim() === '') {
        await this.skipCompaction(state, 'empty_summary');
        return;
      }

      const estimatedTokensAfter = this.measureCompaction(state, plan, summary);
      if (estimatedTokensAfter >= plan.estimatedTokensBefore) {
        await this.skipCompaction(state, 'no_shrink');
        return;
      }

      const checkpoint: CompactionCheckpoint = {
        checkpointId: this.ids.checkpointId(),
        sessionId: state.sessionId,
        summary,
        cutIndex: plan.cutIndex,
        coveredMessages: plan.cutIndex,
        createdAt: this.clock.now(),
        estimatedTokensBefore: plan.estimatedTokensBefore,
        estimatedTokensAfter,
      };

      await this.commitCheckpoint(state, checkpoint, snapshot.checkpoint);
      await state.external.optional(() => this.hooks?.afterCompact?.({
        sessionId: state.sessionId,
        runId: null,
        compactionId: state.compactionId,
        trigger: 'manual',
        status: 'completed',
        checkpoint: { ...checkpoint },
        signal: state.abort.signal,
      }), undefined);
      await state.external.optional(() => this.hooks?.onNotification?.({
        sessionId: state.sessionId,
        runId: null,
        kind: 'compaction.completed',
        message: `Manual compaction completed (${checkpoint.estimatedTokensBefore} -> ${checkpoint.estimatedTokensAfter} tokens).`,
      }), undefined);
      this.completeCompaction(state, {
        status: 'compacted',
        compactionId: state.compactionId,
        sessionId: state.sessionId,
        checkpoint,
      });
    } catch (error) {
      if (state.abort.signal.aborted && !state.terminalJournalUnknown) {
        await this.finishCompactionCancelled(state);
        return;
      }
      const serialized = serializeError(error);
      if (!state.terminalJournalUnknown) await this.recordCompactionFailure(state, serialized);
      this.completeCompaction(state, {
        status: 'failed',
        compactionId: state.compactionId,
        sessionId: state.sessionId,
        error: serialized,
      });
    } finally {
      if (this.activeCompactionBySession.get(state.sessionId) === state.compactionId) {
        this.activeCompactionBySession.delete(state.sessionId);
      }
    }
  }

  private measureCompaction(state: CompactionEventState, plan: CompactionPlanSuccess, summary: string): number {
    const envelope = summaryMessage(summary);
    const projectedSummary = estimateMessagesTokens([envelope]);
    const after = projectedSummary + plan.estimatedSuffixTokens;
    observe(this.diagnostics, this.summaryScope(state), 'context.segment', e => ({
      stage: 'shrink_check', before: plan.estimatedTokensBefore, after, projectedSummary,
      body: estimateTokens(summary), suffix: plan.estimatedSuffixTokens,
      shrinks: after < plan.estimatedTokensBefore, envelope: e.text('schema', envelope.content),
    }));
    return after;
  }

  private summaryInputBudget(): number {
    return (
      this.config.contextWindowTokens
      - this.config.reservedOutputTokens
      - this.config.contextSafetyMarginTokens
    );
  }

  private summaryScope(state: CompactionEventState): TraceScope {
    return {
      sessionId: state.sessionId, runId: state.triggerRunId ?? null,
      step: state.triggerStep ?? null, compactionId: state.compactionId, purpose: 'summary',
    };
  }

  private async summarizeForCompaction(state: CompactionEventState, plan: CompactionPlanSuccess): Promise<string> {
    const signal = state.abort.signal;
    signal.throwIfAborted();
    const scope = this.summaryScope(state);
    const firstKept = plan.retained[0];
    const pendingRequest = plan.prefix.at(-1)?.role === 'user' &&
      firstKept?.role === 'assistant' && firstKept.toolCalls.length > 0;
    return summarizeBounded({
      pendingRequest,
      prefix: plan.prefix, priorSummary: plan.priorSummary,
      config: this.config.compaction,
      maxInputTokens: this.summaryInputBudget(),
      signal,
      fitShortTails: this.fitShortTails,
      onRender: (units, ranges, limit) => {
        if (this.diagnostics) noteRender(this.diagnostics, scope, plan, units, ranges, limit,
          this.config.compaction.maxToolResultChars);
      },
      summarize: (messages, part) => {
        const call = { ...scope, modelCallId: randomUUID() };
        noteSegment(this.diagnostics, call, part, plan.cutIndex - plan.prefix.length);
        return this.summarizeOne(signal, messages, call, part.segment);
      },
    });
  }

  private async summarizeOne(
    signal: AbortSignal,
    messages: readonly ModelMessage[],
    scope: TraceScope & { readonly modelCallId: string },
    segment: number,
  ): Promise<string> {
    signal.throwIfAborted();
    let terminal: AssistantMessage | null = null;
    for await (const event of observeModel(
      this.diagnostics, {
        ...scope, purpose: 'summary', segment, reserve: this.summaryInputBudget(),
      }, this.provider,
      {
        model: this.config.compactionModel ?? this.config.model,
        instructions: this.config.compaction.summaryInstructions,
        messages,
        tools: [],
      },
      signal,
    )) {
      signal.throwIfAborted();
      if (terminal !== null) {
        throw new ProviderError('provider_protocol', 'Summary provider emitted an event after its terminal turn');
      }
      if (event.type === 'turn') {
        terminal = assertAssistantMessage(event.message);
      }
    }
    if (signal.aborted) {
      throw new RuntimeError('INTERNAL', 'Summary cancelled');
    }
    if (terminal === null) {
      throw new ProviderError('provider_protocol', 'Summary provider stream ended without a terminal turn');
    }
    if (terminal.toolCalls.length > 0) {
      throw new ProviderError('provider_protocol', 'Summary provider returned tool calls');
    }
    // Even a nonempty fragment can end mid-fact. Never roll it into the next
    // segment or let it replace a previously verified checkpoint.
    if (terminal.finishReason !== 'stop') {
      noteSummaryOutput(this.diagnostics, scope, segment, messages, terminal.content, null, 'incomplete');
      throw new ProviderError('provider_protocol',
        'Summary did not finish normally (' + terminal.finishReason + '). Previous context retained.',
        { details: { finishReason: terminal.finishReason } });
    }
    if (startsUnverifiedExchange(messages, terminal.content)) {
      noteSummaryOutput(this.diagnostics, scope, segment, messages, terminal.content, null, 'unverified_exchange');
      throw new ProviderError('provider_protocol',
        'Summary starts with an unverified tool exchange. Previous context retained.',
        { details: { reason: 'unverified_exchange' } });
    }
    const candidate = quoteTranscript(terminal.content);
    noteSummaryOutput(this.diagnostics, scope, segment, messages, terminal.content, candidate);
    return candidate;
  }

  private async skipCompaction(
    state: CompactionState,
    reason: CompactionSkipReason,
  ): Promise<void> {
    await this.emitCompactionEvent(state, {
      ...this.compactionEventBase(state),
      type: 'compaction.skipped',
      compactionId: state.compactionId,
      reason,
    });
    this.completeCompaction(state, {
      status: 'skipped',
      compactionId: state.compactionId,
      sessionId: state.sessionId,
      reason,
    });
  }

  private async finishCompactionCancelled(state: CompactionState): Promise<void> {
    try {
      await this.emitCompactionEvent(state, {
        ...this.compactionEventBase(state),
        type: 'compaction.cancelled',
        compactionId: state.compactionId,
      });
    } catch {
      // The cancellation outcome still stands; the original history was
      // never replaced because a checkpoint is only written on success.
    }
    this.completeCompaction(state, {
      status: 'cancelled',
      compactionId: state.compactionId,
      sessionId: state.sessionId,
    });
  }

  private completeCompaction(state: CompactionState, outcome: CompactionOutcome): void {
    if (state.terminal) return;
    state.terminal = true;
    if (this.activeCompactionBySession.get(state.sessionId) === state.compactionId) {
      this.activeCompactionBySession.delete(state.sessionId);
    }
    state.resolveCompletion(outcome);
  }

  // -------------------------------------------------------------------------
  // Persistence, events and termination

  private async loadSession(sessionId: string): Promise<SessionSnapshot> {
    try {
      return await this.store.loadSession(sessionId);
    } catch (error) {
      throw new RuntimeError('STORE_FAILURE', `Failed to load session: ${messageOf(error)}`);
    }
  }

  private runEventBase(run: ActiveRun): {
    readonly id: string;
    readonly at: number;
    readonly sessionId: string;
    readonly runId: string;
  } {
    run.eventCounter += 1;
    return {
      id: `${run.runId}:${run.eventCounter}`,
      at: this.clock.now(),
      sessionId: run.sessionId,
      runId: run.runId,
    };
  }

  private compactionEventBase(state: CompactionEventState): {
    readonly id: string;
    readonly at: number;
    readonly sessionId: string;
    readonly runId: null;
  } {
    state.eventCounter += 1;
    return {
      id: `${state.compactionId}:${state.eventCounter}`,
      at: this.clock.now(),
      sessionId: state.sessionId,
      runId: null,
    };
  }

  private noteDuplicate(sessionId: string, runId: string, requestId: string, source: string): void {
    observe(this.diagnostics, { sessionId, runId }, 'request.duplicate', (e) => ({
      request: e.ref(requestId), source, executed: false,
    }));
  }

  private async messageWriteState(
    run: ActiveRun, offset: number, message: HistoryMessage,
  ): Promise<'persisted' | 'absent' | 'unknown'> {
    try {
      const snapshot = await this.store.loadSession(run.sessionId);
      if (snapshot.activeRun?.runId !== run.runId) return 'unknown';
      if (snapshot.messages.length === offset) return 'absent';
      if (snapshot.messages.length === offset + 1 && sameJsonData(snapshot.messages[offset], message)) return 'persisted';
    } catch { /* Preserve the append failure and defer to store recovery. */ }
    return 'unknown';
  }

  private async appendRunEvent(run: ActiveRun, event: RuntimeEvent): Promise<StoredRuntimeEvent | undefined> {
    if (run.terminal) return;
    return this.appendAndPublish(event, {
      step: run.currentStep ?? null, ...(run.currentCallId ? { modelCallId: run.currentCallId } : {}),
    });
  }

  private async commitCheckpoint(
    state: CompactionEventState, checkpoint: CompactionCheckpoint, previous: CompactionCheckpoint | null,
  ): Promise<void> {
    try {
      await this.emitCompactionEvent(state, {
        ...this.compactionEventBase(state), type: 'compaction.completed', compactionId: state.compactionId,
        checkpoint: Object.freeze({ ...checkpoint }),
      });
    } catch (error) {
      // The checkpoint and event are committed together. Never append a
      // contradictory failure/cancellation if that commit may have succeeded.
      let result: 'persisted' | 'absent' | 'unknown' = 'unknown';
      try {
        const snapshot = await this.store.loadSession(state.sessionId);
        if (snapshot.activeRun?.runId === state.triggerRunId) {
          if (sameJsonData(snapshot.checkpoint, checkpoint)) result = 'persisted';
          else if (sameJsonData(snapshot.checkpoint, previous)) result = 'absent';
        }
      } catch { /* Keep the original persistence error. */ }
      observe(this.diagnostics, this.summaryScope(state), 'capture.gap',
        () => ({ reason: 'checkpoint_acknowledgement', result }));
      if (result === 'persisted') return;
      if (result === 'unknown') state.terminalJournalUnknown = true;
      else if (state.triggerRunId !== undefined) await this.recordCompactionFailure(state, serializeError(error));
      throw error;
    }
  }

  private async recordCompactionFailure(
    state: CompactionEventState, error: import('./domain/errors.js').SerializedError,
  ): Promise<void> {
    try {
      await this.emitCompactionEvent(state, {
        ...this.compactionEventBase(state), type: 'compaction.failed', compactionId: state.compactionId,
        reason: error.message, error,
      });
    } catch { /* Keep the original outcome if the journal remains unavailable. */ }
  }

  private async emitCompactionEvent(state: CompactionEventState, event: RuntimeEvent): Promise<void> {
    if (state.terminal) return;
    try {
      await this.appendAndPublish(event, { runId: state.triggerRunId ?? null, step: state.triggerStep ?? null });
    } catch (error) {
      if (event.type === 'compaction.skipped') {
        // Unlike a checkpoint, a skip cannot be verified from loadSession().
        state.terminalJournalUnknown = true;
        observe(this.diagnostics, this.summaryScope(state), 'capture.gap',
          () => ({ reason: 'compaction_skip_acknowledgement' }));
      }
      throw error;
    }
  }

  private async appendAndPublish(
    event: RuntimeEvent, ownership: Pick<TraceScope, 'runId' | 'step' | 'modelCallId'>,
  ): Promise<StoredRuntimeEvent> {
    let stored: StoredRuntimeEvent;
    try {
      stored = await this.store.appendEvent(event);
    } catch (error) {
      throw new RuntimeError(
        'STORE_FAILURE',
        `Failed to persist ${event.type}: ${messageOf(error)}`,
      );
    }
    linkJournal(this.diagnostics, stored, ownership);
    for (const listener of [...this.listeners]) {
      try {
        listener(stored);
      } catch {
        // A subscriber must never break the run loop or block persistence.
      }
    }
    return stored;
  }

  private async transition(run: ActiveRun, status: RunStatus, reason: string): Promise<void> {
    if (run.terminal) return;
    await this.appendRunEvent(run, {
      ...this.runEventBase(run),
      type: 'run.status',
      status,
      reason,
      error: null,
      finishReason: null,
    });
    run.status = status;
  }

  private async finish(
    run: ActiveRun,
    status: Extract<RunStatus, 'completed' | 'failed' | 'cancelled' | 'interrupted'>,
    error: import('./domain/errors.js').SerializedError | null,
    finishReason: FinishReason | null,
    reason: string,
  ): Promise<boolean> {
    return this.withSessionLock(run.sessionId, async () => this.finalizeRun(run, status, error, finishReason, reason));
  }

  private async finalizeRun(
    run: ActiveRun,
    status: Extract<RunStatus, 'completed' | 'failed' | 'cancelled' | 'interrupted'>,
    error: import('./domain/errors.js').SerializedError | null,
    finishReason: FinishReason | null,
    reason: string,
  ): Promise<boolean> {
    if (run.terminal) return true;
    // Cancellation can arrive while the final assistant message is being
    // persisted or while waiting for the session lock. Keep the answer, but
    // do not publish a successful outcome after accepting a stop.
    if (status === 'completed' && run.stopRequested) {
      status = 'cancelled';
      finishReason = null;
      reason = 'cancelled_by_user';
    }
    if (status === 'cancelled' && run.external.interrupted) reason = 'cancelled_after_timeout';
    if (status === 'completed' && run.steering.length > 0) return false;
    // On stop, retain accepted corrections without executing them. An unfinished
    // tool group is closed by crash recovery before it applies queued messages.
    if (run.steering.length > 0 && !run.unclosedToolGroup && !run.unresolvedSteering) {
      try {
        const snapshot = await this.store.loadSession(run.sessionId);
        // Even rejected, duplicate proposals require one receipt per slot.
        const pending = new Map<string, number>();
        for (const message of snapshot.messages) {
          if (message.role === 'assistant') {
            for (const call of message.toolCalls) pending.set(call.id, (pending.get(call.id) ?? 0) + 1);
          } else if (message.role === 'tool') {
            const count = pending.get(message.toolCallId) ?? 0;
            if (count > 1) pending.set(message.toolCallId, count - 1);
            else pending.delete(message.toolCallId);
          }
        }
        if (pending.size === 0) await this.applySteering(run, [...snapshot.messages], true);
      } catch (failure) {
        status = 'failed'; error = serializeError(failure); reason = 'steering_persistence_failed';
      }
    }
    run.terminal = true;
    run.status = status;
    run.error = error;
    run.finishReason = finishReason;

    if (this.activeBySession.get(run.sessionId) === run) {
      this.activeBySession.delete(run.sessionId);
    }
    this.resolvePendingApprovals(run, 'cancelled', 'Run finished');
    run.pendingApprovals.clear();

    let persistenceFailure: import('./domain/errors.js').SerializedError | null = null;
    try {
      // Recovery scans unfinished runs only. A terminal commit here would
      // unlock a session with a broken model transcript, even after restart.
      if (run.unclosedToolGroup) throw new Error('An incomplete tool group requires store recovery.');
      if (run.unresolvedSteering || run.steering.length > 0) throw new Error('Pending steering requires store recovery.');
      const stored = await this.store.appendEvent({
        ...this.runEventBase(run),
        type: 'run.status',
        status,
        reason,
        error,
        finishReason,
      });
      linkJournal(this.diagnostics, stored, {
        step: run.currentStep ?? null, ...(run.currentCallId ? { modelCallId: run.currentCallId } : {}),
      });
      for (const listener of [...this.listeners]) {
        try {
          listener(stored);
        } catch {
          // ignore subscriber failures
        }
      }
    } catch (cause) {
      observe(this.diagnostics, { sessionId: run.sessionId, runId: run.runId }, 'capture.gap', () => ({
        reason: 'terminal_persistence', intended: status,
      }));
      // In-memory ownership is already released above, but the terminal state
      // is not durable. Never report a persisted completion. The store still
      // owns the unfinished run and its adapter must recover it; the outcome
      // must expose the persistence failure instead.
      const details: { [key: string]: string | null } = {
        intendedStatus: status,
        storeError: messageOf(cause),
        intendedErrorCode: error?.code ?? null,
      };
      persistenceFailure = serializeError(
        new RuntimeError(
          'STORE_FAILURE',
          `Failed to persist terminal run status "${status}"; the run remains in the store for recovery`,
          details,
        ),
      );
      run.status = 'failed';
      run.error = persistenceFailure;
      run.finishReason = null;
    }

    const finalStatus = persistenceFailure === null ? status : 'failed';
    const finalFinishReason = persistenceFailure === null ? finishReason : null;
    run.resolveCompletion({
      runId: run.runId,
      sessionId: run.sessionId,
      status: finalStatus,
      error: persistenceFailure ?? error,
      finishReason: finalFinishReason,
    });
    if (this.hooks?.onStop !== undefined) {
      void this.hooks.onStop({
        sessionId: run.sessionId,
        runId: run.runId,
        status: finalStatus,
        reason,
        finishReason: finalFinishReason,
      }).catch(() => {});
    }
    if (this.hooks?.onNotification !== undefined && (finalStatus === 'failed' || finalStatus === 'cancelled')) {
      void this.hooks.onNotification({
        sessionId: run.sessionId,
        runId: run.runId,
        kind: `run.${finalStatus}`,
        message: `Run ${finalStatus}: ${reason}`,
      }).catch(() => {});
    }
    return true;
  }

  private resolvePendingApprovals(
    run: ActiveRun,
    decision: ApprovalDecision,
    reason: string,
  ): void {
    for (const pending of run.pendingApprovals.values()) {
      if (!pending.decided) {
        pending.decided = true;
        pending.resolve({ decision, reason });
      } else if (decision === 'cancelled') {
        pending.reply?.reject(new RuntimeError('APPROVAL_ALREADY_RESOLVED', reason));
      }
      this.pendingApprovals.delete(pending.request.approvalId);
    }
  }

  // -------------------------------------------------------------------------
  // Session serialisation (in-process). The Store still enforces atomicity
  // across processes.

  private async withSessionLock<T>(sessionId: string, action: () => Promise<T>): Promise<T> {
    const previous = this.sessionLocks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.sessionLocks.set(sessionId, tail);
    await previous.catch(() => undefined);
    try {
      return await action();
    } finally {
      release();
      if (this.sessionLocks.get(sessionId) === tail) {
        this.sessionLocks.delete(sessionId);
      }
    }
  }
}

export function createRuntime(deps: RuntimeDeps): AgentRuntime {
  return new AgentRuntime(deps);
}

// ---------------------------------------------------------------------------
// helpers

function validateRuntimeConfig(config: RuntimeConfig): void {
  const requireInteger = (name: string, value: number, minimum: number): void => {
    if (!Number.isSafeInteger(value) || value < minimum) {
      throw new RuntimeError('INVALID_INPUT', `${name} must be an integer >= ${minimum}`);
    }
  };
  requireInteger('contextWindowTokens', config.contextWindowTokens, 1);
  requireInteger('reservedOutputTokens', config.reservedOutputTokens, 0);
  requireInteger('contextSafetyMarginTokens', config.contextSafetyMarginTokens, 0);
  requireInteger('maxSteps', config.maxSteps, 1);
  requireInteger('maxProviderRetries', config.maxProviderRetries, 0);
  requireInteger('cancelTimeoutMs', config.cancelTimeoutMs, 0);
  requireInteger('compaction.minPrefixTokens', config.compaction.minPrefixTokens, 0);
  requireInteger('compaction.targetRecentTokens', config.compaction.targetRecentTokens, 0);
  requireInteger('compaction.minRecentMessages', config.compaction.minRecentMessages, 0);
  requireInteger('compaction.maxToolResultChars', config.compaction.maxToolResultChars, 0);
  if (config.cancelTimeoutMs > 2_147_483_647) {
    throw new RuntimeError('INVALID_INPUT', 'cancelTimeoutMs exceeds the maximum timer delay');
  }
  if (config.contextWindowTokens <= config.reservedOutputTokens + config.contextSafetyMarginTokens) {
    throw new RuntimeError(
      'INVALID_INPUT',
      'contextWindowTokens must exceed reservedOutputTokens + contextSafetyMarginTokens',
    );
  }
}

const TIMED_OUT = Symbol('timed-out');

async function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T | typeof TIMED_OUT> {
  if (timeoutMs <= 0) return TIMED_OUT;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function requireNonEmpty(value: string, field: string): void {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RuntimeError('INVALID_INPUT', `${field} must be a non-empty string`);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requestKey(sessionId: string, requestId: string): string {
  return `${sessionId}\u0000${requestId}`;
}

function outcomeFromRecord(record: RunRecord): RunOutcome {
  return {
    runId: record.runId,
    sessionId: record.sessionId,
    status: record.status,
    error: record.error,
    finishReason: record.finishReason ?? null,
  };
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
