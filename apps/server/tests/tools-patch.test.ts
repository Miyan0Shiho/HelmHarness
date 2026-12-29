import assert from 'node:assert/strict';
import childProcess, { execFileSync, type SpawnOptions } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { afterEach, mock, test } from 'node:test';
import { ToolInputError } from '@helmharness/runtime';
import { createLocalTools } from '../src/tools/local-tools.ts';
import { hostGit } from '../src/execution/host-process.ts';
import {
  callTool, cleanupTestWorkspaces, context, createTestWorkspace, prepare, waitUntil, waitUntilDead,
} from './tool-harness.ts';

afterEach(() => {
  mock.restoreAll();
  syncBuiltinESMExports();
  cleanupTestWorkspaces();
});

function lines(...values: string[]): string {
  return values.join('\n') + '\n';
}

// Substitute just the absolute script name. The child still runs in the
// real isolated stage with native PID, cancellation and descendant handling.
function fixtureGit(workspace: string, script: string): string {
  const path = join(workspace, 'apply.cjs');
  writeFileSync(path, script);
  const spawn = childProcess.spawn;
  mock.method(childProcess, 'spawn', (command: string, args: string[], options: SpawnOptions) =>
    spawn(command, command === process.execPath && args[0] === 'apply' ? [path, ...args.slice(1)] : args, options));
  syncBuiltinESMExports();
  return process.execPath;
}

test('apply_patch updates and adds multiple files in one patch', async () => {
  const { workspace } = createTestWorkspace();
  writeFileSync(join(workspace, 'a.txt'), 'one\ntwo\n');
  const registry = createLocalTools({ workspace });
  const patch = lines(
    'diff --git a/a.txt b/a.txt',
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -1,2 +1,2 @@',
    ' one',
    '-two',
    '+TWO',
    'diff --git a/new.txt b/new.txt',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/new.txt',
    '@@ -0,0 +1 @@',
    '+created',
  );
  const result = await callTool(registry, 'apply_patch', { patch });
  assert.equal(result.isError, false, result.content);
  assert.match(result.content, /updated a\.txt/);
  assert.match(result.content, /added new\.txt/);
  assert.equal(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'one\nTWO\n');
  assert.equal(readFileSync(join(workspace, 'new.txt'), 'utf8'), 'created\n');
});

test('apply_patch preserves explicit CRLF and never treats a workspace file as the host Git executable', async () => {
  const { workspace } = createTestWorkspace();
  writeFileSync(join(workspace, 'git.exe'), 'not an executable');
  writeFileSync(join(workspace, 'a.txt'), 'one\r\ntwo\r\n');
  const registry = createLocalTools({ workspace });
  const patch = lines('--- a/a.txt', '+++ b/a.txt', '@@ -1,2 +1,2 @@', ' one\r', '-two\r', '+TWO\r');
  const result = await callTool(registry, 'apply_patch', { patch });
  assert.equal(result.isError, false, result.content);
  assert.equal(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'one\r\nTWO\r\n');
});

test('apply_patch keeps explicit line endings and leaves repository attributes and index untouched', async () => {
  const { workspace } = createTestWorkspace();
  const attributes = '*.txt text eol=lf\n';
  writeFileSync(join(workspace, '.gitattributes'), attributes);
  const opts = { cwd: workspace, windowsHide: true, stdio: 'ignore' } as const;
  execFileSync(hostGit, ['init', '--quiet'], opts);
  execFileSync(hostGit, ['add', '--', '.gitattributes'], opts);
  const index = readFileSync(join(workspace, '.git', 'index'));
  const target = join(workspace, 'note.txt');
  writeFileSync(target, '甲\r\n乙\r\n');
  const registry = createLocalTools({ workspace });
  const patch = lines('--- a/note.txt', '+++ b/note.txt', '@@ -1,2 +1,2 @@', ' 甲\r', '-乙\r', '+丙\r');
  const result = await callTool(registry, 'apply_patch', { patch });
  assert.equal(result.isError, false, result.content);
  assert.deepEqual(readFileSync(target), Buffer.from('甲\r\n丙\r\n'));
  assert.deepEqual(readFileSync(join(workspace, '.git', 'index')), index);
  assert.equal(readFileSync(join(workspace, '.gitattributes'), 'utf8'), attributes);
});

