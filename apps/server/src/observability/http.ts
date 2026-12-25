import type { FastifyInstance, FastifyReply } from 'fastify';
import type { TraceBundle, TraceOverview, TracePage, TraceQuery } from '@helmharness/contracts';
import { z } from 'zod';
import { ServiceFailure } from '../service-contract.ts';
import type { SessionObservabilityView } from './types.ts';

const SessionParams = z.object({ id: z.string().min(1).max(256) });
const RunParams = z.object({ id: z.string().min(1).max(256), runId: z.string().min(1).max(256) });

const Cursor = z.string().regex(/^\d{1,16}$/).transform(Number).pipe(z.number().int().nonnegative());
const Filter = z.object({ runId: z.string().min(1).max(256).optional(), through: Cursor.optional() }).strict();
const Window = Filter.extend({
  after: Cursor.optional(), limit: Cursor.pipe(z.number().min(1).max(200)).optional(),
  step: Cursor.optional(), section: z.enum(['model', 'context', 'action', 'control', 'journal']).optional(),
});
function traceQuery(sessionId: string, input: z.infer<typeof Window>): TraceQuery {
  const { runId, through, after, limit, step, section } = input;
  return {
    sessionId, ...(runId !== undefined ? { runId } : {}), ...(through !== undefined ? { through } : {}),
    ...(step !== undefined ? { step } : {}), ...(section ? { section } : {}),
    ...(after !== undefined ? { after } : {}), ...(limit !== undefined ? { limit } : {}),
  };
}
function privateRead(reply: FastifyReply, file = false) {
  reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff');
  if (file) reply.header('Content-Disposition', 'attachment; filename="helmharness-trace.json"');
}

export interface ObservabilityRoutesOptions {
  readonly getSessionObservability: (sessionId: string, runId?: string) => Promise<SessionObservabilityView>;
  readonly getTrace: (query: TraceQuery) => Promise<TraceOverview>;
  readonly listTraceEvents: (query: TraceQuery) => Promise<TracePage>;
  readonly exportTrace: (query: TraceQuery) => Promise<TraceBundle>;
  readonly getBackgroundTrace: () => Promise<TraceOverview>;
  readonly exportBackgroundTrace: () => Promise<TraceBundle>;
}

export function registerObservabilityRoutes(
  app: FastifyInstance,
  options: ObservabilityRoutesOptions,
): void {
  app.get('/api/sessions/:id/observability', async request => {
    const { id } = SessionParams.parse(request.params);
    return options.getSessionObservability(id);
  });

  app.get('/api/sessions/:id/observability/runs/:runId', async request => {
    const { id, runId } = RunParams.parse(request.params);
    const view = await options.getSessionObservability(id, runId);
    const run = view.runs.find(item => item.runId === runId);
    if (run === undefined) {
      throw new ServiceFailure('RUN_NOT_FOUND', 'Run trace does not exist in this session.', 404);
    }
    return run;
  });

  app.get('/api/sessions/:id/trace', async (request, reply) => {
    privateRead(reply);
    const { id } = SessionParams.parse(request.params);
    return options.getTrace(traceQuery(id, Filter.parse(request.query)));
  });
  app.get('/api/sessions/:id/trace/runs/:runId', async (request, reply) => {
    privateRead(reply);
    const { id, runId } = RunParams.parse(request.params);
    const { through } = Filter.omit({ runId: true }).parse(request.query);
    const view = await options.getTrace(traceQuery(id, { runId, through }));
    if (view.rows === 0) throw new ServiceFailure('TRACE_NOT_FOUND', 'No captured data for this run.', 404);
    return view;
  });
  app.get('/api/sessions/:id/trace/events', async (request, reply) => {
    privateRead(reply);
    const { id } = SessionParams.parse(request.params);
    return options.listTraceEvents(traceQuery(id, Window.parse(request.query)));
  });
  app.get('/api/sessions/:id/trace/export', async (request, reply) => {
    privateRead(reply, true);
    const { id } = SessionParams.parse(request.params);
    return options.exportTrace(traceQuery(id, Filter.extend({ after: Cursor.optional() }).parse(request.query)));
  });
  app.get('/api/diagnostics/background', async (_request, reply) => {
    privateRead(reply);
    return options.getBackgroundTrace();
  });
  app.get('/api/diagnostics/background/export', async (_request, reply) => {
    privateRead(reply, true);
    return options.exportBackgroundTrace();
  });
}
