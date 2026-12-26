/** Only approved, validated metadata reaches this codec. Each record must be
 * readable without the previous turn, even after eviction or cross-run selection. */
import { createHash } from 'node:crypto';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import type { TraceKind, TraceRow } from '@helmharness/contracts';

export const maxRowBytes = 512 * 1024;
const packable = new Set<TraceKind>(['model.requested', 'transport.dispatched', 'transport.forwarded']);
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

function plain(payload: string | Buffer, bytes: number) {
  return { payload: typeof payload === 'string' ? payload : payload.toString('utf8'), bytes, packed: null };
}

export function packRow(kind: TraceKind, step: number | null, payload: string | Buffer, bytes: number) {
  if (!packable.has(kind) || bytes < 8192 || bytes > maxRowBytes) return plain(payload, bytes);
  // Storage stays independent from capture policy. A codec failure must not
  // cause the request boundary to be dropped.
  try {
    // Quality 1 retains independent Brotli frames and cuts synchronous encode
    // time for long manifests. Keep the original window and bounded decoder.
    const packed = brotliCompressSync(payload, {
      params: { [constants.BROTLI_PARAM_QUALITY]: 1, [constants.BROTLI_PARAM_LGWIN]: 19 },
    });
    const stub = JSON.stringify({ encoding: 'br1', step, expanded: bytes, digest: sha(payload) });
    const size = Buffer.byteLength(stub) + packed.byteLength;
    if (size < bytes) return { payload: stub, bytes: size, packed };
  } catch { /* Use the normal row. */ }
  return plain(payload, bytes);
}

interface Header { encoding: 'br1'; step: number | null; expanded: number; digest: string }
export function decodeRow(payload: string, bytes: number, get: () => Buffer | undefined) {
  const row = JSON.parse(payload) as TraceRow | Header;
  if (!('encoding' in row)) return { row, expanded: bytes };
  if (row.encoding !== 'br1' || !Number.isSafeInteger(row.expanded) || row.expanded <= 0 || row.expanded > maxRowBytes) {
    throw new Error('Invalid compressed row header');
  }
  const packed = get();
  if (!packed || packed.length + Buffer.byteLength(payload) !== bytes || bytes >= row.expanded) {
    throw new Error('Missing compressed row');
  }
  const body = brotliDecompressSync(packed, { maxOutputLength: row.expanded });
  if (body.byteLength !== row.expanded || sha(body) !== row.digest) throw new Error('Damaged compressed row');
  const value = JSON.parse(body.toString('utf8')) as TraceRow;
  if (value.step !== row.step || !packable.has(value.kind)) throw new Error('Invalid compressed row');
  return { row: value, expanded: row.expanded };
}
