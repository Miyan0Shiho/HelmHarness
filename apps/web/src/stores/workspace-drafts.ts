import { create } from 'zustand';
import { ApiError, describeError } from '../api/client.ts';
import { saveWorkspaceFile } from '../api/endpoints.ts';
import type { WorkspaceFilePreview } from '../api/types.ts';

interface Draft {
  readonly sessionId: string;
  readonly path: string;
  readonly version: string;
  readonly original: string;
  readonly initialText: string;
  readonly text: string;
  readonly status: 'editing' | 'saving' | 'conflict';
  readonly error: string | null;
}

export const workspaceDraftKey = (sessionId: string, path: string) => JSON.stringify([sessionId, path]);

function editorText(raw: string): string {
  return raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

/** Textareas normalize line breaks. Keep the BOM and existing line endings
 * when writing back, including unchanged trailing lines in mixed files. */
export function fileText(original: string, text: string): string {
  const prefix = original.startsWith('\uFEFF') ? '\uFEFF' : '';
  if (!original.includes('\r')) return prefix + text;
  const endings = original.match(/\r\n?|\n/g) ?? [];
  const preferred = endings[0] ?? '\n';
  if (endings.every(e => e === preferred)) return prefix + text.replaceAll('\n', preferred);
  const before = editorText(original).split('\n');
  const after = text.split('\n');
  let tail = 0;
  while (tail < Math.min(before.length, after.length) && before.at(-1 - tail) === after.at(-1 - tail)) tail++;
  const delta = before.length - after.length;
  return prefix + after.map((line, i) => {
    if (i === after.length - 1) return line;
    const originalIndex = i >= after.length - tail ? i + delta : i;
    return line + (endings[originalIndex] ?? preferred);
  }).join('');
}

// File contents stay in the current page only. A draft outlives its panel,
// including navigation to a different session while a PUT is in flight.
export const useWorkspaceDrafts = create<{ drafts: ReadonlyMap<string, Draft> }>(() => ({ drafts: new Map() }));

function put(key: string, draft?: Draft) {
  useWorkspaceDrafts.setState(state => {
    const drafts = new Map(state.drafts);
    if (draft) drafts.set(key, draft);
    else drafts.delete(key);
    return { drafts };
  });
}

export function beginWorkspaceEdit(sessionId: string, path: string, preview: WorkspaceFilePreview) {
  if (preview.kind !== 'text' || preview.content === undefined || preview.truncated || !preview.version) return;
  const key = workspaceDraftKey(sessionId, path);
  if (useWorkspaceDrafts.getState().drafts.has(key)) return;
  const text = editorText(preview.content);
  put(key, {
    sessionId, path: preview.relPath, version: preview.version, original: preview.content,
    initialText: text, text, status: 'editing', error: null,
  });
}

export function updateWorkspaceEdit(key: string, text: string) {
  const draft = useWorkspaceDrafts.getState().drafts.get(key);
  if (draft && draft.status !== 'saving') put(key, { ...draft, text });
}

export function discardWorkspaceEdit(key: string) {
  const draft = useWorkspaceDrafts.getState().drafts.get(key);
  if (draft && draft.status !== 'saving') put(key);
}

export function clearWorkspaceEdits(sessionId: string) {
  for (const [key, draft] of useWorkspaceDrafts.getState().drafts) {
    if (draft.sessionId === sessionId) put(key);
  }
}

export async function saveWorkspaceEdit(key: string): Promise<boolean> {
  const current = useWorkspaceDrafts.getState().drafts.get(key);
  if (current?.status !== 'editing') return false;
  const saving: Draft = { ...current, status: 'saving', error: null };
  put(key, saving);
  try {
    await saveWorkspaceFile(saving.sessionId, saving.path, fileText(saving.original, saving.text), saving.version);
  } catch (error) {
    if (useWorkspaceDrafts.getState().drafts.get(key) === saving) {
      const conflict = error instanceof ApiError && error.code === 'WORKSPACE_FILE_CONFLICT';
      put(key, { ...current, status: conflict ? 'conflict' : 'editing', error: describeError(error) });
    }
    return false;
  }
  if (useWorkspaceDrafts.getState().drafts.get(key) !== saving) return false;
  put(key);
  return true;
}
