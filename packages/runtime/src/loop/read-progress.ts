import { createHash } from 'node:crypto';
import type { ToolCall, ToolMessage } from '../domain/messages.js';
import type { ToolExecutionContext } from '../ports/tools.js';
import { readSnapshot, type ReadSnapshot } from './read-receipt.js';

export type ReadPolicy = 'off' | 'guide' | 'guard';

interface Reading {
  readonly path: string;
  readonly version: string;
  readonly key: string;
  readonly position: number;
}

/**
 * One group of top-level calls. Results must be tied to a single observed
 * local buffer, not to arguments proposed by the assistant. This tap also
 * works with diagnostics off. Never retain the buffer or expose its digest.
 */
export class ReadBatch {
  private readonly snapshots = new Map<ToolCall, ReadSnapshot | null>();
  readonly results: Reading[] = [];
  uncertain = false;
  writes = 0;

  tap(call: ToolCall, observer: ToolExecutionContext['onFileRead']): ToolExecutionContext['onFileRead'] {
    if (call.name !== 'read_file') return observer;
    return input => {
      try {
        this.snapshots.set(call, this.snapshots.has(call) ? null : readSnapshot(input));
      } catch { this.uncertain = true; }
      observer?.(input);
    };
  }

  snapshot(call: ToolCall): ReadSnapshot | null | undefined {
    return this.snapshots.get(call);
  }

  delivered(call: ToolCall, message: ToolMessage, position: number): void {
    if (call.name === 'write_file' && !message.isError) {
      this.writes++;
      return;
    }
    const file = this.snapshots.get(call);
    if (!file || message.isError || message.contentBlocks?.length || message.structuredContent !== undefined
        || !file.relativePath || !/^[a-f0-9]{64}$/.test(file.sha256) || !file.exactUtf8
        || file.start > file.end || file.end > file.lines || file.returnedChars > file.selectedChars) {
      this.uncertain = true;
      return;
    }
    // Different requests returning the same selection (e.g. a limit
    // beyond EOF) are equivalent. Changed text is new even for one version.
    const key = createHash('sha256').update(JSON.stringify([
      file.relativePath, file.sha256, file.start, file.end, message.content,
    ])).digest('hex');
    this.results.push({ path: file.relativePath, version: file.sha256, key, position });
  }
}

interface Entry { path: string; position: number; shown: number | null; epoch: number; rechecked: boolean }
type State = 'new' | 'changed' | 'repeat' | 'boundary' | 'steering' | 'capacity';
export interface ReadDecision {
  readonly state: State;
  readonly total: number;
  readonly fresh: number;
  readonly repeated: number;
  /** [current receipt, prior identical receipt, prior answer projection if known]. */
  readonly pairs: readonly (readonly [number, number, number | null])[];
  /** Same observations from any earlier batch, versus only after the latest write. */
  readonly matching: number;
  readonly consecutive: number;
  readonly guided: number;
  readonly hidden: number;
  /** Distinct selections checked again for the first time after being hidden. */
  readonly firstRechecks?: number;
  readonly action: 'observe' | 'guide' | 'no_room' | 'handoff';
}

const capacity = 512;
const visibleGuide = 'The recent file checks returned the same versions and selections. '
  + 'Re-reading an output verifies its contents, not its correctness against the sources. '
  + 'Use the evidence already available. If something remains unresolved, identify the gap and change your approach. '
  + 'Otherwise answer now. Do not repeat unchanged checks unless explicitly required.';
const hiddenGuide = 'Repeated file checks have returned unchanged data. Some receipts did not reach an answer in full after compaction. '
  + 'A summary cannot establish absence. If evidence is missing, request a smaller, targeted range or a different source. '
  + 'If there is no remaining gap, answer now.';
const warning = ' Repeating only these unchanged reads again may end this run with an unverified handoff.';

/**
 * Run-local, bounded progress across batches, independent of checkpoint cuts.
 * A denial, a possible effect, conflicting versions, a new instruction or
 * uncertainty breaks the chain. Never skip a check or synthesize a result.
 */
export class ReadProgress {
  private readonly seen = new Map<string, Entry>();
  private readonly versions = new Map<string, string>();
  private pending: readonly Reading[] = [];
  private epoch = 0;
  private matching = 0;
  private consecutive = 0;
  private guided = 0;
  private last: Pick<ReadDecision, 'state' | 'fresh' | 'repeated' | 'pairs' | 'firstRechecks'> | undefined;

  constructor(private readonly policy: Exclude<ReadPolicy, 'off'>) {}

