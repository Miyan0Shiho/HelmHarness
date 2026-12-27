import { fetchCheckpoints, restoreCheckpoint } from '../api/endpoints.ts';
import { previewRestore, type RestorePreview, type RestoreTarget } from '../lib/checkpoint-restore.ts';
import { useSessionsStore, watchSelection } from './sessions-store.ts';

interface TurnBoundary {
  readonly messageCount: number;
  readonly promptRunId: string;
}

export interface RestoreIntent {
  readonly sessionId: string;
  readonly target: RestoreTarget & { readonly runId: string };
  readonly turn?: TurnBoundary;
  readonly expectedLastSeq: number;
  readonly selected: () => boolean;
  readonly current: () => boolean;
}

export interface ReviewedRestore extends RestorePreview {
  readonly intent: RestoreIntent;
}

export const STALE_RESTORE = '会话或恢复点已变化，请关闭后重新确认恢复范围。';

// Capture the selection generation and journal cursor when opening the
// confirmation, never when clicking "force" or receiving an HTTP response.
export function beginRestore(
  sessionId: string,
  target: RestoreIntent['target'],
  turn?: TurnBoundary,
): RestoreIntent | null {
  const selected = watchSelection(sessionId);
  const { lastSeq: expectedLastSeq } = useSessionsStore.getState();
  const current = () => {
    const state = useSessionsStore.getState();
    if (!selected() || state.activeSession?.sessionId !== sessionId || state.loadingSession ||
      state.activity.kind !== 'idle' || state.activeCompactionId !== null || state.lastSeq !== expectedLastSeq) return false;
    if (turn) {
      const prompt = state.messages[turn.messageCount];
      if (target.scope !== 'stage' || prompt?.role !== 'user' || prompt.origin?.kind === 'automation' ||
        !turn.promptRunId || state.messageRunIds[turn.messageCount] !== turn.promptRunId) return false;
      if (target.runId !== turn.promptRunId) {
        // A continuation can own the first write, but only within this turn.
        let continuation = false;
        for (let i = turn.messageCount + 1; i < state.messages.length; i++) {
          if (i === state.checkpoint?.cutIndex) break;
          const message = state.messages[i]!;
          if (message.role !== 'user') continue;
          if (message.origin?.kind !== 'automation') break;
          if (state.messageRunIds[i] === target.runId) { continuation = true; break; }
        }
        if (!continuation) return false;
      }
    }
    return state.sessionCheckpoints.some(stage =>
      stage.checkpointId === target.checkpointId && stage.runId === target.runId,
    );
  };
  return current() ? { sessionId, target, turn, expectedLastSeq, selected, current } : null;
}

export async function reviewRestore(intent: RestoreIntent, signal?: AbortSignal): Promise<ReviewedRestore> {
  if (!intent.current()) throw new Error(STALE_RESTORE);
  // Never rely on a cached tab: an external editor does not advance the session cursor.
  const { checkpoints } = await fetchCheckpoints(intent.sessionId, signal);
  const stage = checkpoints.find(cp => cp.checkpointId === intent.target.checkpointId);
  if (signal?.aborted || !intent.current() || stage?.runId !== intent.target.runId) throw new Error(STALE_RESTORE);
  const preview = previewRestore(checkpoints, intent.target);
  if (!preview || preview.files.some(file =>
    file.currentSha256 !== null && (typeof file.currentSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.currentSha256)),
  )) throw new Error('无法核对文件的当前版本，请关闭后重新加载恢复点。');
  return { ...preview, intent };
}

export async function submitRestore(
  { intent, files }: ReviewedRestore,
  { force, rewind }: { readonly force: boolean; readonly rewind: boolean },
) {
  const { target, turn, sessionId, expectedLastSeq } = intent;
  if (!intent.current() || (rewind && !turn)) throw new Error(STALE_RESTORE);
  const result = await restoreCheckpoint(sessionId, target.checkpointId, {
    expectedLastSeq,
    expectedFiles: files.map(({ relPath, currentSha256 }) => ({ relPath, currentSha256 })),
    force,
    ...(target.scope === 'file' ? { scope: target.scope, path: target.path } : {
      scope: target.scope,
      ...(rewind && turn ? { rewindConversation: true, messageCount: turn.messageCount } : {}),
    }),
  });
  if (!intent.selected()) return;
  const state = useSessionsStore.getState();
  if (result.rewoundSession) {
    await state.loadSessions(false);
    if (intent.current()) await state.selectSession(result.rewoundSession.sessionId);
  } else {
    await state.refreshCheckpoints();
  }
  return result;
}
