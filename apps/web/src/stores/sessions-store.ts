import { create } from 'zustand';
import { useUiStore } from './ui-store.ts';
import { clearWorkspaceEdits } from './workspace-drafts.ts';
import { submitRewind } from './rewind-request.ts';
import { checkBeforeSteering, hasPendingPrompt, submitPrompt } from './prompt-request.ts';
import { checkPendingCorrection, submitCompaction, submitCorrection } from './action-request.ts';
import {
  cancelSession,
  controlGoal,
  createGoal,
  createSession,
  deleteSession,
  fetchCheckpoints,
  fetchGoal,
  fetchObservability,
  fetchPendingQuestions,
  fetchSession,
  fetchSessionArtifacts,
  fetchSessionBranches,
  fetchSessionFiles,
  fetchSessionInstructions,
  fetchSessionPermissions,
  fetchSessions,
  fetchWorkflow,
  renameSession,
  resolveApproval,
  resolveQuestionPrompt,
  updateSessionPermissions,
} from '../api/endpoints.ts';
import { ApiError, describeError } from '../api/client.ts';
import { openGlobalStream, openSessionStream, type SessionStreamHandle } from '../api/stream.ts';
import { hydrateBudget } from '../lib/context-budget.ts';
import { latestContext } from '../lib/usage-summary.ts';
import type {
  ApprovalOptions,
  ApprovalRequest,
  ApprovalResolutionAction,
  CompactionCheckpoint,
  ContextBudgetSnapshot,
  GlobalDomainEvent,
  GoalView,
  HistoryMessage,
  PendingQuestionPrompt,
  PermissionMode,
  PermissionRule,
  ProviderWarning,
  QuestionAnswerItem,
  SessionActivity,
  SessionArtifactRecord,
  SessionBranchNode,
  SessionFileRecord,
  SessionObservabilityView,
  SessionPermissionPolicy,
  SessionRecord,
  SessionView,
  StageCheckpointView,
  StoredRuntimeEvent,
  WorkflowView,
} from '../api/types.ts';

export interface LiveSubcall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly status: 'running' | 'done' | 'error';
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
  readonly message?: Extract<HistoryMessage, { role: 'tool' }>;
}

export interface LiveToolEntry {
  readonly runId: string | null;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly status: 'running' | 'done' | 'error';
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
  readonly progress?: string;
  readonly message?: Extract<HistoryMessage, { role: 'tool' }>;
  readonly subcalls: readonly LiveSubcall[];
}

export interface CompactionBanner {
  readonly compactionId: string;
  readonly tone: 'running' | 'completed' | 'skipped' | 'failed' | 'cancelled';
  readonly text: string;
}

// Treat missing or malformed journal references as unknown. Never guess a
// checkpoint owner from model-produced tool call ids or message positions.
function snapshotRunIds({ messages, messageRunIds }: SessionView): readonly (string | null)[] {
  if (!Array.isArray(messageRunIds) || messageRunIds.length !== messages.length ||
    !messageRunIds.every(id => id === null || (typeof id === 'string' && id.length > 0))) {
    return messages.map(() => null);
  }
  return messageRunIds;
}

function snapshotWarning(view: SessionView, sessionId: string): ProviderWarning | null {
  const warning = view.providerWarning;
  if (!warning || view.session.sessionId !== sessionId || view.activity.kind !== 'idle'
    || !Number.isSafeInteger(warning.seq) || warning.seq < 1 || warning.seq > view.lastSeq) return null;
  const { runId, compactionId, seq, reason } = warning;
  if (!(typeof runId === 'string' && runId.length && compactionId === null)
    && !(typeof compactionId === 'string' && compactionId.length && runId === null)) return null;
  return { runId, compactionId, seq, ...(reason === 'interrupted' || reason === 'cancelled' ? { reason } : {}) };
}

function runningTool(
  tools: Readonly<Record<string, LiveToolEntry>>, id: string, runId: string | null,
): LiveToolEntry | undefined {
  const tool = Object.hasOwn(tools, id) ? tools[id] : undefined;
  return tool && tool.runId === runId && tool.status === 'running' ? tool : undefined;
}

// A reconnect can start with a child receipt, including a denied child that
// never emitted a start. Only an open, same-run proposal can supply the parent.
function openParent(state: SessionsState, id: string, runId: string | null): LiveToolEntry | undefined {
  if (!runId) return;
  const running = runningTool(state.liveTools, id, runId);
  if (running) return running;
  const index = state.messages.findLastIndex(message => message.role !== 'tool');
  const batch = state.messages[index];
  if (batch?.role !== 'assistant' || state.messageRunIds[index] !== runId) return;
  const calls = batch.toolCalls.filter(call => call.id === id);
  if (calls.length !== 1 || state.messages.slice(index + 1).some(m => m.role === 'tool' && m.toolCallId === id)) return;
  return {
    runId, toolCallId: id, toolName: calls[0]!.name, input: undefined,
    status: 'running', startedAt: null, finishedAt: null, subcalls: [],
  };
}

// Same-cursor HTTP refreshes deserialize the parent receipts again. Preserve
// the identity used to attach live details only for identical, same-slot data.
function refreshedMessages(state: SessionsState, view: SessionView, ids: readonly (string | null)[]) {
  return view.messages.map((message, index) => {
    if (message.role !== 'tool' || !ids[index] || ids[index] !== state.messageRunIds[index]) return message;
    const old = state.messages[index];
    if (old?.role !== 'tool' || !Object.hasOwn(state.liveTools, message.toolCallId)
        || state.liveTools[message.toolCallId]?.message !== old) return message;
    return old.toolCallId === message.toolCallId && old.isError === message.isError && old.content === message.content
      && JSON.stringify(old.contentBlocks) === JSON.stringify(message.contentBlocks)
      && JSON.stringify(old.structuredContent) === JSON.stringify(message.structuredContent)
      ? old : message;
  });
}

const ACTIVE_SESSION_KEY = 'helmharness.v2.activeSessionId';

function readStoredSessionId(): string | null {
  try { return localStorage.getItem(ACTIVE_SESSION_KEY); } catch { return null; }
}

function writeStoredSessionId(id: string | null): void {
  try {
    if (id === null) localStorage.removeItem(ACTIVE_SESSION_KEY);
    else localStorage.setItem(ACTIVE_SESSION_KEY, id);
  } catch { /* ignore */ }
}

