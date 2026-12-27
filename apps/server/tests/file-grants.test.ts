import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ToolInputError, type JsonObject, type ToolCall } from '@helmharness/runtime';
import { FileGrantPolicy, type FileGrants } from '../src/tools/file-grants.ts';
import { createLocalTools } from '../src/tools/index.ts';

const call = (name: string, id = 'call'): ToolCall => ({ name, id, argumentsJson: '{}' });
const context = { toolCallId: 'call', runId: 'run', sessionId: 'session', signal: new AbortController().signal };

test('file grants reject malformed, aliased and sensitive declarations without echoing rejected input', () => {
  const valid = { read: ['data/v2.0/test_01.csv'], write: [] };
  for (const bad of [null, {}, [], { read: [] }, { ...valid, write: null }, { ...valid, shell: [] },
    { ...valid, read: 'all' }, { ...valid, read: Array(1) }, { ...valid, read: ['a', 'a'] },
    { ...valid, write: ['a', 'A'] }, { ...valid, write: ['Data/v2.0/test_01.csv'] }]) {
    assert.throws(() => new FileGrantPolicy(bad as FileGrants), /Invalid fileGrants/);
  }
  for (const path of [true, 2, {}, '', '.', '..', '../x', './x', 'x/../a', 'x//a', 'x/', 'a\\b', '/a',
    'C:/temp/a', 'a:b', '*.txt', 'x[123]', 'x ', 'x.', 'x\n', 'a\u0000', '报告.csv', 'x/CON.txt', 'com7',
    'a/lPt4.csv', 'NUL', '.env', '.hidden', 'data/.git/config', 'files/token.txt', 'archive/API_KEY.json',
    'id_ed25519.pub', 'key.pem', 'file.pfx', 'passwords.csv', 'credentials/db', 'secrets.txt', 'cookie.jar', 'private.md',
    'sk-fake-only-marker', 'ghp_fake-only-marker', 'x'.repeat(72), 'a-'.repeat(100) + 'x']) {
    assert.throws(() => new FileGrantPolicy({ read: [], write: [path as string] }), {
      name: 'TypeError', message: 'Invalid fileGrants. Check paths, duplicates and size limits.',
    });
  }
});

test('file grants cap both lists together at 256 entries and 16 KiB of path names', () => {
  const paths = Array.from({ length: 256 }, (_, i) => String(i).padStart(3, '0') + '-' + 'x'.repeat(60));
  assert.doesNotThrow(() => new FileGrantPolicy({ read: paths.slice(0, 200), write: paths.slice(200) }));
  assert.doesNotThrow(() => new FileGrantPolicy({ read: ['a-'.repeat(100)], write: [] }));
  assert.doesNotThrow(() => new FileGrantPolicy({ read: ['task-instructions.md'], write: [] }));
  assert.throws(() => new FileGrantPolicy({ read: paths.slice(1), write: [paths[0] + 'x'] }), /Invalid fileGrants/);
  assert.throws(() => new FileGrantPolicy({ read: paths.map((_, i) => String(i)), write: ['a'] }), /Invalid fileGrants/);
});

