import { createHash } from 'node:crypto';
import type { JsonValue } from '../domain/json.js';
import { WriteChecks, type WriteStamp } from './write-checks.js';
import type { ToolCall, ToolMessage } from '../domain/messages.js';
import type { PreparedToolCall, ToolExecutionContext } from '../ports/tools.js';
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
  failedReads = 0;
  readonly saved: WriteStamp[] = [];
  readonly readbacks: [number, number][] = [];

  constructor(private readonly checks?: WriteChecks) {}

  executing(call: ToolCall, effectiveInput: JsonValue, adapter?: PreparedToolCall): void {
    try { this.checks?.start(call, effectiveInput, adapter?.backslashSeparates === true); }
    catch { this.uncertain = true; }
  }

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
      const stamp = this.checks?.saved(call, position);
      if (stamp) this.saved.push(stamp);
      return;
    }
    if (call.name === 'read_file' && message.isError) this.failedReads++;
    const file = this.snapshots.get(call);
    if (!file || message.isError || message.contentBlocks?.length || message.structuredContent !== undefined
        || !file.relativePath || !/^[a-f0-9]{64}$/.test(file.sha256) || !file.exactUtf8
        || file.start > file.end || file.end > file.lines || file.returnedChars > file.selectedChars) {
      this.uncertain = true;
      return;
    }
    const earlier = this.checks?.check(file, message, position);
    if (earlier !== undefined) this.readbacks.push([position, earlier]);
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
  readonly policy: Exclude<ReadPolicy,'off'>;
  /** Reopened selections, counted once per key, even with sibling duplicates. */
  readonly afterChange?: 'write' | 'version';
  readonly reopened?: number;
  /** Why a guide was selected, including a guide omitted for lack of space. */
  readonly advice?: 'failures' | 'verify' | 'hidden' | 'visible';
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
  /** Failures in consecutive read groups. Never count these as identical observations. */
  readonly failedReads?: number;
  readonly recentFailures?: number;
  /** [whole read receipt, matching successful write receipt]. No names or digest values. */
  readonly readbacks?: readonly (readonly [number, number])[];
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
const unavailableGuide = 'Multiple read attempts failed. Check the instructions, available context and existing receipts first. '
  + 'Use only authorized paths established by the task, tool schema or actual observations. Do not guess filenames, '
  + 'search for private configuration or work around a denial. If a necessary source is unavailable, identify that gap.';
const verifyGuide = 'A full read matched the bytes submitted in an earlier successful write. '
  + 'Before reporting correctness, independently check the conclusions against original inputs and user requirements. '
  + 'Recompute derived values, resolve conflicting records and verify field assignments. '
  + 'Respect any restrictions on edits. If verification is incomplete, say what remains uncertain.';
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
  private boundary: 'write' | 'version' = 'write';
  private matching = 0;
  private consecutive = 0;
  private guided = 0;
  private last: Pick<ReadDecision, 'state' | 'fresh' | 'repeated' | 'pairs' | 'firstRechecks'
    | 'failedReads' | 'recentFailures' | 'readbacks' | 'afterChange' | 'reopened'> | undefined;
  private readonly checks: WriteChecks | undefined;

  constructor(private readonly policy: Exclude<ReadPolicy, 'off'>, contextual = true) {
    if (contextual) this.checks = new WriteChecks();
  }

  batch(): ReadBatch { return new ReadBatch(this.checks); }

  writeNotice(firstVisible: number, closing: boolean, room: number) {
    return this.checks?.project(firstVisible, closing, room);
  }

  private clear(): void {
    this.seen.clear();
    this.versions.clear();
    this.checks?.reset();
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
    if (this.checks && batch.failedReads && reads.length + batch.failedReads === count) {
      const recentFailures = batch.failedReads + (this.last?.recentFailures ?? 0);
      this.clear();
      this.last = { state: 'boundary', fresh: 0, repeated: 0, pairs: [],
        failedReads: batch.failedReads, recentFailures };
      return;
    }
    if (!batch.uncertain && count > 0 && batch.writes === count) {
      this.checks?.commit(batch.saved, count);
      // Keep comparison stamps solely for an advisory after rechecking the
      // versions. A write always opens a new epoch for automatic stopping.
      this.epoch++;
      this.boundary = 'write';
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
      this.boundary = 'version';
      this.matching = this.consecutive = this.guided = 0;
    }
    const pairs: [number, number, number | null][] = [];
    const firstRechecks = new Set<string>();
    const reopened = new Set<string>();
    for (const r of reads) {
      const prior = this.seen.get(r.key);
      if (prior) {
        pairs.push([r.position, prior.position, prior.shown]);
        if (prior.epoch !== this.epoch) reopened.add(r.key);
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
    if (fresh || reopened.size || firstRechecks.size) this.consecutive = this.guided = 0;
    else this.consecutive++;
    this.pending = reads;
    this.last = { state: changed ? 'changed' : fresh ? 'new' : 'repeat', fresh, repeated: pairs.length, pairs,
      ...(reopened.size ? { afterChange: this.boundary, reopened: reopened.size } : {}),
      ...(batch.readbacks.length ? { readbacks: batch.readbacks.slice(0, 32) } : {}),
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
    const stats = { ...this.last, policy: this.policy, total: this.pending.length, matching: this.matching,
      consecutive: this.consecutive, guided: this.guided, hidden };
    // Evidence reminders do not add to the number of delivered stall warnings.
    const failed = (this.last.recentFailures ?? 0) >= 2;
    const hint = failed ? unavailableGuide : this.last.readbacks?.length ? verifyGuide : null;
    if (!closing && hint && this.consecutive < 2) {
      const advice = failed ? 'failures' : 'verify';
      if (!fits(hint)) return { decision: { ...stats, action: 'no_room', advice } };
      return { decision: { ...stats, action: 'guide', advice }, guide: hint };
    }
    if (closing || this.matching < 2)
      return { decision: { ...stats, action: closing && this.stalled ? 'handoff' : 'observe' } };
    const missing = hidden > 0 || this.last.pairs.some(p => p[2] === null);
    const advice = missing ? 'hidden' : 'visible';
    const notice = (missing ? hiddenGuide : visibleGuide)
      + (this.policy === 'guard' && this.consecutive >= 4 && this.guided >= 1 ? warning : '');
    if (!fits(notice)) return { decision: { ...stats, action: 'no_room', advice } };
    this.guided++;
    return { decision: { ...stats, action: 'guide', advice }, guide: notice };
  }
}
