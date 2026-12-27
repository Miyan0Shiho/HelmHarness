import type {
  ApprovalResolutionAction,
  GlobalDomainEvent,
  TraceOverview,
  PermissionMode,
  PermissionRule,
  SessionPermissionPolicy,
} from '@helmharness/contracts';

export type {
  ApprovalResolutionAction,
  GlobalDomainEvent,
  PermissionMode,
  PermissionRule,
  SessionPermissionPolicy,
};

export type ReasoningEffort = 'low' | 'medium' | 'high' | 'max';

export interface ProviderSettings {
  readonly baseUrl: string;
  readonly model: string;
  readonly fastModel?: string;
  readonly reasoningEffort: ReasoningEffort;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
}

export interface ModelTestResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly models: readonly string[];
  readonly error?: string;
}

export interface DeepSeekModelSpecView {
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
}

export interface AvailableModelsView {
  readonly source: 'live' | 'catalog';
  readonly models: readonly DeepSeekModelSpecView[];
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

export interface ProcessTaskView {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly cwd: string;
  readonly pid: number | null;
  readonly status: 'running' | 'completed' | 'failed' | 'stopped' | 'timed-out';
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly stdinClosed: boolean;
  readonly totalOutputBytes: number;
  readonly storedOutputBytes: number;
  readonly discardedOutputBytes: number;
  readonly error: string | null;
  readonly pty: boolean;
  readonly cols: number | null;
  readonly rows: number | null;
}

export interface WorkspaceGitFile {
  readonly path: string;
  readonly indexStatus: string;
  readonly worktreeStatus: string;
  readonly status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflicted';
}

export interface WorkspaceGitView {
  readonly isGitRepo: boolean;
  readonly branch: string | null;
  readonly files: readonly WorkspaceGitFile[];
  readonly diff?: string;
  readonly diffTruncated?: boolean;
}

export interface WorkspaceGrepResult {
  readonly query: string;
  readonly matches: readonly { readonly path: string; readonly line: number; readonly text: string }[];
  readonly truncated: boolean;
  readonly skippedBinaryFiles: number;
}

export interface SettingsUpdate {
  readonly expectedRevision?: string;
  readonly provider?: Partial<Omit<ProviderSettings, 'fastModel'>> & { readonly fastModel?: string | null };
  readonly apiKey?: string | null;
}

export interface SettingsView {
  readonly revision?: string;
  readonly provider: ProviderSettings;
  readonly hasApiKey: boolean;
  readonly credentialSource: 'none' | 'environment' | 'saved';
  readonly secretStorage?: 'macos-keychain' | 'file-fallback';
  readonly credentialBackend?: 'macos-keychain' | 'file-fallback';
  readonly credentialCleanupPending?: boolean;
}

export interface ServiceInfo {
  readonly demo: boolean;
  readonly configured: boolean;
  readonly model: string;
  readonly defaultWorkspace: string;
}

export interface SessionRecord {
  readonly sessionId: string;
  readonly cwd: string;
  readonly title: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly latestCheckpointId: string | null;
}

export type RunStatus = 'running' | 'awaiting_approval' | 'completed' | 'failed' | 'cancelled' | 'interrupted';

export interface SerializedError {
  readonly code: string;
  readonly message: string;
  readonly status: number | null;
  readonly details: Record<string, unknown> | null;
}

export interface RunRecord {
  readonly runId: string;
  readonly sessionId: string;
  readonly requestId: string;
  readonly status: RunStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly error: SerializedError | null;
  readonly finishReason: string | null;
}

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly argumentsJson: string;
}

export type ToolContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly mimeType: string; readonly data: string; readonly name?: string; readonly alt?: string }
  | { readonly type: 'resource'; readonly uri: string; readonly mimeType?: string; readonly text?: string; readonly name?: string };

export interface UserMessageOrigin {
  readonly kind: 'user' | 'automation';
  readonly label?: string;
}