test('an ambiguous metadata-only section cannot disappear from a partially applied Git patch', async () => {
  const { workspace } = createTestWorkspace();
  writeFileSync(join(workspace, 'a.txt'), 'one\n');
  const registry = createLocalTools({ workspace });
  const patch = lines(
    'diff --git a/a.txt b/a.txt', '--- a/a.txt', '+++ b/a.txt', '@@ -1 +1 @@', '-one', '+ONE',
    'diff --git a/other.txt b/empty.txt', 'new file mode 100644', 'index 0000000..e69de29',
  );
  await assert.rejects(callTool(registry, 'apply_patch', { patch }), ToolInputError);
  assert.equal(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'one\n');
  assert.equal(existsSync(join(workspace, 'empty.txt')), false);
  const deleting = lines('diff --git a/a.txt b/a.txt', 'deleted file mode 100644', 'index e69de29..0000000');
  await assert.rejects(callTool(registry, 'apply_patch', { patch: deleting }), ToolInputError);
  assert.equal(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'one\n');
});

test('apply_patch supports an unquoted empty Git path containing spaces', async () => {
  const { workspace } = createTestWorkspace();
  const registry = createLocalTools({ workspace });
  const patch = lines('diff --git a/empty file.txt b/empty file.txt', 'new file mode 100644', 'index 0000000..e69de29');
  const result = await callTool(registry, 'apply_patch', { patch });
  assert.equal(result.isError, false, result.content);
  assert.equal(readFileSync(join(workspace, 'empty file.txt')).length, 0);
});

test('unplanned staged files abort the entire patch before the first workspace write', async () => {
  const { workspace } = createTestWorkspace();
  writeFileSync(join(workspace, 'a.txt'), 'one\n');
  const gitPath = fixtureGit(workspace, lines(
    'if (process.argv.includes("--check")) process.exit(0);',
    'require("node:fs").writeFileSync("a.txt", "ONE");',
    'require("node:fs").writeFileSync("other.txt", "unexpected");',
  ));
  const registry = createLocalTools({ workspace, gitPath });
  const patch = lines('--- a/a.txt', '+++ b/a.txt', '@@ -1 +1 @@', '-one', '+ONE');
  const result = await callTool(registry, 'apply_patch', { patch });
  assert.equal(result.isError, true);
  assert.match(result.content, /outside the approved patch plan/);
  assert.equal(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'one\n');
  assert.equal(existsSync(join(workspace, 'other.txt')), false);
});

test('apply_patch parses removed lines that start with -- inside a hunk', async () => {
  const { workspace } = createTestWorkspace();
  writeFileSync(join(workspace, 'weird.txt'), '-- old\nkeep\n');
  const registry = createLocalTools({ workspace });
  const patch = lines(
    '--- a/weird.txt',
    '+++ b/weird.txt',
    '@@ -1,2 +1,2 @@',
    '--- old',
    '+-- new',
    ' keep',
  );
  const result = await callTool(registry, 'apply_patch', { patch });
  assert.equal(result.isError, false, result.content);
  assert.equal(readFileSync(join(workspace, 'weird.txt'), 'utf8'), '-- new\nkeep\n');
});

test('apply_patch handles no-newline-at-eof markers', async () => {
  const { workspace } = createTestWorkspace();
  writeFileSync(join(workspace, 'noeol.txt'), 'one');
  const registry = createLocalTools({ workspace });
  const patch = [
    '--- a/noeol.txt',
    '+++ b/noeol.txt',
    '@@ -1 +1 @@',
    '-one',
    '\\ No newline at end of file',
    '+ONE',
    '\\ No newline at end of file',
    '',
  ].join('\n');
  const result = await callTool(registry, 'apply_patch', { patch });
  assert.equal(result.isError, false, result.content);
  assert.equal(readFileSync(join(workspace, 'noeol.txt'), 'utf8'), 'ONE');
});

test('apply_patch prepare never starts git and a pre-aborted execute changes nothing', async () => {
  const { root, workspace } = createTestWorkspace();
  writeFileSync(join(workspace, 'a.txt'), 'one\n');
  const marker = join(root, 'git-marker');
  const script = fixtureGit(workspace, lines(
    'const args = process.argv.slice(2);',
    'require("node:fs").appendFileSync(process.env.FAKE_GIT_MARKER, JSON.stringify(args) + "\\n");',
    'require("node:child_process").execFileSync(process.env.REAL_GIT, ["-c", "core.autocrlf=false", "apply", ...args]);',
  ));
  const tempDir = join(root, 'patch-temp');
  const registry = createLocalTools({
    workspace,
    gitPath: script,
    tempDir,
    environment: { ...process.env, FAKE_GIT_MARKER: marker, REAL_GIT: hostGit },
  });
  const patch = lines(
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -1 +1 @@',
    '-one',
    '+ONE',
  );
  const prepared = await prepare(registry, 'apply_patch', { patch });
  assert.equal(existsSync(marker), false, 'prepare must not launch git');
  const controller = new AbortController();
  controller.abort();
  const cancelled = await registry.execute(prepared, context(prepared.call.id, controller.signal));
  assert.equal(cancelled.isError, true);
  assert.match(cancelled.content, /cancelled before execution/i);
  assert.equal(existsSync(marker), false, 'cancelled execution must not launch git');
  assert.equal(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'one\n');

  const preparedAgain = await prepare(registry, 'apply_patch', { patch });
  const applied = await registry.execute(preparedAgain, context(preparedAgain.call.id));
  assert.equal(applied.isError, false, applied.content);
  assert.equal(existsSync(marker), true, 'execute must launch git after approval');
  const phases = readFileSync(marker, 'utf8').trim().split('\n').map(line => JSON.parse(line).includes('--check'));
  assert.deepEqual(phases, [true, false], 'validation must run first, then exactly one apply');
  assert.equal(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'ONE\n');
  assert.deepEqual(readdirSync(tempDir), [], 'transient patch files must live under the configured tempDir and be removed');
});

