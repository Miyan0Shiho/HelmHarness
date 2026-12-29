import { ApiError } from '../api/client.ts';
import { rewindSession } from '../api/endpoints.ts';

type RewindInput = Omit<Parameters<typeof rewindSession>[1], 'requestId'>;
const pending = new Set<string>();
const fallback = new Map<string, string>();

// One unresolved intent per source and tab. Persist only a digest and a
// random request id, never the prompt, skill names or attachment manifest.
function remember(key: string, value: string | null) {
  if (value === null) fallback.delete(key);
  else fallback.set(key, value);
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch { /* Storage may be unavailable. In-memory retries still share an id. */ }
}

function recall(key: string) {
  if (fallback.has(key)) return fallback.get(key);
  try { return sessionStorage.getItem(key); } catch { return null; }
}

async function fingerprint(input: RewindInput) {
  const body = JSON.stringify([
    input.messageCount, input.expectedLastSeq, input.newPrompt, input.title, input.skills, input.attachments,
  ]);
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
}

export async function submitRewind(id: string, input: RewindInput, current: () => boolean) {
  if (pending.has(id)) throw new Error('正在确认分支请求，请勿重复提交。');
  pending.add(id);
  try {
    const key = 'helmharness.v2.rewind.' + id;
    const body = { ...input, skills: input.skills?.slice(), attachments: input.attachments?.slice() };
    const digest = await fingerprint(body);
    if (!current()) throw new Error('会话或历史已变化，请重新确认分支位置。');
    const [previous, saved] = recall(key)?.split(':') ?? [];
    const requestId = previous === digest && saved && /^[a-f0-9-]{36}$/.test(saved) ? saved : crypto.randomUUID();
    remember(key, digest + ':' + requestId);
    try {
      const result = await rewindSession(id, { ...body, requestId });
      const childId = result?.session?.sessionId;
      if (typeof childId !== 'string' || !childId || childId === id ||
        (body.newPrompt?.trim() && (!result.run?.runId || result.run.requestId !== requestId || result.run.sessionId !== childId))) {
        throw new Error('Invalid branch receipt.');
      }
      remember(key, null);
      return result.session;
    } catch (error) {
      if (error instanceof ApiError && error.status < 500 && error.status !== 408) {
        if (error.code === 'REWIND_BRANCH_REMOVED' || error.code === 'REWIND_REQUEST_CONFLICT') remember(key, null);
        throw error;
      }
      throw new Error('分支请求结果未确认。请先核对分支列表，再决定是否重试。', { cause: error });
    }
  } finally {
    pending.delete(id);
  }
}
