import type { FileCheckpointView, NonRecoverableOp, StageCheckpointView } from '../api/types.ts';

export type RestoreTarget = {
  readonly checkpointId: string;
} & (
  | { readonly scope: 'stage' }
  | { readonly scope: 'file'; readonly path: string }
);

export interface RestorePreview {
  readonly files: readonly FileCheckpointView[];
  readonly nonRecoverableOps: readonly NonRecoverableOp[];
  readonly stageCount: number;
}

/**
 * The server restores the earliest before-state for each path in this stage
 * AND every subsequent stage, in journal order. Wall clocks may tie or jump.
 * A single-file restore uses only the selected stage.
 */
export function previewRestore(
  stages: readonly StageCheckpointView[],
  target: RestoreTarget,
): RestorePreview | null {
  const start = stages.findIndex(stage => stage.checkpointId === target.checkpointId);
  if (start === -1) return null;
  const selected = stages[start]!;
  if (target.scope === 'file') {
    const file = selected.files.find(entry => entry.relPath === target.path);
    return file ? { files: [file], nonRecoverableOps: [], stageCount: 1 } : null;
  }
  const files = new Map<string, FileCheckpointView>();
  const nonRecoverableOps: NonRecoverableOp[] = [];
  for (let i = start; i < stages.length; i++) {
    const stage = stages[i]!;
    for (const file of stage.files) {
      const first = files.get(file.relPath);
      files.set(file.relPath, first ? {
        ...first,
        afterExists: file.afterExists,
        externallyModified: first.externallyModified || file.externallyModified,
      } : file);
    }
    nonRecoverableOps.push(...stage.nonRecoverableOps);
  }
  if (!files.size) return null;
  return { files: [...files.values()], nonRecoverableOps, stageCount: stages.length - start };
}