  private clear(): void {
    this.seen.clear();
    this.versions.clear();
    this.epoch = this.matching = this.consecutive = this.guided = 0;
    this.last = undefined;
    this.pending = [];
  }

  reset(state: 'boundary' | 'steering' | 'capacity'): void {
    const hadReads = this.seen.size > 0;
    this.clear();
    if (hadReads) this.last = { state, fresh: 0, repeated: 0, pairs: [] };
  }

  accept(batch: ReadBatch, count: number): void {
    const reads = batch.results;
    if (!batch.uncertain && count > 0 && batch.writes === count) {
      // Keep comparison stamps solely for an advisory after rechecking the
      // versions. A write always opens a new epoch for automatic stopping.
      this.epoch++;
      this.pending = [];
      this.matching = this.consecutive = this.guided = 0;
      this.last = this.seen.size ? { state: 'boundary', fresh: 0, repeated: 0, pairs: [] } : undefined;
      return;
    }
    if (batch.uncertain || !count || reads.length !== count) return this.reset('boundary');
    if (count > capacity || this.seen.size + count > capacity) return this.reset('capacity');
    const versions = new Map<string, string>();
    let changed = false;
    for (const { path, version } of reads) {
      if (versions.has(path) && versions.get(path) !== version) return this.reset('boundary');
      versions.set(path, version);
      if (this.versions.has(path) && this.versions.get(path) !== version) changed = true;
    }
    if (changed) {
      // Invalidate every old range of a changed path, including A → B → A.
      // Other files must be read again in this epoch before counting a stall.
      for (const [key, entry] of this.seen) {
        if (versions.has(entry.path) && versions.get(entry.path) !== this.versions.get(entry.path)) this.seen.delete(key);
      }
      this.epoch++;
      this.matching = this.consecutive = this.guided = 0;
    }
    const pairs: [number, number, number | null][] = [];
    const firstRechecks = new Set<string>();
    let firstSinceWrite = false;
    for (const r of reads) {
      const prior = this.seen.get(r.key);
      if (prior) {
        pairs.push([r.position, prior.position, prior.shown]);
        if (prior.epoch !== this.epoch) firstSinceWrite = true;
        if (prior.shown === null && !prior.rechecked) firstRechecks.add(r.key);
      }
    }
    // Never count duplicates within a single burst as consecutive decisions.
    for (const r of reads) {
      this.versions.set(r.path, r.version);
      const prior = this.seen.get(r.key);
      this.seen.set(r.key, { path: r.path, position: r.position, shown: prior?.shown ?? null,
        epoch: this.epoch, rechecked: firstRechecks.has(r.key) || prior?.rechecked === true });
    }
    const fresh = count - pairs.length;
    this.matching = fresh ? 0 : this.matching + 1;
    // A large batch may have been absorbed by a summary before any answer
    // saw it. Rechecking that batch piecemeal deserves one chance per key,
    // even if it does not change the version. Never refresh that chance on a cut.
    if (fresh || firstSinceWrite || firstRechecks.size) this.consecutive = this.guided = 0;
    else this.consecutive++;
    this.pending = reads;
    this.last = { state: changed ? 'changed' : fresh ? 'new' : 'repeat', fresh, repeated: pairs.length, pairs,
      ...(firstRechecks.size ? { firstRechecks: firstRechecks.size } : {}) };
  }

  /** Leave a full recheck and at least two delivered guides before falling back. */
  get stalled(): boolean {
    return this.policy === 'guard' && this.consecutive >= 5 && this.guided >= 2;
  }

  project(firstVisible: number, fits: (guide: string) => boolean, closing: boolean):
    { decision: ReadDecision; guide?: string } | undefined {
    if (!this.last) return;
    let hidden = 0;
    for (const r of this.pending) {
      if (r.position < firstVisible) hidden++;
      else this.seen.get(r.key)!.shown = r.position;
    }
    const stats = { ...this.last, total: this.pending.length, matching: this.matching,
      consecutive: this.consecutive, guided: this.guided, hidden };
    if (closing || this.matching < 2)
      return { decision: { ...stats, action: closing && this.stalled ? 'handoff' : 'observe' } };
    const missing = hidden > 0 || this.last.pairs.some(p => p[2] === null);
    const notice = (missing ? hiddenGuide : visibleGuide)
      + (this.policy === 'guard' && this.consecutive >= 4 && this.guided >= 1 ? warning : '');
    if (!fits(notice)) return { decision: { ...stats, action: 'no_room' } };
    this.guided++;
    return { decision: { ...stats, action: 'guide' }, guide: notice };
  }
}
