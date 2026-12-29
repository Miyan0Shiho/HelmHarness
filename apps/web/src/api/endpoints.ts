import type { TraceBundle, TracePage, TraceQuery, TraceOverview } from '@helmharness/contracts';
import { apiRequest } from './client.ts';
import type {
  ApprovalResolutionAction,
  AvailableModelsView,
  BrowserView,
  BrowserActionResponse,
  DesktopManagerView,
  DesktopSessionView,
  FileCapabilitiesView,
  GoalView,
  HooksStatusView,
  HookRule,
  InstructionsView,
  McpServerConfigView,
  McpSessionView,
  MemoryNote,
  MemoryScope,
  MemoryStatusView,
  ModelTestResult,
  PendingQuestionPrompt,
  PermissionMode,
  ProcessTaskView,
  SettingsUpdate,
  QuestionAnswerItem,
  ReviewTarget,
  RunRecord,
  ServiceInfo,
  SessionArtifactRecord,
  SessionBranchNode,
  SessionFileRecord,
  SessionMemoryView,
  SessionObservabilityView,
  SessionPermissionPolicy,
  SessionRecord,
  SessionView,
  SettingsView,
  Stage1Output,
  FileCheckpointView,
  StageCheckpointView,
  WorkflowView,
  WorkspaceFilePreview,
  WorkspaceGitView,
  WorkspaceGrepResult,
  WorkspaceSearchResult,
  WorkspaceTreeView,
} from './types.ts';

const enc = encodeURIComponent;

// System & Settings (DeepSeek-focused)
export const fetchInfo = (signal?: AbortSignal) => apiRequest<ServiceInfo>('/api/info', { signal });
export const fetchSettings = (signal?: AbortSignal) => apiRequest<SettingsView>('/api/settings', { signal });
export const updateSettings = (body: SettingsUpdate) =>
  apiRequest<SettingsView>('/api/settings', { method: 'PUT', body });
export const testModelConnection = (body?: { baseUrl?: string; apiKey?: string }) =>
  apiRequest<ModelTestResult>('/api/settings/test', { method: 'POST', body: body ?? {} });
export const fetchAvailableModels = (signal?: AbortSignal) =>
  apiRequest<AvailableModelsView>('/api/settings/models', { signal });

// Sessions
export const fetchSessions = (options?: { q?: string; limit?: number; offset?: number; signal?: AbortSignal }) => {
  const qs = new URLSearchParams();
  if (options?.q) qs.set('q', options.q);
  if (options?.limit !== undefined) qs.set('limit', String(options.limit));
  if (options?.offset !== undefined) qs.set('offset', String(options.offset));
  const query = qs.toString();
  return apiRequest<SessionRecord[]>(`/api/sessions${query ? `?${query}` : ''}`, { signal: options?.signal });
};
export const createSession = (body: { cwd?: string; title?: string }) =>
  apiRequest<SessionRecord>('/api/sessions', { method: 'POST', body });
export const renameSession = (sessionId: string, title: string) =>
  apiRequest<SessionRecord>(`/api/sessions/${enc(sessionId)}`, { method: 'PATCH', body: { title } });
export const deleteSession = (sessionId: string) =>
  apiRequest<{ ok: boolean }>(`/api/sessions/${enc(sessionId)}`, { method: 'DELETE' });
export const fetchSession = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<SessionView>(`/api/sessions/${enc(sessionId)}`, { signal });

// Permissions (4-tier mode + rules)
export const fetchSessionPermissions = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<SessionPermissionPolicy>(`/api/sessions/${enc(sessionId)}/permissions`, { signal });
export const updateSessionPermissions = (
  sessionId: string,
  body: {
    mode?: PermissionMode;
    addRule?: {
      effect: 'allow' | 'deny';
      tool: string;
      pattern?: string;
      scope: 'session' | 'persistent';
      note?: string;
    };
    removeRuleId?: string;
  },
) =>
  apiRequest<SessionPermissionPolicy>(`/api/sessions/${enc(sessionId)}/permissions`, { method: 'PUT', body });

