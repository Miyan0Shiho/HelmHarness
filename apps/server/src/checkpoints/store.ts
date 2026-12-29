import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { writeAtomicFile } from '../atomic-file.ts';
import { openAuxiliaryDatabase, type DatabaseHandle } from '../storage/database.ts';
import { CheckpointError } from './types.ts';
import type {
  FileCheckpointEntry,
  NonRecoverableOpEntry,
  StageCheckpointRecord,
} from './types.ts';

const DB_FILE = 'checkpoints.sqlite';

// Older Windows databases use native separators in both tables. Keep that
// key stable so a new edit still finds the pre-stage blob and conflict hash.
function storedPath(relPath: string): string {
  return relPath.replaceAll('/', sep);
}

export class CheckpointStore {
  readonly #db: DatabaseHandle;
  readonly #blobsDir: string;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.#blobsDir = join(dataDir, 'checkpoints', 'blobs');
    mkdirSync(this.#blobsDir, { recursive: true, mode: 0o700 });

    const dbPath = join(dataDir, DB_FILE);
    this.#db = openAuxiliaryDatabase(dbPath, [
      'stage_checkpoints', 'file_checkpoints', 'non_recoverable_ops', 'tracked_hashes',
    ], `
      CREATE TABLE IF NOT EXISTS stage_checkpoints (
        checkpoint_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(session_id, run_id)
      );
      CREATE INDEX IF NOT EXISTS idx_stage_cp_session ON stage_checkpoints(session_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS file_checkpoints (
        entry_id TEXT PRIMARY KEY,
        checkpoint_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        tool_call_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        before_exists INTEGER NOT NULL,
        before_sha256 TEXT,
        before_mode INTEGER,
        after_exists INTEGER NOT NULL,
        after_sha256 TEXT,
        diff_preview TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(checkpoint_id, rel_path)
      );
      CREATE INDEX IF NOT EXISTS idx_file_cp_session_path ON file_checkpoints(session_id, rel_path, updated_at ASC);
      CREATE INDEX IF NOT EXISTS idx_file_cp_path_owner ON file_checkpoints(rel_path COLLATE NOCASE, session_id);

      CREATE TABLE IF NOT EXISTS non_recoverable_ops (
        op_id TEXT PRIMARY KEY,
        checkpoint_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        tool_call_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        summary TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_non_rec_cp ON non_recoverable_ops(checkpoint_id, at ASC);

      CREATE TABLE IF NOT EXISTS tracked_hashes (
        session_id TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        sha256 TEXT,
        recorded_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tracked_hashes ON tracked_hashes(session_id, rel_path);
    `);
  }

  saveBlob(data: Buffer): string {
    const sha256 = createHash('sha256').update(data).digest('hex');
    const blobPath = join(this.#blobsDir, sha256);
    if (existsSync(blobPath)) {
      // An interrupted historical write can leave a matching filename with incomplete bytes.
      if (this.readBlob(sha256) !== null) return sha256;
    }
    writeAtomicFile(blobPath, data);
    return sha256;
  }

  readBlob(sha256: string): Buffer | null {
    if (!/^[a-f0-9]{64}$/u.test(sha256)) {
      throw new CheckpointError('CHECKPOINT_BLOB_INVALID', 'Invalid snapshot reference.', 500);
    }
    const blobPath = join(this.#blobsDir, sha256);
    if (!existsSync(blobPath)) return null;
    const stat = lstatSync(blobPath);
    if (!stat.isFile() || stat.nlink !== 1) {
      throw new CheckpointError('CHECKPOINT_BLOB_INVALID', 'Snapshot is not a regular file.', 500);
    }
    const data = readFileSync(blobPath);
    if (createHash('sha256').update(data).digest('hex') !== sha256) {
      throw new CheckpointError('CHECKPOINT_BLOB_INVALID', 'Snapshot failed its integrity check.', 500);
    }
    return data;
  }

  /** The caller compensates filesystem writes if the transaction or its commit fails. */
  trackRestore(apply: () => void): void {
    this.#db.transaction(apply).immediate();
  }

  ensureStage(input: { readonly checkpointId: string; readonly sessionId: string; readonly runId: string; readonly now: number }): StageCheckpointRecord {
    const existing = this.#db.prepare(
      'SELECT * FROM stage_checkpoints WHERE session_id = ? AND run_id = ?',
    ).get(input.sessionId, input.runId) as Record<string, unknown> | undefined;
    if (existing !== undefined) {
      this.#db.prepare('UPDATE stage_checkpoints SET updated_at = ? WHERE checkpoint_id = ?')
        .run(input.now, String(existing['checkpoint_id']));
      return mapStageRow({ ...existing, updated_at: input.now });
    }
    this.#db.prepare(
      'INSERT INTO stage_checkpoints (checkpoint_id, session_id, run_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(input.checkpointId, input.sessionId, input.runId, input.now, input.now);
    return {
      checkpointId: input.checkpointId,
      sessionId: input.sessionId,
      runId: input.runId,
      createdAt: input.now,
      updatedAt: input.now,
    };
  }

  getStage(sessionId: string, checkpointId: string): StageCheckpointRecord | null {
    const row = this.#db.prepare(
      'SELECT * FROM stage_checkpoints WHERE session_id = ? AND checkpoint_id = ?',
    ).get(sessionId, checkpointId) as Record<string, unknown> | undefined;
    return row === undefined ? null : mapStageRow(row);
  }

  listStages(sessionId: string): StageCheckpointRecord[] {
    const rows = this.#db.prepare(
      'SELECT * FROM stage_checkpoints WHERE session_id = ? ORDER BY rowid ASC',
    ).all(sessionId) as Array<Record<string, unknown>>;
    return rows.map(mapStageRow);
  }

  upsertFileEntry(entry: FileCheckpointEntry): void {
    this.#db.transaction(() => this.#upsertFileEntry(entry)).immediate();
  }

  #upsertFileEntry(entry: FileCheckpointEntry): void {
    const relPath = storedPath(entry.relPath);
    const existing = this.#db.prepare(
      'SELECT * FROM file_checkpoints WHERE checkpoint_id = ? AND rel_path = ?',
    ).get(entry.checkpointId, relPath) as Record<string, unknown> | undefined;

    if (existing === undefined) {
      this.#db.prepare(`
        INSERT INTO file_checkpoints (
          entry_id, checkpoint_id, session_id, run_id, tool_call_id, tool_name, rel_path,
          before_exists, before_sha256, before_mode, after_exists, after_sha256, diff_preview, updated_at
        ) VALUES (
          @entryId, @checkpointId, @sessionId, @runId, @toolCallId, @toolName, @relPath,
          @beforeExists, @beforeSha256, @beforeMode, @afterExists, @afterSha256, @diffPreview, @updatedAt
        )
      `).run({
        ...entry,
        relPath,
        beforeExists: entry.beforeExists ? 1 : 0,
        afterExists: entry.afterExists ? 1 : 0,
      });
    } else {
      // Preserve the earliest pre-stage `before_*` snapshot for this file in this stage!
      this.#db.prepare(`
        UPDATE file_checkpoints
        SET tool_call_id = @toolCallId,
            tool_name = @toolName,
            after_exists = @afterExists,
            after_sha256 = @afterSha256,
            diff_preview = @diffPreview,
            updated_at = @updatedAt
        WHERE checkpoint_id = @checkpointId AND rel_path = @relPath
      `).run({
        checkpointId: entry.checkpointId,
        relPath,
        toolCallId: entry.toolCallId,
        toolName: entry.toolName,
        afterExists: entry.afterExists ? 1 : 0,
        afterSha256: entry.afterSha256,
        diffPreview: entry.diffPreview,
        updatedAt: entry.updatedAt,
      });
    }
    this.recordTrackedHash(entry.sessionId, entry.relPath, entry.afterSha256, entry.updatedAt);
  }

  recordTrackedHash(sessionId: string, relPath: string, sha256: string | null, at: number): void {
    this.#db.prepare(
      'INSERT INTO tracked_hashes (session_id, rel_path, sha256, recorded_at) VALUES (?, ?, ?, ?)',
    ).run(sessionId, storedPath(relPath), sha256, at);
  }

  latestTrackedHash(sessionId: string, relPath: string): { readonly found: boolean; readonly sha256: string | null } {
    const row = this.#db.prepare(
      'SELECT sha256 FROM tracked_hashes WHERE session_id = ? AND rel_path = ? ORDER BY rowid DESC LIMIT 1',
    ).get(sessionId, storedPath(relPath)) as { sha256: string | null } | undefined;
    if (row === undefined) return { found: false, sha256: null };
    return { found: true, sha256: row.sha256 };
  }

  hasFileChanges(file: string, inWorkspace: (id: string, root: string) => boolean): boolean {
    // Each ancestor is a possible session root. Look up only the corresponding
    // relative path and verify the owner used that exact root. This also covers
    // a sibling session opened directly inside a parent's output directory.
    const owners = this.#db.prepare<[string], { session_id: string }>(
      'SELECT DISTINCT session_id FROM file_checkpoints WHERE rel_path = ? COLLATE NOCASE',
    );
    let root = dirname(file);
    for (;;) {
      for (const row of owners.iterate(relative(root, file))) {
        if (inWorkspace(row.session_id, root)) return true;
      }
      const parent = dirname(root);
      if (parent === root) return false;
      root = parent;
    }
  }

  listFileEntries(checkpointId: string): FileCheckpointEntry[] {
    const rows = this.#db.prepare(
      'SELECT * FROM file_checkpoints WHERE checkpoint_id = ? ORDER BY updated_at ASC',
    ).all(checkpointId) as Array<Record<string, unknown>>;
    return rows.map(mapFileRow);
  }

  getFileEntry(checkpointId: string, relPath: string): FileCheckpointEntry | null {
    const row = this.#db.prepare(
      'SELECT * FROM file_checkpoints WHERE checkpoint_id = ? AND rel_path = ?',
    ).get(checkpointId, storedPath(relPath)) as Record<string, unknown> | undefined;
    return row === undefined ? null : mapFileRow(row);
  }

  recordNonRecoverableOp(entry: NonRecoverableOpEntry): void {
    this.#db.prepare(`
      INSERT INTO non_recoverable_ops (
        op_id, checkpoint_id, session_id, run_id, tool_call_id, tool_name, summary, at
      ) VALUES (
        @opId, @checkpointId, @sessionId, @runId, @toolCallId, @toolName, @summary, @at
      )
    `).run(entry);
  }

  listNonRecoverableOps(checkpointId: string): NonRecoverableOpEntry[] {
    const rows = this.#db.prepare(
      'SELECT * FROM non_recoverable_ops WHERE checkpoint_id = ? ORDER BY at ASC',
    ).all(checkpointId) as Array<Record<string, unknown>>;
    return rows.map(row => ({
      opId: String(row['op_id']),
      checkpointId: String(row['checkpoint_id']),
      sessionId: String(row['session_id']),
      runId: String(row['run_id']),
      toolCallId: String(row['tool_call_id']),
      toolName: String(row['tool_name']),
      summary: String(row['summary']),
      at: Number(row['at']),
    }));
  }

  deleteSession(sessionId: string): void {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.#db.prepare('DELETE FROM non_recoverable_ops WHERE session_id = ?').run(sessionId);
      this.#db.prepare('DELETE FROM file_checkpoints WHERE session_id = ?').run(sessionId);
      this.#db.prepare('DELETE FROM tracked_hashes WHERE session_id = ?').run(sessionId);
      this.#db.prepare('DELETE FROM stage_checkpoints WHERE session_id = ?').run(sessionId);
      this.#db.exec('COMMIT');
    } catch (error) {
      try { this.#db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }
}

function mapStageRow(row: Record<string, unknown>): StageCheckpointRecord {
  return {
    checkpointId: String(row['checkpoint_id']),
    sessionId: String(row['session_id']),
    runId: String(row['run_id']),
    createdAt: Number(row['created_at']),
    updatedAt: Number(row['updated_at']),
  };
}

function mapFileRow(row: Record<string, unknown>): FileCheckpointEntry {
  return {
    entryId: String(row['entry_id']),
    checkpointId: String(row['checkpoint_id']),
    sessionId: String(row['session_id']),
    runId: String(row['run_id']),
    toolCallId: String(row['tool_call_id']),
    toolName: String(row['tool_name']),
    relPath: String(row['rel_path']).replaceAll(sep, '/'),
    beforeExists: Number(row['before_exists']) === 1,
    beforeSha256: row['before_sha256'] === null ? null : String(row['before_sha256']),
    beforeMode: row['before_mode'] === null ? null : Number(row['before_mode']),
    afterExists: Number(row['after_exists']) === 1,
    afterSha256: row['after_sha256'] === null ? null : String(row['after_sha256']),
    diffPreview: String(row['diff_preview']),
    updatedAt: Number(row['updated_at']),
  };
}
