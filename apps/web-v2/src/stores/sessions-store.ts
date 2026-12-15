import { create } from 'zustand';
import {
  cancelSession,
  compactSession,
  createSession,
  deleteSession,
  fetchCheckpoints,
  fetchGoal,
  fetchObservability,
  fetchPendingQuestions,
  fetchSession,
  fetchSessionArtifacts,
  fetchSessionFiles,
  fetchSessionInstructions,
  fetchSessions,
  fetchWorkflow,
  renameSession,
  resolveApproval,
  resolveQuestionPrompt,
  steerSession,
  submitMessage,
} from '../api/endpoints.ts';
import { describeError } from '../api/client.ts';
import { openSessionStream, type SessionStreamHandle } from '../api/stream.ts';
import type {
  ApprovalRequest,
  CompactionCheckpoint,
  ContextBudgetSnapshot,
  GoalView,
  HistoryMessage,
  PendingQuestionPrompt,
  QuestionAnswerItem,
  SessionActivity,
  SessionArtifactRecord,
  SessionFileRecord,
  SessionObservabilityView,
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
  workflow: WorkflowView | null;
  goal: GoalView | null;
  sessionFiles: SessionFileRecord[];
  sessionArtifacts: SessionArtifactRecord[];
  sessionCheckpoints: StageCheckpointView[];
  sessionObservability: SessionObservabilityView | null;
  lastSeq: number;
  streamStatus: 'idle' | 'connecting' | 'connected' | 'reconnecting';
  loadingSession: boolean;
  sessionError: string | null;

  // Live streaming state for the currently active turn
  streamingContent: string;
  streamingReasoning: string;
  liveTools: Record<string, LiveToolEntry>;
  lastBudget: ContextBudgetSnapshot | null;
  compactionBanner: CompactionBanner | null;
  steerNotice: string | null;
  lastRunError: string | null;
  /** Bumped on terminal events / file mutations so right workbench panels can refresh cleanly */
  workbenchRevision: number;

  loadSessions: (autoSelect?: boolean) => Promise<void>;
  selectSession: (sessionId: string | null) => Promise<void>;
  refreshActiveSession: () => Promise<void>;
  refreshSessionFiles: () => Promise<void>;
  refreshCheckpoints: () => Promise<void>;
  refreshPendingQuestions: () => Promise<void>;
  refreshGoal: () => Promise<void>;
  createNewSession: (input: { cwd?: string; title?: string }) => Promise<SessionRecord>;
  renameActiveOrTargetSession: (sessionId: string, title: string) => Promise<SessionRecord>;
  deleteTargetSession: (sessionId: string) => Promise<void>;
  sendPrompt: (text: string, skills?: readonly string[]) => Promise<void>;
  sendSteer: (text: string) => Promise<void>;
  stopActive: () => Promise<void>;
  triggerCompaction: () => Promise<void>;
  decideApproval: (approvalId: string, decision: 'approve' | 'deny', reason?: string) => Promise<void>;
  answerQuestion: (
    questionId: string,
    body:
      | { readonly action: 'answer'; readonly answers: readonly QuestionAnswerItem[] }
      | { readonly action: 'dismiss'; readonly note?: string },
  ) => Promise<void>;
  clearCompactionBanner: () => void;
  clearSteerNotice: () => void;
}

let activeStream: SessionStreamHandle | null = null;
let loadAbort: AbortController | null = null;
let loadGeneration = 0;
let expectedCompactionId: string | null = null;

function closeStream(): void {
  if (activeStream !== null) {
    activeStream.close();
    activeStream = null;
  }
}