// Execution, Steer, Approvals, Compaction
export const submitMessage = (
  sessionId: string,
  requestId: string,
  text: string,
  options?: { skills?: readonly string[]; attachments?: readonly string[] },
) => {
  const body: Record<string, unknown> = { requestId, text };
  if (options?.skills && options.skills.length > 0) body.skills = [...options.skills];
  if (options?.attachments && options.attachments.length > 0) body.attachments = [...options.attachments];
  return apiRequest<{ run: RunRecord; duplicate: boolean }>(`/api/sessions/${enc(sessionId)}/messages`, {
    method: 'POST',
    body,
  });
};
export const fetchMessageReceipt = (sessionId: string, requestId: string) =>
  apiRequest<{ sessionId: string; requestId: string; runId: string | null }>(
    `/api/sessions/${enc(sessionId)}/messages/${enc(requestId)}`, { signal: AbortSignal.timeout(5000) },
  );
export const steerSession = (
  sessionId: string,
  runId: string,
  requestId: string,
  text: string,
  skills?: readonly string[],
) =>
  apiRequest<{ runId: string; duplicate: boolean }>(`/api/sessions/${enc(sessionId)}/steer`, {
    method: 'POST',
    body: skills && skills.length > 0 ? { runId, requestId, text, skills: [...skills] } : { runId, requestId, text },
  });
export const cancelSession = (
  sessionId: string,
  target: { kind: 'run'; runId: string } | { kind: 'compaction'; compactionId: string },
) => apiRequest<{ ok: boolean }>(`/api/sessions/${enc(sessionId)}/cancel`, { method: 'POST', body: { target } });
export const compactSession = (sessionId: string, requestId: string) =>
  apiRequest<{ compactionId: string }>(`/api/sessions/${enc(sessionId)}/compact`, {
    method: 'POST',
    body: { requestId },
  });
export const resolveApproval = (
  approvalId: string,
  decision: ApprovalResolutionAction,
  options?: { reason?: string; rulePattern?: string },
) => {
  const body: Record<string, unknown> = { decision };
  if (options?.reason && options.reason.trim()) body.reason = options.reason.trim();
  if (options?.rulePattern && options.rulePattern.trim()) body.rulePattern = options.rulePattern.trim();
  return apiRequest<{ ok: boolean }>(`/api/approvals/${enc(approvalId)}`, {
    method: 'POST',
    body,
  });
};

// Interactive Multi-Question Prompts (ask_user)
export const fetchPendingQuestions = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<{ questions: PendingQuestionPrompt[] }>(`/api/sessions/${enc(sessionId)}/questions`, { signal });
export const resolveQuestionPrompt = (
  questionId: string,
  body:
    | { readonly action: 'answer'; readonly answers: readonly QuestionAnswerItem[] }
    | { readonly action: 'dismiss'; readonly note?: string },
) =>
  apiRequest<{ ok: boolean }>(`/api/questions/${enc(questionId)}`, { method: 'POST', body });

// Workflows, Conversation DAG & Worktrees
export const fetchWorkflow = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<WorkflowView>(`/api/sessions/${enc(sessionId)}/workflow`, { signal });
export const forkSession = (sessionId: string, body: { title?: string; worktree?: boolean; messageCount?: number }) =>
  apiRequest<SessionRecord>(`/api/sessions/${enc(sessionId)}/fork`, { method: 'POST', body });
export const fetchSessionBranches = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<{ branches: SessionBranchNode[] }>(`/api/sessions/${enc(sessionId)}/branches`, { signal });
export const rewindSession = (
  sessionId: string,
  body: {
    messageCount: number;
    expectedLastSeq?: number;
    newPrompt?: string;
    requestId?: string;
    attachments?: readonly string[];
    skills?: readonly string[];
    title?: string;
  },
) =>
  apiRequest<{ session: SessionRecord; run?: RunRecord }>(`/api/sessions/${enc(sessionId)}/rewind`, {
    method: 'POST',
    body,
  });
export const startReview = (sessionId: string, target: ReviewTarget) =>
  apiRequest<{ session: SessionRecord; run: RunRecord }>(`/api/sessions/${enc(sessionId)}/review`, {
    method: 'POST',
    body: { target },
  });

// Goals
export const fetchGoal = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<GoalView>(`/api/sessions/${enc(sessionId)}/goal`, { signal });
export const createGoal = (sessionId: string, body: { objective: string; maxRounds?: number; arm?: boolean }) =>
  apiRequest<GoalView>(`/api/sessions/${enc(sessionId)}/goal`, { method: 'POST', body });
