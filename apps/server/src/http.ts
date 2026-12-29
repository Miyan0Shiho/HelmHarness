import { randomUUID } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import Fastify from 'fastify';
import { z } from 'zod';
import {
  ApprovalResolutionBodySchema,
  EvidenceMutationSchema,
  UpdateSessionPermissionBodySchema,
  isDeepSeekVisionModel,
} from '@helmharness/contracts';
import { RuntimeError, type StoredRuntimeEvent } from '@helmharness/runtime';
import { EventStreams, GlobalEventBus, SlowEventConsumerError } from './event-stream.ts';
import { createLocalRequestPolicy, verifyRequestAuthToken } from './request-policy.ts';
import { KeychainWriteError, ModelNotConfiguredError, SettingsChangedError } from './settings.ts';
import { ServiceFailure, type HarnessService } from './service-contract.ts';
import { EvidenceReviewRequired } from './evidence-approvals.ts';
import { GoalStoreError } from './goals/index.ts';
import { registerMcpManagementRoutes } from './mcp-management/index.ts';
import { registerMemoryRoutes } from './memory/index.ts';
import { registerHooksRoutes } from './hooks/index.ts';
import { FileProcessingError, registerFileRoutes } from './files/index.ts';
import { CheckpointError, registerCheckpointRoutes } from './checkpoints/index.ts';
import { QuestionError, registerQuestionRoutes } from './questions/index.ts';
import { registerObservabilityRoutes } from './observability/index.ts';
import { registerBrowserRoutes } from './browser/index.ts';
import { registerDesktopRoutes } from './desktop/index.ts';
import { registerWorkspaceRoutes } from './workspace/index.ts';
import { ReviewTargetSchema, WorkflowError } from './workflows/index.ts';
import type { BlobStore } from './storage/blob-store.ts';

export interface FrontendTransport {
  handleHttp(request: IncomingMessage, response: ServerResponse): Promise<void>;
  attach(server: Server): () => void;
  close(): Promise<void>;
}

const Id = z.string().min(1).max(256);
const SessionParams = z.object({ id: Id });
const CreateSession = z.object({ cwd: z.string().min(1).max(4096).optional(), title: z.string().max(500).optional() }).strict();
const Submit = z.object({
  requestId: Id,
  text: z.string().trim().min(1).max(1_000_000),
  skills: z.array(z.string().trim().min(1).max(128)).max(16).optional(),
  attachments: z.array(Id).max(20).optional(),
}).strict();
const ListSessionsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(1000).optional(),
  offset: z.coerce.number().int().min(0).optional(),
  q: z.string().max(200).optional(),
});
const TestSettingsBody = z.object({
  baseUrl: z.string().trim().min(1).max(2048).optional(),
  apiKey: z.string().trim().min(1).max(4096).optional(),
}).strict();
const Compact = z.object({ requestId: Id }).strict();
const Approval = ApprovalResolutionBodySchema;
const CreateGoalBody = z.object({
  objective: z.string().trim().min(1).max(4000),
  maxRounds: z.number().int().min(1).max(1000).optional(),
  arm: z.boolean().optional(),
}).strict();
const EventCursor = z.coerce.number().int().nonnegative();
const Cursor = z.object({ after: EventCursor.optional() });
const Cancel = z.object({
  target: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('run'), runId: Id }).strict(),
    z.object({ kind: z.literal('compaction'), compactionId: Id }).strict(),
  ]).optional(),
}).strict();
const Steer = Submit.extend({ runId: Id, attachments: z.array(Id).max(0).optional() }).strict();
const Fork = z.object({ title: z.string().max(200).optional(), messageCount: z.number().int().nonnegative().optional(), worktree: z.boolean().optional() }).strict();
const RewindBody = z.object({
  messageCount: z.number().int().min(0),
  expectedLastSeq: EventCursor.optional(),
  newPrompt: z.string().max(200_000).optional(),
  requestId: Id.optional(),
  attachments: z.array(Id).max(20).optional(),
  skills: z.array(z.string().trim().min(1).max(128)).max(16).optional(),
  title: z.string().max(200).optional(),
}).strict();
const RemoveWorktreeQuery = z.object({
  force: z.enum(['true', 'false']).optional(),
  deleteBranch: z.enum(['true', 'false']).optional(),
}).strict();
const TaskParams = z.object({ id: Id, taskId: Id });
const TaskOutputQuery = z.object({
  mode: z.enum(['page', 'tail']).optional(),
  offset: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(262_144).optional(),
  stripAnsi: z.enum(['0', '1', 'true', 'false']).optional(),
});
const TaskInputBody = z.object({
  text: z.string().max(65_536),
  eof: z.boolean().optional(),
}).strict();
const TaskStopBody = z.object({
  signal: z.enum(['SIGTERM', 'SIGINT', 'SIGKILL']).optional(),
}).strict();
const GoalControl = z.discriminatedUnion('action', [
  z.object({ action: z.literal('resume'), goalId: Id,
    expectedRevision: z.number().int().positive().optional().transform(revision => revision ?? null) }).strict(),
  z.object({ action: z.enum(['pause', 'stop']), goalId: Id }).strict(),
  z.object({ action: z.literal('cancel'), goalId: Id, reason: z.string().trim().max(1000).optional() }).strict(),
  z.object({ action: z.literal('budget'), goalId: Id,
    expectedRevision: z.number().int().positive(), maxRounds: z.number().int().min(1).max(1000) }).strict(),
]);
const RenameSession = z.object({ title: z.string().trim().min(1).max(200) }).strict();
const InstructionsQuery = z.object({ cwd: z.string().min(1).max(4096).optional() });
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function isApiPath(rawUrl: string): boolean {
  const path = rawUrl.split('?', 1)[0] ?? rawUrl;
  return path === '/api' || path.startsWith('/api/');
}

