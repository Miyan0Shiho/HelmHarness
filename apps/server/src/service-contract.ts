import type { TraceBundle, TraceOverview, TracePage, TraceQuery } from '@helmharness/contracts';
import type {
  ApprovalResolutionAction,
  EvidenceMutation,
  EvidenceView,
  PermissionMode,
  SessionPermissionPolicy,
} from '@helmharness/contracts';
import type {
  ApprovalRequest, CompactionCheckpoint, HistoryMessage, RunRecord, StoredRuntimeEvent, SubmitInput,
} from '@helmharness/runtime';
import type { ProviderWarning, SessionRecord } from './storage/index.ts';
import type { SettingsStore } from './settings.ts';
import type { GoalDriverReport, GoalRecord } from './goals/index.ts';
import type { McpManagementApi } from './mcp-management/http.ts';
import type { MemoryManagementApi } from './memory/index.ts';
import type { HookManagementApi } from './hooks/index.ts';
import type { FileArtifactManagementApi } from './files/index.ts';
import type { CheckpointManagementApi, FileCheckpointView, RestoreResult } from './checkpoints/index.ts';
import type { QuestionManagementApi } from './questions/index.ts';
import type { SessionObservabilityView } from './observability/index.ts';
import type { BrowserSessionManager } from './browser/index.ts';
import type { DesktopManager } from './desktop/index.ts';
import type { ManagedWorktree, ReviewTarget } from './workflows/index.ts';
import type { ProcessTaskView, TaskOutputPage, TaskOutputTail } from './tools/process-tasks.ts';
import type { WorkflowProfile } from './workflow-profile.ts';
import type { InstructionDiagnostic, SkillDiagnostic, SkillNameConflict, SkillSource } from './instructions/index.ts';

export interface InstructionsView {
  readonly cwd: string;
  readonly projectRoot: string;
  readonly agents: readonly {
    readonly path: string;
    readonly scope: string;
    readonly bytes: number;
  }[];
  readonly agentsDiagnostics: readonly InstructionDiagnostic[];
  readonly skills: readonly {
    readonly name: string;
    readonly description: string;
    readonly source: SkillSource;
    readonly path: string;
  }[];
  readonly skillDiagnostics: readonly SkillDiagnostic[];
  readonly skillConflicts: readonly SkillNameConflict[];
  readonly activatedSkills: readonly {
    readonly name: string;
    readonly source: SkillSource;
  }[];
}

export type SettingsView = ReturnType<SettingsStore['view']>;

export type SessionActivity =
  | { readonly kind: 'idle' }
  | { readonly kind: 'run'; readonly run: RunRecord }
  | { readonly kind: 'compaction'; readonly compactionId: string };

export interface SessionView {
  readonly session: SessionRecord;
  /** Durable cursor and projection come from the same read transaction. */
  readonly lastSeq: number;
  readonly messages: readonly HistoryMessage[];
  /** Aligned with messages; null when a legacy record has no verifiable run. */
  readonly messageRunIds: readonly (string | null)[];
  /** Journal deltas from the active run after the last committed message, through lastSeq. */
  readonly partialAssistant?: { readonly runId: string; readonly content: string; readonly reasoning: string };
  /** Only while idle. Omission of reason means an unconfirmed provider outcome. */
  readonly providerWarning?: ProviderWarning;
  readonly checkpoint: CompactionCheckpoint | null;
  readonly approvals: readonly ApprovalRequest[];
  readonly activity: SessionActivity;
}

export interface ServiceInfo {
  readonly demo: boolean;
  /** True when a provider is configured or the local demonstration is selected. */
  readonly configured: boolean;
  /** Host support for the OS sandbox required by service shell and task tools. */
  readonly sandboxAvailable: boolean;
  readonly model: string;
  readonly defaultWorkspace: string;
}

export interface GoalView {
  readonly goal: GoalRecord | null;
  readonly driver: GoalDriverReport | null;
}

/** UI control is explicit; reading a goal never arms autonomous continuation. */
export type GoalControlInput = {
  readonly sessionId: string;
  readonly goalId: string;
} & (
  // Legacy HTTP clients supply no revision. Null can only yield a conflict.
  | { readonly action: 'resume'; readonly expectedRevision: number | null }
  | { readonly action: 'pause' | 'stop' }
  | { readonly action: 'cancel'; readonly reason?: string }
  | { readonly action: 'budget'; readonly expectedRevision: number; readonly maxRounds: number }
);

export interface CreateGoalRequestInput {
  readonly sessionId: string;
  readonly objective: string;
  readonly maxRounds?: number;
  readonly arm?: boolean;
}

export type ServiceNotification =
  | { readonly kind: 'event'; readonly record: StoredRuntimeEvent }
  | { readonly kind: 'session-created'; readonly session: SessionRecord }
  | { readonly kind: 'session-updated'; readonly session: SessionRecord }
  | { readonly kind: 'session-deleted'; readonly sessionId: string }
  | { readonly kind: 'evidence-changed'; readonly sessionId: string }
  | { readonly kind: 'settings-changed'; readonly settings: SettingsView };

