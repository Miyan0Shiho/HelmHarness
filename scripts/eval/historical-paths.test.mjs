import assert from 'node:assert/strict';
import { test } from 'node:test';
import { historicalDisplay } from './historical-paths.ts';

test('frozen historical path display never normalizes the content, tool arguments or an unknown path', () => {
  const paths = ['a/file.md', 'b/file.md'];
  const args = JSON.stringify({ path: paths[0] });
  const header = 'a\\file.md — lines 1-2 of 2\n', body = 'a\\file.md\nb\\file.md\n';
  assert.equal(historicalDisplay('read_file', args, header + body, paths), header.replace('\\', '/') + body);
  assert.equal(historicalDisplay('read_file', args, header + body, []), header + body);
  assert.equal(historicalDisplay('write_file', args, header + body, paths), header + body);
  assert.equal(historicalDisplay('read_file', args, body, paths), body);
  const glob = 'Glob "a\\file.md" in .: 3 match(es)\n';
  assert.equal(historicalDisplay('glob', '{}', glob + body + 'c\\file.md', paths),
    glob + 'a/file.md\nb/file.md\nc\\file.md');
  assert.equal(historicalDisplay('list', '{}', glob + body, paths), glob + body);
});