export type HistoryMessage =
  | {
    readonly role: 'user';
    readonly content: string;
    readonly contentBlocks?: readonly ToolContentBlock[];
    readonly origin?: UserMessageOrigin;
  }
  | {
    readonly role: 'assistant';
    readonly content: string;
    readonly reasoning: string;
    readonly toolCalls: readonly ToolCall[];
    readonly finishReason: string;
  }
  | {
    readonly role: 'tool';
    readonly toolCallId: string;
    readonly content: string;
    readonly isError: boolean;
    readonly contentBlocks?: readonly ToolContentBlock[];
    readonly structuredContent?: unknown;
  };

export interface CompactionCheckpoint {
  readonly checkpointId: string;
  readonly sessionId: string;
  readonly summary: string;
  readonly cutIndex: number;
  readonly coveredMessages: number;
  readonly createdAt: number;
  readonly estimatedTokensBefore: number;
  readonly estimatedTokensAfter: number;
}

export interface ApprovalRequest {
  readonly approvalId: string;
  readonly runId: string;
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly createdAt: number;
  readonly decision: 'approved' | 'denied' | 'cancelled' | null;
  readonly resolvedAt: number | null;
  readonly reason: string | null;
}

export interface QuestionOption {
  readonly label: string;
  readonly description?: string;
  readonly recommended?: boolean;
}

export interface QuestionItem {
  readonly id: string;
  readonly header?: string;
  readonly question: string;
  readonly multiSelect: boolean;
  readonly allowCustom: boolean;
  readonly options: readonly QuestionOption[];
}

export interface PendingQuestionPrompt {
  readonly questionId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly toolCallId: string;
  readonly title?: string;
  readonly questions: readonly QuestionItem[];
  readonly createdAt: number;
}

export interface QuestionAnswerItem {
  readonly id: string;
  readonly selected: readonly string[];
  readonly customText?: string;
}

export type SessionActivity =
  | { readonly kind: 'idle' }
  | { readonly kind: 'run'; readonly run: RunRecord }
  | { readonly kind: 'compaction'; readonly compactionId: string };

export interface SessionView {
  readonly session: SessionRecord;
  readonly lastSeq: number;
  readonly messages: readonly HistoryMessage[];
  readonly messageRunIds?: readonly (string | null)[];
  /** Journal deltas from the active run after the last committed message, through lastSeq. */
  readonly partialAssistant?: { readonly runId: string; readonly content: string; readonly reasoning: string };
  readonly checkpoint: CompactionCheckpoint | null;
  readonly approvals: readonly ApprovalRequest[];
  readonly activity: SessionActivity;
}

export interface TokenUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly cachedPromptTokens?: number;
  readonly cacheMissPromptTokens?: number;
  readonly reasoningTokens?: number;
}

export interface ContextBudgetSnapshot {
  readonly projectionTokens: number;
  readonly instructionTokens: number;
  readonly baseSystemTokens: number;
  readonly additionalInstructionTokens: number;
  readonly toolTokens: number;
  readonly inputTokens: number;
  readonly availableInputTokens: number;
  readonly contextWindowTokens: number;
  readonly reservedOutputTokens: number;
  readonly safetyMarginTokens: number;
}

