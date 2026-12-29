import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { createShowcaseDirectory } from './demo-showcase-directory.ts';

test('showcase starts in a fresh directory without resetting legacy or previous runs', t => {
  const sandbox = mkdtempSync(join(tmpdir(), 'showcase-test-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const output = join(sandbox, 'output');
  const first = createShowcaseDirectory(output);
  const legacy = join(output, 'demo-v2-showcase');
  for (const root of [legacy, first]) {
    mkdirSync(join(root, 'data'), { recursive: true });
    writeFileSync(join(root, 'data', 'saved.txt'), basename(root));
  }

  const second = createShowcaseDirectory(output);
  assert.equal(dirname(second), output);
  assert.match(basename(second), /^demo-v2-showcase-.+$/);
  assert.notEqual(second, first);
  assert.deepEqual(readdirSync(second), []);
  for (const root of [legacy, first]) {
    assert.equal(readFileSync(join(root, 'data', 'saved.txt'), 'utf8'), basename(root));
  }
});
