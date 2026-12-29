import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import {
  EVIDENCE_LIMITS, isEvidencePath, type EvidenceMutation, type EvidenceView,
} from '@helmharness/contracts';
import { ReadIndex, type EvidenceSource, type HistoryMessage, type ReadEvidence } from '@helmharness/runtime';
import { ServiceFailure } from './service-contract.ts';
import { FileGrantPolicy } from './tools/file-grants.ts';
import { readFileSnapshot } from './tools/file-snapshot.ts';
import { PathGuard } from './tools/path-guard.ts';

interface Source {
  readonly path: string;
  readonly sha256: string;
  readonly identity: string;
  readonly receiptChars: number;
  stale: boolean;
  invalidated?: true;
}

interface EvidencePolicy {
  readonly reason: EvidenceView['reason'];
  readonly protectedPaths: readonly string[];
  readonly canRead: (path: string) => boolean;
  readonly wasEdited: (absolutePath: string) => boolean;
}

function denied(): never {
  throw new ServiceFailure('EVIDENCE_DENIED', 'This file cannot be used as a public original.', 403);
}

function conflict(): never {
  throw new ServiceFailure('EVIDENCE_CONFLICT', 'Refresh the source list and file preview before confirming.', 409);
}

function identity(file: string): string {
  const info = lstatSync(file, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n) denied();
  return [info.dev, info.ino, info.birthtimeNs, info.ctimeNs, info.mtimeNs, info.size].join('/');
}

/**
 * Process-local permission to reuse a verified receipt. Never persist a grant,
 * put it in the transcript, copy it on fork or send this verifier's file bytes
 * to the provider. The runtime still requires its own successful read_file.
 */
export class SessionEvidence implements ReadEvidence {
  readonly index: ReadIndex;
  readonly #id: string;
  readonly #cwd: string;
  readonly #policy: EvidencePolicy;
  readonly #sources = new Map<string, Source>();
  #revision: string = randomUUID();