test('apply_patch cancellation during git --check waits for the killed process and changes nothing', async () => {
  const { root, workspace } = createTestWorkspace();
  writeFileSync(join(workspace, 'a.txt'), 'one\n');
  const pidFile = join(root, 'git-pid');
  const script = fixtureGit(workspace, lines(
    'const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"],',
    '  { stdio: "inherit", windowsHide: true });',
    'require("node:fs").writeFileSync(process.env.FAKE_GIT_PID, JSON.stringify([process.pid, child.pid]));',
  ));
  const registry = createLocalTools({
    workspace,
    gitPath: script,
    environment: { ...process.env, FAKE_GIT_PID: pidFile },
  });
  const patch = lines('--- a/a.txt', '+++ b/a.txt', '@@ -1 +1 @@', '-one', '+ONE');
  const prepared = await prepare(registry, 'apply_patch', { patch });
  const controller = new AbortController();
  const started = Date.now();
  const pending = registry.execute(prepared, context(prepared.call.id, controller.signal));
  assert.equal(await waitUntil(() => existsSync(pidFile)), true, 'fake git should start');
  controller.abort();
  const result = await pending;
  assert.equal(result.isError, true);
  assert.match(result.content, /validation was cancelled before any write/i);
  assert.ok(Date.now() - started < 4000, 'cancellation should not wait for the command timeout');
  const pids = JSON.parse(readFileSync(pidFile, 'utf8')) as number[];
  assert.equal(pids.length, 2);
  for (const pid of pids) {
    assert.ok(Number.isInteger(pid) && pid > 0);
    assert.equal(await waitUntilDead(pid), true, 'cancelled git and its child should be dead');
  }
  assert.equal(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'one\n');
});

test('apply_patch cancellation after git apply starts discards even a partial staged write', async () => {
  const { root, workspace } = createTestWorkspace();
  writeFileSync(join(workspace, 'a.txt'), 'one\n');
  const pidFile = join(root, 'git-pid');
  const script = fixtureGit(workspace, lines(
    'if (process.argv.includes("--check")) process.exit(0);',
    'require("node:fs").writeFileSync("a.txt", "partial");',
    'require("node:fs").writeFileSync(process.env.FAKE_GIT_PID, String(process.pid));',
    'setTimeout(() => {}, 30000);',
  ));
  const registry = createLocalTools({
    workspace,
    gitPath: script,
    environment: { ...process.env, FAKE_GIT_PID: pidFile },
  });
  const patch = lines('--- a/a.txt', '+++ b/a.txt', '@@ -1 +1 @@', '-one', '+ONE');
  const prepared = await prepare(registry, 'apply_patch', { patch });
  const controller = new AbortController();
  const pending = registry.execute(prepared, context(prepared.call.id, controller.signal));
  assert.equal(await waitUntil(() => existsSync(pidFile)), true, 'fake apply should start');
  controller.abort();
  const result = await pending;
  assert.equal(result.isError, true);
  assert.match(result.content, /after git apply started/i);
  assert.match(result.content, /no workspace files were published/i);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.equal(await waitUntilDead(pid), true, 'cancelled apply process should be dead');
  assert.equal(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'one\n');
});

