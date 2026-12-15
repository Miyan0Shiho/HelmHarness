import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BlobRef } from '@helmharness/contracts';

const BLOB_ID_PATTERN = /^[a-f0-9]{64}$/;
const ALLOWED_BLOB_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/pdf',
  'text/plain',
]);

export interface StoredBlob {
  readonly blobId: string;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly path: string;
}

/**
 * Content-addressed binary blob store for large tool outputs / screenshots so SSE streams
 * transmit lightweight URL references instead of multi-megabyte inline base64 payloads.
 */
export class BlobStore {
  readonly #dir: string;

  constructor(dataDir: string) {
    this.#dir = join(dataDir, 'blobs');
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
  }

  put(bytes: Buffer, mimeType: string): BlobRef {
    const normalizedMime = ALLOWED_BLOB_MIMES.has(mimeType) ? mimeType : 'application/octet-stream';
    const blobId = createHash('sha256').update(bytes).digest('hex');
    const dataPath = join(this.#dir, `${blobId}.bin`);
    const metaPath = join(this.#dir, `${blobId}.json`);
    if (!existsSync(dataPath)) {
      const tmp = `${dataPath}.tmp-${process.pid}-${Date.now()}`;
      writeFileSync(tmp, bytes, { mode: 0o600 });
      renameSync(tmp, dataPath);
    }
    if (!existsSync(metaPath)) {
      const tmp = `${metaPath}.tmp-${process.pid}-${Date.now()}`;
      writeFileSync(tmp, JSON.stringify({ mimeType: normalizedMime, byteLength: bytes.byteLength }), { mode: 0o600 });
      renameSync(tmp, metaPath);
    }
    return {
      blobId,
      mimeType: normalizedMime,
      byteLength: bytes.byteLength,
      url: `/api/blobs/${blobId}`,
    };
  }

  putBase64(dataBase64: string, mimeType: string): BlobRef {
    return this.put(Buffer.from(dataBase64, 'base64'), mimeType);
  }

  get(blobId: string): StoredBlob | null {
    if (!BLOB_ID_PATTERN.test(blobId)) return null;
    const dataPath = join(this.#dir, `${blobId}.bin`);
    const metaPath = join(this.#dir, `${blobId}.json`);
    if (!existsSync(dataPath) || !existsSync(metaPath)) return null;
    try {
      const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { mimeType?: string; byteLength?: number };
      const mimeType = typeof meta.mimeType === 'string' && ALLOWED_BLOB_MIMES.has(meta.mimeType)
        ? meta.mimeType
        : 'application/octet-stream';
      const byteLength = typeof meta.byteLength === 'number' ? meta.byteLength : 0;
      return { blobId, mimeType, byteLength, path: dataPath };
    } catch {
      return null;
    }
  }

  delete(blobId: string): boolean {
    if (!BLOB_ID_PATTERN.test(blobId)) return false;
    let removed = false;
    for (const suffix of ['.bin', '.json']) {
      const target = join(this.#dir, `${blobId}${suffix}`);
      if (existsSync(target)) {
        try { unlinkSync(target); removed = true; } catch { /* ignore */ }
      }
    }
    return removed;
  }
}