export const controlGoal = (
  sessionId: string,
  body:
    | { action: 'resume' | 'pause' | 'stop'; goalId: string }
    | { action: 'cancel'; goalId: string; reason?: string }
    | { action: 'budget'; goalId: string; expectedRevision: number; maxRounds: number },
) => apiRequest<GoalView>(`/api/sessions/${enc(sessionId)}/goal/control`, { method: 'POST', body });

// Workspace IDE APIs
export const fetchWorkspaceTree = (sessionId: string, path = '', showHidden = false, signal?: AbortSignal) => {
  const qs = new URLSearchParams();
  if (path) qs.set('path', path);
  if (showHidden) qs.set('showHidden', '1');
  const q = qs.toString();
  return apiRequest<WorkspaceTreeView>(`/api/sessions/${enc(sessionId)}/workspace/tree${q ? `?${q}` : ''}`, { signal });
};
export const fetchWorkspaceFile = (sessionId: string, path: string, signal?: AbortSignal) =>
  apiRequest<WorkspaceFilePreview>(`/api/sessions/${enc(sessionId)}/workspace/file?path=${enc(path)}`, { signal });
export const saveWorkspaceFile = (sessionId: string, path: string, content: string, expectedVersion: string) =>
  apiRequest<{ relPath: string; sizeBytes: number }>(`/api/sessions/${enc(sessionId)}/workspace/file`, {
    method: 'PUT',
    body: { path, content, expectedVersion },
  });
export const searchWorkspaceFiles = (sessionId: string, q: string, limit = 40, signal?: AbortSignal) =>
  apiRequest<WorkspaceSearchResult>(
    `/api/sessions/${enc(sessionId)}/workspace/search?q=${enc(q)}&limit=${String(limit)}`,
    { signal },
  );
export const grepWorkspaceFiles = (
  sessionId: string,
  q: string,
  options?: { path?: string; ignoreCase?: boolean; limit?: number; signal?: AbortSignal },
) => {
  const qs = new URLSearchParams({ q });
  if (options?.path) qs.set('path', options.path);
  if (options?.ignoreCase !== undefined) qs.set('ignoreCase', options.ignoreCase ? '1' : '0');
  if (options?.limit !== undefined) qs.set('limit', String(options.limit));
  return apiRequest<WorkspaceGrepResult>(`/api/sessions/${enc(sessionId)}/workspace/grep?${qs.toString()}`, {
    signal: options?.signal,
  });
};
export const fetchWorkspaceGit = (sessionId: string, path?: string, signal?: AbortSignal) =>
  apiRequest<WorkspaceGitView>(
    `/api/sessions/${enc(sessionId)}/workspace/git${path ? `?path=${enc(path)}` : ''}`,
    { signal },
  );

// Background Tasks / Terminal API
export const fetchSessionTasks = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<{ tasks: ProcessTaskView[] }>(`/api/sessions/${enc(sessionId)}/tasks`, { signal });
export const fetchSessionTaskOutput = (
  sessionId: string,
  taskId: string,
  options?: { mode?: 'page' | 'tail'; offset?: number; limit?: number; stripAnsi?: boolean; signal?: AbortSignal },
) => {
  const qs = new URLSearchParams();
  if (options?.mode) qs.set('mode', options.mode);
  if (options?.offset !== undefined) qs.set('offset', String(options.offset));
  if (options?.limit !== undefined) qs.set('limit', String(options.limit));
  if (options?.stripAnsi) qs.set('stripAnsi', '1');
  const query = qs.toString();
  return apiRequest<{ text: string; totalBytes: number; task: ProcessTaskView }>(
    `/api/sessions/${enc(sessionId)}/tasks/${enc(taskId)}/output${query ? `?${query}` : ''}`,
    { signal: options?.signal },
  );
};
export const sendSessionTaskInput = (sessionId: string, taskId: string, text: string, eof = false) =>
  apiRequest<ProcessTaskView>(`/api/sessions/${enc(sessionId)}/tasks/${enc(taskId)}/input`, {
    method: 'POST',
    body: { text, eof },
  });
export const stopSessionTask = (sessionId: string, taskId: string, signal?: 'SIGTERM' | 'SIGINT' | 'SIGKILL') =>
  apiRequest<ProcessTaskView>(`/api/sessions/${enc(sessionId)}/tasks/${enc(taskId)}/stop`, {
    method: 'POST',
    body: signal ? { signal } : {},
  });

