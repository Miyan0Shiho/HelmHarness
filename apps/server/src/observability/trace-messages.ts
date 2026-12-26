import type { TraceField, TraceFields, TraceKind } from '@helmharness/contracts';
import type { EvidenceEncoder } from '@helmharness/runtime';
import { checkFields, fingerprint } from './trace-policy.ts';

interface Chunk {
  readonly key: string;
  readonly rows: readonly TraceFields[];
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
      this.#chunks.set(slot, { key: tag, rows });
      return rows;
    };
    return { ...encoder, ...(reuseWire ? { metadataWire } : {}), metadataChunk };
  }
}