export interface ModelTestResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly models: readonly string[];
  readonly error?: string;
}

export interface AvailableModelsView {
  readonly source: 'live' | 'catalog';
  readonly models: readonly {
    readonly id: string;
    readonly label: string;
    readonly description: string;
    readonly contextWindow: number;
    readonly maxOutputTokens: number;
    readonly supportsVision: boolean;
    readonly supportsThinking: boolean;
    readonly supportsReasoningEffort: boolean;
    readonly pricingUsdPerMillion?: {
      readonly inputMiss: number;
      readonly inputCacheHit: number;
      readonly output: number;
    };
  }[];
  readonly error?: string;
}

export interface SessionBranchNode {
  readonly sessionId: string;
  readonly title: string | null;
  readonly cwd: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly parentSessionId: string | null;
  readonly forkMessageCount: number | null;
  readonly messageCount: number;
  readonly isCurrent: boolean;
}

export interface RewindSessionInput {
  readonly sessionId: string;
  readonly messageCount: number;
  readonly expectedLastSeq?: number;
  readonly newPrompt?: string;
  readonly requestId?: string;
  readonly attachments?: readonly string[];
  readonly skills?: readonly string[];
  readonly title?: string;
}

export interface RewindSessionResult {
  readonly session: SessionRecord;
  readonly run?: RunRecord;
}

export type RestoreCheckpointInput = {
  readonly sessionId: string;
  readonly checkpointId: string;
  /** The history cursor and exact on-disk versions the user reviewed. */
  readonly expectedLastSeq?: number;
  readonly expectedFiles?: readonly Pick<FileCheckpointView, 'relPath' | 'currentSha256'>[];
  readonly force?: boolean;
} & (
  | { readonly scope: 'file'; readonly path: string }
  | { readonly scope: 'stage'; readonly rewindTo?: number }
);

export type RestoreCheckpointResult = RestoreResult & {
  readonly rewoundSession?: Pick<SessionRecord, 'sessionId' | 'title'>;
};

export interface WorktreeStatusView {
  readonly record: ManagedWorktree;
  readonly exists: boolean;
  readonly dirty: boolean;
  readonly ahead: number;
  readonly behind: number;
}

export interface WorktreeDiffView {
  readonly record: ManagedWorktree;
  readonly stat: string;
  readonly diff: string;
}

