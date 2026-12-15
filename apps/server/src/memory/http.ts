import type { FastifyInstance, FastifyReply } from 'fastify';
import { z, ZodError } from 'zod';
import { MemoryConfigPatchSchema } from './config.ts';
import type { MemoryManagementApi } from './manager.ts';
import { GLOBAL_PROJECT_SCOPE, MemoryError, type MemoryScope } from './types.ts';

const Id = z.string().min(1).max(256);
const SessionParams = z.object({ id: Id });
const NoteParams = z.object({ noteId: Id });
const ScopeQuery = z.object({
  sessionId: Id.optional(),
  projectScope: z.string().min(1).max(4096).optional(),
  userId: z.string().min(1).max(256).optional(),
  agentId: z.string().min(1).max(256).optional(),
});
const SearchQuery = ScopeQuery.extend({
  q: z.string().trim().min(1).max(500),
  limit: z.coerce.number().int().min(1).max(20).optional(),
});
const EditOutputBody = z.object({
  summary: z.string().trim().min(1).max(20_000),
}).strict();
const AddNoteBody = z.object({
  kind: z.enum(['remember', 'correct', 'forget']),
  text: z.string().trim().min(1).max(2_000),
  userQuote: z.string().trim().min(1).max(1_000).nullable().optional(),
  sessionId: Id.nullable().optional(),
  scope: z.enum(['project', 'global']).optional(),
  projectScope: z.string().min(1).max(4096).optional(),
}).strict();
const SessionFlagsBody = z.object({
  use: z.boolean().optional(),
  generate: z.boolean().optional(),
}).strict();
const ConsolidateBody = z.object({
  forceIdle: z.boolean().optional(),
  sessionId: Id.optional(),
  projectScope: z.string().min(1).max(4096).optional(),
}).strict();

export interface MemoryRoutesOptions {
  readonly manager: MemoryManagementApi;
  readonly resolveSessionCwd: (sessionId: string) => Promise<string | null>;
}

async function replyWith<T>(reply: FastifyReply, work: () => Promise<T> | T): Promise<T | FastifyReply> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ZodError) {
      return reply.code(400).send({ error: { code: 'MEMORY_INPUT_INVALID', message: 'Memory request fields are invalid.' } });
    }
    if (error instanceof MemoryError) {
      const status = error.code === 'MEMORY_NOT_FOUND' ? 404
        : error.code === 'MEMORY_INPUT_INVALID' ? 400
          : error.code === 'MEMORY_CLOSED' ? 503 : 409;
      return reply.code(status).send({ error: { code: error.code, message: error.message } });
    }
    throw error;
  }
}

/**
 * REST routes for user memory inspection, editing, deletion, note authoring,
 * consolidation, and per-session traceability. Mounted behind the app's shared
 * loopback Host/Origin admission guard.
 */
