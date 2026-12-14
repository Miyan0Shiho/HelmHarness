import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ServiceFailure } from '../service-contract.ts';
import type { SessionObservabilityView } from './types.ts';

const SessionParams = z.object({ id: z.string().min(1).max(256) });
const RunParams = z.object({ id: z.string().min(1).max(256), runId: z.string().min(1).max(256) });

export interface ObservabilityRoutesOptions {
  readonly getSessionObservability: (sessionId: string) => Promise<SessionObservabilityView>;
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
    const view = await options.getSessionObservability(id);
    const run = view.runs.find(item => item.runId === runId);
    if (run === undefined) {
      throw new ServiceFailure('RUN_NOT_FOUND', 'Run trace does not exist in this session.', 404);
    }
    return run;
  });
}