// Instructions & Skills
export const fetchSessionInstructions = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<InstructionsView>(`/api/sessions/${enc(sessionId)}/instructions`, { signal });
export const fetchDefaultInstructions = (cwd?: string, signal?: AbortSignal) =>
  apiRequest<InstructionsView>(`/api/instructions${cwd ? `?cwd=${enc(cwd)}` : ''}`, { signal });
export const activateSessionSkill = (sessionId: string, name: string) =>
  apiRequest<InstructionsView>(`/api/sessions/${enc(sessionId)}/skills/${enc(name)}/activate`, {
    method: 'POST',
    body: {},
  });
export const deactivateSessionSkill = (sessionId: string, name: string) =>
  apiRequest<InstructionsView>(`/api/sessions/${enc(sessionId)}/skills/${enc(name)}`, {
    method: 'DELETE',
  });

// Files & Artifacts
export const fetchFileCapabilities = (signal?: AbortSignal) =>
  apiRequest<FileCapabilitiesView>('/api/files/capabilities', { signal });
export const fetchSessionFiles = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<{ files: SessionFileRecord[] }>(`/api/sessions/${enc(sessionId)}/files`, { signal });
export const uploadSessionFile = (
  sessionId: string,
  item:
    | { kind: 'upload' | 'paste'; name: string; mimeType?: string; dataBase64: string }
    | { kind: 'workspace_ref'; path: string },
) =>
  apiRequest<{ files: SessionFileRecord[] }>(`/api/sessions/${enc(sessionId)}/files`, {
    method: 'POST',
    body: { items: [item] },
  });
export const deleteSessionFile = (sessionId: string, fileId: string) =>
  apiRequest<{ ok: boolean }>(`/api/sessions/${enc(sessionId)}/files/${enc(fileId)}`, { method: 'DELETE' });
export const sessionFileContentUrl = (sessionId: string, fileId: string, download = false) =>
  `/api/sessions/${enc(sessionId)}/files/${enc(fileId)}/content${download ? '?download=1' : ''}`;
export const fetchSessionArtifacts = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<{ artifacts: SessionArtifactRecord[] }>(`/api/sessions/${enc(sessionId)}/artifacts`, { signal });
export const artifactDownloadUrl = (sessionId: string, artifactId: string) =>
  `/api/sessions/${enc(sessionId)}/artifacts/${enc(artifactId)}/download`;
export const artifactPreviewPageUrl = (sessionId: string, artifactId: string, pageIndex0Based: number) =>
  `/api/sessions/${enc(sessionId)}/artifacts/${enc(artifactId)}/preview/${String(pageIndex0Based + 1)}`;
export const artifactPreviewPdfUrl = (sessionId: string, artifactId: string) =>
  `/api/sessions/${enc(sessionId)}/artifacts/${enc(artifactId)}/preview/pdf`;

// Checkpoints
export const fetchCheckpoints = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<{ checkpoints: StageCheckpointView[] }>(`/api/sessions/${enc(sessionId)}/checkpoints`, { signal });
export const restoreCheckpoint = (
  sessionId: string,
  checkpointId: string,
  body: {
    expectedLastSeq: number;
    expectedFiles: readonly Pick<FileCheckpointView, 'relPath' | 'currentSha256'>[];
    force: boolean;
  } & (
    | { scope: 'stage'; rewindConversation?: boolean; messageCount?: number }
    | { scope: 'file'; path: string }
  ),
) =>
  apiRequest<{
    restored: string[];
    skipped: string[];
    rewoundSession?: { sessionId: string; title: string | null };
  }>(
    `/api/sessions/${enc(sessionId)}/checkpoints/${enc(checkpointId)}/restore`,
    { method: 'POST', body },
  );

// Observability
export const fetchObservability = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<SessionObservabilityView>(`/api/sessions/${enc(sessionId)}/observability`, { signal });

function traceUrl({ sessionId, ...query }: TraceQuery, suffix = '') {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  return '/api/sessions/' + enc(sessionId) + '/trace' + suffix + '?' + params;
}

export const fetchTraceOverview = (input: Pick<TraceQuery, 'sessionId' | 'runId' | 'through'>, signal?: AbortSignal) =>
  apiRequest<TraceOverview>(traceUrl(input), { signal });
export const fetchTracePage = (input: TraceQuery, signal?: AbortSignal) =>
  apiRequest<TracePage>(traceUrl(input, '/events'), { signal });
