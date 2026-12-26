import { createHash } from 'node:crypto';
import { observe, type DiagnosticPort, type TraceScope } from '../diagnostics.js';
import type { JsonValue } from '../domain/json.js';
import type { ToolCall } from '../domain/messages.js';
import type { PreparedToolCall, ToolExecutionContext, ToolResult } from '../ports/tools.js';

function fileInput(e: import('../diagnostics.js').EvidenceEncoder, name: string, input: JsonValue) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const obj = input as Record<string, JsonValue>;
  const path = obj['path'];
  const contents = obj['content'];
  const positions: Record<string, number> = {};
  for (const key of ['offset', 'limit', 'startLine', 'endLine']) {
    const n = obj[key];
    if (typeof n === 'number' && Number.isSafeInteger(n)) positions[key] = n;
  }
  return {
    ...(typeof path === 'string' ? { path: e.text('path', path.replaceAll('\\', '/')) } : {}),
    ...(name === 'read_file' ? { positions } : {}),
    ...(name === 'write_file' && typeof contents === 'string' ? {
      proposedVersion: e.ref(createHash('sha256').update(contents).digest('hex')),
      proposedBytes: Buffer.byteLength(contents),
    } : {}),
  };
}

type ReadSnapshot = Parameters<NonNullable<ToolExecutionContext['onFileRead']>>[0];

// Validate and copy at the adapter boundary. A bad field must not become
// free text in metadata or look like a missing field from an older reader.
function readSnapshot(input: ReadSnapshot): ReadSnapshot | null {
  const v = { ...input };
  if (typeof v.relativePath !== 'string' || typeof v.sha256 !== 'string' || typeof v.exactUtf8 !== 'boolean'
    || ![v.bytes, v.lines, v.start, v.end, v.selectedChars, v.returnedChars].every(n => Number.isSafeInteger(n) && n >= 0)
    || v.headerMode !== undefined && v.headerMode !== 'physical' && v.headerMode !== 'positions'
    || v.physicalLines !== undefined && (!Number.isSafeInteger(v.physicalLines) || v.physicalLines < 0)
    || v.endsWithLf !== undefined && typeof v.endsWithLf !== 'boolean'
    || v.lastPhysicalLineEmpty != null && typeof v.lastPhysicalLineEmpty !== 'boolean') return null;
  return v;
}

interface ClockMarks {
  start: number;
  read?: ReadSnapshot | null;
  returned?: number;
  returnCaptureMs?: number;
  ready?: number;
  elapsedMs?: number;
  batch?: string;
}
interface Details {
  readonly input?: JsonValue;
  readonly source?: string;
  readonly approvalId?: string | null;
  readonly durationMs?: number;
  readonly batch?: string;
  readonly changed?: boolean;
  readonly feedback?: boolean;
  readonly extraChars?: number;
}

export function mono(n = performance.now()) { return Math.round(n * 100) / 100; }

/** Lives for one tool group only. The returned clock marks precede post-processing,
 * child joins, the ordered group barrier and the business journal commit. */
export class ToolObservation {
  readonly #marks = new Map<string, ClockMarks>();
  readonly #port: DiagnosticPort | undefined;
  readonly #scope: TraceScope;
  readonly #parent: string | null;

  constructor(port: DiagnosticPort | undefined, scope: TraceScope, parent: string | null = null) {
    this.#port = port;
    this.#scope = scope;
    this.#parent = parent;
  }