export const useSessionsStore = create<SessionsState>((set, get) => {
  const applyStreamRecord = (sessionId: string, record: StoredRuntimeEvent) => {
    const state = get();
    if (state.activeSessionId !== sessionId) return;
    if (record.seq <= state.lastSeq) return;
    const event = record.event;

    set(prev => {
      if (prev.activeSessionId !== sessionId || record.seq <= prev.lastSeq) return prev;
      const next: Partial<SessionsState> = { lastSeq: record.seq };

      switch (event.type) {
        case 'message.user': {
          next.messages = [...prev.messages, event.message];
          next.steerNotice = null;
          next.lastRunError = null;
          break;
        }
        case 'steering.queued': {
          next.steerNotice = '已接收纠正要求，当前步骤完成后立即应用。';
          break;
        }
        case 'assistant.delta': {
          if (event.channel === 'content') {
            next.streamingContent = prev.streamingContent + event.text;
          } else {
            next.streamingReasoning = prev.streamingReasoning + event.text;
          }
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
            next.streamingContent = '';
            next.streamingReasoning = '';
            next.steerNotice = null;
            next.approvals = [];
            next.pendingQuestions = [];
            next.workbenchRevision = prev.workbenchRevision + 1;
            if (event.status === 'failed' && event.error) {
              next.lastRunError = event.error.message;
            } else if (event.status === 'cancelled') {
              next.lastRunError = null;
            }
          }
          break;
        }
        case 'compaction.started': {
          expectedCompactionId = event.compactionId;
          next.activity = { kind: 'compaction', compactionId: event.compactionId };
          next.compactionBanner = {
            compactionId: event.compactionId,
            tone: 'running',
            text: `正在压缩上下文（${event.durableMessages} 条消息 · 约 ${event.estimatedTokens} tokens）…`,
          };
          break;
        }
        case 'compaction.completed': {
          next.checkpoint = event.checkpoint;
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
      return next;
    });

    // Authoritative resync after terminal run status so partial interrupted messages / updated timestamps sync cleanly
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
    workflow: null,
    goal: null,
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
          workflow: null,
          goal: null,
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
      set({
        activeSessionId: sessionId,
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
        const [view, workflow, goal, filesRes, artifactsRes, checkpointsRes, obsView, questionsRes, instrView] = await Promise.all([
          fetchSession(sessionId, abort.signal),
          fetchWorkflow(sessionId, abort.signal).catch(() => null),
          fetchGoal(sessionId, abort.signal).catch(() => null),
          fetchSessionFiles(sessionId, abort.signal).catch(() => ({ files: [] })),
          fetchSessionArtifacts(sessionId, abort.signal).catch(() => ({ artifacts: [] })),
          fetchCheckpoints(sessionId, abort.signal).catch(() => ({ checkpoints: [] })),
          fetchObservability(sessionId, abort.signal).catch(() => null),
          fetchPendingQuestions(sessionId, abort.signal).catch(() => ({ questions: [] })),
          fetchSessionInstructions(sessionId, abort.signal).catch(() => null),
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
          workflow,
          goal,
          sessionFiles: filesRes.files,
          sessionArtifacts: artifactsRes.artifacts,
          sessionCheckpoints: checkpointsRes.checkpoints,
          sessionObservability: obsView,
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
        const [view, workflow, goal, filesRes, artifactsRes, checkpointsRes, obsView, questionsRes] = await Promise.all([
          fetchSession(id),
          fetchWorkflow(id).catch(() => null),
          fetchGoal(id).catch(() => null),
          fetchSessionFiles(id).catch(() => ({ files: [] })),
          fetchSessionArtifacts(id).catch(() => ({ artifacts: [] })),
          fetchCheckpoints(id).catch(() => ({ checkpoints: [] })),
          fetchObservability(id).catch(() => null),
          fetchPendingQuestions(id).catch(() => ({ questions: [] })),
        ]);
        if (gen !== loadGeneration || get().activeSessionId !== id) return;
        set(prev => ({
          activeSession: view.session,
          messages: [...view.messages],
          checkpoint: view.checkpoint,
          approvals: [...view.approvals],
          pendingQuestions: questionsRes.questions,
          activity: view.activity,
          workflow: workflow ?? prev.workflow,
          goal: goal ?? prev.goal,
          sessionFiles: filesRes.files,
          sessionArtifacts: artifactsRes.artifacts,
          sessionCheckpoints: checkpointsRes.checkpoints,
          sessionObservability: obsView ?? prev.sessionObservability,
          lastSeq: Math.max(prev.lastSeq, view.lastSeq),
        }));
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

    async sendPrompt(text, skills) {
      const id = get().activeSessionId;
      if (!id) throw new Error('请先选择或创建一个会话。');
      const trimmed = text.trim();
      if (!trimmed) return;
      set({ lastRunError: null, steerNotice: null });
      const res = await submitMessage(id, crypto.randomUUID(), trimmed, skills);
      set(state => ({
        activity: { kind: 'run', run: res.run },
        sessions: state.sessions.map(s => (s.sessionId === id ? { ...s, updatedAt: Date.now() } : s)),
      }));
    },

    async sendSteer(text) {
      const state = get();
      const id = state.activeSessionId;
      if (!id || state.activity.kind !== 'run') {
        throw new Error('当前没有正在运行的任务。');
      }
      const trimmed = text.trim();
      if (!trimmed) return;
      await steerSession(id, state.activity.run.runId, crypto.randomUUID(), trimmed);
      set({ steerNotice: '已接收纠正要求，当前步骤完成后立即应用。' });
    },

    async stopActive() {
      const id = get().activeSessionId;
      if (!id) return;
      await cancelSession(id);
      await get().refreshActiveSession();
    },

    async triggerCompaction() {
      const id = get().activeSessionId;
      if (!id) return;
      const res = await compactSession(id, crypto.randomUUID());
      expectedCompactionId = res.compactionId;
      set({
        activity: { kind: 'compaction', compactionId: res.compactionId },
        compactionBanner: {
          compactionId: res.compactionId,
          tone: 'running',
          text: '已提交上下文压缩请求…',
        },
      });
    },

    async decideApproval(approvalId, decision, reason) {
      await resolveApproval(approvalId, decision, reason);
      set(state => ({
        approvals: state.approvals.filter(a => a.approvalId !== approvalId),
      }));
      await get().refreshActiveSession();
    },

    async answerQuestion(questionId, body) {
      await resolveQuestionPrompt(questionId, body);
      set(state => ({
        pendingQuestions: state.pendingQuestions.filter(q => q.questionId !== questionId),
      }));
    },

    clearCompactionBanner() {
      set({ compactionBanner: null });
    },

    clearSteerNotice() {
      set({ steerNotice: null });
    },
  };
});