export type RuntimeEvent =
  | { readonly type: 'run.status'; readonly id: string; readonly at: number; readonly sessionId: string; readonly runId: string | null; readonly status: RunStatus; readonly reason: string | null; readonly error: SerializedError | null; readonly finishReason: string | null }
  | { readonly type: 'message.user'; readonly id: string; readonly at: number; readonly sessionId: string; readonly runId: string | null; readonly requestId?: string; readonly message: Extract<HistoryMessage, { role: 'user' }> }
  | { readonly type: 'steering.queued'; readonly id: string; readonly at: number; readonly sessionId: string; readonly runId: string | null; readonly requestId: string; readonly message: Extract<HistoryMessage, { role: 'user' }> }
  | { readonly type: 'assistant.delta'; readonly id: string; readonly at: number; readonly sessionId: string; readonly runId: string | null; readonly channel: 'content' | 'reasoning'; readonly text: string }
  | { readonly type: 'message.assistant'; readonly id: string; readonly at: number; readonly sessionId: string; readonly runId: string | null; readonly model?: string; readonly providerId?: string; readonly step?: number; readonly latencyMs?: number; readonly budget?: ContextBudgetSnapshot; readonly message: Extract<HistoryMessage, { role: 'assistant' }>; readonly usage: TokenUsage | null }
  | { readonly type: 'tool.started'; readonly id: string; readonly at: number; readonly sessionId: string; readonly runId: string | null; readonly toolCallId: string; readonly toolName: string; readonly input: unknown; readonly approvalId: string | null }
  | { readonly type: 'tool.finished'; readonly id: string; readonly at: number; readonly sessionId: string; readonly runId: string | null; readonly toolName: string; readonly message: Extract<HistoryMessage, { role: 'tool' }> }
  | { readonly type: 'tool.subcall.started'; readonly id: string; readonly at: number; readonly sessionId: string; readonly runId: string | null; readonly parentToolCallId: string; readonly toolCallId: string; readonly toolName: string; readonly input: unknown; readonly approvalId: string | null }
  | { readonly type: 'tool.subcall.finished'; readonly id: string; readonly at: number; readonly sessionId: string; readonly runId: string | null; readonly parentToolCallId: string; readonly toolName: string; readonly message: Extract<HistoryMessage, { role: 'tool' }> }
  | { readonly type: 'approval.requested'; readonly id: string; readonly at: number; readonly sessionId: string; readonly runId: string | null; readonly approvalId: string; readonly toolCallId: string; readonly toolName: string; readonly input: unknown }
  | { readonly type: 'approval.resolved'; readonly id: string; readonly at: number; readonly sessionId: string; readonly runId: string | null; readonly approvalId: string; readonly decision: 'approved' | 'denied' | 'cancelled'; readonly reason: string | null }
  | { readonly type: 'compaction.started'; readonly id: string; readonly at: number; readonly sessionId: string; readonly runId: string | null; readonly compactionId: string; readonly durableMessages: number; readonly estimatedTokens: number; readonly trigger?: 'manual' | 'auto_budget' }
  | { readonly type: 'compaction.completed'; readonly id: string; readonly at: number; readonly sessionId: string; readonly runId: string | null; readonly compactionId: string; readonly checkpoint: CompactionCheckpoint }
  | { readonly type: 'compaction.skipped'; readonly id: string; readonly at: number; readonly sessionId: string; readonly runId: string | null; readonly compactionId: string; readonly reason: string }
  | { readonly type: 'compaction.failed'; readonly id: string; readonly at: number; readonly sessionId: string; readonly runId: string | null; readonly compactionId: string; readonly reason: string; readonly error: SerializedError }
  | { readonly type: 'compaction.cancelled'; readonly id: string; readonly at: number; readonly sessionId: string; readonly runId: string | null; readonly compactionId: string };

export interface StoredRuntimeEvent {
  readonly seq: number;
  readonly event: RuntimeEvent;
}

// Workflows
export type ReviewTarget =
  | { readonly kind: 'uncommitted' }
  | { readonly kind: 'commit'; readonly commit: string }
  | { readonly kind: 'base'; readonly base: string };

export type WorkflowProfile =
  | { readonly kind: 'standard' }
  | {
    readonly kind: 'review';
    readonly target: ReviewTarget;
    readonly headCommit: string;
    readonly baseCommit: string | null;
    readonly files: readonly string[];
  };

export interface WorkflowView {
  readonly profile: WorkflowProfile;
  readonly lineage: {
    readonly sourceSessionId: string;
    readonly sourceMessageCount: number;
    readonly sourceLastSeq: number;
    readonly createdAt: number;
  } | null;
  readonly execution: {
    readonly mode: string;
    readonly network: string;
  };
}

// Goals
export type GoalStatus = 'active' | 'paused' | 'blocked' | 'complete';

export interface GoalRecord {
  readonly goalId: string;
  readonly sessionId: string;
  readonly objective: string;
  readonly sourceRequest: string;
  readonly status: GoalStatus;
  readonly revision: number;
  readonly roundsUsed: number;
  readonly maxRounds: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly progress: readonly { readonly at: number; readonly note: string }[];
  readonly blockers: readonly string[];
  readonly evidence: readonly { readonly at: number; readonly kind: string; readonly summary: string; readonly details: string | null }[];
  readonly completionSummary: string | null;
  readonly blockedReason: string | null;
}

