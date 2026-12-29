import { ApiError } from '../api/client.ts';
import { fetchMessageReceipt, submitMessage } from '../api/endpoints.ts';
import { hasPendingRequest, identifyRequest, promptRequestKey } from './pending-request.ts';

const sending = new Set<string>();
const unknown = '尚未确认服务是否接收这条消息。请先核对会话记录。保留原稿重试会核对原编号，重新输入会发起新请求。';
type Intent = Awaited<ReturnType<typeof identifyRequest>>;

// Only a positive, correctly scoped receipt proves admission. A missing run
// can also mean the original POST has not reached the handler yet.
async function confirmed(id: string, intent: Intent) {
  const requestId = intent.unmatchedAfterReload ?? intent.requestId;
  const receipt = await fetchMessageReceipt(id, requestId).catch(() => null);
  if (receipt?.sessionId !== id || receipt.requestId !== requestId) throw new Error(unknown);
  if (receipt.runId !== null && (typeof receipt.runId !== 'string' || !receipt.runId)) throw new Error(unknown);
  if (intent.unmatchedAfterReload) {
    const status = receipt.runId ? '服务已接收原消息。' : '原消息接收状态尚未确认。';
    throw new Error(status + '刷新后正文、技能或附件与原稿不一致，本次未发送。请核对记录，若要另发请先编辑正文。');
  }
  if (receipt.runId === null) return false;
  intent.clear();
  return true;
}

export function hasPendingPrompt(id: string) {
  return hasPendingRequest(promptRequestKey(id));
}

// A lost POST response can leave the composer in steering mode, still
// containing the original prompt. Never submit that draft as a correction.
export async function checkBeforeSteering(id: string, text: string, skills: readonly string[] | undefined, revision?: number) {
  const intent = await identifyRequest(promptRequestKey(id), [text, skills ?? [], []], revision);
  if (!intent.retry && !intent.unmatchedAfterReload) return false;
  if (await confirmed(id, intent)) return true;
  throw new Error('上一条消息的接收状态尚未确认，未作为纠正提交。请先核对正在运行的任务。');
}

export async function submitPrompt(id: string, text: string, options: Parameters<typeof submitMessage>[3],
  revision: number | undefined, current: () => boolean) {
  if (sending.has(id)) throw new Error('正在确认消息，请勿重复提交。');
  sending.add(id);
  try {
    const skills = [...(options?.skills ?? [])], attachments = [...(options?.attachments ?? [])];
    const intent = await identifyRequest(promptRequestKey(id), [text, skills, attachments], revision);
    if ((intent.retry || intent.unmatchedAfterReload) && await confirmed(id, intent)) return null;
    if (!current()) throw new Error('会话、任务或草稿已变化，请核对后再发送。');
    intent.remember();
    try {
      const result = await submitMessage(id, intent.requestId, text, { skills, attachments });
      if (!result?.run?.runId || result.run.sessionId !== id || result.run.requestId !== intent.requestId) {
        throw new Error('Invalid prompt receipt.');
      }
      intent.clear();
      return result;
    } catch (error) {
      if (error instanceof ApiError && error.status < 500 && error.status !== 408) {
        if (!intent.retry) intent.clear();
        throw error;
      }
      // The only automatic follow-up is a read. A second POST always needs a
      // new click and the server's original (session, request) uniqueness key.
      if (await confirmed(id, intent)) return null;
      throw new Error(unknown, { cause: error });
    }
  } finally {
    sending.delete(id);
  }
}
