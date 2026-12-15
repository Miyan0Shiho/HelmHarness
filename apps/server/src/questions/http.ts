import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { QuestionError, type QuestionManagementApi } from './types.ts';

const IdParam = z.object({ id: z.string().min(1).max(256) });

const AnswerItemSchema = z.object({
  id: z.string().min(1).max(64),
  selected: z.array(z.string().max(200)).max(20),
  customText: z.string().trim().max(2000).optional(),
}).strict();

const ResolveQuestionBody = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('answer'),
    answers: z.array(AnswerItemSchema).min(1).max(12),
  }).strict(),
  z.object({
    action: z.literal('dismiss'),
    note: z.string().trim().max(1000).optional(),
  }).strict(),
]);

export function registerQuestionRoutes(
  app: FastifyInstance,
  deps: {
    readonly manager: QuestionManagementApi;
    readonly hasSession: (sessionId: string) => Promise<boolean>;
  },
): void {
  app.get('/api/sessions/:id/questions', async request => {
    const sessionId = IdParam.parse(request.params).id;
    const exists = await deps.hasSession(sessionId);
    if (!exists) {
      throw new QuestionError('SESSION_NOT_FOUND', 'Session does not exist.', 404);
    }
    return { questions: deps.manager.listPending(sessionId) };
  });

  app.post('/api/questions/:id', async request => {
    const questionId = IdParam.parse(request.params).id;
    const body = ResolveQuestionBody.parse(request.body);
    deps.manager.resolve(
      questionId,
      body.action === 'answer'
        ? {
          action: 'answer',
          answers: body.answers.map(a => ({
            id: a.id,
            selected: a.selected,
            ...(a.customText === undefined ? {} : { customText: a.customText }),
          })),
        }
        : {
          action: 'dismiss',
          ...(body.note === undefined ? {} : { note: body.note }),
        },
    );
    return { ok: true };
  });
}