  constructor(sessionId: string, cwd: string, policy: EvidencePolicy) {
    this.#id = sessionId;
    this.#cwd = cwd;
    this.#policy = policy;
    this.index = new ReadIndex(sessionId, this.#sources);
  }

  get active(): boolean { return this.#sources.size > 0; }
  get revision(): string { return this.#revision; }

  #resolve(path: string) {
    if (!isEvidencePath(path) || !this.#policy.canRead(path)) denied();
    const guard = new PathGuard(this.#cwd, this.#policy.protectedPaths);
    if (guard.workspace !== this.#cwd) denied();
    const files = new FileGrantPolicy({ read: [path], write: [] });
    const file = files.resolve(guard, 'read_file', path);
    if (this.#policy.wasEdited(file)) denied();
    return { file, files, guard };
  }

  #snapshot(path: string, sha256: string, expectedIdentity?: string): Source {
    let current;
    let stamp;
    try {
      const { file, files, guard } = this.#resolve(path);
      stamp = identity(file);
      if (expectedIdentity !== undefined && stamp !== expectedIdentity) denied();
      current = readFileSnapshot(file, EVIDENCE_LIMITS.bytes);
      if (files.resolve(guard, 'read_file', path) !== file || identity(file) !== stamp) denied();
    } catch { denied(); }
    // read_file selects LF-split positions. The trailing empty position after
    // a final newline must fit too for a byte-exact complete receipt.
    if (!current.size || current.content.includes(0) || !isUtf8(current.content)) denied();
    const text = current.content.toString('utf8');
    const lines = text.split('\n').length;
    if (lines > EVIDENCE_LIMITS.lines) denied();
    if (current.digest !== sha256) conflict();
    const n = lines - Number(text.endsWith('\n'));
    const receiptChars = (path + ' — lines 1-' + n + ' of ' + n + '\n').length + text.length;
    return { path, sha256, identity: stamp, receiptChars, stale: false };
  }

  #valid(source: Source): boolean {
    if (source.stale) return false;
    try {
      this.#snapshot(source.path, source.sha256, source.identity);
      return true;
    } catch { /* Fail closed without disclosing a path or a file error. */ }
    source.stale = true;
    this.index.forget(source.path);
    return false;
  }

  readonly authorize = ({ sessionId, path, sha256 }: EvidenceSource): boolean => {
    const source = this.#sources.get(path);
    return sessionId === this.#id && !!source && sha256 === source.sha256 && this.#valid(source);
  };

  /** The approval check is independent of the receipt index and transcript.
   * Never reopen a stale original for content or probe a withdrawn grant. A
   * second external edit can invalidate a warning via permitted metadata alone. */
  approvalState() {
    let changed = false;
    const stale = [];
    for (const [i, source] of [...this.#sources.values()].entries()) {
      const prior = source.stale;
      if (this.#valid(source)) continue;
      if (!prior) changed = true;
      let stamp = null;
      if (!source.invalidated) {
        try { stamp = identity(this.#resolve(source.path).file); }
        catch { /* Unknown, including denied paths. No content fallback. */ }
      }
      stale.push([i, stamp]);
    }
    return {
      valid: stale.length === 0, changed,
      fingerprint: createHash('sha256').update(JSON.stringify(stale)).digest('hex'),
    };
  }

  /** A provider change invalidates even a yet-unconfirmed preview in another window. */
  invalidate(): void {
    for (const source of this.#sources.values()) {
      source.stale = true;
      source.invalidated = true;
      this.index.forget(source.path);
    }
    this.#revision = randomUUID();
  }

  mutate(input: EvidenceMutation, busy: boolean): void {
    if (this.#policy.reason !== null) {
      throw new ServiceFailure('EVIDENCE_DISABLED', 'This service does not accept local source grants.', 403);
    }
    if (input.expectedRevision !== this.#revision) conflict();
    const { path, expectedVersion } = input;
    if (input.action === 'revoke') {
      // The original may have been removed, protected or replaced. Never
      // require access to the file, or an idle session, to revoke a grant.
      if (this.#sources.get(path)?.sha256 !== expectedVersion) conflict();
      this.#sources.delete(path);
    } else {
      if (busy) throw new ServiceFailure('SESSION_BUSY', 'Wait for the current operation to finish.', 409);
      if ([...this.#sources.keys()].some(p => p.toLowerCase() === path.toLowerCase())) conflict();
      if (this.#sources.size >= EVIDENCE_LIMITS.files) {
        throw new ServiceFailure('EVIDENCE_LIMIT', 'The session source limit has been reached.', 409);
      }
      const next = this.#snapshot(path, expectedVersion);
      // The read index fails the entire projection closed on overflow.
      // Never let a new selection silently evict all previously usable originals.
      let total = next.receiptChars;
      for (const current of this.#sources.values()) total += current.receiptChars;
      if (total > ReadIndex.maxContentChars) {
        throw new ServiceFailure('EVIDENCE_LIMIT', 'The selected sources exceed the shared receipt limit.', 409);
      }
      this.#sources.set(path, next);
    }
    // A read in the host index from before the user's decision is insufficient.
    this.index.forget(path);
    this.#revision = randomUUID();
  }

  view(history: readonly HistoryMessage[]): EvidenceView {
    const reason = this.#policy.reason;
    const grants = [...this.#sources.values()];
    for (const source of grants) this.#valid(source);
    const ready = new Set(this.index.available(this.#id, history, stamp => {
      const source = this.#sources.get(stamp.path);
      return !!source && !source.stale && source.sha256 === stamp.sha256;
    }).map(source => source.path));
    return {
      sessionId: this.#id, enabled: reason === null, reason, revision: this.#revision,
      sources: grants.map(({ path, sha256, stale }) => ({
        path, sha256, status: stale ? 'stale' : ready.has(path) ? 'ready' : 'waiting',
      })),
    };
  }
}