export interface GoalDriverReport {
  readonly goalId: string;
  readonly sessionId: string;
  readonly armed: boolean;
  readonly status: GoalStatus;
  readonly revision: number;
  readonly roundsUsed: number;
  readonly maxRounds: number;
  readonly pendingRunId: string | null;
  readonly lastAction: string;
  readonly lastError: string | null;
  readonly lastEventAt: number | null;
}

export interface GoalView {
  readonly goal: GoalRecord | null;
  readonly driver: GoalDriverReport | null;
}

// Workspace (v0.4.0)
export interface WorkspaceTreeEntry {
  readonly name: string;
  readonly relPath: string;
  readonly kind: 'dir' | 'file';
  readonly sizeBytes?: number;
}

export interface WorkspaceTreeView {
  readonly path: string;
  readonly entries: readonly WorkspaceTreeEntry[];
  readonly truncated: boolean;
}

export interface WorkspaceFilePreview {
  readonly relPath: string;
  readonly name: string;
  readonly sizeBytes: number;
  readonly kind: 'text' | 'image' | 'binary_unsupported';
  readonly mimeType: string;
  readonly language?: string;
  readonly content?: string;
  readonly version?: string;
  readonly dataUrl?: string;
  readonly truncated: boolean;
}

export interface WorkspaceSearchResult {
  readonly query: string;
  readonly matches: readonly { readonly relPath: string; readonly name: string; readonly kind: 'dir' | 'file' }[];
  readonly truncated: boolean;
}

// Instructions & Skills (v0.4.0)
export interface InstructionsView {
  readonly cwd: string;
  readonly projectRoot: string;
  readonly agents: readonly { readonly path: string; readonly scope: string; readonly bytes: number }[];
  readonly agentsDiagnostics: readonly { readonly code: string; readonly path: string; readonly message: string }[];
  readonly skills: readonly { readonly name: string; readonly description: string; readonly source: 'user' | 'project' | 'custom'; readonly path: string }[];
  readonly skillDiagnostics: readonly { readonly code: string; readonly path: string; readonly message: string }[];
  readonly skillConflicts: readonly { readonly name: string; readonly winner: { readonly source: string; readonly label: string }; readonly shadowed: readonly { readonly source: string; readonly label: string }[] }[];
  readonly activatedSkills: readonly { readonly name: string; readonly source: 'user' | 'project' | 'custom' }[];
}

// Files & Artifacts (M3)
export interface SessionFileRecord {
  readonly fileId: string;
  readonly source: 'upload' | 'paste' | 'workspace_ref';
  readonly originalName: string;
  readonly workspaceRelPath: string | null;
  readonly mimeType: string;
  readonly format: string;
  readonly sizeBytes: number;
  readonly createdAt: number;
}

export interface SessionArtifactRecord {
  readonly artifactId: string;
  readonly runId: string | null;
  readonly title: string;
  readonly fileName: string;
  readonly format: string;
  readonly mimeType: string;
  readonly workspaceRelPath: string | null;
  readonly sizeBytes: number;
  readonly changeSummary: string;
  readonly previewPages: readonly string[];
  readonly previewPdfPath: string | null;
  readonly createdAt: number;
}

export interface FileCapabilitiesView {
  readonly modelSupportsVision: boolean;
  readonly maxUploadBytes: number;
  readonly dependencies: {
    readonly commands: Record<string, boolean>;
    readonly pythonPackages: Record<string, boolean>;
  };
}

// Checkpoints (M4)
export interface FileCheckpointView {
  readonly entryId: string;
  readonly toolCallId?: string;
  readonly relPath: string;
  readonly toolName: string;
  readonly beforeExists: boolean;
  readonly afterExists: boolean;
  readonly diffPreview: string;
  readonly externallyModified: boolean;
  readonly currentSha256: string | null;
}

export interface NonRecoverableOp {
  readonly opId: string;
  readonly toolCallId?: string;
  readonly toolName: string;
  readonly summary: string;
}

