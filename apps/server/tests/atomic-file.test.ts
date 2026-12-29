import assert from 'node:assert/strict';
import { readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { writeAtomicFile } from '../src/atomic-file.ts';
import { windowsPrivateLeaf } from '../src/private-path.ts';
import { readFileSnapshot, writeFileAtomicChecked } from '../src/tools/file-snapshot.ts';
import { assertPrivateFile, windowsDacl } from './file-permissions.ts';
import { cleanupTestWorkspaces, createTestWorkspace } from './tool-harness.ts';

afterEach(cleanupTestWorkspaces);

if (process.platform === 'win32') {
  test('a reused Windows verifier still checks each DACL and recovers after rejection', () => {
    const { workspace } = createTestWorkspace();
    const privatePath = join(workspace, "文件 ' $name [你好]");
    const earlier = join(workspace, 'saved');
    const created = windowsPrivateLeaf(privatePath, 'file');
    assert.equal(windowsPrivateLeaf(privatePath, 'file', 'verify').ino, created.ino);
    renameSync(privatePath, earlier);
    writeFileSync(privatePath, 'inherited');
    for (let i = 0; i < 3; i++) {
      assert.throws(() => windowsPrivateLeaf(privatePath, 'file', 'verify'), /private Windows file/u);
      assert.equal(windowsPrivateLeaf(earlier, 'file', 'verify').ino, created.ino);
      windowsPrivateLeaf(join(workspace, '中 文 ' + String(i)), 'directory');
    }
    assert.equal(readFileSync(privatePath, 'utf8'), 'inherited');
    assertPrivateFile(earlier);
  });
}

test('private writes are complete before publication and refuse a changed destination', () => {
  const { workspace } = createTestWorkspace();
  const before = process.platform === 'win32' ? windowsDacl(workspace) : null;
  const target = join(workspace, 'settings.json');
  const text = 'small\n文档\n'.repeat(30_000);
  writeAtomicFile(target, text);
  assert.equal(readFileSync(target, 'utf8'), text);
  assertPrivateFile(target);
  assert.throws(() => writeAtomicFile(target, 'next', {
    validateCurrent() {
      assert.equal(readFileSync(target, 'utf8'), text);
      writeFileSync(target, 'external update');
    },
  }), /Target file changed/u);
  assert.deepEqual(readdirSync(workspace), ['settings.json']);
  assert.equal(readFileSync(target, 'utf8'), 'external update');
  if (before !== null) assert.ok(windowsDacl(workspace) === before, 'parent permissions unchanged');
});

test('a substituted staging path is neither published nor unlinked during cleanup', () => {
  const { workspace } = createTestWorkspace();
  const target = join(workspace, 'source.txt');
  writeFileSync(target, 'original');
  const moved = join(workspace, 'moved');
  let replacement = '';
  assert.throws(() => writeAtomicFile(target, 'candidate', {
    validateCurrent() {
      const name = readdirSync(workspace).find(file => file.endsWith('.tmp'));
      assert.ok(name);
      replacement = join(workspace, name);
      renameSync(replacement, moved);
      writeFileSync(replacement, 'unrelated');
    },
  }), /Temporary file changed/u);
  assert.equal(readFileSync(target, 'utf8'), 'original');
  assert.equal(readFileSync(moved, 'utf8'), 'candidate');
  assert.equal(readFileSync(replacement, 'utf8'), 'unrelated');
});

test('edit snapshots refuse final symlinks and bound rechecks by the original byte count', () => {
  const { workspace } = createTestWorkspace();
  const target = join(workspace, 'source.txt');
  writeFileSync(target, 'short');
  const link = join(workspace, 'link.txt');
  symlinkSync(target, link);
  assert.throws(() => readFileSnapshot(link, 32), /regular file/u);
  const first = readFileSnapshot(target, 5);
  writeFileSync(target, 'grew by a lot');
  assert.throws(() => writeFileAtomicChecked(target, Buffer.from('next'), first.mode, first.digest, first.size), /larger than 5 bytes/u);
  assert.equal(readFileSync(target, 'utf8'), 'grew by a lot');
  assert.equal(readdirSync(workspace).some(file => file.endsWith('.tmp')), false);
});
