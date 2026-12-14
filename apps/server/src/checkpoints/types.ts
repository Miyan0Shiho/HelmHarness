export interface FileCheckpointEntry {
  readonly entryId: string;
  readonly checkpointId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly relPath: string;
  readonly beforeExists: boolean;
  readonly beforeSha256: string | null;
  readonly beforeMode: number | null;
  readonly afterExists: boolean;
  readonly afterSha256: string | null;
  readonly diffPreview: string;
  readonly updatedAt: number;
}

export interface FileCheckpointView extends FileCheckpointEntry {
  readonly externallyModified: boolean;
  readonly currentSha256: string | null;
  readonly currentExists: boolean;
}

export interface NonRecoverableOpEntry {
  readonly opId: string;
  readonly checkpointId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly summary: string;
  readonly at: number;
}

export interface StageCheckpointRecord {
  readonly checkpointId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface StageCheckpointView extends StageCheckpointRecord {
  readonly files: readonly FileCheckpointView[];
  readonly nonRecoverableOps: readonly NonRecoverableOpEntry[];
  readonly scopeNotice: string;
}

export interface RestoreConflict {
  readonly relPath: string;
  readonly expectedSha256: string | null;
  readonly actualSha256: string | null;
  readonly reason: string;
}

export interface RestoreResult {
  readonly checkpointId: string;
  readonly scope: 'file' | 'stage';
  readonly restored: readonly string[];
  readonly skipped: readonly string[];
  readonly nonRecoverableWarning: readonly NonRecoverableOpEntry[];
}

export class CheckpointError extends Error {
  readonly code: string;
  readonly status: number;
  readonly conflicts: readonly RestoreConflict[];

  constructor(code: string, message: string, status = 400, conflicts: readonly RestoreConflict[] = []) {
    super(message);
    this.name = 'CheckpointError';
    this.code = code;
    this.status = status;
    this.conflicts = conflicts;
  }
}