test('a failed git apply does not claim a rollback it cannot prove', async () => {
  const { workspace } = createTestWorkspace();
  writeFileSync(join(workspace, 'a.txt'), 'one\n');
  const script = fixtureGit(workspace, lines(
    'if (process.argv.includes("--check")) process.exit(0);',
    'require("node:fs").writeFileSync("a.txt", "partial");',
    'console.error("simulated apply failure");',
    'process.exit(1);',
  ));
  const registry = createLocalTools({ workspace, gitPath: script });
  const patch = lines('--- a/a.txt', '+++ b/a.txt', '@@ -1 +1 @@', '-one', '+ONE');
  const result = await callTool(registry, 'apply_patch', { patch });
  assert.equal(result.isError, true);
  assert.match(result.content, /git apply reported failure/i);
  assert.match(result.content, /no workspace files were published/i);
  assert.doesNotMatch(result.content, /rolled back|no files were changed/i);
  assert.equal(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'one\n');
});

test('apply_patch defers hunk validation until execute and reports no change', async () => {
  const { workspace } = createTestWorkspace();
  writeFileSync(join(workspace, 'a.txt'), 'one\n');
  const registry = createLocalTools({ workspace });
  const patch = lines('--- a/a.txt', '+++ b/a.txt', '@@ -1 +1 @@', '-two', '+TWO');
  const prepared = await prepare(registry, 'apply_patch', { patch });
  assert.equal(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'one\n');
  const result = await registry.execute(prepared, context(prepared.call.id));
  assert.equal(result.isError, true);
  assert.match(result.content, /does not apply/);
  assert.match(result.content, /made no changes/);
  assert.equal(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'one\n');
});

test('apply_patch rejects a whole patch when one file would fail', async () => {
  const { workspace } = createTestWorkspace();
  writeFileSync(join(workspace, 'a.txt'), 'one\n');
  const registry = createLocalTools({ workspace });
  const patch = lines(
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -1 +1 @@',
    '-one',
    '+ONE',
    '--- a/missing.txt',
    '+++ b/missing.txt',
    '@@ -1 +1 @@',
    '-missing',
    '+still missing',
  );
  await assert.rejects(callTool(registry, 'apply_patch', { patch }), ToolInputError);
  assert.equal(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'one\n');
});

test('apply_patch rechecks content and does not half-write after concurrent changes', async () => {
  const { workspace } = createTestWorkspace();
  writeFileSync(join(workspace, 'a.txt'), 'one\n');
  const registry = createLocalTools({ workspace });
  const patch = lines(
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -1 +1 @@',
    '-one',
    '+ONE',
    '--- /dev/null',
    '+++ b/new.txt',
    '@@ -0,0 +1 @@',
    '+created',
  );
  const prepared = await prepare(registry, 'apply_patch', { patch });
  writeFileSync(join(workspace, 'a.txt'), 'external\n');
  const result = await registry.execute(prepared, context(prepared.call.id));
  assert.equal(result.isError, true);
  assert.match(result.content, /changed after preparation/);
  assert.equal(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'external\n');
  assert.equal(existsSync(join(workspace, 'new.txt')), false);
});

test('apply_patch rejects protected, escaping and unsupported patches', async () => {
  const { workspace, protectedDir } = createTestWorkspace();
  writeFileSync(join(workspace, 'a.txt'), 'one\n');
  mkdirSync(join(workspace, 'sub'));
  symlinkSync(protectedDir, join(workspace, 'sub/service-link'));
  const registry = createLocalTools({ workspace, protectedPaths: [protectedDir] });

  const envPatch = lines(
    '--- a/.env',
    '+++ b/.env',
    '@@ -1 +1 @@',
    '-SECRET=x',
    '+SECRET=y',
  );
  await assert.rejects(callTool(registry, 'apply_patch', { patch: envPatch }), ToolInputError);

  const escapePatch = lines(
    '--- a/../outside.txt',
    '+++ b/../outside.txt',
    '@@ -1 +1 @@',
    '-x',
    '+y',
  );
  await assert.rejects(callTool(registry, 'apply_patch', { patch: escapePatch }), ToolInputError);

  const linkPatch = lines(
    '--- a/sub/service-link/new.txt',
    '+++ b/sub/service-link/new.txt',
    '@@ -0,0 +1 @@',
    '+x',
  );
  await assert.rejects(callTool(registry, 'apply_patch', { patch: linkPatch }), ToolInputError);

  const binaryPatch = lines('GIT binary patch', 'literal 4', 'abc');
  await assert.rejects(callTool(registry, 'apply_patch', { patch: binaryPatch }), ToolInputError);

  const renamePatch = lines('rename from a.txt', 'rename to b.txt');
  await assert.rejects(callTool(registry, 'apply_patch', { patch: renamePatch }), ToolInputError);

  const symlinkModePatch = lines(
    '--- /dev/null',
    '+++ b/link',
    'new file mode 120000',
    '@@ -0,0 +1 @@',
    '+target',
  );
  await assert.rejects(callTool(registry, 'apply_patch', { patch: symlinkModePatch }), ToolInputError);
});
