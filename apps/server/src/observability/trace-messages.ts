import type { TraceField, TraceFields } from '@helmharness/contracts';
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

  attach(encoder: EvidenceEncoder, key: Buffer): EvidenceEncoder {
    return { ...encoder, metadataChunk: (kind, offset, material, render) => {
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
    } };
  }
}
