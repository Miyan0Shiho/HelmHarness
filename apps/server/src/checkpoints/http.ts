import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ServiceFailure, type HarnessService } from '../service-contract.ts';
import type { CheckpointManagementApi } from './manager.ts';

const SessionParams = z.object({ id: z.string().min(1).max(256) });
const RestoreParams = z.object({ id: z.string().min(1).max(256), checkpointId: z.string().min(1).max(256) });

const RestoreOptions = {
  expectedLastSeq: z.number().int().nonnegative().optional(),
  expectedFiles: z.array(z.object({
    relPath: z.string().min(1).max(4096),
    currentSha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  }).strict()).optional(),
  force: z.boolean().optional(),
};
const RestoreBodySchema = z.discriminatedUnion('scope', [
  z.object({
    scope: z.literal('stage'),
    ...RestoreOptions,
    rewindConversation: z.boolean().optional(),
    messageCount: z.number().int().nonnegative().optional(),
  }).strict(),
  z.object({
    scope: z.literal('file'),
    ...RestoreOptions,
    path: z.string().min(1).max(4096),
  }).strict(),
]);

export function registerCheckpointRoutes(
  app: FastifyInstance,
  options: {
    readonly manager: CheckpointManagementApi;
    readonly resolveSessionCwd: (sessionId: string) => Promise<string | null>;
    readonly restore: HarnessService['restoreCheckpoint'];
    readonly onRestored?: (sessionId: string, restored: readonly string[]) => void;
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
    const body = RestoreBodySchema.parse(request.body);
    if (body.scope === 'stage' && body.rewindConversation && body.messageCount === undefined) {
      throw new ServiceFailure('INVALID_INPUT', '同步回退对话需要指定消息边界。', 400);
    }
    const result = await options.restore({
      sessionId: id,
      checkpointId,
      ...(body.expectedLastSeq === undefined ? {} : { expectedLastSeq: body.expectedLastSeq }),
      ...(body.expectedFiles === undefined ? {} : { expectedFiles: body.expectedFiles }),
      ...(body.scope === 'file' ? { scope: body.scope, path: body.path } : {
        scope: body.scope,
        ...(body.rewindConversation && body.messageCount !== undefined ? { rewindTo: body.messageCount } : {}),
      }),
      ...(body.force === undefined ? {} : { force: body.force }),
    });
    options.onRestored?.(id, result.restored);

    return result;
  });
}
