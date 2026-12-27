import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { writeAtomicFile } from '../atomic-file.ts';
import { z } from 'zod';
import { git, repositoryRoot, resolveCommit, WorkflowError } from './git.ts';

const RecordSchema = z.object({
  id: z.string().uuid(), path: z.string(), repositoryRoot: z.string(), branch: z.string(),
  baseCommit: z.string().regex(/^[a-f0-9]{40,64}$/u), sourceDirty: z.boolean(), createdAt: z.number().int().nonnegative(),
}).strict();
export type ManagedWorktree = z.infer<typeof RecordSchema>;
interface CheckoutStatus {
  readonly record: ManagedWorktree;
  readonly exists: boolean;
  readonly dirty: boolean;
  readonly ahead: number;
  readonly behind: number;
}
const CreateSchema = z.object({ cwd: z.string().min(1), from: z.string().min(1).optional(), name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,59}$/u).optional() }).strict();

async function statIfPresent(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

async function checkoutExists(record: ManagedWorktree): Promise<boolean> {
  const entry = await statIfPresent(record.path);
  if (entry === null) return false;
  if (!entry.isDirectory() || relative(await realpath(record.path), record.path) !== '' ||
      !(await statIfPresent(join(record.path, '.git')))?.isFile()) {
    throw new WorkflowError('WORKTREE_PATH_UNSAFE', 'Managed worktree path no longer identifies the owned checkout.');
  }
  return true;
}

/** A clean status alone is insufficient. The user may have switched or detached
 * HEAD. Match Git's registered path and branch before any automatic removal. */
async function registered(record: ManagedWorktree): Promise<boolean> {
  const entries = await git(['worktree', 'list', '--porcelain', '-z'], { cwd: record.repositoryRoot });
  for (const item of entries.split('\0\0')) {
    const [first, ...fields] = item.split('\0');
    if (!first?.startsWith('worktree ') || relative(first.slice(9), record.path) !== '') continue;
    if (!fields.includes('branch refs/heads/' + record.branch)) {
      throw new WorkflowError('WORKTREE_CHANGED', 'This checkout no longer uses its managed branch.');
    }
    return true;
  }
  return false;
}

async function dirtyCheckout(path: string): Promise<boolean> {
  // "git worktree remove" also removes ignored files. Include them in both
  // the public status and the last check before any non-forced removal.
  const result = await git(['status', '--porcelain=v1', '-z', '--untracked-files=normal',
    '--ignored=matching', '--ignore-submodules=none'], { cwd: path });
  if (result.length > 0) return true;
  // Git can deliberately omit tracked paths from status. Their contents
  // cannot be certified clean, so leave this checkout for manual review.
  const entries = await git(['ls-files', '-v', '-z'], { cwd: path });
  return /(?:^|\0)[a-zS] /u.test(entries);
}

async function removeCheckout(record: ManagedWorktree, force: boolean): Promise<void> {
  const exists = await checkoutExists(record);
  if (!await registered(record)) {
    if (!exists) return;
    throw new WorkflowError('WORKTREE_CHANGED', 'Git no longer recognizes this managed worktree.');
  }
  if (exists && !force && await dirtyCheckout(record.path)) {
    throw new WorkflowError('WORKTREE_DIRTY', 'Commit or preserve worktree changes before removing it.');
  }
  // Unregister a missing checkout by name, preserving unrelated registrations.
  await git(['worktree', 'remove', ...(force ? ['--force'] : []), '--', record.path], { cwd: record.repositoryRoot });
}

export class ManagedWorktrees {
  readonly root: string;
  #operations: Promise<unknown> = Promise.resolve();
  constructor({ root }: { readonly root: string }) { this.root = resolve(root); }

  async #locked<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#operations.then(operation, operation);
    this.#operations = run.catch(() => undefined);
    return run;
  }

  async #directory(): Promise<string> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    if ((await lstat(this.root)).isSymbolicLink()) throw new WorkflowError('WORKTREE_ROOT_UNSAFE', 'Managed worktree root cannot be a symlink.');
    return realpath(this.root);
  }

  async #records(): Promise<ManagedWorktree[]> {
    const root = await this.#directory();
    const path = join(root, 'worktrees.json');
    try {
      const manifest = await statIfPresent(path);
      if (manifest === null) return [];
      if (!manifest.isFile() || manifest.nlink !== 1) throw new Error('Unexpected manifest.');
      const records = z.array(RecordSchema).parse(JSON.parse(await readFile(path, 'utf8')));
      const ids = new Set<string>();
      for (const record of records) {
        if (ids.has(record.id) || record.path !== join(root, record.id) || !isAbsolute(record.repositoryRoot) ||
            !/^helm\/[a-z0-9][a-z0-9-]{0,59}-[a-f0-9]{8}$/u.test(record.branch) ||
            !record.branch.endsWith('-' + record.id.slice(0, 8))) throw new Error('Unexpected ownership.');
        ids.add(record.id);
      }
      return records;
    } catch {
      throw new WorkflowError('WORKTREE_METADATA_INVALID', 'Managed worktree metadata cannot be read safely.');
    }
  }

  async #save(records: readonly ManagedWorktree[]): Promise<void> {
    writeAtomicFile(join(await this.#directory(), 'worktrees.json'), JSON.stringify(records));
  }

  async list(): Promise<readonly ManagedWorktree[]> { return this.#locked(() => this.#records()); }

  async create(input: { readonly cwd: string; readonly from?: string; readonly name?: string }, signal?: AbortSignal): Promise<ManagedWorktree> {
    const request = CreateSchema.parse(input);
    return this.#locked(async () => {
      if (signal?.aborted) throw new WorkflowError('WORKTREE_CANCELLED', 'Worktree creation cancelled before admission.');
      const records = await this.#records();
      const root = await this.#directory();
      const repository = await repositoryRoot(request.cwd, signal);
      const baseCommit = await resolveCommit(repository, request.from ?? 'HEAD', signal);
      const sourceDirty = (await git(['status', '--porcelain=v1', '-z', '--untracked-files=normal'], { cwd: repository, ...(signal === undefined ? {} : { signal }) })).length > 0;
      const id = randomUUID();
      const name = request.name ?? 'task';
      const branch = 'helm/' + name + '-' + id.slice(0, 8);
      const path = join(root, id);
      // Resolve the requested commit in its source checkout but keep a
      // stable administration path when that checkout is itself managed.
      const parent = records.find(entry => relative(entry.path, repository) === '');
      const record: ManagedWorktree = { id, path, repositoryRoot: parent?.repositoryRoot ?? repository,
        branch, baseCommit, sourceDirty, createdAt: Date.now() };
      if (await statIfPresent(path)) throw new WorkflowError('WORKTREE_PATH_EXISTS', 'Allocated worktree path already exists.');
      let added = false;
      try {
        await git(['worktree', 'add', '-b', branch, '--', path, baseCommit], { cwd: repository, ...(signal === undefined ? {} : { signal }) });
        added = true;
        await this.#save([...records, record]);
        return record;
      } catch (error) {
        // Roll back only an add that reported success. The branch could have
        // existed before a failed add; an unconfirmed ref is never deleted.
        if (added) {
          try { await removeCheckout(record, false); }
          catch { /* Report the preserved path below. */ }
        }
        if (await statIfPresent(path)) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new WorkflowError('WORKTREE_RECOVERY_REQUIRED', 'Creation incomplete; inspect the preserved checkout at ' + path + '. ' + reason);
        }
        if (added) await git(['branch', '-d', '--', branch], { cwd: repository }).catch(() => undefined);
        throw error;
      }
    });
  }

  async statuses(): Promise<CheckoutStatus[]> {
    return this.#locked(async () => {
      const records = await this.#records();
      const result: CheckoutStatus[] = [];
      // Read the manifest once. Bound the number of simultaneous Git
      // processes independently of the number of managed worktrees.
      for (let i = 0; i < records.length; i += 4) {
        result.push(...await Promise.all(records.slice(i, i + 4).map(record => this.#inspect(record))));
      }
      return result;
    });
  }

  async status(id: string): Promise<CheckoutStatus> {
    z.string().uuid().parse(id);
    return this.#locked(async () => {
      const record = (await this.#records()).find(item => item.id === id);
      if (record === undefined) throw new WorkflowError('WORKTREE_NOT_FOUND', 'Only managed worktrees can be inspected.');
      return this.#inspect(record);
    });
  }

  async #inspect(record: ManagedWorktree): Promise<CheckoutStatus> {
    const exists = await checkoutExists(record);
    if (!exists) return { record, exists: false, dirty: false, ahead: 0, behind: 0 };
    const dirty = await dirtyCheckout(record.path);
    let ahead = 0;
    let behind = 0;
    try {
      const counts = (await git(['rev-list', '--left-right', '--count', `${record.baseCommit}...HEAD`], { cwd: record.path })).trim().split(/\s+/);
      behind = Number(counts[0] ?? 0) || 0;
      ahead = Number(counts[1] ?? 0) || 0;
    } catch { /* ignore */ }
    return { record, exists: true, dirty, ahead, behind };
  }

  async diff(id: string): Promise<{ readonly record: ManagedWorktree; readonly diff: string; readonly stat: string }> {
    z.string().uuid().parse(id);
    const records = await this.list();
    const record = records.find(item => item.id === id);
    if (record === undefined) throw new WorkflowError('WORKTREE_NOT_FOUND', 'Only managed worktrees can be inspected.');
    if (!await checkoutExists(record)) throw new WorkflowError('WORKTREE_NOT_FOUND', 'Managed checkout is missing.');
    const stat = await git(['diff', '--no-ext-diff', '--no-textconv', '--stat', record.baseCommit], { cwd: record.path });
    const diff = await git(['diff', '--no-ext-diff', '--no-textconv', record.baseCommit], { cwd: record.path });
    return { record, stat, diff: diff.length > 256 * 1024 ? diff.slice(0, 256 * 1024) + '\n…(truncated)' : diff };
  }

  async remove(id: string, options: { readonly force?: boolean; readonly deleteBranch?: boolean } = {}): Promise<void> {
    z.string().uuid().parse(id);
    return this.#locked(async () => {
      const records = await this.#records();
      const record = records.find(item => item.id === id);
      if (record === undefined) throw new WorkflowError('WORKTREE_NOT_FOUND', 'Only managed worktrees can be removed.');
      if (records.some(other => other.id !== id && relative(record.path, other.repositoryRoot) === '')) {
        throw new WorkflowError('WORKTREE_IN_USE', 'Another managed checkout depends on this path.');
      }
      await removeCheckout(record, options.force === true);
      if (options.deleteBranch) {
        await git(['branch', options.force ? '-D' : '-d', '--', record.branch], { cwd: record.repositoryRoot }).catch(() => undefined);
      }
      await this.#save(records.filter(item => item.id !== id));
    });
  }
}