  decision(call: ToolCall, stage: string, outcome: string, detail: Details = {}): void {
    observe(this.#port, this.#scope, 'tool.decision', e => ({
      call: e.ref(call.id), tool: e.tool(call.name), parent: this.#parent ? e.ref(this.#parent) : null,
      stage, outcome, monoMs: mono(), source: detail.source ?? null, batch: detail.batch ?? null,
      ...(detail.approvalId ? { approval: e.ref(detail.approvalId) } : {}),
      ...(detail.durationMs !== undefined ? { elapsedMs: mono(detail.durationMs) } : {}),
      ...(detail.changed !== undefined ? { changed: detail.changed } : {}),
      ...(detail.feedback !== undefined ? { feedback: detail.feedback } : {}),
      ...(detail.extraChars !== undefined ? { extraChars: detail.extraChars } : {}),
      ...(detail.input !== undefined ? {
        input: e.text('arguments', JSON.stringify(detail.input)),
        ...(stage === 'prepare' ? fileInput(e, call.name, detail.input) : {}),
      } : {}),
    }));
  }

  start(prepared: PreparedToolCall, input: JsonValue, approval: string | null, batch?: string): void {
    if (!this.#port) return;
    const { call } = prepared;
    observe(this.#port, this.#scope, 'tool.executing', e => ({
      call: e.ref(call.id), tool: e.tool(call.name), parent: this.#parent ? e.ref(this.#parent) : null,
      batch: batch ?? null, approval: approval ? e.ref(approval) : null,
      effective: e.text('arguments', JSON.stringify(input)),
      prepared: e.text('arguments', JSON.stringify(prepared.input)), monoMs: mono(),
      ...fileInput(e, call.name, prepared.input),
    }));
    this.#marks.set(call.id, { start: performance.now(), ...(batch ? { batch } : {}) });
  }

  fileRead(call: ToolCall): ToolExecutionContext['onFileRead'] {
    if (!this.#port || call.name !== 'read_file') return;
    return input => {
      const mark = this.#marks.get(call.id);
      if (!mark || mark.returned !== undefined) return;
      // Multiple buffers for the same call cannot prove a unique version.
      try { mark.read = mark.read === undefined ? readSnapshot(input) : null; }
      catch { mark.read = null; }
    };
  }

  returned(call: ToolCall, result: ToolResult | null, aborted: boolean): void {
    const mark = this.#marks.get(call.id);
    if (!mark || mark.returned !== undefined) return;
    mark.returned = performance.now();
    mark.elapsedMs = mono(mark.returned - mark.start);
    observe(this.#port, this.#scope, 'tool.returned', e => ({
      call: e.ref(call.id), tool: e.tool(call.name), parent: this.#parent ? e.ref(this.#parent) : null,
      batch: mark.batch ?? null,
      startMs: mono(mark.start), endMs: mono(mark.returned), elapsedMs: mark.elapsedMs ?? null,
      aborted, outcome: result === null ? 'threw' : result.isError ? 'error' : 'returned',
      rawResult: result ? e.text(result.isError ? 'error' : 'result', result.content) : null,
      ...(mark.read && result && !result.isError ? { read: {
        path: e.text('path', mark.read.relativePath.replaceAll('\\', '/')),
        fileVersion: e.ref(mark.read.sha256), bytes: mark.read.bytes, exactUtf8: mark.read.exactUtf8,
        lines: mark.read.lines, start: mark.read.start, end: mark.read.end,
        ...(mark.read.headerMode !== undefined ? { headerMode: mark.read.headerMode } : {}),
        ...(mark.read.physicalLines !== undefined ? { physicalLines: mark.read.physicalLines } : {}),
        ...(mark.read.endsWithLf !== undefined ? { endsWithLf: mark.read.endsWithLf } : {}),
        ...(mark.read.lastPhysicalLineEmpty !== undefined ? { lastPhysicalLineEmpty: mark.read.lastPhysicalLineEmpty } : {}),
        selectedChars: mark.read.selectedChars, returnedChars: mark.read.returnedChars,
      } } : {}),
      blocks: result?.contentBlocks?.length ?? 0, structured: result?.structuredContent !== undefined,
      externalEffect: 'unknown',
    }));
    // A synchronous observer can block on its own transaction. This span is
    // inside postProcessMs, not executor time or proof of durable storage.
    mark.returnCaptureMs = mono(performance.now() - mark.returned);
  }

  ready(call: ToolCall): void {
    const mark = this.#marks.get(call.id);
    if (mark) mark.ready = performance.now();
  }

  delivered(call: ToolCall, seq: number | undefined): void {
    if (!this.#port || seq === undefined) return;
    const at = performance.now();
    const mark = this.#marks.get(call.id);
    observe(this.#port, { ...this.#scope, journalSeq: seq }, 'tool.decision', e => ({
      stage: 'delivery', call: e.ref(call.id), tool: e.tool(call.name),
      parent: this.#parent ? e.ref(this.#parent) : null, started: !!mark, batch: mark?.batch ?? null,
      elapsedMs: mark?.elapsedMs ?? null, monoMs: mono(at),
      returnCaptureMs: mark?.returnCaptureMs ?? null,
      postProcessMs: mark?.ready !== undefined && mark.returned !== undefined ? mono(mark.ready - mark.returned) : null,
      readyToJournalMs: mark?.ready !== undefined ? mono(at - mark.ready) : null,
      returnToJournalMs: mark?.returned !== undefined ? mono(at - mark.returned) : null,
    }));
  }
}
