import { create } from 'zustand';
import { describeError } from '../api/client.ts';
import type { SessionFileRecord } from '../api/types.ts';

const MAX_FILES = 20;
const MAX_BYTES = 25 * 1024 * 1024;
type Attachment = Pick<SessionFileRecord, 'fileId' | 'originalName' | 'format' | 'sizeBytes'>;
type Upload = (file: File) => Promise<SessionFileRecord>;

interface ComposerDraft {
  readonly generation: symbol;
  readonly files: readonly Attachment[];
  readonly uploading: number;
  readonly failures: readonly string[];
  readonly submitting: symbol | null;
  readonly sendError: string | null;
}

export const EMPTY_DRAFT: ComposerDraft = {
  generation: Symbol(), files: [], uploading: 0, failures: [], submitting: null, sendError: null,
};

interface ComposerDrafts {
  bySession: Record<string, ComposerDraft>;
  upload: (id: string, files: readonly File[], task: Upload) => Promise<boolean>;
  attach: (id: string, file: SessionFileRecord) => boolean;
  detach: (id: string, fileId: string) => void;
  dismissFailures: (id: string) => void;
  beginSubmission: (id: string, shown: readonly Attachment[]) => ((error: string | null) => void) | null;
  forgetSession: (id: string) => void;
}

// Only public chip metadata lives here. Uploaded bytes stay with the server,
// and a delayed /files listing cannot implicitly select or deselect a file.
function addFile(draft: ComposerDraft, file: SessionFileRecord): ComposerDraft {
  const { fileId, originalName, format, sizeBytes } = file;
  if (draft.files.some(f => f.fileId === fileId)) return draft;
  return { ...draft, files: [...draft.files, { fileId, originalName, format, sizeBytes }] };
}

export const useComposerDrafts = create<ComposerDrafts>((set, get) => {
  const read = (id: string): ComposerDraft => get().bySession[id] ?? { ...EMPTY_DRAFT, generation: Symbol() };
  const write = (id: string, draft: ComposerDraft) => {
    if (!draft.files.length && !draft.uploading && !draft.failures.length && !draft.submitting && !draft.sendError) {
      get().forgetSession(id);
      return;
    }
    set(state => ({ bySession: { ...state.bySession, [id]: draft } }));
  };

  return {
    bySession: {},
    async upload(id, files, task) {
      if (!files.length) return false;
      const draft = read(id);
      if (draft.files.length + draft.uploading + files.length > MAX_FILES) {
        write(id, { ...draft, failures: [...draft.failures, '每条消息最多 20 个附件，本批未上传。'] });
        return false;
      }
      // A drop and a paste can overlap. Reserve the entire batch up front.
      write(id, { ...draft, uploading: draft.uploading + files.length });
      let changed = false;
      for (const file of files) {
        if (get().bySession[id]?.generation !== draft.generation) return false;
        let uploaded: SessionFileRecord | undefined;
        let failure: string | undefined;
        try {
          if (!file.size) throw new Error('文件为空。');
          if (file.size > MAX_BYTES) throw new Error('单个文件不能超过 25 MiB。');
          const result = await task(file);
          if (!result?.fileId || result.source === 'workspace_ref') throw new Error('未收到附件编号。');
          uploaded = result;
        } catch (error) {
          failure = `${file.name || '粘贴的文件'} · ${describeError(error)}`;
        }
        const current = get().bySession[id];
        if (!current || current.generation !== draft.generation) return false;
        write(id, {
          ...(uploaded ? addFile(current, uploaded) : current),
          uploading: current.uploading - 1,
          failures: failure ? [...current.failures, failure] : current.failures,
        });
        if (uploaded) changed = true;
      }
      return changed;
    },

    attach(id, file) {
      const draft = read(id);
      if (file.source === 'workspace_ref' || draft.files.length + draft.uploading >= MAX_FILES) return false;
      write(id, addFile(draft, file));
      return true;
    },

    detach(id, fileId) {
      const draft = read(id);
      if (draft.submitting) return;
      write(id, { ...draft, files: draft.files.filter(file => file.fileId !== fileId), sendError: null });
    },

    dismissFailures(id) {
      const draft = read(id);
      write(id, { ...draft, failures: [] });
    },

    beginSubmission(id, shown) {
      const draft = read(id);
      if (draft.submitting || draft.uploading || draft.failures.length || draft.files !== shown) return null;
      const submitting = Symbol();
      const sent = new Set(shown.map(file => file.fileId));
      write(id, { ...draft, submitting, sendError: null });
      return error => {
        const current = get().bySession[id];
        if (current?.submitting !== submitting) return;
        write(id, {
          ...current,
          files: error === null ? current.files.filter(file => !sent.has(file.fileId)) : current.files,
          submitting: null,
          sendError: error,
        });
      };
    },

    forgetSession(id) {
      set(state => {
        const bySession = { ...state.bySession };
        delete bySession[id];
        return { bySession };
      });
    },
  };
});