function formatZodIssues(error: z.ZodError) {
  return error.issues.slice(0, 8).map(issue => ({
    path: issue.path.join('.') || '(root)',
    message: issue.message,
  }));
}

/** Single-protocol REST + SSE server sharing one loopback origin boundary and optional local auth token. */
export function createHttpServer({ service, frontend, authToken, blobs, globalBus }: {
  service: HarnessService;
  frontend?: FrontendTransport;
  authToken?: string;
  blobs?: BlobStore;
  globalBus?: GlobalEventBus;
}) {
  const app = Fastify({ logger: false, bodyLimit: 48 * 1024 * 1024 });
  const permitted = createLocalRequestPolicy();
  const streams = new EventStreams<StoredRuntimeEvent>();
  const bus = globalBus ?? new GlobalEventBus();

  const unsubscribe = service.subscribe(notification => {
    const at = Date.now();
    if (notification.kind === 'event') {
      streams.publish(notification.record);
      const evt = notification.record.event;
      if (evt.type === 'run.status') {
        const status = evt.status === 'running' ? 'running'
          : evt.status === 'awaiting_approval' ? 'awaiting_approval'
          : 'idle';
        bus.publish({ type: 'session.status', sessionId: evt.sessionId, status, at });
      } else if (evt.type === 'compaction.started') {
        bus.publish({ type: 'session.status', sessionId: evt.sessionId, status: 'compacting', at });
      } else if (evt.type === 'compaction.completed' || evt.type === 'compaction.failed' || evt.type === 'compaction.cancelled') {
        bus.publish({ type: 'session.status', sessionId: evt.sessionId, status: 'idle', at });
      } else if (evt.type === 'tool.finished') {
        if (evt.toolName === 'write_file' || evt.toolName === 'edit' || evt.toolName === 'apply_patch' || evt.toolName === 'delete_file' || evt.toolName === 'move_file') {
          bus.publish({ type: 'workspace.changed', sessionId: evt.sessionId, at });
          bus.publish({ type: 'checkpoints.changed', sessionId: evt.sessionId, at });
        } else if (evt.toolName === 'doc_generate' || evt.toolName === 'doc_edit' || evt.toolName === 'latex_compile' || evt.toolName === 'artifact_publish') {
          bus.publish({ type: 'artifacts.changed', sessionId: evt.sessionId, at });
        } else if (evt.toolName === 'create_goal' || evt.toolName === 'update_goal') {
          bus.publish({ type: 'goal.changed', sessionId: evt.sessionId, goalId: null, at });
        } else if (evt.toolName === 'skill') {
          bus.publish({ type: 'skills.changed', sessionId: evt.sessionId, at });
        }
      }
    } else if (notification.kind === 'session-created') {
      bus.publish({ type: 'session.created', sessionId: notification.session.sessionId, at });
    } else if (notification.kind === 'session-updated') {
      bus.publish({ type: 'session.updated', sessionId: notification.session.sessionId, at });
    } else if (notification.kind === 'session-deleted') {
      bus.publish({ type: 'session.deleted', sessionId: notification.sessionId, at });
    } else if (notification.kind === 'evidence-changed') {
      bus.publish({ type: 'evidence.changed', sessionId: notification.sessionId, at });
    } else if (notification.kind === 'settings-changed') {
      bus.publish({ type: 'settings.changed', at });
    }
  });

  const unsubQuestions = 'subscribe' in service.questions && typeof service.questions.subscribe === 'function'
    ? (service.questions as { subscribe(fn: (ev: { kind: 'asked' | 'resolved' | 'rejected'; prompt: { sessionId: string; questionId: string } }) => void): () => void }).subscribe(ev => {
        if (ev.kind === 'rejected') return; // the same question is still pending
        bus.publish({
          type: ev.kind === 'asked' ? 'question.asked' : 'question.resolved',
          sessionId: ev.prompt.sessionId,
          questionId: ev.prompt.questionId,
          at: Date.now(),
        });
      })
    : () => {};

  const detach = frontend?.attach(app.server);
  const activeStreams = new Set<AbortController>();

  // Existence and path checks do not require parsing a potentially long conversation.
  const resolveSession = async (sessionId: string) => {
    try { return await service.getSessionRecord({ sessionId }); }
    catch (error) { if (error instanceof ServiceFailure && error.code === 'SESSION_NOT_FOUND') return null; throw error; }
  };
  const resolveSessionCwd = async (id: string) => (await resolveSession(id))?.cwd ?? null;
  const hasSession = async (id: string) => (await resolveSession(id)) !== null;

  registerMcpManagementRoutes(app, { manager: service.mcp });
  registerMemoryRoutes(app, {
    manager: service.memory,
    resolveSessionCwd,
  });
  registerObservabilityRoutes(app, {
    getSessionObservability: (sessionId, runId) => service.getObservability({ sessionId, ...(runId ? { runId } : {}) }),
    getTrace: query => service.getTrace(query),
    listTraceEvents: query => service.listTraceEvents(query),
    exportTrace: query => service.exportTrace(query),
    getBackgroundTrace: () => service.getBackgroundTrace(),
    exportBackgroundTrace: () => service.exportBackgroundTrace(),
  });
  registerHooksRoutes(app, {
    manager: service.hooks,
    defaultWorkspace: service.info().defaultWorkspace,
  });
  registerFileRoutes(app, {
    manager: service.files,
    resolveSessionCwd,
    supportsVision: () => isDeepSeekVisionModel(service.settings().provider.model),
    onFilesChanged: sessionId => bus.publish({ type: 'files.changed', sessionId, at: Date.now() }),
    onArtifactsChanged: sessionId => bus.publish({ type: 'artifacts.changed', sessionId, at: Date.now() }),
  });
  registerCheckpointRoutes(app, {
    manager: service.checkpoints,
    resolveSessionCwd,
    restore: input => service.restoreCheckpoint(input),
    onRestored: sessionId => {
      bus.publish({ type: 'checkpoints.changed', sessionId, at: Date.now() });
      bus.publish({ type: 'workspace.changed', sessionId, at: Date.now() });
    },
  });
  registerQuestionRoutes(app, {
    manager: service.questions,
    hasSession,
  });
  registerBrowserRoutes(app, {
    manager: service.browsers,
    closeOnServerClose: false,
    hasSession,
  });
  registerDesktopRoutes(app, service.desktops, {
    resolveSession,
  });
  registerWorkspaceRoutes(app, {
    resolveSessionCwd,
    protectedPaths: service.protectedPaths,
    onWorkspaceChanged: sessionId => bus.publish({ type: 'workspace.changed', sessionId, at: Date.now() }),
  });

  app.addHook('onRequest', async (request, reply) => {
    const fetchSite = request.headers['sec-fetch-site'];
    const isMutating = MUTATING_METHODS.has(request.method);
    if (!permitted(request.raw)
      || fetchSite === 'cross-site'
      || (isMutating && fetchSite === 'same-site')) {
      return reply.code(403).send({ error: { code: 'ORIGIN_DENIED', message: 'This application accepts local requests only.' } });
    }
    reply.header('cache-control', 'no-store');
    reply.header('x-content-type-options', 'nosniff');

    const apiReq = isApiPath(request.url);
    if (apiReq) {
      const pathOnly = request.url.split('?', 1)[0];
      if (authToken !== undefined && pathOnly !== '/api/health') {
        if (!verifyRequestAuthToken(request.raw, authToken)) {
          return reply.code(401).send({
            error: {
              code: 'AUTH_REQUIRED',
              message: 'Valid local session token required. Open the web UI root URL or pass Authorization: Bearer <token>.',
            },
          });
        }
      }
      return;
    }

    if (frontend !== undefined) {
      reply.hijack();
      try { await frontend.handleHttp(request.raw, reply.raw); }
      catch {
        if (!reply.raw.headersSent) reply.raw.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        reply.raw.end('Frontend request failed.');
      }
    }
  });

  app.setNotFoundHandler((request, reply) => {
    if (isApiPath(request.url)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: `API route not found: ${request.method} ${request.url.split('?', 1)[0]}` } });
    }
    return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Resource not found.' } });
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof z.ZodError) {
      const issues = formatZodIssues(error);
      const first = issues[0];
      const message = first ? `${first.path === '(root)' ? '' : `${first.path}: `}${first.message}` : 'Request fields are invalid.';
      return reply.code(400).send({ error: { code: 'INVALID_INPUT', message, issues } });
    }
    if (error instanceof ModelNotConfiguredError || error instanceof SettingsChangedError) {
      return reply.code(409).send({ error: { code: error.code, message: error.message } });
    }
    if (error instanceof KeychainWriteError) return reply.code(503).send({ error: { code: error.code, message: error.message } });
    if (error instanceof ServiceFailure) return reply.code(error.status).send({ error: {
      code: error.code, message: error.message,
      ...(error instanceof EvidenceReviewRequired ? { detail: error.detail } : {}),
    } });
    if (error instanceof FileProcessingError) return reply.code(error.status).send({ error: { code: error.code, message: error.message, ...(error.detail ? { detail: error.detail } : {}) } });
    if (error instanceof CheckpointError) return reply.code(error.status).send({ error: { code: error.code, message: error.message, ...(error.conflicts.length > 0 ? { conflicts: error.conflicts } : {}) } });
    if (error instanceof QuestionError) return reply.code(error.status).send({ error: { code: error.code, message: error.message } });
    if (error instanceof WorkflowError) return reply.code(409).send({ error: { code: error.code, message: error.message } });
    if (error instanceof GoalStoreError) {
      const status = error.code === 'GOAL_NOT_FOUND' ? 404 : error.code === 'GOAL_INPUT_INVALID' ? 400
        : error.code === 'GOAL_STORE_FAILURE' ? 500 : 409;
      return reply.code(status).send({ error: { code: error.code, message: error.message } });
    }
    if (error instanceof RuntimeError) {
      const status = /BUSY|ALREADY|NOT_FOUND/.test(error.code) ? 409 : error.code === 'INVALID_INPUT' ? 400 : 500;
      return reply.code(status).send({ error: { code: error.code, message: error.message } });
    }
    const clientError = z.object({ statusCode: z.number().int().min(400).max(499) }).safeParse(error);
    const status = clientError.success ? clientError.data.statusCode : 500;
    return reply.code(status).send({ error: { code: 'REQUEST_FAILED', message: status === 500 ? 'Application request failed.' : 'Request could not be accepted.' } });
  });

  app.get('/api/health', async () => ({ ok: true }));
  app.get('/api/info', async () => service.info());
  app.get('/api/settings', async () => service.settings());
  app.put('/api/settings', async request => service.updateSettings(request.body));
  app.post('/api/settings/test', async request => {
    const body = TestSettingsBody.parse(request.body ?? {});
    return service.testModelConnection({
      ...(body.baseUrl === undefined ? {} : { baseUrl: body.baseUrl }),
      ...(body.apiKey === undefined ? {} : { apiKey: body.apiKey }),
    });
  });
  app.get('/api/settings/models', async () => service.listAvailableModels());
  app.get('/api/sessions', async request => {
    const q = ListSessionsQuery.parse(request.query ?? {});
    return service.listSessions({
      ...(q.limit === undefined ? {} : { limit: q.limit }),
      ...(q.offset === undefined ? {} : { offset: q.offset }),
      ...(q.q === undefined ? {} : { query: q.q }),
    });
  });
  app.post('/api/sessions', async request => {
    const input = CreateSession.parse(request.body ?? {});
    return service.createSession({
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      ...(input.title === undefined ? {} : { title: input.title }),
    });
  });
  app.get('/api/sessions/:id', async request => service.getSession({ sessionId: SessionParams.parse(request.params).id }));
  app.get('/api/sessions/:id/evidence', async request => {
    const sessionId = SessionParams.parse(request.params).id;
    const view = await service.getEvidence({ sessionId });
    return !authToken?.trim() && view.enabled
      ? { sessionId, enabled: false, reason: 'unauthenticated', revision: '', sources: [] } : view;
  });
  app.post('/api/sessions/:id/evidence', async request => {
    if (!authToken?.trim()) {
      throw new ServiceFailure('EVIDENCE_DISABLED', 'Source grants require local authentication.', 403);
    }
    return service.updateEvidence({
      sessionId: SessionParams.parse(request.params).id,
      change: EvidenceMutationSchema.parse(request.body),
    });
  });
  app.patch('/api/sessions/:id', async request => service.renameSession({
    sessionId: SessionParams.parse(request.params).id,
    title: RenameSession.parse(request.body).title,
  }));
  app.delete('/api/sessions/:id', async request => {
    await service.deleteSession({ sessionId: SessionParams.parse(request.params).id });
    return { ok: true };
  });
  app.get('/api/sessions/:id/instructions', async request => service.getInstructions({
    sessionId: SessionParams.parse(request.params).id,
  }));
  app.post('/api/sessions/:id/skills/:name/activate', async request => {
    const params = z.object({ id: Id, name: z.string().trim().min(1).max(128) }).parse(request.params);
    const res = await service.activateSkill({ sessionId: params.id, name: params.name });
    bus.publish({ type: 'skills.changed', sessionId: params.id, at: Date.now() });
    return res;
  });
  app.delete('/api/sessions/:id/skills/:name', async request => {
    const params = z.object({ id: Id, name: z.string().trim().min(1).max(128) }).parse(request.params);
    const res = await service.deactivateSkill({ sessionId: params.id, name: params.name });
    bus.publish({ type: 'skills.changed', sessionId: params.id, at: Date.now() });
    return res;
  });
  app.get('/api/instructions', async request => {
    const query = InstructionsQuery.parse(request.query);
    return service.getInstructions(query.cwd === undefined ? {} : { cwd: query.cwd });
  });
  app.get('/api/sessions/:id/goal', async request => service.getGoal({ sessionId: SessionParams.parse(request.params).id }));
  app.post('/api/sessions/:id/goal', async request => {
    const sessionId = SessionParams.parse(request.params).id;
    const body = CreateGoalBody.parse(request.body);
    const res = await service.createGoal({
      sessionId,
      objective: body.objective,
      ...(body.maxRounds === undefined ? {} : { maxRounds: body.maxRounds }),
      ...(body.arm === undefined ? {} : { arm: body.arm }),
    });
    bus.publish({ type: 'goal.changed', sessionId, goalId: res.goal?.goalId ?? null, at: Date.now() });
    return res;
  });
  app.post('/api/sessions/:id/goal/control', async request => {
    const sessionId = SessionParams.parse(request.params).id;
    const body = GoalControl.parse(request.body);
    const res = await service.controlGoal({
      sessionId,
      ...(body.action === 'cancel'
        ? { action: 'cancel' as const, goalId: body.goalId, ...(body.reason === undefined ? {} : { reason: body.reason }) }
        : body),
    });
    bus.publish({ type: 'goal.changed', sessionId, goalId: res.goal?.goalId ?? null, at: Date.now() });
    return res;
  });
  app.get('/api/sessions/:id/permissions', async request => service.getPermissions({
    sessionId: SessionParams.parse(request.params).id,
  }));
  app.put('/api/sessions/:id/permissions', async request => {
    const sessionId = SessionParams.parse(request.params).id;
    const body = UpdateSessionPermissionBodySchema.parse(request.body ?? {});
    const next = await service.updatePermissions({
      sessionId,
      ...(body.mode === undefined ? {} : { mode: body.mode }),
      ...(body.addRule === undefined ? {} : {
        addRule: {
          effect: body.addRule.effect,
          tool: body.addRule.tool,
          scope: body.addRule.scope,
          ...(body.addRule.pattern === undefined ? {} : { pattern: body.addRule.pattern }),
          ...(body.addRule.note === undefined ? {} : { note: body.addRule.note }),
        },
      }),
      ...(body.removeRuleId === undefined ? {} : { removeRuleId: body.removeRuleId }),
    });
    bus.publish({ type: 'permissions.changed', sessionId, at: Date.now() });
    return next;
  });
  app.post('/api/sessions/:id/messages', async request => {
    const sessionId = SessionParams.parse(request.params).id;
    const body = Submit.parse(request.body);
    const result = await service.submit({
      sessionId,
      requestId: body.requestId,
      text: body.text,
      ...(body.attachments === undefined ? {} : { attachments: body.attachments }),
      ...(body.skills === undefined ? {} : { skills: body.skills }),
    });
    if (body.skills?.length && !result.duplicate) bus.publish({ type: 'skills.changed', sessionId, at: Date.now() });
    return result;
  });
  app.get('/api/sessions/:id/messages/:requestId', async (request, reply) => {
    const { id: sessionId, requestId } = z.object({ id: Id, requestId: Id }).parse(request.params);
    reply.header('Cache-Control', 'no-store');
    return { sessionId, requestId, runId: await service.messageRunId({ sessionId, requestId }) };
  });
  app.post('/api/sessions/:id/steer', async request => {
    const sessionId = SessionParams.parse(request.params).id;
    const body = Steer.parse(request.body);
    const result = await service.steer({
      sessionId, requestId: body.requestId, runId: body.runId, text: body.text,
      ...(body.skills === undefined ? {} : { skills: body.skills }),
    });
    if (body.skills?.length && !result.duplicate) bus.publish({ type: 'skills.changed', sessionId, at: Date.now() });
    return result;
  });
  app.get('/api/sessions/:id/workflow', async request => service.getWorkflow({ sessionId: SessionParams.parse(request.params).id }));
  app.post('/api/sessions/:id/fork', async request => {
    const input = Fork.parse(request.body ?? {});
    return service.forkSession({
      sessionId: SessionParams.parse(request.params).id,
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.messageCount === undefined ? {} : { messageCount: input.messageCount }),
      ...(input.worktree === undefined ? {} : { worktree: input.worktree }),
    });
  });
  app.get('/api/sessions/:id/branches', async request => ({
    branches: await service.listBranches({ sessionId: SessionParams.parse(request.params).id }),
  }));
  app.post('/api/sessions/:id/rewind', async request => {
    const sessionId = SessionParams.parse(request.params).id;
    const body = RewindBody.parse(request.body);
    return service.rewindSession({
      sessionId,
      messageCount: body.messageCount,
      ...(body.expectedLastSeq === undefined ? {} : { expectedLastSeq: body.expectedLastSeq }),
      ...(body.newPrompt === undefined ? {} : { newPrompt: body.newPrompt }),
      ...(body.requestId === undefined ? {} : { requestId: body.requestId }),
      ...(body.attachments === undefined ? {} : { attachments: body.attachments }),
      ...(body.skills === undefined ? {} : { skills: body.skills }),
      ...(body.title === undefined ? {} : { title: body.title }),
    });
  });
  app.get('/api/worktrees', async () => ({
    worktrees: await service.listWorktrees(),
  }));
  app.get('/api/worktrees/:id/diff', async request => service.getWorktreeDiff({
    id: z.object({ id: z.string().uuid() }).parse(request.params).id,
  }));
  app.delete('/api/worktrees/:id', async request => {
    const id = z.object({ id: z.string().uuid() }).parse(request.params).id;
    const query = RemoveWorktreeQuery.parse(request.query ?? {});
    await service.removeWorktree({
      id,
      ...(query.force === undefined ? {} : { force: query.force === 'true' }),
      ...(query.deleteBranch === undefined ? {} : { deleteBranch: query.deleteBranch === 'true' }),
    });
    return { ok: true };
  });
  app.get('/api/sessions/:id/tasks', async request => ({
    tasks: await service.listSessionTasks({ sessionId: SessionParams.parse(request.params).id }),
  }));
  app.get('/api/sessions/:id/tasks/:taskId/output', async request => {
    const params = TaskParams.parse(request.params);
    const query = TaskOutputQuery.parse(request.query ?? {});
    return service.readSessionTaskOutput({
      sessionId: params.id,
      taskId: params.taskId,
      ...(query.mode === undefined ? {} : { mode: query.mode }),
      ...(query.offset === undefined ? {} : { offset: query.offset }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
      ...(query.stripAnsi === undefined ? {} : { stripAnsi: query.stripAnsi === '1' || query.stripAnsi === 'true' }),
    });
  });
  app.post('/api/sessions/:id/tasks/:taskId/input', async request => {
    const params = TaskParams.parse(request.params);
    const body = TaskInputBody.parse(request.body);
    return service.sendSessionTaskInput({
      sessionId: params.id,
      taskId: params.taskId,
      text: body.text,
      ...(body.eof === undefined ? {} : { eof: body.eof }),
    });
  });
  app.post('/api/sessions/:id/tasks/:taskId/stop', async request => {
    const params = TaskParams.parse(request.params);
    const body = TaskStopBody.parse(request.body ?? {});
    return service.stopSessionTask({
      sessionId: params.id,
      taskId: params.taskId,
      ...(body.signal === undefined ? {} : { signal: body.signal }),
    });
  });
  app.post('/api/sessions/:id/review', async request => service.startReview({
    sessionId: SessionParams.parse(request.params).id,
    target: z.object({ target: ReviewTargetSchema }).strict().parse(request.body).target,
  }));
  app.post('/api/sessions/:id/cancel', async request => {
    const { target } = Cancel.parse(request.body ?? {});
    await service.cancel({
      sessionId: SessionParams.parse(request.params).id, ...(target ? { target } : {}),
    });
    return { ok: true };
  });
  app.post('/api/sessions/:id/compact', async request => service.compact({
    sessionId: SessionParams.parse(request.params).id,
    ...Compact.parse(request.body),
  }));
  app.post('/api/approvals/:id', async request => {
    const body = Approval.parse(request.body);
    await service.approve({
      approvalId: SessionParams.parse(request.params).id,
      decision: body.decision,
      ...(body.reason === undefined ? {} : { reason: body.reason }),
      ...(body.rulePattern === undefined ? {} : { rulePattern: body.rulePattern }),
      ...(body.evidenceReview === undefined ? {} : { evidenceReview: body.evidenceReview }),
    });
    return { ok: true };
  });

  if (blobs !== undefined) {
    app.get('/api/blobs/:blobId', async (request, reply) => {
      const { blobId } = z.object({ blobId: z.string().regex(/^[a-f0-9]{64}$/) }).parse(request.params);
      const blob = blobs.get(blobId);
      if (blob === null) return reply.code(404).send({ error: { code: 'BLOB_NOT_FOUND', message: 'Blob not found.' } });
      const stat = statSync(blob.path);
      reply.header('content-type', blob.mimeType);
      reply.header('content-length', String(stat.size));
      reply.header('cache-control', 'private, max-age=31536000, immutable');
      reply.header('content-security-policy', "default-src 'none'; sandbox");
      reply.header('x-content-type-options', 'nosniff');
      return reply.send(createReadStream(blob.path));
    });
  }

  /** Global domain event SSE channel for multi-tab & real-time subsystem synchronization. */
  app.get('/api/stream', async (_request, reply) => {
    const abort = new AbortController();
    activeStreams.add(abort);
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    reply.raw.flushHeaders();
    reply.raw.write(': connected\n\n');
    const unsubBus = bus.subscribe(serialized => {
      if (abort.signal.aborted) return;
      if (reply.raw.writableLength > 2 * 1024 * 1024) {
        cleanup();
        reply.raw.end();
        return;
      }
      reply.raw.write(`event: domain\ndata: ${serialized}\n\n`);
    });
    const heartbeat = setInterval(() => {
      if (reply.raw.writableLength > 1024 * 1024) { cleanup(); reply.raw.end(); }
      else reply.raw.write(': heartbeat\n\n');
    }, 15_000);
    heartbeat.unref();
    const cleanup = () => {
      clearInterval(heartbeat);
      unsubBus();
      abort.abort();
      activeStreams.delete(abort);
    };
    reply.raw.once('close', cleanup);
    abort.signal.addEventListener('abort', () => {
      try { reply.raw.end(); } catch { /* ignore */ }
    }, { once: true });
  });

  app.get('/api/sessions/:id/stream', async (request, reply) => {
    const sessionId = SessionParams.parse(request.params).id;
    await service.getSessionRecord({ sessionId });
    const query = Cursor.parse(request.query);
    const after = Math.max(query.after ?? 0, EventCursor.parse(request.headers['last-event-id'] ?? 0));
    const abort = new AbortController(); activeStreams.add(abort);
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store',
      connection: 'keep-alive', 'x-accel-buffering': 'no',
    });
    reply.raw.flushHeaders();
    const connection = randomUUID();
    type Delivery = Parameters<NonNullable<typeof service.recordDelivery>>[0];
    let reason: Delivery['reason'] = 'closed';
    let written = 0;
    let backpressure = 0;
    let lastWritten: number | null = null;
    const report = (stage: Delivery['stage'], state: Delivery['reason']) => {
      try { service.recordDelivery?.({ sessionId, connection, after, lastWritten, written, backpressure, stage, reason: state }); }
      catch { /* delivery must not depend on the optional observer */ }
    };
    report('opened', 'open');
    const cleanup = () => { abort.abort(); activeStreams.delete(abort); };
    reply.raw.once('close', cleanup);
    const heartbeat = setInterval(() => {
      if (reply.raw.writableLength > 1024 * 1024) { reason = 'slow_consumer'; cleanup(); reply.raw.end(); }
      else reply.raw.write(': heartbeat\n\n');
    }, 15_000);
    heartbeat.unref();
    try {
      for await (const item of streams.followSerialized({
        sessionId, after, signal: abort.signal,
        load: cursor => service.events({ sessionId, afterSeq: cursor, limit: 500 }),
      })) {
        if (abort.signal.aborted) break;
        const writable = reply.raw.write(`id: ${item.record.seq}\nevent: record\ndata: ${item.serialized}\n\n`);
        lastWritten = item.record.seq;
        written++;
        if (!writable) backpressure++;
        if (written === 1 || written % 128 === 0 || !writable) report('progress', 'progress');
        if (!writable) {
          await new Promise<void>(resolve => {
            const done = () => { reply.raw.off('drain', done); abort.signal.removeEventListener('abort', done); resolve(); };
            reply.raw.once('drain', done); abort.signal.addEventListener('abort', done, { once: true });
            if (abort.signal.aborted) done();
          });
        }
      }
    } catch (error) {
      if (!abort.signal.aborted) reason = error instanceof SlowEventConsumerError ? 'slow_consumer' : 'stream_error';
    } finally {
      if (abort.signal.aborted && activeStreams.has(abort) && reason === 'closed') reason = 'server_shutdown';
      clearInterval(heartbeat); cleanup(); report('closed', reason); reply.raw.end();
    }
  });

  app.addHook('preClose', async () => {
    for (const abort of activeStreams) abort.abort();
    await frontend?.close(); detach?.();
  });
  app.addHook('onClose', async () => { unsubscribe(); unsubQuestions(); });
  return app;
}