export function registerMemoryRoutes(app: FastifyInstance, options: MemoryRoutesOptions): void {
  const { manager, resolveSessionCwd } = options;

  async function resolveOptionalScope(query: z.infer<typeof ScopeQuery>): Promise<MemoryScope | undefined> {
    const identity = manager.status().identity;
    const userId = query.userId ?? identity.userId;
    const agentId = query.agentId ?? identity.agentId;
    if (query.sessionId !== undefined) {
      const cwd = await resolveSessionCwd(query.sessionId);
      if (cwd === null) throw new MemoryError('MEMORY_NOT_FOUND', 'Session does not exist.');
      return manager.scopeForCwd(cwd, { userId, agentId });
    }
    if (query.projectScope !== undefined) {
      return { userId, agentId, projectScope: query.projectScope };
    }
    return undefined;
  }

  app.get('/api/memory/status', async (_request, reply) =>
    replyWith(reply, () => manager.status()));

  app.put('/api/memory/config', async (request, reply) =>
    replyWith(reply, () => {
      const patch = MemoryConfigPatchSchema.parse(request.body ?? {});
      const updated = manager.updateConfig(patch);
      // Return full MemoryStatusView (plus top-level config fields for backward compatibility)
      return { ...updated, ...manager.status() };
    }));

  app.get('/api/memory/scopes', async (_request, reply) =>
    replyWith(reply, () => ({
      scopes: manager.listScopes(),
      summaries: manager.listSummaries(),
    })));

  app.get('/api/memory/summary', async (request, reply) =>
    replyWith(reply, async () => {
      const query = ScopeQuery.parse(request.query ?? {});
      const scope = await resolveOptionalScope(query);
      if (scope === undefined) {
        return { summaries: manager.listSummaries() };
      }
      return { scope, summary: manager.getSummary(scope) };
    }));

  app.get('/api/memory/outputs', async (request, reply) =>
    replyWith(reply, async () => {
      const query = ScopeQuery.parse(request.query ?? {});
      const scope = await resolveOptionalScope(query);
      return { outputs: manager.listOutputs(scope) };
    }));

  app.get('/api/memory/outputs/:id', async (request, reply) =>
    replyWith(reply, async () => {
      const { id } = SessionParams.parse(request.params);
      const detail = await manager.getOutputDetail(id);
      if (detail === null) throw new MemoryError('MEMORY_NOT_FOUND', 'Memory summary not found.');
      return detail;
    }));

  app.put('/api/memory/outputs/:id', async (request, reply) =>
    replyWith(reply, () => {
      const { id } = SessionParams.parse(request.params);
      const body = EditOutputBody.parse(request.body ?? {});
      const updated = manager.editOutput(id, body.summary);
      if (updated === null) throw new MemoryError('MEMORY_NOT_FOUND', 'Memory summary not found.');
      return { output: updated };
    }));

  app.delete('/api/memory/outputs/:id', async (request, reply) =>
    replyWith(reply, () => {
      const { id } = SessionParams.parse(request.params);
      const deleted = manager.deleteOutput(id);
      return { deleted: deleted !== null, output: deleted };
    }));

  app.get('/api/memory/search', async (request, reply) =>
    replyWith(reply, async () => {
      const query = SearchQuery.parse(request.query ?? {});
      const scope = await resolveOptionalScope(query);
      if (scope === undefined) throw new MemoryError('MEMORY_INPUT_INVALID', 'Search requires sessionId or projectScope.');
      return { scope, hits: manager.search(scope, query.q, query.limit) };
    }));

  app.get('/api/memory/notes', async (request, reply) =>
    replyWith(reply, async () => {
      const query = ScopeQuery.parse(request.query ?? {});
      const scope = await resolveOptionalScope(query);
      return { notes: manager.listNotes(scope) };
    }));

  app.post('/api/memory/notes', async (request, reply) =>
    replyWith(reply, async () => {
      const body = AddNoteBody.parse(request.body ?? {});
      const identity = manager.status().identity;
      let scope: MemoryScope;
      if (body.scope === 'global') {
        scope = { ...identity, projectScope: GLOBAL_PROJECT_SCOPE };
      } else if (body.projectScope !== undefined) {
        scope = { ...identity, projectScope: body.projectScope };
      } else if (body.sessionId != null) {
        const cwd = await resolveSessionCwd(body.sessionId);
        if (cwd === null) throw new MemoryError('MEMORY_NOT_FOUND', 'Session does not exist.');
        scope = manager.scopeForCwd(cwd, identity);
      } else {
        scope = { ...identity, projectScope: GLOBAL_PROJECT_SCOPE };
      }
      const note = manager.addNote({
        kind: body.kind,
        text: body.text,
        userQuote: body.userQuote ?? null,
        sessionId: body.sessionId ?? null,
        scope,
      });
      return reply.code(201).send({ note });
    }));

  app.delete('/api/memory/notes/:noteId', async (request, reply) =>
    replyWith(reply, () => {
      const { noteId } = NoteParams.parse(request.params);
      return { retracted: manager.retractNote(noteId) };
    }));

  app.post('/api/memory/consolidate', async (request, reply) =>
    replyWith(reply, async () => {
      const body = ConsolidateBody.parse(request.body ?? {});
      const scope = await resolveOptionalScope({
        ...(body.sessionId === undefined ? {} : { sessionId: body.sessionId }),
        ...(body.projectScope === undefined ? {} : { projectScope: body.projectScope }),
      });
      return manager.consolidate({
        forceIdle: body.forceIdle ?? true,
        ...(scope === undefined ? {} : { scope }),
      });
    }));

  app.delete('/api/memory', async (request, reply) =>
    replyWith(reply, async () => {
      const query = ScopeQuery.parse(request.query ?? {});
      const scope = await resolveOptionalScope(query);
      manager.deleteAll(scope);
      return { ok: true };
    }));

  app.get('/api/sessions/:id/memory', async (request, reply) =>
    replyWith(reply, async () => {
      const { id } = SessionParams.parse(request.params);
      const cwd = await resolveSessionCwd(id);
      if (cwd === null) throw new MemoryError('MEMORY_NOT_FOUND', 'Session does not exist.');
      return manager.sessionView(id, cwd);
    }));

  app.put('/api/sessions/:id/memory', async (request, reply) =>
    replyWith(reply, async () => {
      const { id } = SessionParams.parse(request.params);
      const cwd = await resolveSessionCwd(id);
      if (cwd === null) throw new MemoryError('MEMORY_NOT_FOUND', 'Session does not exist.');
      const body = SessionFlagsBody.parse(request.body ?? {});
      manager.updateSessionFlags(id, {
        ...(body.use === undefined ? {} : { use: body.use }),
        ...(body.generate === undefined ? {} : { generate: body.generate }),
      });
      return manager.sessionView(id, cwd);
    }));
}
