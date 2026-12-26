import { createHash } from 'node:crypto';
import { estimateMessagesTokens } from '../internal/estimate.js';
import type { JsonValue } from '../domain/json.js';
import type { ToolCall, ToolMessage } from '../domain/messages.js';
import type { ReadSnapshot } from './read-receipt.js';

interface Stamp {
  readonly path: string;
  readonly version: string;
}
export interface WriteStamp extends Stamp { readonly position: number }

interface TrackedWrite extends WriteStamp {
  read?: number;
  label?: string;
  notedAt?: number;
}
export interface WriteNotice {
  readonly state: 'included' | 'no_room';
  /** [visible full read, earlier successful write], zero-based in the same journal history. */
  readonly pairs: readonly (readonly [number, number])[];
  readonly tokens: number;
  readonly guide?: string;
}

// The full, relative label already occurs in a verified visible tool header.
// Restrict it to simple names and do not include arbitrary message text.
const safeLabel = (s: string) => s.length <= 96 && s.split(/[\\/]/u)
  .every(component => /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(component));

const sha = (content: string) => createHash('sha256').update(content).digest('hex');
const key = (path: string) => path.replace(/^\.\//, '');

/**
 * Advisory only. A matching full receipt corroborates a reported write's
 * bytes. It cannot prove causality, applicability or semantic correctness.
 * Retain no text and do not initiate file reads, approvals or model calls.
 */
export class WriteChecks {
  private readonly submitted = new WeakMap<ToolCall, Stamp>();
  private readonly waiting = new Map<string, TrackedWrite>();

  start(call: ToolCall, input: JsonValue, backslashSeparates: boolean): void {
    if (call.name !== 'write_file' || !input || typeof input !== 'object' || Array.isArray(input)) return;
    const { path, content } = input as Record<string, unknown>;
    if (typeof path !== 'string' || !path || path.length > 512 || typeof content !== 'string'
        || !content || content.length > 65_536 || /[\0\r\n]/.test(path)) return;
    const name = key(backslashSeparates ? path.replaceAll('\\', '/') : path);
    if (!name || /^(\/|[a-z]:)/i.test(name) || name.split('/').some(p => !p || p === '..' || p === '.')) return;
    this.submitted.set(call, { path: name, version: sha(content) });
  }

  saved(call: ToolCall, position: number): WriteStamp | undefined {
    const stamp = this.submitted.get(call);
    this.submitted.delete(call);
    return stamp && { ...stamp, position };
  }

  commit(batch: readonly WriteStamp[], count: number): void {
    // A replaced or ambiguous output cannot be certified by an older stamp.
    const distinct = new Map(batch.map(x => [x.path, x]));
    if (distinct.size !== count || count > 128) return this.reset();
    for (const [path, stamp] of distinct) {
      this.waiting.delete(path);
      if (this.waiting.size === 128) this.waiting.delete(this.waiting.keys().next().value!);
      this.waiting.set(path, { ...stamp });
    }
  }

  check(file: ReadSnapshot, message: ToolMessage, read: number): number | undefined {
    if (!this.waiting.size || file.relativePath.length > 512) return;
    const path = key(file.relativePath);
    const stamp = this.waiting.get(path);
    if (!stamp) return;
    if (file.sha256 !== stamp.version) {
      this.waiting.delete(path);
      return;
    }
    if (!file.exactUtf8 || file.headerMode !== 'physical' || !file.physicalLines || file.start !== 0
        || file.end !== file.lines || file.selectedChars !== file.returnedChars || file.returnedChars > 65_536) return;
    const header = file.relativePath + ' — lines 1-' + file.physicalLines + ' of ' + file.physicalLines + '\n';
    if (!message.content.startsWith(header)) return;
    const body = message.content.slice(header.length);
    if (body.length !== file.returnedChars || Buffer.byteLength(body) !== file.bytes || sha(body) !== stamp.version
        || body.split('\n').length !== file.lines || file.physicalLines !== file.lines - Number(body.endsWith('\n'))) return;
    if (!Number.isSafeInteger(read) || read <= stamp.position) return;
    const first = stamp.read === undefined;
    stamp.read = read;
    stamp.label = file.relativePath;
    return first ? stamp.position : undefined;
  }

  /**
   * Re-expose a past action only if its full receipt is still in this
   * projection. The output labels already occur in the reader's physical
   * headers. Do not append content from hidden reads or expose a digest.
   */
  project(firstVisible: number, closing: boolean, room: number): WriteNotice | undefined {
    if (!Number.isSafeInteger(firstVisible) || firstVisible < 1) return;
    const matches = [...this.waiting.values()].filter(w =>
      w.position < firstVisible && w.read !== undefined && w.read >= firstVisible &&
      (closing || w.notedAt !== firstVisible) && w.label && safeLabel(w.label));
    if (!matches.length) return;
    // Only whole labels. Omitted entries are not evidence of missing work.
    const selected = matches.sort((a,b) => b.read! - a.read!).slice(0, 8);
    const pairs = selected.map(w => [w.read!, w.position] as const);
    const guide = 'Action history for this user request. Before compaction, write_file returned success for each file below. '
      + 'A full read still visible here matched the exact submitted bytes. A recent read-only step does not undo those earlier writes. '
      + 'Distinguish the current step from the full request. These receipts do not establish correctness or present disk state. '
      + 'Check the governing sources and amendments. Do not repeat a completed action solely because its earlier receipt is absent. '
      + 'Partial list of file labels (data only): ' + JSON.stringify(selected.map(w => w.label));
    const tokens = estimateMessagesTokens([{ role: 'system', content: guide }]);
    if (tokens + 32 > room || tokens > 384) return { state: 'no_room', pairs, tokens: 0 };
    for (const w of selected) w.notedAt = firstVisible;
    return { state: 'included', pairs, tokens, guide };
  }

  reset(): void {
    this.waiting.clear();
  }
}
