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
    rewindConversation: z.boolean().optional(),
    messageCount: z.number().int().nonnegative().optional(),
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
    readonly isSessionBusy?: (sessionId: string) => Promise<boolean>;
    readonly onRewindConversation?: (input: {
      readonly sessionId: string;
      readonly messageCount: number;
    }) => Promise<{ readonly sessionId: string; readonly title: string | null }>;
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
    const cwd = await requireCwd(id);
    if (options.isSessionBusy && await options.isSessionBusy(id)) {
      throw new ServiceFailure('SESSION_BUSY', '请先停止当前运行或压缩，再执行恢复点回退。', 409);
    }
    const body = RestoreBodySchema.parse(request.body);
    const result = options.manager.restore({
      sessionId: id,
      cwd,
      checkpointId,
      scope: body.scope,
      ...(body.scope === 'file' ? { path: body.path } : {}),
      ...(body.force === undefined ? {} : { force: body.force }),
    });
    options.onRestored?.(id, result.restored);

    if (
      body.scope === 'stage'
      && body.rewindConversation === true
      && body.messageCount !== undefined
      && options.onRewindConversation !== undefined
    ) {
      const branched = await options.onRewindConversation({
        sessionId: id,
        messageCount: body.messageCount,
      });
      return { ...result, rewoundSession: branched };
    }
    return result;
  });
}
