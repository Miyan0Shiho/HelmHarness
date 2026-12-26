import { createHash } from 'node:crypto';
import { sep } from 'node:path';
import type { JsonValue } from '../domain/json.js';
import type { ToolCall, ToolMessage } from '../domain/messages.js';
import type { ReadSnapshot } from './read-receipt.js';

interface Stamp {
  readonly path: string;
  readonly version: string;
}
export interface WriteStamp extends Stamp { readonly position: number }

const sha = (content: string) => createHash('sha256').update(content).digest('hex');
const key = (path: string) => path.split(sep).join('/').replace(/^\.\//, '');

/**
 * Advisory only. A matching full receipt corroborates a reported write's
 * bytes. It cannot prove causality, applicability or semantic correctness.
 * Retain no text and do not initiate file reads, approvals or model calls.
 */
export class WriteChecks {
  private readonly submitted = new WeakMap<ToolCall, Stamp>();
  private readonly waiting = new Map<string, WriteStamp>();

  start(call: ToolCall, input: JsonValue): void {
    if (call.name !== 'write_file' || !input || typeof input !== 'object' || Array.isArray(input)) return;
    const { path, content } = input as Record<string, unknown>;
    if (typeof path !== 'string' || !path || path.length > 512 || typeof content !== 'string'
        || !content || content.length > 65_536 || /[\0\r\n]/.test(path)) return;
    const name = key(path);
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
      this.waiting.set(path, stamp);
    }
  }

  check(file: ReadSnapshot, message: ToolMessage): number | undefined {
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
    this.waiting.delete(path);
    return stamp.position;
  }

  reset(): void {
    this.waiting.clear();
  }
}