export interface StageCheckpointView {
  readonly checkpointId: string;
  readonly runId: string;
  readonly createdAt: number;
  readonly files: readonly FileCheckpointView[];
  readonly nonRecoverableOps: readonly NonRecoverableOp[];
  readonly scopeNotice: string;
}

// Observability (M5)
export interface RunObservabilityTotals {
  readonly modelCalls: number;
  readonly providerReportedCalls: number;
  readonly estimatedOnlyCalls: number;
  readonly missingUsageCalls: number;
  readonly providerPromptTokens: number;
  readonly providerCompletionTokens: number;
  readonly providerTotalTokens: number;
  readonly providerReasoningTokens?: number | null;
  readonly providerCachedPromptTokens: number | null;
  readonly cacheHitRate: number | null;
  readonly estimatedCostUsd?: number | null;
  readonly estimatedCostCny?: number | null;
  readonly cacheSavingsUsd?: number | null;
  readonly estimatedInputTokens: number;
  readonly estimatedOutputTokens: number;
  readonly totalLatencyMs: number;
  readonly measuredLatencyCalls: number;
  readonly avgLatencyMs: number | null;
  readonly toolCalls: number;
  readonly subcalls: number;
  readonly toolFailures: number;
  readonly toolsNotStarted?: number;
  readonly toolDenials?: number;
  readonly toolRetries: number;
  readonly compactionCount: number;
  readonly hookCalls: number;
  readonly hookBlocked: number;
  readonly hookDurationMs: number;
}

export interface ContextBreakdownTrace {
  readonly memorySource?: 'step' | 'unknown';
  readonly hookTailTokens?: number;
  readonly baseSystemTokens: number;
  readonly instructionTokens: number;
  readonly memoryTokens: number;
  readonly toolTokens: number;
  readonly historyTokens: number;
  readonly totalInputTokens: number;
  readonly availableInputTokens: number;
  readonly contextWindowTokens: number;
  readonly reservedOutputTokens: number;
  readonly safetyMarginTokens: number;
  readonly utilizationRatio: number;
}

export interface ModelCallTrace {
  readonly step: number;
  readonly seq: number;
  readonly at: number;
  readonly model: string | null;
  readonly providerId: string | null;
  readonly latencyMs: number | null;
  readonly finishReason: string;
  readonly toolCallCount: number;
  readonly usageSource: 'provider' | 'estimated' | 'missing';
  readonly providerUsage: TokenUsage | null;
  readonly estimatedInputTokens: number | null;
  readonly estimatedOutputTokens: number;
  readonly cachedPromptTokens: number | null;
  readonly cacheMissPromptTokens: number | null;
  readonly cacheHitRate: number | null;
  readonly reasoningTokens?: number | null;
  readonly estimatedCostUsd?: number | null;
  readonly estimatedCostCny?: number | null;
  readonly cacheSavingsUsd?: number | null;
  readonly contextBreakdown: ContextBreakdownTrace | null;
}

export interface ToolCallTrace {
  readonly toolCallId: string;
  readonly parentToolCallId: string | null;
  readonly toolName: string;
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
  readonly durationMs: number | null;
  readonly approvalId: string | null;
  readonly approvalDecision: string | null;
  readonly isError: boolean;
  readonly isRetry: boolean;
  readonly retryOfToolCallId: string | null;
  readonly outputChars: number;
}

export interface CompactionTrace {
  readonly compactionId: string;
  readonly runId: string | null;
  readonly trigger: string;
  readonly status: 'started' | 'completed' | 'skipped' | 'failed' | 'cancelled';
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly durationMs: number | null;
  readonly durableMessages: number | null;
  readonly estimatedTokensBefore: number | null;
  readonly estimatedTokensAfter: number | null;
  readonly tokenDelta: number | null;
  readonly cutIndex: number | null;
  readonly skipReason: string | null;
  readonly errorMessage: string | null;
}

export interface MemoryObservationTrace {
  readonly searchCalls: number;
  readonly searchHits: number;
  readonly injectionCount: number;
  readonly injectedBytes: number;
  readonly injectedEstimatedTokens: number;
  readonly readCount: number;
  readonly citationCount: number;
  readonly citedTargets: readonly string[];
  readonly noteCount: number;
  readonly adoptionBoundaryNote: string;
}