export const fetchTraceBundle = (input: Pick<TraceQuery, 'sessionId' | 'runId' | 'through' | 'after'>, signal?: AbortSignal) =>
  apiRequest<TraceBundle>(traceUrl(input, '/export'), { signal });

// Browser
export const fetchBrowser = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<BrowserView>(`/api/sessions/${enc(sessionId)}/browser`, { signal });
export const sendBrowserAction = (sessionId: string, action: Record<string, unknown>) =>
  apiRequest<BrowserActionResponse>(
    `/api/sessions/${enc(sessionId)}/browser/actions`,
    { method: 'POST', body: action },
  );
export const browserStreamUrl = (sessionId: string) => `/api/sessions/${enc(sessionId)}/browser/stream`;

// Desktop (fixed server contract: returns { ok, view, session })
export const fetchDesktopManager = (signal?: AbortSignal) => apiRequest<DesktopManagerView>('/api/desktop', { signal });
export const fetchSessionDesktop = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<DesktopSessionView>(`/api/sessions/${enc(sessionId)}/desktop`, { signal });
export const controlDesktop = (
  sessionId: string,
  body: { requestId: string; action: 'take' | 'release' | 'release_inputs'; reason?: string },
) =>
  apiRequest<{ ok: boolean; view: DesktopManagerView; session?: DesktopSessionView; error?: { code: string; message: string } }>(
    `/api/sessions/${enc(sessionId)}/desktop/control`,
    { method: 'POST', body },
  );
export const recoverDesktop = (sessionId: string, requestId: string) =>
  apiRequest<{ ok: boolean; view: DesktopManagerView; session?: DesktopSessionView; error?: { code: string; message: string } }>(
    `/api/sessions/${enc(sessionId)}/desktop/recover`,
    { method: 'POST', body: { requestId } },
  );
export const probeDesktopPermissions = (sessionId: string, requestId: string) =>
  apiRequest<{ ok: boolean; permissions?: Record<string, unknown>; error?: { code: string; message: string } }>(
    `/api/sessions/${enc(sessionId)}/desktop/permissions`,
    { method: 'POST', body: { requestId } },
  );

// MCP (fixed trustMcpServer field: expectedFingerprint)
export const fetchMcpServers = (signal?: AbortSignal) =>
  apiRequest<{ servers: McpServerConfigView[]; updatedAt: number }>('/api/mcp/servers', { signal });
export const createMcpServer = (body: Record<string, unknown>) =>
  apiRequest<{ servers: McpServerConfigView[] }>('/api/mcp/servers', { method: 'POST', body });
export const updateMcpServer = (id: string, body: Record<string, unknown>) =>
  apiRequest<{ servers: McpServerConfigView[] }>(`/api/mcp/servers/${enc(id)}`, { method: 'PUT', body });
export const deleteMcpServer = (id: string) =>
  apiRequest<{ servers: McpServerConfigView[] }>(`/api/mcp/servers/${enc(id)}`, { method: 'DELETE' });
export const trustMcpServer = (id: string, trusted: boolean, expectedFingerprint: string) =>
  apiRequest<{ servers: McpServerConfigView[] }>(`/api/mcp/servers/${enc(id)}/trust`, {
    method: 'POST',
    body: { trusted, expectedFingerprint },
  });
export const fetchSessionMcp = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<McpSessionView>(`/api/sessions/${enc(sessionId)}/mcp`, { signal });
export const connectAllSessionMcp = (sessionId: string) =>
  apiRequest<McpSessionView>(`/api/sessions/${enc(sessionId)}/mcp/connect`, { method: 'POST', body: {} });
export const connectSessionMcp = (sessionId: string, serverId: string) =>
  apiRequest<McpSessionView>(`/api/sessions/${enc(sessionId)}/mcp/${enc(serverId)}/connect`, { method: 'POST', body: {} });
export const disconnectSessionMcp = (sessionId: string, serverId: string) =>
  apiRequest<McpSessionView>(`/api/sessions/${enc(sessionId)}/mcp/${enc(serverId)}/disconnect`, { method: 'POST', body: {} });

// Hooks
export const fetchHooks = (cwd?: string, signal?: AbortSignal) =>
  apiRequest<HooksStatusView>(`/api/hooks${cwd ? `?cwd=${enc(cwd)}` : ''}`, { signal });
export const updateHooksConfig = (body: { enabled?: boolean; userRules?: readonly HookRule[] }) =>
  apiRequest<HooksStatusView['config']>('/api/hooks/config', { method: 'PUT', body });
