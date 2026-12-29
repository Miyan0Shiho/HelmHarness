import { createHash } from 'node:crypto';
import type { HistoryMessage, ToolCall, ToolMessage } from '../domain/messages.js';
import type { ReadSnapshot } from '../loop/read-receipt.js';

export interface EvidenceSource {
  readonly sessionId: string;
  readonly path: string;
  /** Digest of the whole immutable, public source. Never a capability or a model field. */
  readonly sha256: string;
}
export interface ReadEvidence {
  readonly index: ReadIndex;
  /** Disable unsegmented-script matching only to reproduce an earlier projection. */
  readonly phrases?: boolean;
  /** Try one more whole group matching this user after the ordinary excerpt is fixed. */
  readonly allowExtraUserGroup?: boolean;
  /** Suppress the current-request read history in a closed step for historical playback. */
  readonly handoffReads?: boolean;
  /** Synchronous and deny by default. Must check current session, version and effective permissions. */
  readonly authorize: (source: EvidenceSource) => boolean;
}

interface Stamp extends EvidenceSource {
  readonly proposal: number;
  readonly position: number;
  readonly id: string;
  readonly bodyAt: number;
  readonly receipt: string;
}

/** Aggregate outcomes only. Never identify a refused path, digest or exception. */
export type EvidenceScan =
  | { readonly limit: 'history' | 'identifiers' | 'content' }
  | { readonly indexed: number; readonly invalid: number; readonly denied: number; readonly errors: number;
      readonly eligible: number };

export interface SourceText {
  readonly path: string;
  readonly position: number;
  readonly proposal: number;
  readonly bodyAt: number;
  readonly body: string;
}

/** Local to one synchronous projection. Never cache across awaits or journal
 * this value, which includes the approved source text. */
export type ReadInspection = ReturnType<ReadIndex['inspect']>;

const hash = (x: string) => createHash('sha256').update(x).digest('hex');
// Location-only advice can contain host-approved simple name components, never free-form text.
const filename = /^(?!.*(?:secret|credential|password|token|private|auth[-_]?key|api[-_]?key))(?:[a-z0-9][a-z0-9_.-]*\/)*[a-z0-9][a-z0-9_.-]*$/i;
const maxBytes = 64 * 1024;