/** Application operations shared by the REST API and host services. */
export interface HarnessService {
  readonly mcp: McpManagementApi;
  readonly memory: MemoryManagementApi;
  readonly hooks: HookManagementApi;
  readonly files: FileArtifactManagementApi;
  readonly checkpoints: CheckpointManagementApi;
  readonly questions: QuestionManagementApi;
  readonly browsers: BrowserSessionManager;
  readonly desktops: DesktopManager;
  readonly protectedPaths: readonly string[];
  info(): ServiceInfo;
  settings(): SettingsView;
  updateSettings(input: unknown): SettingsView;
  testModelConnection(input?: { readonly baseUrl?: string; readonly apiKey?: string }): Promise<ModelTestResult>;
  listAvailableModels(): Promise<AvailableModelsView>;
  createSession(input: { readonly sessionId?: string; readonly cwd?: string; readonly title?: string }): Promise<SessionRecord>;
  renameSession(input: { readonly sessionId: string; readonly title: string }): Promise<SessionRecord>;
  deleteSession(input: { readonly sessionId: string }): Promise<void>;
  listSessions(options?: { readonly limit?: number; readonly offset?: number; readonly query?: string }): Promise<readonly SessionRecord[]>;
  getSession(input: { readonly sessionId: string }): Promise<SessionView>;
  getSessionRecord(input: { readonly sessionId: string }): Promise<SessionRecord>;
  getEvidence(input: { readonly sessionId: string }): Promise<EvidenceView>;
  updateEvidence(input: { readonly sessionId: string; readonly change: EvidenceMutation }): Promise<EvidenceView>;
  getInstructions(input: { readonly sessionId?: string; readonly cwd?: string }): Promise<InstructionsView>;
  activateSkill(input: { readonly sessionId: string; readonly name: string }): Promise<InstructionsView>;
  deactivateSkill(input: { readonly sessionId: string; readonly name: string }): Promise<InstructionsView>;
  events(input: { readonly sessionId: string; readonly afterSeq?: number; readonly limit?: number }): Promise<readonly StoredRuntimeEvent[]>;
  getGoal(input: { readonly sessionId: string }): Promise<GoalView>;
  createGoal(input: CreateGoalRequestInput): Promise<GoalView>;
  controlGoal(input: GoalControlInput): Promise<GoalView>;
  getPermissions(input: { readonly sessionId: string }): Promise<SessionPermissionPolicy>;
  updatePermissions(input: {
    readonly sessionId: string;
    readonly mode?: PermissionMode;
    readonly addRule?: {
      readonly effect: 'allow' | 'deny';
      readonly tool: string;
      readonly pattern?: string;
      readonly scope: 'session' | 'persistent';
      readonly note?: string;
    };
    readonly removeRuleId?: string;
  }): Promise<SessionPermissionPolicy>;
  submit(input: SubmitInput & { readonly attachments?: readonly string[]; readonly skills?: readonly string[] }): Promise<{ readonly run: RunRecord; readonly duplicate: boolean }>;
  messageRunId(input: { readonly sessionId: string; readonly requestId: string }): Promise<string | null>;
  steer(input: { readonly sessionId: string; readonly runId: string; readonly requestId: string; readonly text: string; readonly skills?: readonly string[] }): Promise<{ readonly runId: string; readonly duplicate: boolean }>;
  forkSession(input: { readonly sessionId: string; readonly title?: string; readonly messageCount?: number; readonly worktree?: boolean }): Promise<SessionRecord>;
  listBranches(input: { readonly sessionId: string }): Promise<readonly SessionBranchNode[]>;
  rewindSession(input: RewindSessionInput): Promise<RewindSessionResult>;
  restoreCheckpoint(input: RestoreCheckpointInput): Promise<RestoreCheckpointResult>;
  listWorktrees(): Promise<readonly WorktreeStatusView[]>;
  getWorktreeDiff(input: { readonly id: string }): Promise<WorktreeDiffView>;
  removeWorktree(input: { readonly id: string; readonly force?: boolean; readonly deleteBranch?: boolean }): Promise<void>;
  listSessionTasks(input: { readonly sessionId: string }): Promise<readonly ProcessTaskView[]>;
  readSessionTaskOutput(input: {
    readonly sessionId: string;
    readonly taskId: string;
    readonly mode?: 'page' | 'tail';
    readonly offset?: number;
    readonly limit?: number;
    readonly stripAnsi?: boolean;
  }): Promise<(TaskOutputPage | TaskOutputTail) & { readonly task: ProcessTaskView }>;
  sendSessionTaskInput(input: {
    readonly sessionId: string;
    readonly taskId: string;
    readonly text: string;
    readonly eof?: boolean;
  }): Promise<ProcessTaskView>;
  stopSessionTask(input: {
    readonly sessionId: string;
    readonly taskId: string;
    readonly signal?: 'SIGTERM' | 'SIGINT' | 'SIGKILL';
  }): Promise<ProcessTaskView>;
  startReview(input: { readonly sessionId: string; readonly target: ReviewTarget }): Promise<{ readonly session: SessionRecord; readonly run: RunRecord }>;
  getWorkflow(input: { readonly sessionId: string }): Promise<{ readonly profile: WorkflowProfile; readonly lineage: unknown; readonly execution: { readonly mode: string; readonly network: string } }>;
  getObservability(input: { readonly sessionId: string; readonly runId?: string }): Promise<SessionObservabilityView>;
  /** Transport progress only. A socket write does not acknowledge rendering on a client. */
  recordDelivery?(event: {
    sessionId: string; connection: string; after: number; lastWritten: number | null;
    written: number; backpressure: number; stage: 'opened' | 'progress' | 'closed';
    reason: 'open' | 'progress' | 'closed' | 'slow_consumer' | 'stream_error' | 'server_shutdown';
  }): void;
  getTrace(input: TraceQuery): Promise<TraceOverview>;
  listTraceEvents(input: TraceQuery): Promise<TracePage>;
  exportTrace(input: TraceQuery): Promise<TraceBundle>;
  getBackgroundTrace(): Promise<TraceOverview>;
  exportBackgroundTrace(): Promise<TraceBundle>;
  /** A user stops the activity they saw and disarms any continuation. The goal
   * driver's own run-scoped cancellation must not disarm a newer goal. */
  cancel(input: { readonly sessionId: string } & (
    | { readonly runId: string; readonly target?: never }
    | { readonly runId?: never; readonly target?:
      | { readonly kind: 'run'; readonly runId: string }
      | { readonly kind: 'compaction'; readonly compactionId: string } }
  )): Promise<void>;
  approve(input: {
    readonly approvalId: string;
    readonly decision: ApprovalResolutionAction;
    readonly reason?: string;
    readonly rulePattern?: string;
    readonly evidenceReview?: string;
  }): Promise<void>;
  compact(input: { readonly sessionId: string; readonly requestId: string }): Promise<{
    readonly compactionId: string;
    readonly duplicate?: true;
  }>;
  subscribe(listener: (notification: ServiceNotification) => void): () => void;
  close(): Promise<void>;
}

export class ServiceFailure extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'ServiceFailure';
    this.code = code;
    this.status = status;
  }
}
