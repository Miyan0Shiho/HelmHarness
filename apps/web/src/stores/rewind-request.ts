import { ApiError } from '../api/client.ts';
import { rewindSession } from '../api/endpoints.ts';
import { identifyRequest } from './pending-request.ts';

type RewindInput = Omit<Parameters<typeof rewindSession>[1], 'requestId'>;
const pending = new Set<string>();

export async function submitRewind(id: string, input: RewindInput, current: () => boolean) {
  if (pending.has(id)) throw new Error('正在确认分支请求，请勿重复提交。');
  pending.add(id);
  try {
    const key = 'helmharness.v2.rewind.' + id;
    const body = { ...input, skills: input.skills?.slice(), attachments: input.attachments?.slice() };
    const intent = await identifyRequest(key, [
      body.messageCount, body.expectedLastSeq, body.newPrompt, body.title, body.skills, body.attachments,
    ]);
    if (!current()) throw new Error('会话或历史已变化，请重新确认分支位置。');
    const { requestId } = intent;
    intent.remember();
    try {
      const result = await rewindSession(id, { ...body, requestId });
      const childId = result?.session?.sessionId;
      if (typeof childId !== 'string' || !childId || childId === id ||
        (body.newPrompt?.trim() && (!result.run?.runId || result.run.requestId !== requestId || result.run.sessionId !== childId))) {
        throw new Error('Invalid branch receipt.');
      }
      intent.clear();
      return result.session;
    } catch (error) {
      if (error instanceof ApiError && error.status < 500 && error.status !== 408) {
        if (error.code === 'REWIND_BRANCH_REMOVED' || error.code === 'REWIND_REQUEST_CONFLICT') intent.clear();
        throw error;
      }
      throw new Error('分支请求结果未确认。请先核对分支列表，再决定是否重试。', { cause: error });
    }
  } finally {
    pending.delete(id);
  }
}
