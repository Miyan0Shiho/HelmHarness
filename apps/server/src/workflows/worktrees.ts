import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { git, repositoryRoot, resolveCommit, WorkflowError } from './git.ts';

const RecordSchema = z.object({
  id: z.string().uuid(), path: z.string(), repositoryRoot: z.string(), branch: z.string(),
  baseCommit: z.string().regex(/^[a-f0-9]{40,64}$/u), sourceDirty: z.boolean(), createdAt: z.number().int().nonnegative(),
}).strict();
export type ManagedWorktree = z.infer<typeof RecordSchema>;
const CreateSchema = z.object({ cwd: z.string().min(1), from: z.string().min(1).optional(), name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,59}$/u).optional() }).strict();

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
    try { return z.array(RecordSchema).parse(JSON.parse(await readFile(join(root, 'worktrees.json'), 'utf8'))); }
    catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []; throw new WorkflowError('WORKTREE_METADATA_INVALID', 'Managed worktree metadata cannot be read safely.'); }
  }

  async #save(records: readonly ManagedWorktree[]): Promise<void> {
    const root = await this.#directory();
    const temporary = join(root, '.worktrees-' + randomUUID() + '.json');
    try { await writeFile(temporary, JSON.stringify(records), { mode: 0o600, flag: 'wx' }); await rename(temporary, join(root, 'worktrees.json')); }
    finally { await rm(temporary, { force: true }); }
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
      // Repository-local checkout filters can execute commands. Override every configured driver for this operation.
      const filters = await git(['config', '--includes', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process|required)$'], {
        cwd: repository, acceptedExitCodes: [1],
      });
      const filterOverrides = [...new Set(filters.trim().split('\n').filter(Boolean).map(key => key.replace(/\.(?:clean|smudge|process|required)$/u, '')))]
        .flatMap(prefix => ['-c', prefix + '.clean=', '-c', prefix + '.smudge=', '-c', prefix + '.process=', '-c', prefix + '.required=false']);
      const record: ManagedWorktree = { id, path, repositoryRoot: repository, branch, baseCommit, sourceDirty, createdAt: Date.now() };
      if (await lstat(path).then(() => true, () => false)) throw new WorkflowError('WORKTREE_PATH_EXISTS', 'Allocated worktree path already exists.');
      try {
        await git([...filterOverrides, 'worktree', 'add', '-b', branch, '--', path, baseCommit], { cwd: repository, ...(signal === undefined ? {} : { signal }) });
        await this.#save([...records, record]);
        return record;
      } catch (error) {
        // Clean only this operation's newly allocated path; never use force against a user checkout.
        const registered = (await git(['worktree', 'list', '--porcelain'], { cwd: repository })).split('\n').includes('worktree ' + path);
        if (registered) await git(['worktree', 'remove', '--', path], { cwd: repository }).catch(() => undefined);
        const exists = await lstat(path).then(() => true, () => false);
        if (!exists) await git(['branch', '-d', '--', branch], { cwd: repository }).catch(() => undefined);
        else {
          await this.#save([...records, record]);
          throw new WorkflowError('WORKTREE_RECOVERY_REQUIRED', 'Creation did not complete; preserved checkout is tracked at ' + path + '. ' + (error instanceof Error ? error.message : String(error)));
        }
        throw error;
      }
    });
  }

  async status(id: string): Promise<{ readonly record: ManagedWorktree; readonly exists: boolean; readonly dirty: boolean; readonly ahead: number; readonly behind: number }> {
    z.string().uuid().parse(id);
    const records = await this.list();
    const record = records.find(item => item.id === id);
    if (record === undefined) throw new WorkflowError('WORKTREE_NOT_FOUND', 'Only managed worktrees can be inspected.');
    const exists = await lstat(record.path).then(() => true, () => false);
    if (!exists) return { record, exists: false, dirty: false, ahead: 0, behind: 0 };
    const dirty = (await git(['status', '--porcelain=v1', '-z', '--untracked-files=normal'], { cwd: record.path })).length > 0;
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
    const stat = await git(['diff', '--stat', record.baseCommit], { cwd: record.path });
    const diff = await git(['diff', '--no-ext-diff', record.baseCommit], { cwd: record.path });
    return { record, stat, diff: diff.length > 256 * 1024 ? diff.slice(0, 256 * 1024) + '\n…(truncated)' : diff };
  }

  async remove(id: string, options: { readonly force?: boolean; readonly deleteBranch?: boolean } = {}): Promise<void> {
    z.string().uuid().parse(id);
    return this.#locked(async () => {
      const records = await this.#records();
      const record = records.find(item => item.id === id);
      if (record === undefined) throw new WorkflowError('WORKTREE_NOT_FOUND', 'Only managed worktrees can be removed.');
      const root = await this.#directory();
      if (resolve(record.path) !== join(root, record.id) || !record.path.startsWith(root + sep)) {
        throw new WorkflowError('WORKTREE_PATH_UNSAFE', 'Managed worktree path is outside its owned directory.');
      }
      const pathExists = await lstat(record.path).then(s => s, () => null);
      if (pathExists !== null) {
        if (pathExists.isSymbolicLink() || await realpath(record.path) !== record.path) {
          throw new WorkflowError('WORKTREE_PATH_UNSAFE', 'Managed worktree path no longer identifies the owned checkout.');
        }
        if (!options.force && (await git(['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: record.path })).length > 0) {
          throw new WorkflowError('WORKTREE_DIRTY', 'Commit or preserve worktree changes before removing it.');
        }
        await git(
          options.force ? ['worktree', 'remove', '--force', '--', record.path] : ['worktree', 'remove', '--', record.path],
          { cwd: record.repositoryRoot },
        );
      } else {
        await git(['worktree', 'prune'], { cwd: record.repositoryRoot }).catch(() => undefined);
      }
      if (options.deleteBranch) {
        await git(['branch', options.force ? '-D' : '-d', '--', record.branch], { cwd: record.repositoryRoot }).catch(() => undefined);
      }
      await this.#save(records.filter(item => item.id !== id));
    });
  }
}
