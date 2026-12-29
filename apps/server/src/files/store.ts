import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { assertDatabaseFiles, protectDatabaseFiles } from '../storage/database.ts';
import type { DocumentFormat, FileInputSource, SessionArtifactRecord, SessionFileRecord } from './types.ts';

const DB_FILE = 'files.sqlite';

export interface ManagedDirectory {
  readonly kind: 'upload' | 'preview';
  readonly entryId: string;
  readonly sessionId: string;
  readonly dev: string;
  readonly ino: string;
}

export class FilesStore {
  readonly #db: Database.Database;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const dbPath = join(dataDir, DB_FILE);
    assertDatabaseFiles(dbPath);
    this.#db = new Database(dbPath);
    try {
      this.#db.pragma('journal_mode = WAL');
      this.#db.pragma('synchronous = FULL');
      const unknown = this.#db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' " +
        "AND name NOT IN ('session_files', 'session_artifacts', 'session_file_directories') LIMIT 1",
      ).get();
      if (unknown) throw new Error('Unrecognized session file database.');
      protectDatabaseFiles(dbPath);
      this.#initialize();
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  #initialize(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS session_files (
        file_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        source TEXT NOT NULL,
        original_name TEXT NOT NULL,
        stored_path TEXT NOT NULL,
        workspace_rel_path TEXT,
        mime_type TEXT NOT NULL,
        format TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_session_files_session ON session_files(session_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS session_artifacts (
        artifact_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        run_id TEXT,
        tool_call_id TEXT,
        title TEXT NOT NULL,
        file_name TEXT NOT NULL,
        format TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        file_path TEXT NOT NULL,
        workspace_rel_path TEXT,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        change_summary TEXT NOT NULL,
        preview_pages_json TEXT NOT NULL,
        preview_pdf_path TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_session_artifacts_session ON session_artifacts(session_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_session_artifacts_path ON session_artifacts(file_path COLLATE NOCASE);

      CREATE TABLE IF NOT EXISTS session_file_directories (
        kind TEXT NOT NULL CHECK (kind IN ('upload', 'preview')),
        entry_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        dev TEXT NOT NULL,
        ino TEXT NOT NULL,
        PRIMARY KEY (kind, entry_id),
        UNIQUE (dev, ino)
      );
      CREATE INDEX IF NOT EXISTS idx_session_file_directories ON session_file_directories(session_id);
    `);
  }

  insertFile(record: SessionFileRecord): void {
    this.#db.prepare(`
      INSERT INTO session_files (
        file_id, session_id, source, original_name, stored_path, workspace_rel_path,
        mime_type, format, size_bytes, sha256, created_at
      ) VALUES (
        @fileId, @sessionId, @source, @originalName, @storedPath, @workspaceRelPath,
        @mimeType, @format, @sizeBytes, @sha256, @createdAt
      )
    `).run(record);
  }

  insertFiles(records: readonly SessionFileRecord[]): void {
    this.#db.transaction(() => {
      for (const record of records) this.insertFile(record);
    }).immediate();
  }

  listFiles(sessionId: string): SessionFileRecord[] {
    const rows = this.#db.prepare(
      'SELECT * FROM session_files WHERE session_id = ? ORDER BY created_at DESC',
    ).all(sessionId) as Array<Record<string, unknown>>;
    return rows.map(mapFileRow);
  }

  getFile(sessionId: string, fileId: string): SessionFileRecord | null {
    const row = this.#db.prepare(
      'SELECT * FROM session_files WHERE session_id = ? AND file_id = ?',
    ).get(sessionId, fileId) as Record<string, unknown> | undefined;
    return row === undefined ? null : mapFileRow(row);
  }

  deleteFile(sessionId: string, fileId: string, beforeCommit?: (file: SessionFileRecord) => void): boolean {
    return this.#db.transaction(() => {
      const file = this.getFile(sessionId, fileId);
      if (!file) return false;
      const res = this.#db.prepare(
        'DELETE FROM session_files WHERE session_id = ? AND file_id = ?',
      ).run(sessionId, fileId);
      if (res.changes !== 1) throw new Error('Attachment metadata was not deleted.');
      // Acquire the writer lock and check the DELETE before touching any bytes.
      // A filesystem error here rolls the metadata back as well.
      beforeCommit?.(file);
      return true;
    }).immediate();
  }

  insertArtifact(record: SessionArtifactRecord): void {
    this.#db.prepare(`
      INSERT INTO session_artifacts (
        artifact_id, session_id, run_id, tool_call_id, title, file_name, format, mime_type,
        file_path, workspace_rel_path, size_bytes, sha256, change_summary,
        preview_pages_json, preview_pdf_path, created_at
      ) VALUES (
        @artifactId, @sessionId, @runId, @toolCallId, @title, @fileName, @format, @mimeType,
        @filePath, @workspaceRelPath, @sizeBytes, @sha256, @changeSummary,
        @previewPagesJson, @previewPdfPath, @createdAt
      )
    `).run({
      ...record,
      previewPagesJson: JSON.stringify(record.previewPages),
    });
  }

  updateArtifactPreviews(artifactId: string, previewPages: readonly string[], previewPdfPath: string | null): void {
    this.#db.prepare(
      'UPDATE session_artifacts SET preview_pages_json = ?, preview_pdf_path = ? WHERE artifact_id = ?',
    ).run(JSON.stringify(previewPages), previewPdfPath, artifactId);
  }

  /** Check one public path without loading artifact contents or preview metadata. */
  hasWorkspaceArtifact(absolutePath: string): boolean {
    return !!this.#db.prepare(
      'SELECT 1 FROM session_artifacts WHERE file_path = ? COLLATE NOCASE LIMIT 1',
    ).get(absolutePath);
  }

  listArtifacts(sessionId: string): SessionArtifactRecord[] {
    const rows = this.#db.prepare(
      'SELECT * FROM session_artifacts WHERE session_id = ? ORDER BY created_at DESC',
    ).all(sessionId) as Array<Record<string, unknown>>;
    return rows.map(mapArtifactRow);
  }

  getArtifact(sessionId: string, artifactId: string): SessionArtifactRecord | null {
    const row = this.#db.prepare(
      'SELECT * FROM session_artifacts WHERE session_id = ? AND artifact_id = ?',
    ).get(sessionId, artifactId) as Record<string, unknown> | undefined;
    return row === undefined ? null : mapArtifactRow(row);
  }

  getDirectory(kind: ManagedDirectory['kind'], entryId: string): ManagedDirectory | null {
    const row = this.#db.prepare(
      'SELECT kind, entry_id AS entryId, session_id AS sessionId, dev, ino FROM session_file_directories WHERE kind = ? AND entry_id = ?',
    ).get(kind, entryId) as ManagedDirectory | undefined;
    return row ?? null;
  }

  rememberDirectory(entry: ManagedDirectory): void {
    this.#db.prepare(
      'INSERT INTO session_file_directories(kind, entry_id, session_id, dev, ino) VALUES (@kind, @entryId, @sessionId, @dev, @ino)',
    ).run(entry);
  }

  deleteSession(sessionId: string, cleanup: (
    files: SessionFileRecord[], artifacts: SessionArtifactRecord[], directories: ManagedDirectory[],
  ) => void): void {
    // Serialize concurrent writers. Keep all records if filesystem cleanup
    // fails so an interrupted or partially completed deletion can be retried.
    this.#db.transaction(() => {
      const owned = this.#db.prepare(
        'SELECT kind, entry_id AS entryId, session_id AS sessionId, dev, ino FROM session_file_directories WHERE session_id = ?',
      ).all(sessionId) as ManagedDirectory[];
      cleanup(this.listFiles(sessionId), this.listArtifacts(sessionId), owned);
      this.#db.prepare('DELETE FROM session_file_directories WHERE session_id = ?').run(sessionId);
      this.#db.prepare('DELETE FROM session_files WHERE session_id = ?').run(sessionId);
      this.#db.prepare('DELETE FROM session_artifacts WHERE session_id = ?').run(sessionId);
    }).immediate();
  }

  close(): void {
    this.#db.close();
  }
}

function mapFileRow(row: Record<string, unknown>): SessionFileRecord {
  return {
    fileId: String(row['file_id']),
    sessionId: String(row['session_id']),
    source: String(row['source']) as FileInputSource,
    originalName: String(row['original_name']),
    storedPath: String(row['stored_path']),
    workspaceRelPath: row['workspace_rel_path'] === null ? null : String(row['workspace_rel_path']),
    mimeType: String(row['mime_type']),
    format: String(row['format']) as DocumentFormat,
    sizeBytes: Number(row['size_bytes']),
    sha256: String(row['sha256']),
    createdAt: Number(row['created_at']),
  };
}

function mapArtifactRow(row: Record<string, unknown>): SessionArtifactRecord {
  let pages: string[] = [];
  try {
    const parsed = JSON.parse(String(row['preview_pages_json']));
    if (Array.isArray(parsed)) pages = parsed.filter((v): v is string => typeof v === 'string');
  } catch { /* ignore */ }
  return {
    artifactId: String(row['artifact_id']),
    sessionId: String(row['session_id']),
    runId: row['run_id'] === null ? null : String(row['run_id']),
    toolCallId: row['tool_call_id'] === null ? null : String(row['tool_call_id']),
    title: String(row['title']),
    fileName: String(row['file_name']),
    format: String(row['format']) as DocumentFormat,
    mimeType: String(row['mime_type']),
    filePath: String(row['file_path']),
    workspaceRelPath: row['workspace_rel_path'] === null ? null : String(row['workspace_rel_path']),
    sizeBytes: Number(row['size_bytes']),
    sha256: String(row['sha256']),
    changeSummary: String(row['change_summary']),
    previewPages: pages,
    previewPdfPath: row['preview_pdf_path'] === null ? null : String(row['preview_pdf_path']),
    createdAt: Number(row['created_at']),
  };
}
