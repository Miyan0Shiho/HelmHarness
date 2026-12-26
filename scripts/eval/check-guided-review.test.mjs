import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { historicalRows } from './check-guided-review.mjs';

test('only a tool message in a known table contributes historical rows, with exact column matching', () => {
  const title = 'groups-04.csv — lines 1-3 of 3\n';
  const text = title + 'source_line,code,name\n1,R01,known\n2,R010,other';
  const messages = ['user', 'system', 'assistant'].map(role => ({ role, content: text }));
  assert.deepEqual(historicalRows({ messages }, ['R01']), []);
  messages.push({ role: 'tool', content: text }, { role: 'tool', content: text.replace('groups-', 'other-') },
    { role: 'tool', content: 'switches-01.csv — lines 1-2 of 2\nsource_line,code,state\n90,R01,OFF' });
  assert.deepEqual(historicalRows({ messages }, ['R01']), ['groups-04.csv | 1,R01,known', 'switches-01.csv | 90,R01,OFF']);
  assert.deepEqual(historicalRows({ messages }, ['R0']), []);
});

test('a missing private study fails closed without printing the supplied path', () => {
  const cli = fileURLToPath(new URL('./check-guided-review.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [cli, 'DO_NOT_ECHO_UNAVAILABLE_FIXTURE_PATH'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr.trim(), 'invalid_evidence');
});
