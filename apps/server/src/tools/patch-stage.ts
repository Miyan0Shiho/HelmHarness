import { randomUUID } from 'node:crypto';
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { writeAtomicFile } from '../atomic-file.ts';
import { windowsPrivateLeaf } from '../private-path.ts';
import { readFileSnapshot, writeFileAtomicChecked } from './file-snapshot.ts';
import type { PatchPlan } from './patch-apply.ts';
import type { PathGuard } from './path-guard.ts';
import type { WorkspaceMutation } from './workspace-mutation.ts';

/** Git operates only on copies. A cancelled child, a rejected hunk or a new
 * user save during either Git process is never an agent publication. */
export interface PatchStage {
  readonly root: string;
  readonly workspace: string;
  close(): void;
}

function checkPath(guard: PathGuard, plan: PatchPlan): void {
  if (guard.resolve(plan.rel) !== plan.canonical || resolve(guard.workspace, plan.rel) !== plan.canonical) {
    throw new Error('Patch target path changed or is an alias: ' + plan.rel + '.');
  }
}

function current(guard: PathGuard, plan: PatchPlan): Buffer | null {
  checkPath(guard, plan);
  if (plan.digest === null) {
    if (lstatSync(plan.canonical, { throwIfNoEntry: false })) {
      throw new Error('Patch target was created after preparation: ' + plan.rel + '.');
    }
    return null;
  }
  try {
    const file = readFileSnapshot(plan.canonical, plan.size);
    if (file.digest === plan.digest && file.mode === plan.mode) return file.content;
  } catch { /* Changed, missing or no longer readable. */ }
  throw new Error('Patch target changed after preparation: ' + plan.rel + '.');
}

export function stagePatch(guard: PathGuard, plans: readonly PatchPlan[], tempDir: string | null): PatchStage {
  const parent = resolve(tempDir ?? tmpdir());
  if (tempDir !== null) mkdirSync(parent, { recursive: true, mode: 0o700 });
  let root: string;
  if (process.platform === 'win32') {
    root = join(parent, 'helmharness-apply-' + randomUUID());
    windowsPrivateLeaf(root, 'directory');
  } else {
    root = mkdtempSync(join(parent, 'helmharness-apply-'));
  }
  const owner = lstatSync(root, { bigint: true });
  function close() {
    try {
      const actual = lstatSync(root, { bigint: true });
      if (actual.isDirectory() && actual.dev === owner.dev && actual.ino === owner.ino) {
        rmSync(root, { recursive: true, force: true });
      }
    } catch { /* Never turn committed data into a failed operation. */ }
  }
  try {
    const workspace = join(root, 'work');
    mkdirSync(workspace, { mode: 0o700 });
    for (const plan of plans) {
      const before = current(guard, plan);
      if (before === null) continue;
      const path = join(workspace, plan.rel);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, before, { flag: 'wx', mode: 0o600 });
      // Only the executable bit affects Git. Keep the copy private and writable.
      if (process.platform !== 'win32' && plan.mode !== null && (plan.mode & 0o100)) chmodSync(path, 0o700);
    }
    return { root, workspace: realpathSync(workspace), close };
  } catch (error) {
    close();
    throw error;
  }
}

function verifyOutputs(workspace: string, plans: readonly PatchPlan[]): void {
  const expected = new Set(plans.filter(plan => plan.operation !== 'delete').map(plan => join(workspace, plan.rel)));
  const dirs = [workspace];
  while (dirs.length) {
    const dir = dirs.pop()!;
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, item.name);
      if (item.isDirectory()) dirs.push(path);
      else if (!item.isFile() || !expected.delete(path)) {
        throw new Error('Git produced files outside the approved patch plan.');
      }
    }
  }
  if (expected.size) throw new Error('Git did not produce all the files in the approved patch plan.');
}

/** Validate every output and original before publishing the first file.
 * Revalidate again per file, and keep receipts even on a later failure. */
export function publishPatch(
  guard: PathGuard, stage: PatchStage, plans: readonly PatchPlan[],
  mutation: WorkspaceMutation, maxFileBytes: number,
): void {
  verifyOutputs(stage.workspace, plans);
  const outputs = plans.map(plan => {
    const path = join(stage.workspace, plan.rel);
    if (plan.operation === 'delete') {
      if (lstatSync(path, { throwIfNoEntry: false })) throw new Error('Patch did not remove ' + plan.rel + '.');
      return { plan, output: null };
    }
    if (realpathSync(path) !== path) throw new Error('Patch output is an alias: ' + plan.rel + '.');
    return { plan, output: readFileSnapshot(path, plan.emptyOnly ? 0 : maxFileBytes) };
  });
  for (const plan of plans) current(guard, plan);
  for (const { plan, output } of outputs) {
    const path = plan.canonical;
    checkPath(guard, plan);
    if (output === null) {
      current(guard, plan);
      unlinkSync(path);
    } else if (plan.operation === 'add') {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      checkPath(guard, plan);
      writeAtomicFile(path, output.content, {
        createOnly: true, validateCurrent: () => checkPath(guard, plan),
        ...(output.mode & 0o100 ? { preserveMode: 0o700 } : {}),
      });
    } else {
      if (plan.mode === null || plan.digest === null) throw new Error('Missing original patch version.');
      writeFileAtomicChecked(path, output.content, plan.mode, plan.digest, plan.size);
    }
    mutation.published.set(path, output?.content ?? null);
  }
}
