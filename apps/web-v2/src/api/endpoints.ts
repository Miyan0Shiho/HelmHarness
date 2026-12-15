import { apiRequest } from './client.ts';
import type {
  BrowserView,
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
  MemoryStatusView,
  PendingQuestionPrompt,
  ProviderSettings,
  QuestionAnswerItem,
  ReviewTarget,
  RunRecord,
  ServiceInfo,
  SessionArtifactRecord,
  SessionFileRecord,
  SessionMemoryView,
  SessionObservabilityView,
  SessionRecord,
  SessionView,
  SettingsView,
  Stage1Output,
  StageCheckpointView,
  WorkflowView,
  WorkspaceFilePreview,
  WorkspaceSearchResult,
  WorkspaceTreeView,
} from './types.ts';

const enc = encodeURIComponent;

// System & Settings
export const fetchInfo = (signal?: AbortSignal) => apiRequest<ServiceInfo>('/api/info', { signal });
export const fetchSettings = (signal?: AbortSignal) => apiRequest<SettingsView>('/api/settings', { signal });
export const updateSettings = (body: { provider?: Partial<ProviderSettings>; apiKey?: string | null }) =>
  apiRequest<SettingsView>('/api/settings', { method: 'PUT', body });

// Sessions
export const fetchSessions = (signal?: AbortSignal) => apiRequest<SessionRecord[]>('/api/sessions', { signal });
export const createSession = (body: { cwd?: string; title?: string }) =>
  apiRequest<SessionRecord>('/api/sessions', { method: 'POST', body });
export const renameSession = (sessionId: string, title: string) =>
  apiRequest<SessionRecord>(`/api/sessions/${enc(sessionId)}`, { method: 'PATCH', body: { title } });
export const deleteSession = (sessionId: string) =>
  apiRequest<{ ok: boolean }>(`/api/sessions/${enc(sessionId)}`, { method: 'DELETE' });
export const fetchSession = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<SessionView>(`/api/sessions/${enc(sessionId)}`, { signal });

// Execution, Steer, Approvals, Compaction
export const submitMessage = (sessionId: string, requestId: string, text: string, skills?: readonly string[]) =>
  apiRequest<{ run: RunRecord; duplicate: boolean }>(`/api/sessions/${enc(sessionId)}/messages`, {
    method: 'POST',
    body: skills && skills.length > 0 ? { requestId, text, skills } : { requestId, text },
  });
export const steerSession = (sessionId: string, runId: string, requestId: string, text: string) =>
  apiRequest<{ runId: string; duplicate: boolean }>(`/api/sessions/${enc(sessionId)}/steer`, {
    method: 'POST',
    body: { runId, requestId, text },
  });
export const cancelSession = (sessionId: string) =>
  apiRequest<{ ok: boolean }>(`/api/sessions/${enc(sessionId)}/cancel`, { method: 'POST', body: {} });
export const compactSession = (sessionId: string, requestId: string) =>
  apiRequest<{ compactionId: string }>(`/api/sessions/${enc(sessionId)}/compact`, {
    method: 'POST',
    body: { requestId },
  });
export const resolveApproval = (approvalId: string, decision: 'approve' | 'deny', reason?: string) =>
  apiRequest<{ ok: boolean }>(`/api/approvals/${enc(approvalId)}`, {
    method: 'POST',
    body: reason && reason.trim() ? { decision, reason: reason.trim() } : { decision },
  });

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

// Workflows
export const fetchWorkflow = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<WorkflowView>(`/api/sessions/${enc(sessionId)}/workflow`, { signal });
export const forkSession = (sessionId: string, body: { title?: string; worktree?: boolean; messageCount?: number }) =>
  apiRequest<SessionRecord>(`/api/sessions/${enc(sessionId)}/fork`, { method: 'POST', body });
export const startReview = (sessionId: string, target: ReviewTarget) =>
  apiRequest<{ session: SessionRecord; run: RunRecord }>(`/api/sessions/${enc(sessionId)}/review`, {
    method: 'POST',
    body: { target },
  });

// Goals
export const fetchGoal = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<GoalView>(`/api/sessions/${enc(sessionId)}/goal`, { signal });
export const controlGoal = (
  sessionId: string,
  body:
    | { action: 'resume' | 'pause' | 'stop'; goalId: string }
    | { action: 'budget'; goalId: string; expectedRevision: number; maxRounds: number },
) => apiRequest<GoalView>(`/api/sessions/${enc(sessionId)}/goal/control`, { method: 'POST', body });

// Workspace (v0.4.0)
export const fetchWorkspaceTree = (sessionId: string, path = '', showHidden = false, signal?: AbortSignal) => {
  const qs = new URLSearchParams();
  if (path) qs.set('path', path);
  if (showHidden) qs.set('showHidden', '1');
  const q = qs.toString();
  return apiRequest<WorkspaceTreeView>(`/api/sessions/${enc(sessionId)}/workspace/tree${q ? `?${q}` : ''}`, { signal });
};
export const fetchWorkspaceFile = (sessionId: string, path: string, signal?: AbortSignal) =>
  apiRequest<WorkspaceFilePreview>(`/api/sessions/${enc(sessionId)}/workspace/file?path=${enc(path)}`, { signal });
