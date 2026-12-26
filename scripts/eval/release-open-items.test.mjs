import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryGuidance } from '../../apps/server/src/memory/read-path.ts';
import { sessionBase } from '../../apps/server/src/session-instructions.ts';
import { renderTemplate } from '../../apps/server/src/memory/prompts.ts';
import { digest, sameInput } from './review-session.mjs';
import { openItemsDecision, openItemsSchedule, openTail } from './release-open-items.mjs';

const note = 'public test fixture';
function fixture() {
  const messages = [
    { role: 'system', content: 'Known facts.' + openTail },
    { role: 'system', content: 'other rules' },
    { role: 'user', content: 'state the change' },
  ];
  const tools = [{ name: 'read_file' }, { name: 'write_file' }];
  const instructions = sessionBase('.', undefined).text + '\n\n' + renderTemplate(memoryGuidance().template, {
    memory_summary: '## Active User Memory Notes\n- [remember] ' + note,
  });
  const request = { model: 'deepseek-flash', instructions, messages, tools };
  const body = { model: request.model, reasoning_effort: 'low', max_tokens: 8192, thinking: { type: 'enabled' },
    messages: [{ role: 'system', content: instructions }, ...structuredClone(messages)],
    tools: tools.map(t => ({ type: 'function', function: t })) };
  const meta = { q: 24, purpose: 'answer', phase: 2, study: 'ruff-pressure', cap: 8192,
    tools: digest(JSON.stringify(body.tools)), system: digest(instructions) };
  return seal({ request, body, meta });
}
function seal(item) {
  const value = JSON.stringify(item.body);
  item.meta.bytes = Buffer.byteLength(value);
  item.meta.fingerprint = sameInput(value);
  return item;
}

test('three balanced blocks at each pivot, changing only the summary tail and host guidance', () => {
  const schedule = openItemsSchedule();
  assert.equal(schedule.length, 24);
  assert.equal(new Set(schedule.map(r => r.id)).size, 24);
  const b = fixture(), original = structuredClone(b);
  for (const q of [24, 31]) for (const repeat of [1, 2, 3]) {
    const group = schedule.filter(v => v.q === q && v.repeat === repeat);
    assert.equal(group.length, 4);
    b.meta.q = q;
    const items = Object.fromEntries(group.map(x => [x.arm, openItemsDecision(b, x.arm, note)]));
    const { observed, tail, tools, both } = items;
    assert.deepEqual(observed, b);
    assert.deepEqual(tools.body.messages[0], both.body.messages[0]);
    assert.equal(tools.request.instructions, tools.body.messages[0].content);
    assert.ok(!tools.request.instructions.includes('ask_user'));
    assert.equal(tail.body.messages[1].content, 'Known facts.');
    assert.equal(both.request.messages[0].content, 'Known facts.');
    assert.deepEqual(tail.request.messages, both.request.messages);
    assert.deepEqual(observed.request.messages, tools.request.messages);
    assert.equal(new Set(group.map(x => items[x.arm].meta.fingerprint)).size, 4);
    for (const { body, request, meta } of Object.values(items)) {
      assert.deepEqual(body.messages.slice(2), observed.body.messages.slice(2));
      assert.deepEqual(body.messages.slice(1), request.messages);
      assert.deepEqual({ ...body, messages: [] }, { ...observed.body, messages: [] });
      assert.equal(meta.fingerprint, sameInput(JSON.stringify(body)));
      assert.equal(meta.bytes, Buffer.byteLength(JSON.stringify(body)));
    }
  }
  b.meta.q = 24;
  assert.deepEqual(b, original);
});

test('reject unexpected tasks, mismatched inputs and edits outside the single known suffix', () => {
  assert.throws(() => openItemsDecision(fixture(), 'unknown', note));
  assert.throws(() => openItemsDecision(fixture(), 'observed', 'other'));
  for (const change of [
    f => { f.meta.q = 13; }, f => { f.request.messages[1].content = 'foreign'; },
    f => { f.body.messages[0].content = 'untrusted'; }, f => { f.body.messages[2].role = 'assistant'; },
    f => { f.body.tools.reverse(); }, f => { f.body.max_tokens++; }, f => { f.meta.system = 'x'; },
    f => { f.body.messages[1].content = f.request.messages[0].content += openTail; },
    f => { f.body.messages[1].content = f.request.messages[0].content += ' new'; },
  ]) {
    const v = fixture();
    change(v);
    assert.throws(() => openItemsDecision(seal(v), 'both', note));
  }
});