export const trustProjectHooks = (body: { projectRoot: string; fingerprint: string; trusted: boolean }) =>
  apiRequest<HooksStatusView['config']>('/api/hooks/trust', { method: 'POST', body });
export const testHookRule = (body: { rule: HookRule; cwd?: string }) =>
  apiRequest<{
    outcome: string;
    blocked: boolean;
    reason: string | null;
    additionalContext: string | null;
    stdoutPreview: string;
    stderrPreview: string;
    errorMessage: string | null;
    durationMs: number;
  }>('/api/hooks/test', { method: 'POST', body });

// Memory
export const fetchMemoryStatus = (signal?: AbortSignal) => apiRequest<MemoryStatusView>('/api/memory/status', { signal });
export const updateMemoryConfig = (body: { enabled?: boolean; generate?: boolean; use?: boolean }) =>
  apiRequest<MemoryStatusView>('/api/memory/config', { method: 'PUT', body });
export const fetchMemoryScopes = (signal?: AbortSignal) =>
  apiRequest<{ scopes: MemoryScope[]; summaries: unknown[] }>('/api/memory/scopes', { signal });
export const searchMemory = (params: { q: string; sessionId?: string; projectScope?: string; limit?: number }) => {
  const qs = new URLSearchParams({ q: params.q });
  if (params.sessionId) qs.set('sessionId', params.sessionId);
  if (params.projectScope) qs.set('projectScope', params.projectScope);
  if (params.limit !== undefined) qs.set('limit', String(params.limit));
  return apiRequest<{ hits: Array<{ sessionId: string; fileName: string; snippet: string; score: number }> }>(
    `/api/memory/search?${qs.toString()}`,
  );
};
export const fetchMemoryOutputs = (projectScope?: string, signal?: AbortSignal) =>
  apiRequest<{ outputs: Stage1Output[] }>(
    `/api/memory/outputs${projectScope ? `?projectScope=${enc(projectScope)}` : ''}`,
    { signal },
  );
export const fetchMemoryOutputDetail = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<{ output: Stage1Output; sourceQuotes: { messageIndex: number; text: string }[] }>(
    `/api/memory/outputs/${enc(sessionId)}`,
    { signal },
  );
export const editMemoryOutput = (sessionId: string, summary: string) =>
  apiRequest<{ output: Stage1Output }>(`/api/memory/outputs/${enc(sessionId)}`, {
    method: 'PUT',
    body: { summary },
  });
export const deleteMemoryOutput = (sessionId: string) =>
  apiRequest<{ deleted: boolean }>(`/api/memory/outputs/${enc(sessionId)}`, { method: 'DELETE' });
export const fetchMemoryNotes = (projectScope?: string, signal?: AbortSignal) =>
  apiRequest<{ notes: MemoryNote[] }>(
    `/api/memory/notes${projectScope ? `?projectScope=${enc(projectScope)}` : ''}`,
    { signal },
  );
export const createMemoryNote = (body: {
  scope?: 'project' | 'global';
  projectScope?: string;
  kind: 'remember' | 'forget' | 'correct';
  text: string;
  sessionId?: string;
}) => apiRequest<{ note: MemoryNote }>('/api/memory/notes', { method: 'POST', body });
export const deleteMemoryNote = (noteId: string) =>
  apiRequest<{ retracted: boolean }>(`/api/memory/notes/${enc(noteId)}`, { method: 'DELETE' });
export const triggerMemoryConsolidation = (forceIdle = true) =>
  apiRequest<{
    skipped?: string;
    claimed: number;
    withOutput: number;
    noOutput: number;
    failed: number;
    phase2: string;
    scopesUpdated: number;
    scopeReports?: Readonly<Record<string, string>>;
  }>('/api/memory/consolidate', { method: 'POST', body: { forceIdle } });
export const deleteAllMemory = () => apiRequest<{ ok: boolean }>('/api/memory', { method: 'DELETE' });
export const fetchSessionMemory = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<SessionMemoryView>(`/api/sessions/${enc(sessionId)}/memory`, { signal });
export const updateSessionMemory = (sessionId: string, body: { use?: boolean; generate?: boolean }) =>
  apiRequest<SessionMemoryView>(`/api/sessions/${enc(sessionId)}/memory`, { method: 'PUT', body });
