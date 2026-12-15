import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import Fastify from 'fastify';
import { z } from 'zod';
import { RuntimeError, type StoredRuntimeEvent } from '@helmharness/runtime';
import { EventStreams } from './event-stream.ts';
import { createLocalRequestPolicy } from './request-policy.ts';
import { ModelNotConfiguredError } from './settings.ts';
import { ServiceFailure, type HarnessService } from './service-contract.ts';
import { GoalStoreError } from './goals/index.ts';
import { registerMcpManagementRoutes } from './mcp-management/index.ts';
import { registerMemoryRoutes } from './memory/index.ts';
import { registerHooksRoutes } from './hooks/index.ts';
import { FileProcessingError, registerFileRoutes } from './files/index.ts';
import { CheckpointError, registerCheckpointRoutes } from './checkpoints/index.ts';
import { QuestionError, registerQuestionRoutes } from './questions/index.ts';
import { registerObservabilityRoutes } from './observability/index.ts';
import { DEEPSEEK_VISION_MODELS } from '@helmharness/runtime';
import { registerBrowserRoutes } from './browser/index.ts';
import { registerDesktopRoutes } from './desktop/index.ts';
import { registerWorkspaceRoutes } from './workspace/index.ts';
import { ReviewTargetSchema, WorkflowError } from './workflows/index.ts';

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
}).strict();
const Compact = z.object({ requestId: Id }).strict();
const Approval = z.object({
  decision: z.enum(['approve', 'deny']),
  reason: z.string().trim().min(1).max(1000).optional(),
}).strict();
const EventCursor = z.coerce.number().int().nonnegative();
const Cursor = z.object({ after: EventCursor.optional() });
const Empty = z.object({}).strict();
const Steer = Submit.extend({ runId: Id }).strict();
const Fork = z.object({ title: z.string().max(200).optional(), messageCount: z.number().int().nonnegative().optional(), worktree: z.boolean().optional() }).strict();
const GoalControl = z.discriminatedUnion('action', [
  z.object({ action: z.enum(['resume', 'pause', 'stop']), goalId: Id }).strict(),
  z.object({ action: z.literal('budget'), goalId: Id,
    expectedRevision: z.number().int().positive(), maxRounds: z.number().int().min(1).max(1000) }).strict(),
]);
const RenameSession = z.object({ title: z.string().trim().min(1).max(200) }).strict();
const InstructionsQuery = z.object({ cwd: z.string().min(1).max(4096).optional() });
const restPath = /^\/api\/(?:(?:sessions|approvals|questions|mcp|memory|hooks|files)(?:\/|\?|$)|(?:info|settings|health|desktop|instructions)(?:\?|$))/;