export const searchWorkspaceFiles = (sessionId: string, q: string, limit = 40, signal?: AbortSignal) =>
  apiRequest<WorkspaceSearchResult>(
    `/api/sessions/${enc(sessionId)}/workspace/search?q=${enc(q)}&limit=${String(limit)}`,
    { signal },
  );

// Instructions & Skills (v0.4.0)
export const fetchSessionInstructions = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<InstructionsView>(`/api/sessions/${enc(sessionId)}/instructions`, { signal });
export const fetchDefaultInstructions = (cwd?: string, signal?: AbortSignal) =>
  apiRequest<InstructionsView>(`/api/instructions${cwd ? `?cwd=${enc(cwd)}` : ''}`, { signal });

// Files & Artifacts (M3)
export const fetchFileCapabilities = (signal?: AbortSignal) =>
  apiRequest<FileCapabilitiesView>('/api/files/capabilities', { signal });
export const fetchSessionFiles = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<{ files: SessionFileRecord[] }>(`/api/sessions/${enc(sessionId)}/files`, { signal });
export const uploadSessionFile = (
  sessionId: string,
  item:
    | { kind: 'upload' | 'paste'; name: string; mimeType?: string; dataBase64: string }
    | { kind: 'workspace_ref'; path: string },
) => apiRequest<{ files: SessionFileRecord[] }>(`/api/sessions/${enc(sessionId)}/files`, {
  method: 'POST',
  body: { items: [item] },
});
export const deleteSessionFile = (sessionId: string, fileId: string) =>
  apiRequest<{ ok: boolean }>(`/api/sessions/${enc(sessionId)}/files/${enc(fileId)}`, { method: 'DELETE' });
export const fetchSessionArtifacts = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<{ artifacts: SessionArtifactRecord[] }>(`/api/sessions/${enc(sessionId)}/artifacts`, { signal });
export const artifactDownloadUrl = (sessionId: string, artifactId: string) =>
  `/api/sessions/${enc(sessionId)}/artifacts/${enc(artifactId)}/download`;
export const artifactPreviewPageUrl = (sessionId: string, artifactId: string, pageIndex0Based: number) =>
  `/api/sessions/${enc(sessionId)}/artifacts/${enc(artifactId)}/preview/${String(pageIndex0Based + 1)}`;
export const artifactPreviewPdfUrl = (sessionId: string, artifactId: string) =>
  `/api/sessions/${enc(sessionId)}/artifacts/${enc(artifactId)}/preview/pdf`;

// Checkpoints (M4)
export const fetchCheckpoints = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<{ checkpoints: StageCheckpointView[] }>(`/api/sessions/${enc(sessionId)}/checkpoints`, { signal });
export const restoreCheckpoint = (
  sessionId: string,
  checkpointId: string,
  body: { scope: 'stage'; force?: boolean } | { scope: 'file'; path: string; force?: boolean },
) =>
  apiRequest<{ restored: string[] }>(
    `/api/sessions/${enc(sessionId)}/checkpoints/${enc(checkpointId)}/restore`,
    { method: 'POST', body },
  );

// Observability (M5)
export const fetchObservability = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<SessionObservabilityView>(`/api/sessions/${enc(sessionId)}/observability`, { signal });

// Browser
export const fetchBrowser = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<BrowserView>(`/api/sessions/${enc(sessionId)}/browser`, { signal });
export const sendBrowserAction = (sessionId: string, action: Record<string, unknown>) =>
  apiRequest<{ accepted: boolean; view: BrowserView; error?: { code: string; message: string } }>(
    `/api/sessions/${enc(sessionId)}/browser/actions`,
    { method: 'POST', body: action },
  );
export const browserStreamUrl = (sessionId: string) => `/api/sessions/${enc(sessionId)}/browser/stream`;

// Desktop
export const fetchDesktopManager = (signal?: AbortSignal) => apiRequest<DesktopManagerView>('/api/desktop', { signal });
export const fetchSessionDesktop = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<DesktopSessionView>(`/api/sessions/${enc(sessionId)}/desktop`, { signal });
export const controlDesktop = (
  sessionId: string,
  body: { requestId: string; action: 'take' | 'release' | 'release_inputs'; reason?: string },
) => apiRequest<{ accepted: boolean; state: DesktopSessionView; error?: { code: string; message: string } }>(
  `/api/sessions/${enc(sessionId)}/desktop/control`,
  { method: 'POST', body },
);
export const recoverDesktop = (sessionId: string, requestId: string) =>
  apiRequest<{ accepted: boolean; state: DesktopSessionView; error?: { code: string; message: string } }>(
    `/api/sessions/${enc(sessionId)}/desktop/recover`,
    { method: 'POST', body: { requestId } },
  );