export interface RunObservabilityTrace {
  readonly inherited?: boolean;
  readonly runId: string;
  readonly sessionId: string;
  readonly requestId: string | null;
  readonly status: string;
  readonly stopReason: string | null;
  readonly finishReason: string | null;
  readonly error: SerializedError | null;
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly durationMs: number | null;
  readonly totals: RunObservabilityTotals;
  readonly modelCalls: readonly ModelCallTrace[];
  readonly tools: readonly ToolCallTrace[];
  readonly compactions: readonly CompactionTrace[];
  readonly memory: MemoryObservationTrace;
  readonly hooks: readonly HookExecutionRecord[];
}

export interface SessionObservabilityView {
  readonly diagnostics?: TraceOverview;
  readonly sessionId: string;
  readonly generatedAt: number;
  readonly totals: RunObservabilityTotals;
  readonly runs: readonly RunObservabilityTrace[];
  readonly sessionCompactions: readonly CompactionTrace[];
  readonly memory: MemoryObservationTrace & { readonly lastPipelineReport: unknown };
  readonly hooks: readonly HookExecutionRecord[];
}

// Browser
export interface BrowserTab {
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly active: boolean;
}

export interface BrowserView {
  readonly sessionId: string;
  readonly status: 'stopped' | 'starting' | 'ready' | 'failed';
  readonly control: 'agent' | 'human' | 'transitioning';
  readonly revision: number;
  readonly pageId: string | null;
  readonly url: string;
  readonly title: string;
  readonly tabs: readonly BrowserTab[];
  readonly viewport: { readonly width: number; readonly height: number };
  readonly error: { readonly code: string; readonly message: string; readonly retryable?: boolean } | null;
  readonly updatedAt: number;
}

export interface BrowserFrame {
  readonly pageId: string;
  readonly revision: number;
  readonly width: number;
  readonly height: number;
  readonly mimeType: 'image/jpeg' | 'image/png';
  readonly data: string;
  readonly capturedAt: number;
}

// Desktop
export type DesktopMode = 'agent' | 'human' | 'draining' | 'releasing';

export interface DesktopSessionView {
  readonly sessionId: string;
  readonly status: 'idle' | 'connected' | 'quarantined' | 'closed';
  readonly control: DesktopMode;
  readonly revision: number;
  readonly connected: boolean;
  readonly inflight: readonly string[];
  readonly artifactsDir: string;
  readonly lastTakeover: {
    readonly reason: string;
    readonly aborted: number;
    readonly drained: boolean;
    readonly quarantined: boolean;
    readonly remainingActions: readonly string[];
    readonly releasedInputs: readonly string[];
    readonly tookMs: number;
  } | null;
}

export interface DesktopManagerView {
  readonly mode: DesktopMode;
  readonly revision: number;
  readonly lease: { readonly runId: string; readonly sessionId: string; readonly acquiredAt: number } | null;
  readonly sessions: readonly DesktopSessionView[];
  readonly updatedAt: number;
}

