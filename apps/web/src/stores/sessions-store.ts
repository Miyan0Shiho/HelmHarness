import { create } from 'zustand';
import {
  cancelSession,
  compactSession,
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
  rewindSession,
  steerSession,
  submitMessage,
  updateSessionPermissions,
} from '../api/endpoints.ts';
import { describeError } from '../api/client.ts';
import { openGlobalStream, openSessionStream, type SessionStreamHandle } from '../api/stream.ts';
import type {
  ApprovalRequest,
  ApprovalResolutionAction,
  CompactionCheckpoint,
  ContextBudgetSnapshot,
  GlobalDomainEvent,
  GoalView,
  HistoryMessage,
  PendingQuestionPrompt,
  PermissionMode,
  QuestionAnswerItem,
  SessionActivity,
  SessionArtifactRecord,
  SessionBranchNode,
  SessionFileRecord,
  SessionObservabilityView,
  SessionPermissionPolicy,
  SessionRecord,
  StageCheckpointView,
  StoredRuntimeEvent,
  WorkflowView,
} from '../api/types.ts';

export interface LiveSubcall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly status: 'running' | 'done' | 'error';
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly message?: Extract<HistoryMessage, { role: 'tool' }>;
}

export interface LiveToolEntry {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly status: 'running' | 'done' | 'error';
  readonly startedAt: number;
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

function hydrateBudgetFromObservability(obs: SessionObservabilityView | null): ContextBudgetSnapshot | null {
  if (!obs) return null;
  for (let r = obs.runs.length - 1; r >= 0; r -= 1) {
    const run = obs.runs[r]!;
    for (let c = run.modelCalls.length - 1; c >= 0; c -= 1) {
      const cb = run.modelCalls[c]?.contextBreakdown;
      if (cb) {
        return {
          projectionTokens: cb.historyTokens,
          instructionTokens: cb.instructionTokens + cb.memoryTokens,
          baseSystemTokens: cb.baseSystemTokens,
          additionalInstructionTokens: cb.memoryTokens,
          toolTokens: cb.toolTokens,
          inputTokens: cb.totalInputTokens,
          availableInputTokens: cb.availableInputTokens,
          contextWindowTokens: cb.contextWindowTokens,
          reservedOutputTokens: cb.reservedOutputTokens,
          safetyMarginTokens: cb.safetyMarginTokens,
        };
      }
    }
  }
  return null;
}

interface SessionsState {
  sessions: SessionRecord[];
  sessionsLoading: boolean;
  activeSessionId: string | null;
  activeSession: SessionRecord | null;
  messages: HistoryMessage[];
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
  workbenchRevision: number;
  attentionBadge: number;