function maybeNotifyBackground(title: string, body: string): void {
  if (typeof document === 'undefined' || !document.hidden) return;
  try {
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      new Notification(title, { body });
    }
  } catch { /* ignore */ }
}

function sessionUnavailable(error: unknown): boolean {
  return error instanceof ApiError && [401, 403, 404, 410].includes(error.status);
}

interface SessionsState {
  sessions: SessionRecord[];
  sessionsLoading: boolean;
  activeSessionId: string | null;
  activeSession: SessionRecord | null;
  messages: HistoryMessage[];
  messageRunIds: readonly (string | null)[];
  checkpoint: CompactionCheckpoint | null;
  approvals: ApprovalRequest[];
  pendingQuestions: PendingQuestionPrompt[];
  sessionSkills: string[];
  activity: SessionActivity;
  activeCompactionId: string | null;
  workflow: WorkflowView | null;
  goal: GoalView | null;
  sessionPermissions: SessionPermissionPolicy | null;
  sessionBranches: SessionBranchNode[];
  sessionFiles: SessionFileRecord[];
  sessionArtifacts: SessionArtifactRecord[];
  sessionCheckpoints: StageCheckpointView[];
  sessionObservability: SessionObservabilityView | null;
  observabilityLoading: boolean;
  observabilityError: string | null;
  lastSeq: number;
  streamStatus: 'idle' | 'connecting' | 'connected' | 'reconnecting';
  loadingSession: boolean;
  sessionError: string | null;

  // Live streaming state (consumed by leaf StreamingTurn component — NEVER by <App>)
  streamingContent: string;
  streamingReasoning: string;
  liveTools: Record<string, LiveToolEntry>;
  lastBudget: ContextBudgetSnapshot | null;
  compactionBanner: CompactionBanner | null;
  steerNotice: string | null;
  lastRunError: string | null;
  providerWarning: ProviderWarning | null;
  workbenchRevision: number;
  attentionBadge: number;
  evidenceRevision: number;

  startGlobalSync: () => () => void;
  clearAttentionBadge: () => void;
  loadSessions: (autoSelect?: boolean) => Promise<void>;
  selectSession: (sessionId: string | null) => Promise<void>;
  refreshActiveSession: () => Promise<void>;
  refreshObservability: (sessionId: string, reason?: 'view' | 'revision' | 'manual') => Promise<void>;
  refreshSessionFiles: () => Promise<void>;
  refreshSessionArtifacts: () => Promise<void>;
  refreshCheckpoints: (reason?: 'view' | 'changed') => Promise<void>;
  refreshPendingQuestions: () => Promise<void>;
  refreshGoal: () => Promise<void>;
  refreshPermissions: (reportFailure?: boolean) => Promise<void>;
  refreshBranches: () => Promise<void>;
  createNewSession: (input: { cwd?: string; title?: string }) => Promise<SessionRecord>;
  renameActiveOrTargetSession: (sessionId: string, title: string) => Promise<SessionRecord>;
  deleteTargetSession: (sessionId: string) => Promise<void>;
  sendPrompt: (text: string, options?: { skills?: readonly string[]; attachments?: readonly string[] }) => Promise<void>;
  sendSteer: (text: string, skills?: readonly string[]) => Promise<void>;
  stopActive: (sessionId: string | null, activity: SessionActivity) => Promise<void>;
  triggerCompaction: () => Promise<void>;
  setPermissionMode: (mode: PermissionMode, sessionId?: string) => Promise<void>;
  removePermissionRule: (sessionId: string, rule: PermissionRule) => Promise<void>;
  decideApproval: (
    approvalId: string,
    decision: ApprovalResolutionAction,
    options?: ApprovalOptions,
  ) => Promise<void>;
  answerQuestion: (
    questionId: string,
    body:
      | { readonly action: 'answer'; readonly answers: readonly QuestionAnswerItem[] }
      | { readonly action: 'dismiss'; readonly note?: string },
  ) => Promise<void>;
  createSessionGoal: (objective: string, maxRounds?: number) => Promise<void>;
  cancelSessionGoal: (goalId: string, reason?: string) => Promise<void>;
  rewindToTurn: (input: {
    sessionId: string;
    expectedLastSeq: number;
    messageCount: number;
    newPrompt?: string;
    attachments?: readonly string[];
    skills?: readonly string[];
    title?: string;
  }) => Promise<SessionRecord>;
  clearCompactionBanner: () => void;
  clearSteerNotice: () => void;
}

let activeStream: SessionStreamHandle | null = null;
let globalStream: SessionStreamHandle | null = null;
let loadAbort: AbortController | null = null;
let loadGeneration = 0;
let expectedCompactionId: string | null = null;

// Comparing only the id misses A → B → A. Capture this before any asynchronous
// action that might update the visible session or navigate when it resolves.
export function watchSelection(sessionId: string | null): () => boolean {
  const generation = loadGeneration;
  return () => generation === loadGeneration && useSessionsStore.getState().activeSessionId === sessionId;
}

const resources = {
  workflow: fetchWorkflow,
  goal: fetchGoal,
  sessionPermissions: fetchSessionPermissions,
  sessionBranches: async (id: string, signal?: AbortSignal) => (await fetchSessionBranches(id, signal)).branches,
  sessionFiles: async (id: string, signal?: AbortSignal) => (await fetchSessionFiles(id, signal)).files,
  sessionArtifacts: async (id: string, signal?: AbortSignal) => (await fetchSessionArtifacts(id, signal)).artifacts,
  sessionCheckpoints: async (id: string, signal?: AbortSignal) => (await fetchCheckpoints(id, signal)).checkpoints,
  pendingQuestions: async (id: string, signal?: AbortSignal) => (await fetchPendingQuestions(id, signal)).questions,
  sessionSkills: async (id: string, signal?: AbortSignal) => (await fetchSessionInstructions(id, signal)).skills.map(s => s.name),
} satisfies { [K in keyof SessionsState]?: (id: string, signal?: AbortSignal) => Promise<SessionsState[K]> };
type Resource = keyof typeof resources;
const resourceNames = Object.keys(resources) as Resource[];