/** REST and DSH share one service and one loopback admission rule. */
export function createHttpServer({ service, frontend }: { service: HarnessService; frontend?: FrontendTransport }) {
  const app = Fastify({ logger: false, bodyLimit: 36 * 1024 * 1024 });
  const permitted = createLocalRequestPolicy();
  const streams = new EventStreams<StoredRuntimeEvent>();
  const unsubscribe = service.subscribe(notification => {
    if (notification.kind === 'event') streams.publish(notification.record);
  });
  const detach = frontend?.attach(app.server);
  const activeStreams = new Set<AbortController>();
  registerMcpManagementRoutes(app, { manager: service.mcp });
  registerMemoryRoutes(app, {
    manager: service.memory,
    resolveSessionCwd: async id => {
      try { return (await service.getSession({ sessionId: id })).session.cwd; }
      catch (error) { if (error instanceof ServiceFailure && error.code === 'SESSION_NOT_FOUND') return null; throw error; }
    },
  });
  registerObservabilityRoutes(app, {
    getSessionObservability: sessionId => service.getObservability({ sessionId }),
  });
  registerHooksRoutes(app, {
    manager: service.hooks,
    defaultWorkspace: service.info().defaultWorkspace,
  });
  registerFileRoutes(app, {
    manager: service.files,
    resolveSessionCwd: async id => {
      try { return (await service.getSession({ sessionId: id })).session.cwd; }
      catch (error) { if (error instanceof ServiceFailure && error.code === 'SESSION_NOT_FOUND') return null; throw error; }
    },
    supportsVision: () => DEEPSEEK_VISION_MODELS.includes(service.settings().provider.model),
  });
  registerCheckpointRoutes(app, {
    manager: service.checkpoints,
    resolveSessionCwd: async id => {
      try { return (await service.getSession({ sessionId: id })).session.cwd; }
      catch (error) { if (error instanceof ServiceFailure && error.code === 'SESSION_NOT_FOUND') return null; throw error; }
    },
  });
  registerQuestionRoutes(app, {
    manager: service.questions,
    hasSession: async id => { await service.getSession({ sessionId: id }); return true; },
  });
  registerBrowserRoutes(app, { manager: service.browsers, closeOnServerClose: false,
    hasSession: async id => { await service.getSession({ sessionId: id }); return true; } });
  registerDesktopRoutes(app, service.desktops, { resolveSession: async id => {
    try { return (await service.getSession({ sessionId: id })).session; }
    catch (error) { if (error instanceof ServiceFailure && error.code === 'SESSION_NOT_FOUND') return null; throw error; }
  } });
  registerWorkspaceRoutes(app, {
    resolveSessionCwd: async id => {
      try { return (await service.getSession({ sessionId: id })).session.cwd; }
      catch (error) { if (error instanceof ServiceFailure && error.code === 'SESSION_NOT_FOUND') return null; throw error; }
    },
    protectedPaths: service.protectedPaths,
  });

  app.addHook('onRequest', async (request, reply) => {
    if (!permitted(request.raw) || request.headers['sec-fetch-site'] === 'cross-site') {
      return reply.code(403).send({ error: { code: 'ORIGIN_DENIED', message: 'This application accepts local requests only.' } });
    }
    reply.header('cache-control', 'no-store');
    if (frontend !== undefined && !restPath.test(request.url)) {
      reply.hijack();
      try { await frontend.handleHttp(request.raw, reply.raw); }
      catch {
        if (!reply.raw.headersSent) reply.raw.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        reply.raw.end('Frontend request failed.');
      }
    }
  });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof z.ZodError) return reply.code(400).send({ error: { code: 'INVALID_INPUT', message: 'Request fields are invalid.' } });
    if (error instanceof ModelNotConfiguredError) return reply.code(409).send({ error: { code: error.code, message: error.message } });
    if (error instanceof ServiceFailure) return reply.code(error.status).send({ error: { code: error.code, message: error.message } });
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
  app.get('/api/sessions', async () => service.listSessions());
  app.post('/api/sessions', async request => {
    const input = CreateSession.parse(request.body ?? {});
    return service.createSession({
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      ...(input.title === undefined ? {} : { title: input.title }),
    });
  });
  app.get('/api/sessions/:id', async request => service.getSession({ sessionId: SessionParams.parse(request.params).id }));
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
    return service.activateSkill({ sessionId: params.id, name: params.name });
  });
  app.delete('/api/sessions/:id/skills/:name', async request => {
    const params = z.object({ id: Id, name: z.string().trim().min(1).max(128) }).parse(request.params);
    return service.deactivateSkill({ sessionId: params.id, name: params.name });
  });
  app.get('/api/instructions', async request => {
    const query = InstructionsQuery.parse(request.query);
    return service.getInstructions(query.cwd === undefined ? {} : { cwd: query.cwd });
  });
  app.get('/api/sessions/:id/goal', async request => service.getGoal({ sessionId: SessionParams.parse(request.params).id }));
  app.post('/api/sessions/:id/goal/control', async request => service.controlGoal({
    sessionId: SessionParams.parse(request.params).id, ...GoalControl.parse(request.body),
  }));
  app.post('/api/sessions/:id/messages', async request => {
    const sessionId = SessionParams.parse(request.params).id;
    const body = Submit.parse(request.body);
    if (body.skills && body.skills.length > 0) {
      for (const skillName of body.skills) {
        await service.activateSkill({ sessionId, name: skillName });
      }
    }
    return service.submit({ sessionId, requestId: body.requestId, text: body.text });
  });
  app.post('/api/sessions/:id/steer', async request => service.steer({ sessionId: SessionParams.parse(request.params).id, ...Steer.parse(request.body) }));
  app.get('/api/sessions/:id/workflow', async request => service.getWorkflow({ sessionId: SessionParams.parse(request.params).id }));
  app.post('/api/sessions/:id/fork', async request => {
    const input = Fork.parse(request.body ?? {});
    return service.forkSession({ sessionId: SessionParams.parse(request.params).id,
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.messageCount === undefined ? {} : { messageCount: input.messageCount }),
      ...(input.worktree === undefined ? {} : { worktree: input.worktree }) });
  });
  app.post('/api/sessions/:id/review', async request => service.startReview({ sessionId: SessionParams.parse(request.params).id,
    target: z.object({ target: ReviewTargetSchema }).strict().parse(request.body).target }));
  app.post('/api/sessions/:id/cancel', async request => {
    Empty.parse(request.body ?? {});
    await service.cancel({ sessionId: SessionParams.parse(request.params).id }); return { ok: true };
  });
  app.post('/api/sessions/:id/compact', async request => service.compact({ sessionId: SessionParams.parse(request.params).id, ...Compact.parse(request.body) }));
  app.post('/api/approvals/:id', async request => {
    const body = Approval.parse(request.body);
    await service.approve({
      approvalId: SessionParams.parse(request.params).id,
      decision: body.decision,
      ...(body.reason === undefined ? {} : { reason: body.reason }),
    });
    return { ok: true };
  });
  app.get('/api/sessions/:id/stream', async (request, reply) => {
    const sessionId = SessionParams.parse(request.params).id;
    await service.getSession({ sessionId });
    const query = Cursor.parse(request.query);
    const after = Math.max(query.after ?? 0, EventCursor.parse(request.headers['last-event-id'] ?? 0));
    const abort = new AbortController(); activeStreams.add(abort);
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store',
      connection: 'keep-alive', 'x-accel-buffering': 'no',
    });
    reply.raw.flushHeaders();
    const cleanup = () => { abort.abort(); activeStreams.delete(abort); };
    reply.raw.once('close', cleanup);
    const heartbeat = setInterval(() => {
      if (reply.raw.writableLength > 1024 * 1024) { cleanup(); reply.raw.end(); }
      else reply.raw.write(': heartbeat\n\n');
    }, 15_000);
    heartbeat.unref();
    try {
      for await (const record of streams.follow({
        sessionId, after, signal: abort.signal,
        load: cursor => service.events({ sessionId, afterSeq: cursor, limit: 500 }),
      })) {
        if (abort.signal.aborted) break;
        if (!reply.raw.write(`id: ${record.seq}\nevent: record\ndata: ${JSON.stringify(record)}\n\n`)) {
          await new Promise<void>(resolve => {
            const done = () => { reply.raw.off('drain', done); abort.signal.removeEventListener('abort', done); resolve(); };
            reply.raw.once('drain', done); abort.signal.addEventListener('abort', done, { once: true });
            if (abort.signal.aborted) done();
          });
        }
      }
    } catch { /* The persisted cursor permits a reconnect after a slow or disconnected reader. */ }
    finally { clearInterval(heartbeat); cleanup(); reply.raw.end(); }
  });
  app.addHook('preClose', async () => {
    for (const abort of activeStreams) abort.abort();
    await frontend?.close(); detach?.();
  });
  app.addHook('onClose', async () => { unsubscribe(); });
  return app;
}
