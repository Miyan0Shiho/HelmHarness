import type { TraceField, TraceFields, TraceKind, TraceRow } from '@helmharness/contracts';
import type { EvidenceEncoder } from '@helmharness/runtime';
import { checkFields, fingerprint } from './trace-policy.ts';

interface Chunk {
  readonly key: string;
  readonly rows: readonly TraceFields[];
  readonly encoded: Buffer;
}

function freeze(value: TraceField): void {
  if (!value || typeof value !== 'object') return;
  for (const child of Object.values(value)) freeze(child);
  Object.freeze(value);
}

/** Owned by a single live session identity. Never memoize reviewed evidence,
 * original text, rendering callbacks or unverified objects. Only immutable,
 * detached descriptors are eligible for reuse at their original depth. */
export class MessageMemo {
  readonly #chunks = new Map<string, Chunk>();
  readonly checked = new WeakSet<object>();

  #observedForward = false;
  #wire: { tag: string; fields: TraceFields } | undefined;
  #prefix: { start: number; end: number; tag: string; rows: readonly TraceFields[] } | undefined;
  #retryAfter = 0;

  #transportPrefix(key: Buffer): EvidenceEncoder['metadataPrefix'] {
    // Rapidly changing fronts should pay for the ordinary projection only.
    // This defers a cache probe, never a projection, event or commit.
    if (this.#retryAfter) { this.#retryAfter--; return; }
    const previous = this.#prefix;
    const tag = (digest: string) => fingerprint(key, 'prefix\0' + digest);
    let matched = false;
    return {
      start: previous?.start ?? 0, end: previous?.end ?? 0,
      read: digest => {
        if (!previous || this.#prefix !== previous || previous.tag !== tag(digest)) return;
        matched = true;
        return previous.rows;
      },
      offer: (rows, identify) => {
        if (previous && !matched) {
          this.#prefix = undefined;
          this.#retryAfter = 16;
          return;
        }
        if (!Array.isArray(rows) || !rows.length || rows.length > 2048 || rows.length % 32) return;
        // Own the array, keeping only the exact objects detached and checked
        // by this transport's chunk encoder at these positions.
        const owned: TraceFields[] = [];
        for (let i = 0; i < rows.length; i += 32) {
          const chunk = this.#chunks.get('transport/' + i);
          if (!chunk || !chunk.rows.every((row, j) => row === rows[i + j])) return;
          owned.push(...chunk.rows);
        }
        // Ineligible blocks (e.g. attachments) never trigger an extra parse.
        const identity = identify();
        if (!identity) { this.#retryAfter = 16; return; }
        const { start, end, digest } = identity;
        if (!Number.isInteger(start) || !Number.isInteger(end) || start <= 0 || start >= end || end > 1024 * 1024) return;
        this.#prefix = { start, end, tag: tag(digest), rows: Object.freeze(owned) };
      },
    };
  }

  // Reuse already detached, validated chunks. Copy only the wrapper, tools and
  // unshared tail. Never retain arbitrary callback objects, even if frozen.
  #snapshot(fields: TraceFields): TraceFields | undefined {
    const messages = fields['messages'];
    if (fields['format'] !== 'chat_completions' || !Array.isArray(messages) || messages.length > 2048) return;
    const prefix: TraceFields[] = [];
    for (const row of messages) {
      if (!row || typeof row !== 'object' || !this.checked.has(row)) break;
      prefix.push(row);
    }
    if (!prefix.length) return;
    const rest = { ...fields, messages: messages.slice(prefix.length) };
    const refs = new Set<string>();
    checkFields(rest, refs);
    if (refs.size) return;
    const body = JSON.stringify(rest);
    if (Buffer.byteLength(body) > 65536) return;
    const copy = JSON.parse(body) as TraceFields;
    checkFields(copy, refs);
    if (refs.size) return;
    freeze(copy);
    const tail = copy['messages'] as readonly TraceFields[];
    return Object.freeze({ ...copy, messages: Object.freeze(prefix.concat(tail)) });
  }

  // Reuse the serialized form of exactly the frozen rows that were checked.
  // Reordered or replaced rows fall back to ordinary serialization. Every
  // stored row remains a complete, independently verifiable JSON object.
  serialize(row: Omit<TraceRow, 'traceSeq'>): Buffer | undefined {
    const field = Object.getOwnPropertyDescriptor(row.fields, 'messages');
    const messages: unknown = field?.value;
    if (!field?.enumerable || !Array.isArray(messages) || messages.length < 32 ||
        Object.getPrototypeOf(messages) !== Array.prototype || Object.hasOwn(messages, 'toJSON')) return;
    const source = row.kind === 'model.requested' ? 'request/' : 'transport/';
    const list: Buffer[] = [];
    let offset = 0;
    while (offset + 32 <= messages.length) {
      const chunk = this.#chunks.get(source + offset);
      if (!chunk || !chunk.rows.every((item, i) => messages[offset + i] === item)) break;
      offset += 32;
      // Each fragment has a trailing comma for the following chunk or tail.
      list.push(offset === messages.length ? chunk.encoded.subarray(0, -1) : chunk.encoded);
    }
    if (!offset) return;
    const envelope = JSON.stringify({ ...row, fields: { ...row.fields, messages: null } });
    const marker = '"messages":null';
    const pos = envelope.indexOf(marker);
    if (pos < 0 || pos !== envelope.lastIndexOf(marker)) return;
    const prefix = envelope.slice(0, pos) + '"messages":[';
    const suffix = envelope.slice(pos + marker.length);
    const tail = JSON.stringify(Array.prototype.slice.call(messages, offset)).slice(1);
    return Buffer.concat([Buffer.from(prefix), ...list, Buffer.from(tail + suffix)]);
  }

  attach(encoder: EvidenceEncoder, key: Buffer, event: TraceKind, dispatchId?: string): EvidenceEncoder {
    // Most direct providers never call forwarded(). Avoid the extra digest
    // and snapshot until this session has used such a transport.
    const reuseWire = dispatchId && this.#observedForward && event !== 'model.requested';
    if (event === 'transport.forwarded') this.#observedForward = true;
    if (event === 'transport.dispatched') this.#wire = undefined;
    const metadataWire: EvidenceEncoder['metadataWire'] = (digest, render) => {
      const tag = fingerprint(key, 'wire\0' + dispatchId + '\0' + digest);
      if (event === 'transport.forwarded') {
        const hit = this.#wire;
        this.#wire = undefined;
        if (hit?.tag === tag) return hit.fields;
      }
      const direct = render();
      if (event === 'transport.dispatched') {
        try {
          const fields = this.#snapshot(direct);
          if (fields) this.#wire = { tag, fields };
        } catch { /* The normal event policy still checks the original fields. */ }
      }
      return direct;
    };
    const metadataChunk: EvidenceEncoder['metadataChunk'] = (kind, offset, material, render) => {
      if (!Number.isInteger(offset) || offset < 0 || offset >= 2048 || offset % 32 ||
          (kind !== 'request' && kind !== 'transport') || material.length > 65536) return render();
      const slot = kind + '/' + offset;
      const tag = fingerprint(key, 'metadata\0' + slot + '\0' + material);
      const hit = this.#chunks.get(slot);
      if (hit?.key === tag) return hit.rows;
      const direct = render();
      if (direct.length !== 32) return direct;
      const refs = new Set<string>();
      checkFields(direct, refs, 1);
      if (refs.size) return direct;
      const body = JSON.stringify(direct);
      if (Buffer.byteLength(body) > 16384) return direct;
      const rows: readonly TraceFields[] = JSON.parse(body);
      checkFields(rows, refs, 1);
      if (refs.size) return direct;
      freeze(rows);
      for (const row of rows) this.checked.add(row);
      if (kind === 'transport' && this.#prefix && offset < this.#prefix.rows.length) this.#prefix = undefined;
      this.#chunks.set(slot, { key: tag, rows, encoded: Buffer.from(body.slice(1, -1) + ',') });
      return rows;
    };
    const metadataPrefix = event === 'transport.dispatched' ? this.#transportPrefix(key) : undefined;
    return { ...encoder, ...(reuseWire ? { metadataWire } : {}), metadataChunk, ...(metadataPrefix ? { metadataPrefix } : {}) };
  }
}