// MCP
export interface McpServerConfigView {
  readonly id: string;
  readonly label: string | null;
  readonly transport:
    | { readonly type: 'stdio'; readonly command: string; readonly args: readonly string[]; readonly cwd: string | null; readonly envKeys: readonly string[] }
    | { readonly type: 'http'; readonly url: string; readonly headerKeys: readonly string[] };
  readonly trust: 'untrusted' | 'trusted' | 'stale';
  readonly fingerprint: string;
  readonly revision: number;
  readonly requestTimeoutMs: number;
  readonly toolTimeoutMs: number;
  readonly reconnect: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface McpServerSessionStatus {
  readonly state: 'idle' | 'connecting' | 'ready' | 'disconnected' | 'closing' | 'closed' | 'failed';
  readonly toolCount: number;
  readonly pendingToolUpdate: boolean;
  readonly serverName?: string;
  readonly serverVersion?: string;
  readonly error?: { readonly code: string; readonly message: string };
}

export interface McpSessionView {
  readonly sessionId: string;
  readonly servers: readonly { readonly config: McpServerConfigView; readonly status: McpServerSessionStatus }[];
  readonly updatedAt: number;
}

// Hooks (M2)
export interface HookRule {
  readonly id: string;
  readonly name?: string;
  readonly event: string;
  readonly toolMatcher?: string;
  readonly command: string;
  readonly mode: 'sync' | 'async';
  readonly timeoutMs: number;
  readonly enabled: boolean;
}

export interface HookExecutionRecord {
  readonly executionId: string;
  readonly hookId: string;
  readonly event: string;
  readonly source: 'user' | 'project';
  readonly mode: 'sync' | 'async';
  readonly sessionId: string;
  readonly runId: string | null;
  readonly toolName: string | null;
  readonly toolCallId: string | null;
  readonly startedAt: number;
  readonly durationMs: number;
  readonly outcome: string;
  readonly blocked: boolean;
  readonly reason: string | null;
  readonly addedContextChars: number;
  readonly stdoutPreview?: string;
  readonly stderrPreview?: string;
  readonly errorMessage: string | null;
}

export interface HooksStatusView {
  readonly config: {
    readonly version: 1;
    readonly enabled: boolean;
    readonly userRules: readonly HookRule[];
    readonly trustedProjects: Record<string, { readonly projectRoot: string; readonly fingerprint: string; readonly trustedAt: number }>;
  };
  readonly project: {
    readonly projectRoot: string;
    readonly configPath: string;
    readonly exists: boolean;
    readonly valid: boolean;
    readonly parseError: string | null;
    readonly fingerprint: string | null;
    readonly trusted: boolean;
    readonly rules: readonly HookRule[];
  } | null;
  readonly recentLogs: readonly HookExecutionRecord[];
}

// Memory (M1)
export interface MemoryScope {
  readonly userId: string;
  readonly agentId: string;
  readonly projectScope: string;
}

export interface MemoryStatusView {
  readonly config: {
    readonly enabled: boolean;
    readonly generate: boolean;
    readonly use: boolean;
    readonly maxSessionsPerRun: number;
    readonly maxSessionAgeDays: number;
    readonly minSessionIdleHours: number;
  };
  readonly identity: { readonly userId: string; readonly agentId: string };
  readonly running: boolean;
  readonly counts: { readonly outputs: number; readonly notes: number; readonly scopes: number };
  readonly lastReport: {
    readonly skipped?: string;
    readonly claimed: number;
    readonly withOutput: number;
    readonly noOutput: number;
    readonly failed: number;
    readonly phase2: string;
    readonly scopesUpdated: number;
  } | null;
  readonly lastError: string | null;
}

export interface Stage1Output {
  readonly sessionId: string;
  readonly cwd: string;
  readonly projectScope: string;
  readonly provenance: 'extracted' | 'user_edited';
  readonly generatedAt: number;
  readonly slug: string;
  readonly summary: string;
  readonly usageCount: number;
  readonly lastUsage: number | null;
}

export interface MemoryNote {
  readonly noteId: string;
  readonly projectScope: string;
  readonly kind: 'remember' | 'forget' | 'correct';
  readonly provenance: 'user_note' | 'agent_recorded';
  readonly text: string;
  readonly userQuote: string | null;
  readonly sessionId: string | null;
  readonly createdAt: number;
}

export interface SessionMemoryView {
  readonly sessionId: string;
  readonly scope: MemoryScope;
  readonly flags: { readonly use: boolean; readonly generate: boolean };
  readonly summary: { readonly text: string; readonly generatedAt: number; readonly scopeKey: string } | null;
  readonly summaryState?: 'absent' | 'stale' | 'empty' | 'source_missing' | 'current';
  readonly audit: {
    readonly injections: readonly { readonly eventId: string; readonly createdAt: number; readonly detail: Record<string, unknown> }[];
    readonly reads: readonly { readonly eventId: string; readonly createdAt: number; readonly targetId: string | null }[];
    readonly citations: readonly { readonly eventId: string; readonly createdAt: number; readonly targetId: string | null }[];
    readonly searches: readonly { readonly eventId: string; readonly createdAt: number; readonly detail: Record<string, unknown> }[];
    readonly notes: readonly { readonly eventId: string; readonly createdAt: number; readonly targetId: string | null }[];
  };
}
