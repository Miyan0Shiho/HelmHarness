import { RuntimeError, type RuntimeEvent } from '@helmharness/runtime';
import type { DatabaseHandle } from './database.ts';
import { canonicalJson, parseHistoryMessage, parseJsonValue, storedEvent } from './schemas.ts';

type MessageEvent = Extract<RuntimeEvent, { type: 'message.user' | 'message.assistant' | 'tool.finished' }>;
type StartEvent = Extract<RuntimeEvent, { type: 'tool.started' }>;
interface SelectedMessage {
  readonly event: MessageEvent;
  readonly seq: number;
  start?: StartEvent;
}

interface JournalRef {
  event_id: string;
  run_id: string | null;
  type: string;
  seq: number;
  payload_json: string;
}

function readEvent(row: JournalRef, session: string): RuntimeEvent {
  const event = storedEvent(row.payload_json);
  if (event.id !== row.event_id || event.type !== row.type || event.sessionId !== session || event.runId !== row.run_id) {
    throw new RuntimeError('STORE_FAILURE', 'Fork journal entry has inconsistent identity.');
  }
  return event;
}

/** Read only the selected message payloads and their preceding tool starts.
 * The caller owns the transaction. Never fill a prefix gap with a later row. */
export function readForkHistory(db: DatabaseHandle, session: string, count?: number): SelectedMessage[] {
  const rows = db.prepare<[string, number], JournalRef & { position: number; role: string; body: string }>(
    `SELECT m.position, m.role, m.payload_json AS body,
            e.event_id, e.run_id, e.type, e.seq, e.payload_json
     FROM messages m LEFT JOIN events e ON e.event_id = m.event_id AND e.session_id = m.session_id
     WHERE m.session_id = ? ORDER BY m.position LIMIT ?`,
  ).iterate(session, count ?? -1);

  const selected: SelectedMessage[] = [];
  const pending = new Map<string, { seq: number; name: string; runId: string | null }>();
  const receipts = new Map<string, { proposal: number; item: SelectedMessage }>();
  let last = 0;
  for (const row of rows) {
    if (row.position !== selected.length || !row.event_id || row.seq <= last) {
      throw new RuntimeError('STORE_FAILURE', 'Fork projection has a missing or out-of-order journal entry.');
    }
    const event = readEvent(row, session);
    if (event.type !== 'message.user' && event.type !== 'message.assistant' && event.type !== 'tool.finished') {
      throw new RuntimeError('STORE_FAILURE', 'Message projection points at a non-message event.');
    }
    // Canonical bodies compare directly. Older rows may differ in whitespace or key order.
    const body = canonicalJson(event.message);
    if (event.message.role !== row.role ||
        (body !== row.body && body !== canonicalJson(parseHistoryMessage(parseJsonValue(row.body))))) {
      throw new RuntimeError('STORE_FAILURE', 'Fork message differs from its journal entry.');
    }
    const item: SelectedMessage = { event, seq: row.seq };
    selected.push(item);
    last = row.seq;
    if (event.type === 'tool.finished') {
      const id = event.message.toolCallId;
      const call = pending.get(id);
      if (!call) throw new RuntimeError('INVALID_INPUT', 'Fork boundary contains an unmatched or repeated tool result.');
      if (call.name !== event.toolName || call.runId !== event.runId) {
        throw new RuntimeError('STORE_FAILURE', 'Fork receipt does not match its tool proposal.');
      }
      pending.delete(id);
      receipts.set(id, { proposal: call.seq, item });
      continue;
    }
    if (pending.size) throw new RuntimeError('INVALID_INPUT', 'Fork boundary splits a tool call group.');
    if (event.type === 'message.assistant') {
      for (const call of event.message.toolCalls) {
        if (pending.has(call.id) || receipts.has(call.id)) {
          throw new RuntimeError('INVALID_INPUT', 'Fork history contains duplicate tool call ids.');
        }
        pending.set(call.id, { seq: row.seq, runId: event.runId, name: call.name });
      }
    }
  }

  if (count !== undefined && selected.length !== count) {
    throw new RuntimeError('INVALID_INPUT', 'Fork message boundary exceeds source history.');
  }
  if (pending.size) throw new RuntimeError('INVALID_INPUT', 'Fork boundary splits a tool call group.');
  if (!receipts.size) return selected;

  const starts = db.prepare<[string, number], JournalRef>(
    `SELECT event_id, run_id, type, seq, payload_json FROM events
     WHERE session_id = ? AND type = 'tool.started' AND seq <= ? ORDER BY seq`,
  ).iterate(session, last);
  for (const row of starts) {
    const event = readEvent(row, session);
    if (event.type !== 'tool.started') throw new RuntimeError('STORE_FAILURE', 'Missing tool start event.');
    const receipt = receipts.get(event.toolCallId);
    if (!receipt || row.seq <= receipt.proposal || row.seq >= receipt.item.seq) continue;
    const item = receipt.item;
    if (item.start || item.event.type !== 'tool.finished' ||
        event.runId !== item.event.runId || event.toolName !== item.event.toolName) {
      throw new RuntimeError('STORE_FAILURE', 'Fork tool start does not match its receipt.');
    }
    item.start = event;
  }
  return selected;
}