test('file grants are exact, directional, snapshotted and independent of unrestricted schemas', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'hh-file-grants-'));
  const grants = { read: ['input.csv', 'both.md', 'missing.txt'], write: ['out/report.json', 'both.md'] };
  const options = { workspace, environment: {} };
  const plain = createLocalTools(options);
  const original = JSON.stringify(plain.list());
  const files = createLocalTools({ ...options, fileGrants: new FileGrantPolicy(grants) });
  const empty = createLocalTools({ ...options, fileGrants: new FileGrantPolicy({ read: [], write: [] }) });
  try {
    assert.deepEqual(empty.list(), []);
    await assert.rejects(empty.prepare(call('read_file'), { path: 'x' }), ToolInputError);
    const schemas = files.list();
    assert.deepEqual(schemas.map(t => t.name), ['read_file', 'write_file']);
    assert.equal(schemas[0]?.concurrency, 'read_only_parallel');
    assert.equal(schemas[1]?.requiresApproval, true);
    const schema = (schemas[0]!.inputSchema['properties'] as JsonObject)['path'] as JsonObject;
    assert.deepEqual(schema['enum'], grants.read);
    assert.match(String(schema['description']), /may not exist/);
    const expected = JSON.stringify(schemas);
    assert.throws(() => (schema['enum'] as string[]).push('from-schema'), TypeError);
    assert.equal(files.list()[0], schemas[0]);
    grants.read.push('from-host');
    assert.equal(JSON.stringify(files.list()), expected);
    assert.equal(JSON.stringify(plain.list()), original);
    assert.ok(plain.list().some(t => t.name === 'shell'));
    assert.equal(existsSync(join(workspace, 'out')), false);
    for (const name of ['list', 'shell', 'glob', 'edit', 'run_code', 'apply_patch', 'task_start', 'mcp__demo__read']) {
      await assert.rejects(files.prepare(call(name), {}), /unavailable under file grants/);
    }
    for (const path of ['from-host', 'from-schema', 'Input.csv', './input.csv', 'out/report.json', '../input.csv']) {
      await assert.rejects(files.prepare(call('read_file'), { path }), /outside/);
    }
    await assert.rejects(files.prepare(call('write_file'), { path: 'input.csv', content: 'x' }), /outside/);
    // A caller may supply effective input that disagrees with the proposal.
    // The adapter must enforce the snapshot even without Runtime validation.
    const proposed = { ...call('write_file'), argumentsJson: JSON.stringify({ path: 'both.md', content: 'original' }) };
    await assert.rejects(files.prepare(proposed, { path: 'unlisted.txt', content: 'rewrite' }), /outside the file grants/);
    assert.equal(existsSync(join(workspace, 'unlisted.txt')), false);
    assert.equal(existsSync(join(workspace, 'both.md')), false);
    const write = await files.prepare(call('write_file'), { path: 'out/report.json', content: '{}' });
    assert.equal((await files.execute(write, context)).isError, false);
    assert.equal(readFileSync(join(workspace, 'out/report.json'), 'utf8'), '{}');
    assert.equal(files.acceptsEvidencePath('out/report.json'), false);
    const missing = await files.prepare(call('read_file'), { path: 'missing.txt' });
    const failure = await files.execute(missing, context);
    assert.equal(failure.isError, true);
    assert.equal(failure.content, 'Cannot read missing.txt: ENOENT');
    writeFileSync(join(workspace, 'input.csv'), 'A\nB\n');
    assert.equal(files.acceptsEvidencePath('input.csv'), true);
    const read = await files.prepare(call('read_file'), { path: 'input.csv', offset: 1, limit: 1 });
    assert.equal((await files.execute(read, context)).content, 'input.csv — lines 2-2 of 2\nB');
    const altered = await files.prepare(call('write_file'), { path: 'both.md', content: 'ok' });
    (altered.input as JsonObject)['path'] = 'input.csv';
    assert.throws(() => files.checkFileGrant(altered.call.name, altered.input), /outside/);
    await assert.rejects(files.execute(altered, context), /changed/);
    assert.equal(readFileSync(join(workspace, 'input.csv'), 'utf8'), 'A\nB\n');
  } finally {
    await Promise.all([plain.close(), files.close(), empty.close()]);
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('file grants reject protected targets, hard links and directory aliases even after preparation', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'hh-file-grants-links-'));
  const grants = ['protected.txt', 'hard.txt', 'alias/data.txt', 'late/data.txt', 'real'];
  const files = createLocalTools({ workspace, environment: {}, protectedPaths: ['protected.txt'],
    fileGrants: new FileGrantPolicy({ read: grants, write: grants }) });
  try {
    const real = join(workspace, 'real');
    mkdirSync(real);
    const target = join(real, 'data.txt');
    writeFileSync(target, 'unchanged');
    linkSync(target, join(workspace, 'hard.txt'));
    const alias = (name: string) => symlinkSync(real, join(workspace, name), process.platform === 'win32' ? 'junction' : 'dir');
    alias('alias');
    for (const path of ['protected.txt', 'hard.txt', 'alias/data.txt', 'real']) {
      await assert.rejects(files.prepare(call('read_file'), { path }), ToolInputError);
      await assert.rejects(files.prepare(call('write_file'), { path, content: 'new' }), ToolInputError);
      assert.equal(files.acceptsEvidencePath(path), false);
    }
    const prepared = await files.prepare(call('write_file'), { path: 'late/data.txt', content: 'new' });
    alias('late');
    assert.throws(() => files.checkFileGrant('write_file', prepared.input), ToolInputError);
    await assert.rejects(files.execute(prepared, context), ToolInputError);
    assert.equal(readFileSync(target, 'utf8'), 'unchanged');
  } finally {
    await files.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});