export const probeDesktopPermissions = (sessionId: string, requestId: string) =>
  apiRequest<{ accepted: boolean; permissions?: Record<string, unknown>; error?: { code: string; message: string } }>(
    `/api/sessions/${enc(sessionId)}/desktop/permissions`,
    { method: 'POST', body: { requestId } },
  );

// MCP
export const fetchMcpServers = (signal?: AbortSignal) =>
  apiRequest<{ servers: McpServerConfigView[]; updatedAt: number }>('/api/mcp/servers', { signal });
export const createMcpServer = (body: Record<string, unknown>) =>
  apiRequest<{ servers: McpServerConfigView[] }>('/api/mcp/servers', { method: 'POST', body });
export const updateMcpServer = (id: string, body: Record<string, unknown>) =>
  apiRequest<{ servers: McpServerConfigView[] }>(`/api/mcp/servers/${enc(id)}`, { method: 'PUT', body });
export const deleteMcpServer = (id: string) =>
  apiRequest<{ servers: McpServerConfigView[] }>(`/api/mcp/servers/${enc(id)}`, { method: 'DELETE' });
export const trustMcpServer = (id: string, trusted: boolean, fingerprint: string) =>
  apiRequest<{ servers: McpServerConfigView[] }>(`/api/mcp/servers/${enc(id)}/trust`, {
    method: 'POST',
    body: { trusted, fingerprint },
  });
export const fetchSessionMcp = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<McpSessionView>(`/api/sessions/${enc(sessionId)}/mcp`, { signal });
export const connectAllSessionMcp = (sessionId: string) =>
  apiRequest<McpSessionView>(`/api/sessions/${enc(sessionId)}/mcp/connect`, { method: 'POST', body: {} });
export const connectSessionMcp = (sessionId: string, serverId: string) =>
  apiRequest<McpSessionView>(`/api/sessions/${enc(sessionId)}/mcp/${enc(serverId)}/connect`, { method: 'POST', body: {} });
export const disconnectSessionMcp = (sessionId: string, serverId: string) =>
  apiRequest<McpSessionView>(`/api/sessions/${enc(sessionId)}/mcp/${enc(serverId)}/disconnect`, { method: 'POST', body: {} });

// Hooks (M2)
export const fetchHooks = (cwd?: string, signal?: AbortSignal) =>
  apiRequest<HooksStatusView>(`/api/hooks${cwd ? `?cwd=${enc(cwd)}` : ''}`, { signal });
export const updateHooksConfig = (body: { enabled?: boolean; userRules?: readonly HookRule[] }) =>
  apiRequest<HooksStatusView>('/api/hooks/config', { method: 'PUT', body });
export const trustProjectHooks = (body: { projectRoot: string; fingerprint?: string; trusted: boolean }) =>
  apiRequest<HooksStatusView>('/api/hooks/trust', { method: 'POST', body });

// Memory (M1)
export const fetchMemoryStatus = (signal?: AbortSignal) => apiRequest<MemoryStatusView>('/api/memory/status', { signal });
export const updateMemoryConfig = (body: { enabled?: boolean; generate?: boolean; use?: boolean }) =>
  apiRequest<MemoryStatusView>('/api/memory/config', { method: 'PUT', body });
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
  apiRequest<{ ok: boolean }>(`/api/memory/outputs/${enc(sessionId)}`, { method: 'DELETE' });
export const fetchMemoryNotes = (projectScope?: string, signal?: AbortSignal) =>
  apiRequest<{ notes: MemoryNote[] }>(
    `/api/memory/notes${projectScope ? `?projectScope=${enc(projectScope)}` : ''}`,
    { signal },
  );
export const createMemoryNote = (body: { projectScope: string; kind: 'remember' | 'forget' | 'correct'; text: string; sessionId?: string }) =>
  apiRequest<{ note: MemoryNote }>('/api/memory/notes', { method: 'POST', body });
export const deleteMemoryNote = (noteId: string) =>
  apiRequest<{ ok: boolean }>(`/api/memory/notes/${enc(noteId)}`, { method: 'DELETE' });
export const triggerMemoryConsolidation = (forceIdle = true) =>
  apiRequest<{ report: unknown }>('/api/memory/consolidate', { method: 'POST', body: { forceIdle } });
export const deleteAllMemory = () => apiRequest<{ ok: boolean }>('/api/memory', { method: 'DELETE' });
export const fetchSessionMemory = (sessionId: string, signal?: AbortSignal) =>
  apiRequest<SessionMemoryView>(`/api/sessions/${enc(sessionId)}/memory`, { signal });
export const updateSessionMemory = (sessionId: string, body: { use?: boolean; generate?: boolean }) =>
  apiRequest<SessionMemoryView>(`/api/sessions/${enc(sessionId)}/memory`, { method: 'PUT', body });