// rAF batching buffer for high-frequency token deltas (caps UI updates to 60fps)
let pendingContentDelta = '';
let pendingReasoningDelta = '';
let pendingDeltaSessionId: string | null = null;
let pendingDeltaSeq = 0;
let deltaRaf: number | null = null;

function clearDeltaBuffer(): void {
  pendingContentDelta = '';
  pendingReasoningDelta = '';
  pendingDeltaSessionId = null;
  pendingDeltaSeq = 0;
  if (deltaRaf !== null) {
    cancelAnimationFrame(deltaRaf);
    deltaRaf = null;
  }
}

function closeStream(): void {
  clearDeltaBuffer();
  if (activeStream !== null) {
    activeStream.close();
    activeStream = null;
  }
}

export const useSessionsStore = create<SessionsState>((set, get) => {
  let listRevision = 0;
  let autoSelectGeneration: number | null = null;
  let viewRevision = 0;
  const requests = new Map<Resource, symbol>();
  const trackRequest = (key: Resource) => {
    const token = Symbol(key);
    requests.set(key, token);
    return () => requests.get(key) === token;
  };

  let budgetSeq = 0;
  let observation: { revision: number; controller: AbortController; task: Promise<void> } | undefined;
  const emptyObservability = {
    sessionObservability: null, observabilityLoading: false, observabilityError: null, lastBudget: null,
  };
  const resetObservability = () => {
    observation?.controller.abort();
    observation = undefined;
    budgetSeq = 0;
  };
  const revokeObservability = (error: unknown) => {
    // Retain the attempted revision so a late effect cannot retry a denied
    // read and clear the warning. A new view or explicit retry can recover.
    observation?.controller.abort();
    budgetSeq = 0;
    set({ ...emptyObservability, observabilityError: describeError(error) });
  };

  // A terminal event refreshes the transcript and advances the workbench in
  // the same turn. Its visible tab can join that read even after it settles.
  // Opening the tab only joins an in-flight read. The stream may have missed
  // diagnostic changes, so explicit refresh and reconnect always read anew.
  const refreshObservability: SessionsState['refreshObservability'] = (id, reason) => {
    const state = get();
    if (id !== state.activeSessionId || !loadAbort || loadAbort.signal.aborted) return Promise.resolve();
    const revision = state.workbenchRevision;
    if (observation?.revision === revision && (reason === 'revision' || (reason === 'view' && state.observabilityLoading))) {
      return observation.task;
    }
    observation?.controller.abort();
    const controller = new AbortController();
    const task = fetchObservability(id, controller.signal).then(view => {
      // Cancellation may race with parsing the response, including A → B → A.
      if (controller.signal.aborted) return;
      if (view?.sessionId !== id || !Array.isArray(view.runs)) throw new Error('运行观测响应与当前会话不匹配');
      const context = latestContext(view.runs);
      const updateBudget = context && context.seq > budgetSeq;
      if (updateBudget) budgetSeq = context.seq;
      set({
        sessionObservability: view, observabilityLoading: false, observabilityError: null,
        ...(updateBudget ? { lastBudget: hydrateBudget(context.breakdown) } : {}),
      });
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (sessionUnavailable(error)) revokeObservability(error);
      else set({ observabilityLoading: false, observabilityError: describeError(error) });
    });
    observation = { revision, controller, task };
    set({ observabilityLoading: true, observabilityError: null });
    return task;
  };

  // A targeted refresh (for example files.changed) can overtake the broad
  // refresh after a run. Order requests independently for each resource.
  const refreshResource = async (key: Resource, affectsWorkbench = false, reportFailure = false) => {
    const id = get().activeSessionId;
    if (!id) return;
    const latest = trackRequest(key);
    try {
      const value = await resources[key](id, loadAbort?.signal);
      if (!latest()) return;
      set(prev => {
        const update: Partial<SessionsState> = { [key]: value };
        if (affectsWorkbench) update.workbenchRevision = prev.workbenchRevision + 1;
        return update;
      });
    } catch (error) {
      // Background updates keep the last successful value. An explicit
      // permission review must not present a failed read as an empty policy.
      if (reportFailure && latest()) throw error;
    }
  };
  const refreshResources = (id: string) => Promise.all([
    refreshObservability(id),
    ...resourceNames.map(key => refreshResource(key)),
  ]);

  const changeResource = async <K extends 'sessionPermissions' | 'goal'>(
    key: K, id: string, mutate: () => Promise<SessionsState[K]>,
  ) => {
    const current = watchSelection(id);
    const latest = trackRequest(key);
    try {
      const value = await mutate();
      if (!current()) return;
      // A concurrent mutation or a domain event may have overtaken the reply.
      if (latest()) set({ [key]: value });
      else await refreshResource(key);
    } catch (err) {
      if (current() && latest()) void refreshResource(key);
      throw err;
    }
  };

  const flushDeltas = () => {
    deltaRaf = null;
    const sessionId = pendingDeltaSessionId;
    const content = pendingContentDelta;
    const reasoning = pendingReasoningDelta;
    const seq = pendingDeltaSeq;
    pendingContentDelta = '';
    pendingReasoningDelta = '';
    pendingDeltaSessionId = null;
    pendingDeltaSeq = 0;
    if (!sessionId) return;
    set(prev => {
      if (prev.activeSessionId !== sessionId) return prev;
      return {
        lastSeq: Math.max(prev.lastSeq, seq),
        ...(content ? { streamingContent: prev.streamingContent + content } : {}),
        ...(reasoning ? { streamingReasoning: prev.streamingReasoning + reasoning } : {}),
      };
    });
  };

  const applyStreamRecord = (sessionId: string, record: StoredRuntimeEvent) => {
    const state = get();
    if (state.activeSessionId !== sessionId) return;
    const effectiveSeq = Math.max(state.lastSeq, pendingDeltaSessionId === sessionId ? pendingDeltaSeq : 0);
    if (record.seq <= effectiveSeq) return;
    const event = record.event;

    // Fast path: batch assistant.delta tokens into animation frames
    if (event.type === 'assistant.delta') {
      if (pendingDeltaSessionId !== null && pendingDeltaSessionId !== sessionId) {
        clearDeltaBuffer();
      }
      pendingDeltaSessionId = sessionId;
      pendingDeltaSeq = record.seq;
      if (event.channel === 'content') pendingContentDelta += event.text;
      else pendingReasoningDelta += event.text;
      if (deltaRaf === null) {
        deltaRaf = requestAnimationFrame(flushDeltas);
      }
      return;
    }

    // Flush any buffered deltas before applying structural events so ordering stays exact
    if (deltaRaf !== null) {
      cancelAnimationFrame(deltaRaf);
      flushDeltas();
    }

    set(prev => {
      if (prev.activeSessionId !== sessionId || record.seq <= prev.lastSeq) return prev;
      const next: Partial<SessionsState> = { lastSeq: record.seq };

      switch (event.type) {
        case 'message.user': {
          next.messages = [...prev.messages, event.message];
          next.messageRunIds = [...prev.messageRunIds, event.runId ?? null];
          next.steerNotice = null;
          next.lastRunError = null;
          next.providerWarning = null;
          next.liveTools = {};
          break;
        }
        case 'steering.queued': {
          next.steerNotice = '已接收纠正要求，当前步骤完成后立即应用。';
          break;
        }
        case 'message.assistant': {
          next.messages = [...prev.messages, event.message];
          next.messageRunIds = [...prev.messageRunIds, event.runId ?? null];
          next.streamingContent = '';
          next.streamingReasoning = '';
          if (event.budget && record.seq >= budgetSeq) {
            budgetSeq = record.seq;
            next.lastBudget = event.budget;
          }
          break;
        }
        case 'tool.started': {
          const existing = runningTool(prev.liveTools, event.toolCallId, event.runId);
          next.liveTools = {
            ...prev.liveTools,
            [event.toolCallId]: {
              runId: event.runId,
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              input: event.input,
              status: 'running',
              startedAt: event.at,
              finishedAt: null,
              subcalls: existing?.toolName === event.toolName ? existing.subcalls : [],
            },
          };
          break;
        }
        case 'tool.finished': {
          next.messages = [...prev.messages, event.message];
          next.messageRunIds = [...prev.messageRunIds, event.runId ?? null];
          const candidate = runningTool(prev.liveTools, event.message.toolCallId, event.runId);
          const existing = candidate?.toolName === event.toolName ? candidate : undefined;
          next.liveTools = {
            ...prev.liveTools,
            [event.message.toolCallId]: {
              runId: event.runId,
              toolCallId: event.message.toolCallId,
              toolName: event.toolName,
              input: existing?.input,
              status: event.message.isError ? 'error' : 'done',
              startedAt: existing?.startedAt ?? null,
              finishedAt: event.at,
              message: event.message,
              subcalls: existing?.subcalls ?? [],
            },
          };
          next.workbenchRevision = prev.workbenchRevision + 1;
          break;
        }
        case 'tool.subcall.started':
        case 'tool.subcall.finished': {
          const parent = openParent(prev, event.parentToolCallId, event.runId);
          if (!parent) break;
          const toolCallId = event.type === 'tool.subcall.started' ? event.toolCallId : event.message.toolCallId;
          const toolName = event.toolName;
          const subs = [...parent.subcalls];
          const index = subs.findIndex(sub => sub.toolCallId === toolCallId);
          const prior = subs[index];
          if (prior && prior.status !== 'running') break;
          const start = prior?.toolName === toolName ? prior : undefined;
          const sub: LiveSubcall = event.type === 'tool.subcall.started'
            ? { toolCallId, toolName, input: event.input, status: 'running', startedAt: event.at, finishedAt: null }
            : {
              toolCallId, toolName, input: start?.input, startedAt: start?.startedAt ?? null,
              status: event.message.isError ? 'error' : 'done', finishedAt: event.at, message: event.message,
            };
          if (index < 0) subs.push(sub);
          else subs[index] = sub;
          next.liveTools = { ...prev.liveTools, [event.parentToolCallId]: { ...parent, subcalls: subs } };
          break;
        }
        case 'approval.requested': {
          const req: ApprovalRequest = {
            approvalId: event.approvalId,
            runId: event.runId ?? '',
            sessionId: event.sessionId,
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            input: event.input,
            createdAt: event.at,
            decision: null,
            resolvedAt: null,
            reason: null,
          };
          next.approvals = [...prev.approvals.filter(a => a.approvalId !== event.approvalId), req];
          if (prev.activity.kind === 'run') {
            next.activity = { kind: 'run', run: { ...prev.activity.run, status: 'awaiting_approval' } };
          }
          if (typeof document !== 'undefined' && document.hidden) {
            next.attentionBadge = prev.attentionBadge + 1;
            maybeNotifyBackground('HelmHarness 需要审批', `工具 ${event.toolName} 等待您的确认`);
          }
          break;
        }
        case 'approval.resolved': {
          next.approvals = prev.approvals.filter(a => a.approvalId !== event.approvalId);
          break;
        }
        case 'run.status': {
          next.providerWarning = null;
          if (event.status === 'running' || event.status === 'awaiting_approval') {
            next.activity = {
              kind: 'run',
              run: {
                runId: event.runId ?? (prev.activity.kind === 'run' ? prev.activity.run.runId : ''),
                sessionId: event.sessionId,
                requestId: prev.activity.kind === 'run' ? prev.activity.run.requestId : '',
                status: event.status,
                createdAt: prev.activity.kind === 'run' ? prev.activity.run.createdAt : event.at,
                updatedAt: event.at,
                error: event.error,
                finishReason: event.finishReason,
              },
            };
          } else {
            next.activity = { kind: 'idle' };
            next.activeCompactionId = null;
            next.streamingContent = '';
            next.streamingReasoning = '';
            next.steerNotice = null;
            next.approvals = [];
            requests.delete('pendingQuestions');
            next.pendingQuestions = [];
            next.workbenchRevision = prev.workbenchRevision + 1;
            if (event.reason === 'fork_history_snapshot' || event.runId === null) {
              // Copied history is not another request from this session.
              next.lastRunError = null;
            } else if (event.status === 'interrupted' || event.status === 'cancelled') {
              next.providerWarning = { runId: event.runId, compactionId: null, seq: record.seq, reason: event.status };
              next.lastRunError = null;
            } else if (event.status === 'failed' && event.error?.details?.providerOutcome === 'unknown') {
              next.providerWarning = { runId: event.runId, compactionId: null, seq: record.seq };
              // Display a fixed caution, never the underlying provider's transport message.
              next.lastRunError = null;
            } else if (event.status === 'failed' && event.error) {
              // The transcript renders this warning beside the partial reply, including after reload.
              const last = prev.messages.at(-1);
              const shownInTurn = event.error.code === 'INCOMPLETE_RESPONSE' && last?.role === 'assistant'
                && last.finishReason === event.finishReason;
              next.lastRunError = shownInTurn ? null : event.error.message;
            }
            if (typeof document !== 'undefined' && document.hidden && event.status === 'completed') {
              next.attentionBadge = prev.attentionBadge + 1;
              maybeNotifyBackground('HelmHarness 任务完成', prev.activeSession?.title ?? '当前会话已完成回复');
            }
          }
          break;
        }
        case 'compaction.started': {
          expectedCompactionId = event.compactionId;
          // A manual request may skip before starting, without calling the model.
          next.providerWarning = null;
          next.activeCompactionId = event.compactionId;
          // Preserve active run state if this is an auto_budget compaction mid-run!
          if (prev.activity.kind !== 'run') {
            next.activity = { kind: 'compaction', compactionId: event.compactionId };
          }
          next.compactionBanner = {
            compactionId: event.compactionId,
            tone: 'running',
            text: `正在压缩上下文（${event.durableMessages} 条消息 · 约 ${event.estimatedTokens} tokens）…`,
          };
          break;
        }
        case 'compaction.completed': {
          next.checkpoint = event.checkpoint;
          next.activeCompactionId = null;
          if (prev.activity.kind === 'compaction') next.activity = { kind: 'idle' };
          if (expectedCompactionId === null || expectedCompactionId === event.compactionId) {
            next.compactionBanner = {
              compactionId: event.compactionId,
              tone: 'completed',
              text: `上下文已压缩：估算 ${event.checkpoint.estimatedTokensBefore} → ${event.checkpoint.estimatedTokensAfter} tokens（覆盖 ${event.checkpoint.coveredMessages} 条消息）`,
            };
            expectedCompactionId = null;
          }
          next.workbenchRevision = prev.workbenchRevision + 1;
          break;
        }
        case 'compaction.skipped': {
          next.activeCompactionId = null;
          if (prev.activity.kind === 'compaction') next.activity = { kind: 'idle' };
          if (expectedCompactionId === null || expectedCompactionId === event.compactionId) {
            next.compactionBanner = {
              compactionId: event.compactionId,
              tone: 'skipped',
              text: `未触发压缩（原因：${event.reason}）`,
            };
            expectedCompactionId = null;
          }
          break;
        }
        case 'compaction.failed': {
          next.activeCompactionId = null;
          if (prev.activity.kind === 'compaction') next.activity = { kind: 'idle' };
          if (expectedCompactionId === null || expectedCompactionId === event.compactionId) {
            if (event.error.details?.providerOutcome === 'unknown') {
              next.providerWarning = {
                runId: null, compactionId: event.compactionId, seq: record.seq,
                ...(event.error.code === 'interrupted' ? { reason: 'interrupted' } : {}),
              };
              next.compactionBanner = null;
            } else {
              next.compactionBanner = {
                compactionId: event.compactionId,
                tone: 'failed',
                text: `压缩失败：${event.error.message || event.reason}`,
              };
            }
            expectedCompactionId = null;
          }
          break;
        }
        case 'compaction.cancelled': {
          next.activeCompactionId = null;
          if (prev.activity.kind === 'compaction') next.activity = { kind: 'idle' };
          if (expectedCompactionId === null || expectedCompactionId === event.compactionId) {
            next.providerWarning = {
              runId: null, compactionId: event.compactionId, seq: record.seq, reason: 'cancelled',
            };
            next.compactionBanner = {
              compactionId: event.compactionId,
              tone: 'cancelled',
              text: '已停止本次上下文压缩，原有历史未受影响。',
            };
            expectedCompactionId = null;
          }
          break;
        }
      }
      // Handle live shell progress events transparently (typed loosely for forward compat)
      const rawType = (event as { type: string }).type;
      if (rawType === 'tool.progress') {
        const pEvt = event as unknown as { toolCallId: string; text: string; runId: string | null };
        const existing = runningTool(prev.liveTools, pEvt.toolCallId, pEvt.runId);
        if (existing) {
          const combined = ((existing.progress ?? '') + pEvt.text).slice(-4000);
          next.liveTools = {
            ...prev.liveTools,
            [pEvt.toolCallId]: { ...existing, progress: combined },
          };
        }
      }
      return next;
    });

    if (event.type === 'tool.started' && event.toolName === 'ask_user') {
      void get().refreshPendingQuestions();
    }
    if (event.type === 'tool.finished' && event.toolName === 'ask_user') {
      requests.delete('pendingQuestions');
      set(prev => ({
        pendingQuestions: prev.pendingQuestions.filter(q => q.toolCallId !== event.message.toolCallId),
      }));
    }
    if (
      event.type === 'run.status' &&
      event.status !== 'running' &&
      event.status !== 'awaiting_approval'
    ) {
      void get().refreshActiveSession();
      void get().loadSessions(false);
    }
  };

  const invalidateEvidence = () => set(prev => ({ evidenceRevision: prev.evidenceRevision + 1 }));

  // Only a current primary snapshot can substitute for a missed deletion
  // event. A missing diagnostic route or a filtered list proves nothing.
  const missingSession = (error: unknown) =>
    error instanceof ApiError && error.status === 404 && error.code === 'SESSION_NOT_FOUND';

  const retireSession = (id: string, reloadList = false) => {
    useUiStore.getState().forgetSession(id);
    clearWorkspaceEdits(id);
    if (reloadList || get().sessionsLoading) void get().loadSessions(false);
    else listRevision++;
    const remaining = get().sessions.filter(s => s.sessionId !== id);
    set({ sessions: remaining });
    if (get().activeSessionId === id) return get().selectSession(remaining[0]?.sessionId ?? null);
  };

  const handleGlobalEvent = (ev: GlobalDomainEvent) => {
    const activeId = get().activeSessionId;
    switch (ev.type) {
      case 'session.created':
      case 'session.updated':
        void get().loadSessions(false);
        if (activeId) void get().refreshBranches();
        break;
      case 'session.deleted':
        void retireSession(ev.sessionId);
        break;
      case 'question.asked':
        if (ev.sessionId === activeId) {
          void get().refreshPendingQuestions();
          if (typeof document !== 'undefined' && document.hidden) {
            set(prev => ({ attentionBadge: prev.attentionBadge + 1 }));
            maybeNotifyBackground('HelmHarness 等待回答', '助手提出了一个需要确认的问题');
          }
        }
        break;
      case 'question.resolved':
        if (ev.sessionId === activeId) {
          requests.delete('pendingQuestions');
          set(prev => ({
            pendingQuestions: prev.pendingQuestions.filter(q => q.questionId !== ev.questionId),
          }));
        }
        break;
      case 'goal.changed':
        if (ev.sessionId === activeId) void get().refreshGoal();
        break;
      case 'files.changed':
        if (ev.sessionId === activeId) void get().refreshSessionFiles();
        break;
      case 'artifacts.changed':
        if (ev.sessionId === activeId) void get().refreshSessionArtifacts();
        break;
      case 'checkpoints.changed':
        if (ev.sessionId === activeId) void get().refreshCheckpoints();
        break;
      case 'permissions.changed':
        if (ev.sessionId === activeId) void get().refreshPermissions();
        break;
      case 'evidence.changed':
        if (ev.sessionId === activeId) invalidateEvidence();
        break;
      case 'settings.changed':
        // A provider change invalidates all sessions' pending consent and comparisons.
        if (activeId) invalidateEvidence();
        break;
      case 'workspace.changed':
        if (ev.sessionId === activeId) {
          set(prev => ({ workbenchRevision: prev.workbenchRevision + 1 }));
        }
        break;
      case 'skills.changed':
        if (ev.sessionId === activeId) void refreshResource('sessionSkills');
        break;
      default:
        break;
    }
  };

  return {
    sessions: [],
    sessionsLoading: true,
    activeSessionId: readStoredSessionId(),
    activeSession: null,
    messages: [],
    messageRunIds: [],
    checkpoint: null,
    approvals: [],
    pendingQuestions: [],
    sessionSkills: [],
    activity: { kind: 'idle' },
    activeCompactionId: null,
    workflow: null,
    goal: null,
    sessionPermissions: null,
    sessionBranches: [],
    sessionFiles: [],
    sessionArtifacts: [],
    sessionCheckpoints: [],
    ...emptyObservability,
    lastSeq: 0,
    streamStatus: 'idle',
    loadingSession: false,
    sessionError: null,
    streamingContent: '',
    streamingReasoning: '',
    liveTools: {},
    compactionBanner: null,
    steerNotice: null,
    lastRunError: null,
    providerWarning: null,
    workbenchRevision: 0,
    attentionBadge: 0,
    evidenceRevision: 0,

    startGlobalSync() {
      if (globalStream === null) {
        globalStream = openGlobalStream({
          onEvent: handleGlobalEvent,
          onReconnected: () => {
            // The domain bus has no replay. Re-read changes made by other tabs.
            invalidateEvidence();
            void get().loadSessions(false);
            void get().refreshActiveSession();
          },
        });
      }
      return () => {
        if (globalStream !== null) {
          globalStream.close();
          globalStream = null;
        }
      };
    },

    clearAttentionBadge() {
      if (get().attentionBadge > 0) set({ attentionBadge: 0 });
    },

    async loadSessions(autoSelect = true) {
      const revision = ++listRevision;
      if (autoSelect) autoSelectGeneration = loadGeneration;
      try {
        const list = await fetchSessions();
        if (revision !== listRevision) return;
        const sorted = [...list].sort((a, b) => b.updatedAt - a.updatedAt);
        const current = get().activeSessionId;
        const selected = sorted.find(s => s.sessionId === current);
        set(prev => ({
          sessions: sorted,
          sessionsLoading: false,
          activeSession: selected && prev.activeSession && selected.updatedAt >= prev.activeSession.updatedAt
            ? selected : prev.activeSession,
        }));
        if (autoSelectGeneration !== loadGeneration) return;
        autoSelectGeneration = null;
        if (selected) {
          if (!get().activeSession && !get().loadingSession) await get().selectSession(selected.sessionId);
        } else {
          await get().selectSession(sorted[0]?.sessionId ?? null);
        }
      } catch (err) {
        if (revision === listRevision) set({ sessionsLoading: false, sessionError: describeError(err) });
      }
    },

    async selectSession(sessionId) {
      loadAbort?.abort();
      loadAbort = null;
      resetObservability();
      requests.clear();
      closeStream();
      expectedCompactionId = null;
      const gen = ++loadGeneration;
      writeStoredSessionId(sessionId);
      set({
        activeSessionId: sessionId,
        activeSession: null,
        messages: [],
        messageRunIds: [],
        checkpoint: null,
        approvals: [],
        pendingQuestions: [],
        sessionSkills: [],
        activity: { kind: 'idle' },
        activeCompactionId: null,
        workflow: null,
        goal: null,
        sessionPermissions: null,
        sessionBranches: [],
        sessionFiles: [],
        sessionArtifacts: [],
        sessionCheckpoints: [],
        ...emptyObservability,
        lastSeq: 0,
        streamStatus: 'idle',
        loadingSession: sessionId !== null,
        sessionError: null,
        streamingContent: '',
        streamingReasoning: '',
        liveTools: {},
        compactionBanner: null,
        steerNotice: null,
        lastRunError: null,
        providerWarning: null,
      });
      if (sessionId === null) return;

      const abort = new AbortController();
      loadAbort = abort;
      try {
        const primary = fetchSession(sessionId, abort.signal);
        const extras = refreshResources(sessionId);
        const view = await primary;
        if (gen !== loadGeneration || abort.signal.aborted) return;

        const partial = view.activity.kind === 'run' && view.partialAssistant?.runId === view.activity.run.runId
          ? view.partialAssistant : undefined;
        set({
          activeSession: view.session,
          messages: [...view.messages],
          messageRunIds: snapshotRunIds(view),
          providerWarning: snapshotWarning(view, sessionId),
          streamingContent: partial?.content ?? '',
          streamingReasoning: partial?.reasoning ?? '',
          checkpoint: view.checkpoint,
          approvals: [...view.approvals],
          activity: view.activity,
          activeCompactionId: view.activity.kind === 'compaction' ? view.activity.compactionId : null,
          lastSeq: view.lastSeq,
          loadingSession: false,
          sessionError: null,
        });

        // Start following the snapshot immediately, even if optional tabs are slow.
        activeStream = openSessionStream({
          sessionId,
          afterSeq: view.lastSeq,
          onRecord: record => applyStreamRecord(sessionId, record),
          onStatus: status => {
            if (gen === loadGeneration) set({ streamStatus: status });
          },
          onReconnected: () => {
            if (gen === loadGeneration) void get().refreshActiveSession();
          },
        });
        await extras;
      } catch (err) {
        if (abort.signal.aborted || gen !== loadGeneration) return;
        if (missingSession(err)) return retireSession(sessionId);
        abort.abort();
        resetObservability();
        requests.clear();
        set({ ...emptyObservability, loadingSession: false, sessionError: describeError(err) });
      }
    },

    async refreshActiveSession() {
      const before = get();
      const id = before.activeSessionId;
      if (!id || !before.activeSession) return;
      const current = watchSelection(id);
      const revision = ++viewRevision;
      const primary = fetchSession(id, loadAbort?.signal).then(view => {
        if (!current() || revision !== viewRevision) return;
        set(prev => {
          // Live state may have buffered deltas, active tools and transient
          // terminal error banners. Never advance past unconsumed SSE records.
          const cursor = Math.max(prev.lastSeq, pendingDeltaSessionId === id ? pendingDeltaSeq : 0);
          if (view.lastSeq !== cursor || prev.activity !== before.activity || prev.approvals !== before.approvals) return prev;
          const ids = snapshotRunIds(view);
          const warning = snapshotWarning(view, id);
          // After a service restart an unfinished compaction.started can itself
          // be the last journal row. Release only that interrupted operation.
          const interrupted = warning?.reason === 'interrupted' && prev.activeCompactionId !== null
            && warning.compactionId === prev.activeCompactionId;
          if (interrupted && expectedCompactionId === prev.activeCompactionId) expectedCompactionId = null;
          return {
            activeSession: view.session,
            messages: refreshedMessages(prev, view, ids),
            messageRunIds: ids,
            ...(interrupted ? { compactionBanner: null } : {}),
            // A response without this optional field cannot invalidate an observed SSE warning.
            providerWarning: warning && warning.seq > (prev.providerWarning?.seq ?? 0) ? warning : prev.providerWarning,
            checkpoint: view.checkpoint,
            approvals: [...view.approvals],
            activity: view.activity,
            // A manual hook may still be running before compaction.started.
            // Keep any automatic compaction owned by the same active run.
            activeCompactionId: view.activity.kind === 'compaction' ? view.activity.compactionId
              : view.activity.kind === 'run' && prev.activity.kind === 'run'
                && view.activity.run.runId === prev.activity.run.runId ? prev.activeCompactionId : null,
          };
        });
      }).catch(error => {
        // A missing or forbidden session invalidates the parallel diagnostic
        // read, even if its response arrived first. Keep transient failures local.
        if (!current() || revision !== viewRevision) return;
        if (missingSession(error)) return retireSession(id, true);
        if (sessionUnavailable(error)) revokeObservability(error);
      });
      await Promise.all([primary, refreshResources(id)]);
    },

    refreshObservability,
    refreshSessionFiles: () => refreshResource('sessionFiles', true),
    refreshSessionArtifacts: () => refreshResource('sessionArtifacts', true),
    refreshCheckpoints: (reason = 'changed') => refreshResource('sessionCheckpoints', reason === 'changed', reason === 'view'),
    refreshPendingQuestions: () => refreshResource('pendingQuestions'),
    refreshGoal: () => refreshResource('goal'),
    refreshPermissions: (reportFailure = false) => refreshResource('sessionPermissions', false, reportFailure),
    refreshBranches: () => refreshResource('sessionBranches'),

    async createNewSession(input) {
      const current = watchSelection(get().activeSessionId);
      const record = await createSession(input);
      await get().loadSessions(false);
      if (current()) await get().selectSession(record.sessionId);
      return record;
    },

    async renameActiveOrTargetSession(sessionId, title) {
      const updated = await renameSession(sessionId, title);
      set(state => ({
        sessions: state.sessions.map(s => (s.sessionId === sessionId ? updated : s)),
        activeSession: state.activeSession?.sessionId === sessionId ? updated : state.activeSession,
      }));
      return updated;
    },

    async deleteTargetSession(sessionId) {
      await deleteSession(sessionId);
      await retireSession(sessionId);
    },

    async sendPrompt(text, options) {
      const id = get().activeSessionId;
      if (!id) throw new Error('请先选择或创建一个会话。');
      const trimmed = text.trim();
      const hasAttachments = Boolean(options?.attachments && options.attachments.length > 0);
      if (!trimmed && !hasAttachments) return;
      checkPendingCorrection(id);
      const effectiveText = trimmed || '请查看并分析我附加的文件/图片。';
      const current = watchSelection(id);
      const { lastSeq } = get();
      const revision = useUiStore.getState().draftRevisionBySession[id];
      const res = await submitPrompt(id, effectiveText, options, revision, () =>
        current() && get().activity.kind === 'idle' && get().lastSeq === lastSeq
        && useUiStore.getState().draftRevisionBySession[id] === revision);
      if (!res) {
        if (current() && get().lastSeq === lastSeq) set({ steerNotice: '已核对原请求，服务已接收这条消息。' });
        return;
      }
      if (!current() || get().lastSeq !== lastSeq || get().activity.kind !== 'idle'
        || (res.run.status !== 'running' && res.run.status !== 'awaiting_approval')) return;
      set(state => ({
        activity: { kind: 'run', run: res.run },
        ...(!res.duplicate && { lastRunError: null, steerNotice: null, providerWarning: null }),
        sessions: state.sessions.map(s => (s.sessionId === id ? { ...s, updatedAt: Date.now() } : s)),
      }));
    },

    async sendSteer(text, skills) {
      const state = get();
      const id = state.activeSessionId;
      if (!id || state.activity.kind !== 'run') {
        throw new Error('当前没有正在运行的任务。');
      }
      const trimmed = text.trim();
      if (!trimmed) return;
      const current = watchSelection(id);
      const revision = useUiStore.getState().draftRevisionBySession[id];
      if (hasPendingPrompt(id)) {
        if (await checkBeforeSteering(id, trimmed, skills, revision)) {
          if (current() && state.activity === get().activity) set({ steerNotice: '已核对上一条消息，未重复提交纠正。' });
          return;
        }
        if (!current() || state.activity !== get().activity) throw new Error('运行已变化，请核对后再纠正。');
      }
      const runId = state.activity.run.runId;
      const result = await submitCorrection(id, { runId, text: trimmed, skills: [...(skills ?? [])], revision }, () => {
        const activity = get().activity;
        return current() && activity.kind === 'run' && activity.run.runId === runId
          && useUiStore.getState().draftRevisionBySession[id] === revision;
      });
      if (!current() || state.lastSeq !== get().lastSeq || state.activity !== get().activity) return;
      set({ steerNotice: result.duplicate
        ? '服务已接收原纠正，本次没有重复提交。'
        : '已接收纠正要求，当前步骤完成后立即应用。' });
    },

    async stopActive(id, rendered) {
      if (!id || get().activeSessionId !== id || rendered.kind === 'idle') return;
      const current = watchSelection(id);
      const target = rendered.kind === 'run'
        ? { kind: 'run' as const, runId: rendered.run.runId }
        : { kind: 'compaction' as const, compactionId: rendered.compactionId };
      try {
        await cancelSession(id, target);
      } finally {
        if (current()) await get().refreshActiveSession();
      }
    },

    async triggerCompaction() {
      const { activeSessionId: id, lastSeq } = get();
      if (!id) return;
      const generation = loadGeneration;
      const res = await submitCompaction(id, () => generation === loadGeneration
        && get().activeSessionId === id && get().activity.kind === 'idle' && get().lastSeq === lastSeq);
      // The event stream can finish before this POST resolves. A late acknowledgement
      // must not revive a finished operation, even if the banner has been dismissed.
      const current = get();
      if (generation !== loadGeneration || current.activeSessionId !== id
        || current.lastSeq !== lastSeq || current.activity.kind !== 'idle') return;
      // A replay acknowledges the original identity, not a new running job.
      if (res.duplicate) {
        set({ steerNotice: '服务已接收原压缩请求，本次没有重复启动。' });
        return current.refreshActiveSession();
      }
      expectedCompactionId = res.compactionId;
      set({
        activity: { kind: 'compaction', compactionId: res.compactionId },
        activeCompactionId: res.compactionId,
        compactionBanner: {
          compactionId: res.compactionId,
          tone: 'running',
          text: '已提交上下文压缩请求…',
        },
      });
    },

    async setPermissionMode(mode, sessionId) {
      const id = get().activeSessionId;
      if (!id || (sessionId !== undefined && id !== sessionId)) throw new Error('会话已切换，请重新选择权限模式。');
      await changeResource('sessionPermissions', id, () => updateSessionPermissions(id, { mode }));
    },

    async removePermissionRule(sessionId, rule) {
      const { activeSessionId, sessionPermissions: policy } = get();
      if (activeSessionId !== sessionId || !policy || rule.effect !== 'allow') {
        throw new Error('会话或授权范围已变化，请刷新后重试。');
      }
      const matches = [...policy.sessionRules, ...policy.persistentRules].filter(item => item.id === rule.id);
      const current = matches[0];
      if (matches.length !== 1 || current?.effect !== 'allow'
        || current.tool !== rule.tool || current.scope !== rule.scope || current.pattern !== rule.pattern) {
        throw new Error('会话或授权范围已变化，请刷新后重试。');
      }
      await changeResource('sessionPermissions', sessionId, () => updateSessionPermissions(sessionId, { removeRuleId: current.id }));
    },

    async decideApproval(approvalId, decision, options) {
      const { activeSessionId, approvals } = get();
      if (!approvals.some(a => a.approvalId === approvalId && a.sessionId === activeSessionId)) {
        throw new Error('该审批已不在当前会话中。');
      }
      const current = watchSelection(activeSessionId);
      await resolveApproval(approvalId, decision, options);
      if (!current()) return;
      set(state => ({
        approvals: state.approvals.filter(a => a.approvalId !== approvalId),
      }));
      await get().refreshActiveSession();
    },

    async answerQuestion(questionId, body) {
      const { activeSessionId, pendingQuestions } = get();
      if (!pendingQuestions.some(q => q.questionId === questionId && q.sessionId === activeSessionId)) {
        throw new Error('该问题已不在当前会话中。');
      }
      const current = watchSelection(activeSessionId);
      await resolveQuestionPrompt(questionId, body);
      if (!current()) return;
      requests.delete('pendingQuestions');
      set(state => ({
        pendingQuestions: prevFilter(state.pendingQuestions, questionId),
      }));
    },

    async createSessionGoal(objective, maxRounds = 8) {
      const id = get().activeSessionId;
      if (!id) throw new Error('请先选择或创建一个会话。');
      await changeResource('goal', id, () => createGoal(id, { objective, maxRounds, arm: true }));
    },

    async cancelSessionGoal(goalId, reason) {
      const id = get().activeSessionId;
      if (!id) return;
      await changeResource('goal', id, () => controlGoal(id, { action: 'cancel', goalId, ...(reason ? { reason } : {}) }));
    },

    async rewindToTurn({ sessionId: id, ...input }) {
      const selected = get();
      if (selected.activeSessionId !== id || selected.activity.kind !== 'idle'
        || selected.lastSeq !== input.expectedLastSeq) {
        throw new Error('会话或历史已变化，请重新确认分支位置。');
      }
      const current = watchSelection(id);
      const session = await submitRewind(id, input, () =>
        current() && get().lastSeq === input.expectedLastSeq && get().activity.kind === 'idle');
      await get().loadSessions(false);
      if (current()) await get().selectSession(session.sessionId);
      return session;
    },

    clearCompactionBanner() {
      set({ compactionBanner: null });
    },

    clearSteerNotice() {
      set({ steerNotice: null });
    },
  };
});

function prevFilter(list: PendingQuestionPrompt[], questionId: string): PendingQuestionPrompt[] {
  return list.filter(q => q.questionId !== questionId);
}
