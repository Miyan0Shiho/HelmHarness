import type { DatabaseHandle } from './database.ts';

/** One bounded set per database connection. Cache compiled SQL only. Every
 * append still reads its sequence and ownership in the writer transaction,
 * so rollback, another connection and an idempotent retry cannot leave a
 * stale counter or grant behind. */
export function prepareJournal(db: DatabaseHandle) {
  return {
    event: db.prepare<[string], { session_id: string; seq: number; payload_json: string }>(
      'SELECT session_id, seq, payload_json FROM events WHERE event_id = ?',
    ),
    cursor: db.prepare<[string], { next_seq: number }>(
      `SELECT COALESCE((SELECT MAX(seq) FROM events WHERE session_id = s.session_id), 0) + 1 AS next_seq
       FROM sessions s WHERE s.session_id = ?`,
    ),
    insert: db.prepare(
      'INSERT INTO events (event_id, session_id, run_id, seq, type, at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ),
    touchSession: db.prepare('UPDATE sessions SET updated_at = MAX(updated_at, ?) WHERE session_id = ?'),
    run: db.prepare<[string], { session_id: string; status: string }>(
      'SELECT session_id, status FROM runs WHERE run_id = ?',
    ),
    touchRun: db.prepare('UPDATE runs SET updated_at = MAX(updated_at, ?) WHERE run_id = ?'),
    manualCompaction: db.prepare<[string], { session_id: string; terminal_event_id: string | null }>(
      'SELECT session_id, terminal_event_id FROM manual_compaction_requests WHERE compaction_id = ?',
    ),
    settleCompaction: db.prepare(
      'UPDATE manual_compaction_requests SET terminal_event_id = ? WHERE compaction_id = ? AND terminal_event_id IS NULL',
    ),
    setStatus: db.prepare(
      'UPDATE runs SET status = ?, updated_at = MAX(updated_at, ?), error_json = ?, finish_reason = ? WHERE run_id = ?',
    ),
    setTitle: db.prepare('UPDATE sessions SET title = ? WHERE session_id = ? AND title IS NULL'),
    appendMessage: db.prepare(
      `INSERT INTO messages (session_id, position, role, payload_json, event_id)
       VALUES (?, (SELECT COALESCE(MAX(position), -1) + 1 FROM messages WHERE session_id = ?), ?, ?, ?)`,
    ),
  };
}
