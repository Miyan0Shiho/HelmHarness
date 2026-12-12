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
      const branch = 'codex/' + name + '-' + id.slice(0, 8);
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

  async remove(id: string): Promise<void> {
    z.string().uuid().parse(id);
    return this.#locked(async () => {
      const records = await this.#records();
      const record = records.find(item => item.id === id);
      if (record === undefined) throw new WorkflowError('WORKTREE_NOT_FOUND', 'Only managed worktrees can be removed.');
      const root = await this.#directory();
      if (resolve(record.path) !== join(root, record.id) || !record.path.startsWith(root + sep)) {
        throw new WorkflowError('WORKTREE_PATH_UNSAFE', 'Managed worktree path is outside its owned directory.');
      }
      if ((await lstat(record.path)).isSymbolicLink() || await realpath(record.path) !== record.path) {
        throw new WorkflowError('WORKTREE_PATH_UNSAFE', 'Managed worktree path no longer identifies the owned checkout.');
      }
      if ((await git(['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: record.path })).length > 0) {
        throw new WorkflowError('WORKTREE_DIRTY', 'Commit or preserve worktree changes before removing it.');
      }
      await git(['worktree', 'remove', '--', record.path], { cwd: record.repositoryRoot });
      await this.#save(records.filter(item => item.id !== id));
      // The branch remains as a recovery point; removal never deletes commits.
    });
  }
}
