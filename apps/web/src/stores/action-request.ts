import { useSyncExternalStore } from 'react';
import { ApiError } from '../api/client.ts';
import { compactSession, steerSession } from '../api/endpoints.ts';
import { forgetRequest, identifyCompaction, identifyRequest, pendingRequestId } from './pending-request.ts';

type Action = 'steer' | 'compact';
const keyFor = (id: string, action: Action) => 'helmharness.v2.' + action + '.' + id;
const sending = new Set<string>();
const listeners = new Set<() => void>();
function notify() { for (const listener of listeners) listener(); }
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

// A late failure belongs to the original session even if the user has
// switched away and remounted its composer in the meantime.
export function unresolvedAction(id: string, action: Action) {
  const key = keyFor(id, action);
  return sending.has(key) ? null : pendingRequestId(key);
}

export function useUnresolvedAction(id: string | null, action: Action) {
  return useSyncExternalStore(subscribe, () => id ? unresolvedAction(id, action) : null);
}

export function useCompactionPending(id: string | null) {
  return useSyncExternalStore(subscribe, () => !!id && sending.has(keyFor(id, 'compact')));
}

export function acknowledgeAction(id: string, action: Action, requestId: string) {
  if (unresolvedAction(id, action) !== requestId) return;
  forgetRequest(keyFor(id, action));
  notify();
}

export function forgetActions(id: string) {
  forgetRequest(keyFor(id, 'steer'));
  forgetRequest(keyFor(id, 'compact'));
  notify();
}

export class UnconfirmedAction extends Error {}
const previousCorrection = '上次纠正的回执缺失。未发送新请求，请先核对原任务的记录。';

export function checkPendingCorrection(id: string) {
  const key = keyFor(id, 'steer');
  if (sending.has(key)) throw new Error('正在提交纠正，请稍后再试。');
  if (pendingRequestId(key)) throw new UnconfirmedAction(previousCorrection);
}

type Correction = { runId: string; text: string; skills: string[]; revision?: number };

async function request<T>(id: string, current: () => boolean, correction: Correction | null,
  post: (requestId: string) => Promise<T>): Promise<T> {
  const key = keyFor(id, correction ? 'steer' : 'compact');
  if (sending.has(key)) throw new Error('请求正在提交，请勿重复点击。');
  sending.add(key);
  notify();
  try {
    const intent = correction
      ? await identifyRequest(key, [correction.runId, correction.text, correction.skills], correction.revision)
      : identifyCompaction(key);
    if (!current()) throw new Error('会话、运行或草稿已变化，请核对后再提交。');
    // The server only deduplicates corrections within the original active
    // run. Neither a changed target nor a changed draft may inherit its id.
    if (pendingRequestId(key) && !intent.retry) throw new UnconfirmedAction(correction
      ? previousCorrection : '原压缩请求编号未核对，本次未发送。');
    intent.remember();
    try {
      const result = await post(intent.requestId);
      intent.clear();
      return result;
    } catch (error) {
      if (error instanceof ApiError && error.status < 500 && error.status !== 408 && !intent.retry) {
        intent.clear();
        throw error;
      }
      // A later 409 (including RUN_ALREADY_FINISHED) says nothing about the
      // first attempt. Only the user can release an ambiguous intent.
      throw new UnconfirmedAction(correction
        ? '未确认纠正请求的接收状态，请先核对原任务记录。'
        : '未确认压缩请求的接收状态，请先核对会话记录。', { cause: error });
    }
  } finally {
    sending.delete(key);
    notify();
  }
}

export function submitCorrection(id: string, correction: Correction, current: () => boolean) {
  return request(id, current, correction, async requestId => {
    const { runId, text, skills } = correction;
    const result = await steerSession(id, runId, requestId, text, skills);
    if (result?.runId !== runId || typeof result.duplicate !== 'boolean') throw new Error('Invalid steer receipt.');
    return result;
  });
}

export function submitCompaction(id: string, current: () => boolean) {
  return request(id, current, null, async requestId => {
    const result = await compactSession(id, requestId);
    if (!result || typeof result.compactionId !== 'string' || !result.compactionId ||
      (result.duplicate !== undefined && result.duplicate !== true)) throw new Error('Invalid compaction receipt.');
    return result;
  });
}