function matchesPath(call: ToolCall, path: string): boolean {
  if (call.name !== 'read_file' || !call.id || call.id.length > 256 || call.argumentsJson.length > 2048) return false;
  let args: unknown;
  try { args = JSON.parse(call.argumentsJson); } catch { return false; }
  if (typeof args !== 'object' || !args || Array.isArray(args)) return false;
  const supplied = (args as Record<string, unknown>)['path'];
  return typeof supplied === 'string' && supplied.replaceAll('\\', '/').replace(/^\.\//, '') === path;
}

function unique(ids: Set<string>, duplicates: Set<string>, id: string) {
  if (ids.has(id)) duplicates.add(id);
  ids.add(id);
}

function closed(history: readonly HistoryMessage[], stamp: Stamp, duplicates: Set<string>): boolean {
  const group = history[stamp.proposal];
  if (group?.role !== 'assistant' || group.finishReason !== 'tool_calls' || !group.toolCalls.length
      || group.toolCalls.length > 64 || stamp.position <= stamp.proposal
      || stamp.position > stamp.proposal + group.toolCalls.length) return false;
  const pending = new Set<string>();
  for (const call of group.toolCalls) {
    if (!call.id || duplicates.has(call.id) || pending.has(call.id)) return false;
    if (call.id === stamp.id && !matchesPath(call, stamp.path)) return false;
    pending.add(call.id);
  }
  for (let i = 1; i <= group.toolCalls.length; i++) {
    const r = history[stamp.proposal + i];
    if (r?.role !== 'tool' || !pending.delete(r.toolCallId)) return false;
  }
  return !pending.size;
}

/**
 * Host-held, single-session comparison stamps. No source text, reasoning,
 * filesystem reads, permission requests, tool invocations or diagnostic queries.
 * Restoring an unrelated runtime from a transcript alone cannot mint stamps.
 */
export class ReadIndex {
  readonly #sources = new Map<string, Stamp>();
  readonly #session: string;
  readonly #paths: Pick<ReadonlySet<string>, 'has'> | undefined;

  /** Optional current allowlist for hosts that only index user-selected sources.
   * Recording a stamp is never a substitute for the final authorization check. */
  constructor(sessionId: string, paths?: Pick<ReadonlySet<string>, 'has'>) {
    this.#session = sessionId;
    this.#paths = paths;
  }

  static get maxContentChars(): number { return 512 * 1024; }

  /** Scope check for hosts sharing one service across several sessions. */
  belongsTo(sessionId: string): boolean {
    return !!sessionId && this.#session === sessionId;
  }

  /** A fresh grant requires a fresh tool receipt, even for unchanged bytes. */
  forget(path: string): void {
    this.#sources.delete(path);
  }

  record(sessionId: string, proposal: number, position: number, call: ToolCall, message: ToolMessage,
    file: ReadSnapshot | null | undefined, eligible: boolean): void {
    if (!this.belongsTo(sessionId) || !file) return;
    // The adapter has already emitted the canonical display path. A
    // literal backslash may be part of a POSIX name, not a directory.
    const path = file.relativePath;
    if (this.#paths && !this.#paths.has(path)) return;
    const previous = this.#sources.get(path);
    if (previous && previous.sha256 !== file.sha256) this.#sources.delete(path);
    if (!eligible || path.length > 128 || !filename.test(path) || !matchesPath(call, path)
        || !file.exactUtf8 || file.bytes > maxBytes || !file.bytes || file.start !== 0
        || file.end !== file.lines || file.selectedChars !== file.returnedChars
        || file.headerMode !== 'physical' || !file.physicalLines || file.physicalLines > 2000
        || message.isError || message.contentBlocks?.length || message.structuredContent !== undefined
        || message.toolCallId !== call.id || message.content.length > maxBytes + 256) return;
    const header = path + ' — lines 1-' + file.physicalLines + ' of ' + file.physicalLines + '\n';
    const bodyAt = message.content.indexOf('\n') + 1;
    if (!bodyAt || message.content.slice(0, bodyAt) !== header) return;
    const body = message.content.slice(bodyAt);
    if (body.length !== file.returnedChars || Buffer.byteLength(body) !== file.bytes
        || hash(body) !== file.sha256 || body.split('\n').length !== file.lines
        || file.physicalLines !== file.lines - Number(body.endsWith('\n'))) return;
    this.#sources.delete(path);
    if (this.#sources.size >= 256) this.#sources.delete(this.#sources.keys().next().value!);
    this.#sources.set(path, { sessionId, path, sha256: file.sha256, proposal, position, id: call.id,
      bodyAt, receipt: hash(message.content) });
  }

  available(sessionId: string, history: readonly HistoryMessage[], authorize: ReadEvidence['authorize']): SourceText[] {
    return this.inspect(sessionId, history, authorize).sources;
  }

  inspect(sessionId: string, history: readonly HistoryMessage[], authorize: ReadEvidence['authorize']):
    { sources: SourceText[]; scan?: EvidenceScan } {
    if (!this.belongsTo(sessionId)) return { sources: [] };
    if (history.length > 8192) return { sources: [], scan: { limit: 'history' } };
    const scan = { indexed: this.#sources.size, invalid: 0, denied: 0, errors: 0, eligible: 0 };
    if (!scan.indexed) return { sources: [], scan };
    const calls = new Set<string>(), receipts = new Set<string>(), duplicates = new Set<string>();
    for (const m of history) {
      if (m.role === 'assistant') for (const c of m.toolCalls) unique(calls, duplicates, c.id);
      if (m.role === 'tool') unique(receipts, duplicates, m.toolCallId);
      if (calls.size > 8192 || receipts.size > 8192) return { sources: [], scan: { limit: 'identifiers' } };
    }
    const sources: SourceText[] = [];
    let size = 0;
    for (const stamp of this.#sources.values()) {
      const { path, position, proposal, sha256, bodyAt } = stamp;
      const r = history[position];
      if (r?.role !== 'tool' || r.toolCallId !== stamp.id || r.isError || r.contentBlocks?.length
        || r.structuredContent !== undefined || r.content.length > maxBytes + 256
        || !closed(history, stamp, duplicates) || hash(r.content) !== stamp.receipt) {
        scan.invalid++;
        continue;
      }
      try {
        if (authorize({ sessionId, path, sha256 }) !== true) { scan.denied++; continue; }
      } catch { scan.errors++; continue; }
      size += r.content.length;
      if (size > ReadIndex.maxContentChars) return { sources: [], scan: { limit: 'content' } };
      sources.push({ path, position, proposal, bodyAt, body: r.content.slice(bodyAt) });
    }
    scan.eligible = sources.length;
    return { sources, scan };
  }
}