  startGlobalSync: () => () => void;
  clearAttentionBadge: () => void;
  loadSessions: (autoSelect?: boolean) => Promise<void>;
  selectSession: (sessionId: string | null) => Promise<void>;
  refreshActiveSession: () => Promise<void>;
  refreshSessionFiles: () => Promise<void>;
  refreshSessionArtifacts: () => Promise<void>;
  refreshCheckpoints: () => Promise<void>;
  refreshPendingQuestions: () => Promise<void>;
  refreshGoal: () => Promise<void>;
  refreshPermissions: () => Promise<void>;
  refreshBranches: () => Promise<void>;
  createNewSession: (input: { cwd?: string; title?: string }) => Promise<SessionRecord>;
  renameActiveOrTargetSession: (sessionId: string, title: string) => Promise<SessionRecord>;
  deleteTargetSession: (sessionId: string) => Promise<void>;
  sendPrompt: (text: string, options?: { skills?: readonly string[]; attachments?: readonly string[] }) => Promise<void>;
  sendSteer: (text: string, skills?: readonly string[]) => Promise<void>;
  stopActive: () => Promise<void>;
  triggerCompaction: () => Promise<void>;
  setPermissionMode: (mode: PermissionMode) => Promise<void>;
  removePermissionRule: (ruleId: string) => Promise<void>;
  decideApproval: (
    approvalId: string,
    decision: ApprovalResolutionAction,
    options?: { reason?: string; rulePattern?: string },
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
    if (!sessionId || (!content && !reasoning)) return;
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
          next.steerNotice = null;
          next.lastRunError = null;
          next.liveTools = {};
          break;
        }
        case 'steering.queued': {
          next.steerNotice = '已接收纠正要求，当前步骤完成后立即应用。';
          break;
        }
        case 'message.assistant': {
          next.messages = [...prev.messages, event.message];
          next.streamingContent = '';
          next.streamingReasoning = '';
          if (event.budget) next.lastBudget = event.budget;
          break;
        }
        case 'tool.started': {
          const existing = prev.liveTools[event.toolCallId];
          next.liveTools = {
            ...prev.liveTools,
            [event.toolCallId]: {
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              input: event.input,
              status: 'running',
              startedAt: event.at,
              finishedAt: null,
              subcalls: existing?.subcalls ?? [],
            },
          };
          break;
        }
        case 'tool.finished': {
          next.messages = [...prev.messages, event.message];
          const existing = prev.liveTools[event.message.toolCallId];
          next.liveTools = {
            ...prev.liveTools,
            [event.message.toolCallId]: {
              toolCallId: event.message.toolCallId,
              toolName: event.toolName,
              input: existing?.input ?? {},
              status: event.message.isError ? 'error' : 'done',
              startedAt: existing?.startedAt ?? event.at,
              finishedAt: event.at,
              message: event.message,
              subcalls: existing?.subcalls ?? [],
            },
          };
          next.workbenchRevision = prev.workbenchRevision + 1;
          break;
        }
        case 'tool.subcall.started': {
          const parent = prev.liveTools[event.parentToolCallId];
          const sub: LiveSubcall = {
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            input: event.input,
            status: 'running',
            startedAt: event.at,
            finishedAt: null,
          };
          const parentEntry: LiveToolEntry = parent
            ? { ...parent, subcalls: [...parent.subcalls.filter(s => s.toolCallId !== event.toolCallId), sub] }
            : {
              toolCallId: event.parentToolCallId,
              toolName: 'run_code',
              input: {},
              status: 'running',
              startedAt: event.at,
              finishedAt: null,
              subcalls: [sub],
            };
          next.liveTools = { ...prev.liveTools, [event.parentToolCallId]: parentEntry };
          break;
        }
        case 'tool.subcall.finished': {
          const parent = prev.liveTools[event.parentToolCallId];
          if (parent) {
            const updatedSubs = parent.subcalls.map(s =>
              s.toolCallId === event.message.toolCallId
                ? {
                  ...s,
                  status: (event.message.isError ? 'error' : 'done') as 'done' | 'error',
                  finishedAt: event.at,
                  message: event.message,
                }
                : s,
            );
            next.liveTools = {
              ...prev.liveTools,
              [event.parentToolCallId]: { ...parent, subcalls: updatedSubs },
            };
          }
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
            next.pendingQuestions = [];
            next.workbenchRevision = prev.workbenchRevision + 1;
            if (event.status === 'failed' && event.error) {
              // The transcript renders this warning beside the partial reply, including after reload.
              const last = prev.messages.at(-1);
              const shownInTurn = event.error.code === 'INCOMPLETE_RESPONSE' && last?.role === 'assistant'
                && last.finishReason === event.finishReason;
              next.lastRunError = shownInTurn ? null : event.error.message;
            } else if (event.status === 'cancelled') {
              next.lastRunError = null;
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
            next.compactionBanner = {
              compactionId: event.compactionId,
              tone: 'failed',
              text: `压缩失败：${event.error.message || event.reason}`,
            };
            expectedCompactionId = null;
          }
          break;
        }
        case 'compaction.cancelled': {
          next.activeCompactionId = null;
          if (prev.activity.kind === 'compaction') next.activity = { kind: 'idle' };
          if (expectedCompactionId === null || expectedCompactionId === event.compactionId) {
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
        const pEvt = event as unknown as { toolCallId: string; text: string };
        const existing = prev.liveTools[pEvt.toolCallId];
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

  const handleGlobalEvent = (ev: GlobalDomainEvent) => {
    const activeId = get().activeSessionId;
    switch (ev.type) {
      case 'session.created':
      case 'session.updated':
        void get().loadSessions(false);
        if (activeId) void get().refreshBranches();
        break;
      case 'session.deleted':
        set(state => ({
          sessions: state.sessions.filter(s => s.sessionId !== ev.sessionId),
        }));
        if (activeId === ev.sessionId) {
          const nextId = get().sessions[0]?.sessionId ?? null;
          void get().selectSession(nextId);
        }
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
      case 'workspace.changed':
        if (ev.sessionId === activeId) {
          set(prev => ({ workbenchRevision: prev.workbenchRevision + 1 }));
        }
        break;
      case 'skills.changed':
        if (ev.sessionId === activeId) {
          void fetchSessionInstructions(ev.sessionId)
            .then(instr => {
              if (get().activeSessionId === ev.sessionId) {
                set({ sessionSkills: instr.skills.map(s => s.name) });
              }
            })
            .catch(() => {});
        }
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
    sessionObservability: null,
    lastSeq: 0,
    streamStatus: 'idle',
    loadingSession: false,
    sessionError: null,
    streamingContent: '',
    streamingReasoning: '',
    liveTools: {},
    lastBudget: null,
    compactionBanner: null,
    steerNotice: null,
    lastRunError: null,
    workbenchRevision: 0,
    attentionBadge: 0,

    startGlobalSync() {
      if (globalStream === null) {
        globalStream = openGlobalStream({ onEvent: handleGlobalEvent });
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
      try {
        const list = await fetchSessions();
        const sorted = [...list].sort((a, b) => b.updatedAt - a.updatedAt);
        set({ sessions: sorted, sessionsLoading: false });
        if (!autoSelect) return;
        const current = get().activeSessionId;
        if (current && sorted.some(s => s.sessionId === current)) {
          if (get().activeSession?.sessionId !== current) {
            await get().selectSession(current);
          }
        } else if (sorted.length > 0) {
          await get().selectSession(sorted[0]!.sessionId);
        } else {
          await get().selectSession(null);
        }
      } catch (err) {
        set({ sessionsLoading: false, sessionError: describeError(err) });
      }
    },

    async selectSession(sessionId) {
      loadAbort?.abort();
      closeStream();
      expectedCompactionId = null;
      const gen = ++loadGeneration;
      writeStoredSessionId(sessionId);

      if (sessionId === null) {
        set({
          activeSessionId: null,
          activeSession: null,
          messages: [],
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
          sessionObservability: null,
          lastSeq: 0,
          streamStatus: 'idle',
          loadingSession: false,
          sessionError: null,
          streamingContent: '',
          streamingReasoning: '',
          liveTools: {},
          lastBudget: null,
          compactionBanner: null,
          steerNotice: null,
          lastRunError: null,
        });
        return;
      }

      const abort = new AbortController();
      loadAbort = abort;
      // Clear previous session data immediately to eliminate cross-session ghosting
      set({
        activeSessionId: sessionId,
        activeSession: null,
        messages: [],
        checkpoint: null,
        approvals: [],
        pendingQuestions: [],
        activity: { kind: 'idle' },
        activeCompactionId: null,
        workflow: null,
        goal: null,
        sessionPermissions: null,
        sessionBranches: [],
        sessionFiles: [],
        sessionArtifacts: [],
        sessionCheckpoints: [],
        sessionObservability: null,
        lastSeq: 0,
        loadingSession: true,
        sessionError: null,
        streamingContent: '',
        streamingReasoning: '',
        liveTools: {},
        compactionBanner: null,
        steerNotice: null,
        lastRunError: null,
        lastBudget: null,
      });

      try {
        const [
          view,
          workflow,
          goal,
          filesRes,
          artifactsRes,
          checkpointsRes,
          obsView,
          questionsRes,
          instrView,
          permissionsView,
          branchesRes,
        ] = await Promise.all([
          fetchSession(sessionId, abort.signal),
          fetchWorkflow(sessionId, abort.signal).catch(() => null),
          fetchGoal(sessionId, abort.signal).catch(() => null),
          fetchSessionFiles(sessionId, abort.signal).catch(() => ({ files: [] })),
          fetchSessionArtifacts(sessionId, abort.signal).catch(() => ({ artifacts: [] })),
          fetchCheckpoints(sessionId, abort.signal).catch(() => ({ checkpoints: [] })),
          fetchObservability(sessionId, abort.signal).catch(() => null),
          fetchPendingQuestions(sessionId, abort.signal).catch(() => ({ questions: [] })),
          fetchSessionInstructions(sessionId, abort.signal).catch(() => null),
          fetchSessionPermissions(sessionId, abort.signal).catch(() => null),
          fetchSessionBranches(sessionId, abort.signal).catch(() => ({ branches: [] })),
        ]);
        if (gen !== loadGeneration || abort.signal.aborted) return;

        set({
          activeSession: view.session,
          messages: [...view.messages],
          checkpoint: view.checkpoint,
          approvals: [...view.approvals],
          pendingQuestions: questionsRes.questions,
          sessionSkills: instrView ? instrView.skills.map(s => s.name) : [],
          activity: view.activity,
          activeCompactionId: view.activity.kind === 'compaction' ? view.activity.compactionId : null,
          workflow,
          goal,
          sessionPermissions: permissionsView,
          sessionBranches: branchesRes.branches,
          sessionFiles: filesRes.files,
          sessionArtifacts: artifactsRes.artifacts,
          sessionCheckpoints: checkpointsRes.checkpoints,
          sessionObservability: obsView,
          lastBudget: hydrateBudgetFromObservability(obsView),
          lastSeq: view.lastSeq,
          loadingSession: false,
          sessionError: null,
        });

        activeStream = openSessionStream({
          sessionId,
          afterSeq: view.lastSeq,
          onRecord: record => applyStreamRecord(sessionId, record),
          onStatus: status => {
            if (get().activeSessionId === sessionId) set({ streamStatus: status });
          },
          onReconnected: () => {
            if (get().activeSessionId === sessionId) void get().refreshActiveSession();
          },
        });
      } catch (err) {
        if (abort.signal.aborted || gen !== loadGeneration) return;
        set({ loadingSession: false, sessionError: describeError(err) });
      }
    },

    async refreshActiveSession() {
      const id = get().activeSessionId;
      if (!id) return;
      const gen = loadGeneration;
      try {
        const [view, workflow, goal, filesRes, artifactsRes, checkpointsRes, obsView, questionsRes, permissionsView, branchesRes] = await Promise.all([
          fetchSession(id),
          fetchWorkflow(id).catch(() => null),
          fetchGoal(id).catch(() => null),
          fetchSessionFiles(id).catch(() => ({ files: [] })),
          fetchSessionArtifacts(id).catch(() => ({ artifacts: [] })),
          fetchCheckpoints(id).catch(() => ({ checkpoints: [] })),
          fetchObservability(id).catch(() => null),
          fetchPendingQuestions(id).catch(() => ({ questions: [] })),
          fetchSessionPermissions(id).catch(() => null),
          fetchSessionBranches(id).catch(() => ({ branches: [] })),
        ]);
        if (gen !== loadGeneration || get().activeSessionId !== id) return;
        set(prev => {
          // Gate message/activity overwrite on lastSeq so stale HTTP responses never clobber newer SSE frames!
          const isFreshSnapshot = view.lastSeq >= prev.lastSeq;
          const hydratedBudget = hydrateBudgetFromObservability(obsView);
          return {
            activeSession: view.session,
            ...(isFreshSnapshot
              ? {
                messages: [...view.messages],
                checkpoint: view.checkpoint,
                approvals: [...view.approvals],
                activity: view.activity,
                lastSeq: view.lastSeq,
              }
              : {}),
            pendingQuestions: questionsRes.questions,
            workflow: workflow ?? prev.workflow,
            goal: goal ?? prev.goal,
            sessionPermissions: permissionsView ?? prev.sessionPermissions,
            sessionBranches: branchesRes.branches.length > 0 ? branchesRes.branches : prev.sessionBranches,
            sessionFiles: filesRes.files,
            sessionArtifacts: artifactsRes.artifacts,
            sessionCheckpoints: checkpointsRes.checkpoints,
            sessionObservability: obsView ?? prev.sessionObservability,
            lastBudget: prev.lastBudget ?? hydratedBudget,
          };
        });
      } catch {
        // Keep current view on transient refresh failure.
      }
    },

    async refreshSessionFiles() {
      const id = get().activeSessionId;
      if (!id) return;
      try {
        const res = await fetchSessionFiles(id);
        if (get().activeSessionId === id) {
          set(prev => ({ sessionFiles: res.files, workbenchRevision: prev.workbenchRevision + 1 }));
        }
      } catch { /* ignore */ }
    },

    async refreshSessionArtifacts() {
      const id = get().activeSessionId;
      if (!id) return;
      try {
        const res = await fetchSessionArtifacts(id);
        if (get().activeSessionId === id) {
          set(prev => ({ sessionArtifacts: res.artifacts, workbenchRevision: prev.workbenchRevision + 1 }));
        }
      } catch { /* ignore */ }
    },

    async refreshCheckpoints() {
      const id = get().activeSessionId;
      if (!id) return;
      try {
        const res = await fetchCheckpoints(id);
        if (get().activeSessionId === id) {
          set(prev => ({ sessionCheckpoints: res.checkpoints, workbenchRevision: prev.workbenchRevision + 1 }));
        }
      } catch { /* ignore */ }
    },

    async refreshPendingQuestions() {
      const id = get().activeSessionId;
      if (!id) return;
      try {
        const res = await fetchPendingQuestions(id);
        if (get().activeSessionId === id) {
          set({ pendingQuestions: res.questions });
        }
      } catch { /* ignore */ }
    },

    async refreshGoal() {
      const id = get().activeSessionId;
      if (!id) return;
      try {
        const goal = await fetchGoal(id);
        if (get().activeSessionId === id) set({ goal });
      } catch { /* ignore */ }
    },

    async refreshPermissions() {
      const id = get().activeSessionId;
      if (!id) return;
      try {
        const policy = await fetchSessionPermissions(id);
        if (get().activeSessionId === id) set({ sessionPermissions: policy });
      } catch { /* ignore */ }
    },

    async refreshBranches() {
      const id = get().activeSessionId;
      if (!id) return;
      try {
        const res = await fetchSessionBranches(id);
        if (get().activeSessionId === id) set({ sessionBranches: res.branches });
      } catch { /* ignore */ }
    },

    async createNewSession(input) {
      const record = await createSession(input);
      await get().loadSessions(false);
      await get().selectSession(record.sessionId);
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
      const wasActive = get().activeSessionId === sessionId;
      const remaining = get().sessions.filter(s => s.sessionId !== sessionId);
      set({ sessions: remaining });
      if (wasActive) {
        await get().selectSession(remaining[0]?.sessionId ?? null);
      }
    },

    async sendPrompt(text, options) {
      const id = get().activeSessionId;
      if (!id) throw new Error('请先选择或创建一个会话。');
      const trimmed = text.trim();
      const hasAttachments = Boolean(options?.attachments && options.attachments.length > 0);
      if (!trimmed && !hasAttachments) return;
      const effectiveText = trimmed || '请查看并分析我附加的文件/图片。';
      set({ lastRunError: null, steerNotice: null });
      const res = await submitMessage(id, crypto.randomUUID(), effectiveText, options);
      set(state => ({
        activity: { kind: 'run', run: res.run },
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
      await steerSession(id, state.activity.run.runId, crypto.randomUUID(), trimmed, skills);
      set({ steerNotice: '已接收纠正要求，当前步骤完成后立即应用。' });
    },

    async stopActive() {
      const id = get().activeSessionId;
      if (!id) return;
      await cancelSession(id);
      await get().refreshActiveSession();
    },

    async triggerCompaction() {
      const { activeSessionId: id, lastSeq } = get();
      if (!id) return;
      const generation = loadGeneration;
      const res = await compactSession(id, crypto.randomUUID());
      // The event stream can finish before this POST resolves. A late acknowledgement
      // must not revive a finished operation, even if the banner has been dismissed.
      const current = get();
      if (generation !== loadGeneration || current.activeSessionId !== id
        || current.lastSeq !== lastSeq || current.activity.kind !== 'idle') return;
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

    async setPermissionMode(mode) {
      const id = get().activeSessionId;
      if (!id) return;
      const next = await updateSessionPermissions(id, { mode });
      if (get().activeSessionId === id) set({ sessionPermissions: next });
    },

    async removePermissionRule(ruleId) {
      const id = get().activeSessionId;
      if (!id) return;
      const next = await updateSessionPermissions(id, { removeRuleId: ruleId });
      if (get().activeSessionId === id) set({ sessionPermissions: next });
    },

    async decideApproval(approvalId, decision, options) {
      await resolveApproval(approvalId, decision, options);
      set(state => ({
        approvals: state.approvals.filter(a => a.approvalId !== approvalId),
      }));
      await get().refreshPermissions();
      await get().refreshActiveSession();
    },

    async answerQuestion(questionId, body) {
      await resolveQuestionPrompt(questionId, body);
      set(state => ({
        pendingQuestions: prevFilter(state.pendingQuestions, questionId),
      }));
    },

    async createSessionGoal(objective, maxRounds = 8) {
      const id = get().activeSessionId;
      if (!id) throw new Error('请先选择或创建一个会话。');
      const goal = await createGoal(id, { objective, maxRounds, arm: true });
      if (get().activeSessionId === id) set({ goal });
    },

    async cancelSessionGoal(goalId, reason) {
      const id = get().activeSessionId;
      if (!id) return;
      const goal = await controlGoal(id, { action: 'cancel', goalId, ...(reason ? { reason } : {}) });
      if (get().activeSessionId === id) set({ goal });
    },

    async rewindToTurn(input) {
      const id = get().activeSessionId;
      if (!id) throw new Error('当前没有活动会话。');
      const res = await rewindSession(id, input);
      await get().loadSessions(false);
      await get().selectSession(res.session.sessionId);
      return res.session;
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
