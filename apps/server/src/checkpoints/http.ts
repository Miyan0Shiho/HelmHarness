import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ServiceFailure } from '../service-contract.ts';
import type { CheckpointManagementApi } from './manager.ts';

const SessionParams = z.object({ id: z.string().min(1).max(256) });
const RestoreParams = z.object({ id: z.string().min(1).max(256), checkpointId: z.string().min(1).max(256) });

const RestoreBodySchema = z.discriminatedUnion('scope', [
  z.object({
    scope: z.literal('stage'),
    force: z.boolean().optional(),
  }).strict(),
  z.object({
    scope: z.literal('file'),
    path: z.string().min(1).max(4096),
    force: z.boolean().optional(),
  }).strict(),
]);

export function registerCheckpointRoutes(
  app: FastifyInstance,
  options: {
    readonly manager: CheckpointManagementApi;
    readonly resolveSessionCwd: (sessionId: string) => Promise<string | null>;
  },
): void {
  const requireCwd = async (sessionId: string): Promise<string> => {
    const cwd = await options.resolveSessionCwd(sessionId);
    if (cwd === null) throw new ServiceFailure('SESSION_NOT_FOUND', 'Session does not exist.', 404);
    return cwd;
  };

  app.get('/api/sessions/:id/checkpoints', async request => {
    const { id } = SessionParams.parse(request.params);
    const cwd = await requireCwd(id);
    return { checkpoints: options.manager.listCheckpoints(id, cwd) };
  });

  app.post('/api/sessions/:id/checkpoints/:checkpointId/restore', async request => {
    const { id, checkpointId } = RestoreParams.parse(request.params);
    const cwd = await requireCwd(id);
    const body = RestoreBodySchema.parse(request.body);
    return options.manager.restore({
      sessionId: id,
      cwd,
      checkpointId,
      scope: body.scope,
      ...(body.scope === 'file' ? { path: body.path } : {}),
      ...(body.force === undefined ? {} : { force: body.force }),
    });
  });
}
