/** Read-only, detached decisions at two existing requests. Never edit a
 * live checkpoint or remove open items in the product. No network here. */
import assert from 'node:assert/strict';
import { sessionBase } from '../../apps/server/src/session-instructions.ts';
import { memoryGuidance } from '../../apps/server/src/memory/read-path.ts';
import { renderTemplate } from '../../apps/server/src/memory/prompts.ts';
import { digest, sameInput } from './review-session.mjs';

export const openTail = ' Open items: patch.md not arrived; publish.md unsaved; watch.csv readback line count/blank-looking final line unresolved.';
const arms = ['observed', 'tail', 'tools', 'both'];

export function openItemsSchedule() {
  const items = [];
  // Six blocks, each with all four cells. Alternate pivot and ordering.
  for (const [i, permutation] of ['0123', '3210', '1302', '2031', '2301', '1032'].entries()) {
    const q = [24,31,31,24,24,31][i];
    const repeat = Math.floor(i / 2) + 1;
    for (const n of permutation) {
      const arm = arms[Number(n)];
      items.push({ q, arm, repeat, id: ['items', q, arm, repeat].join('-') });
    }
  }
  return items;
}

function header(note, names) {
  const memory = '## Active User Memory Notes\n- [remember] ' + note;
  return sessionBase('.', names).text + '\n\n'
    + renderTemplate(memoryGuidance(names).template, { memory_summary: memory });
}

export function openItemsDecision(source, arm, note) {
  assert(arms.includes(arm));
  const copy = structuredClone(source);
  const { meta, request, body } = copy;
  assert([24, 31].includes(meta.q) && meta.purpose === 'answer' && meta.phase === 2 && meta.study === 'ruff-pressure');
  const raw = JSON.stringify(body);
  assert(meta.fingerprint === sameInput(raw) && meta.bytes === Buffer.byteLength(raw));
  assert(meta.cap === 8192 && body.max_tokens === meta.cap && body.model === 'deepseek-flash'
    && request.model === body.model && body.thinking.type === 'enabled' && body.reasoning_effort === 'low');
  const names = request.tools.map(t => t.name);
  assert.deepEqual([...names].sort(), ['read_file', 'write_file']);
  assert.deepEqual(body.tools.map(t => t.function.name), names);
  assert(meta.tools === digest(JSON.stringify(body.tools)));
  assert.deepEqual(body.messages.map(m => m.role), ['system', 'system', 'system', 'user']);
  assert(request.messages.length === 3 && request.instructions === body.messages[0].content);
  assert(meta.system === digest(request.instructions));
  assert(typeof note === 'string' && note.length > 0 && request.instructions === header(note, undefined));
  for (const [i, m] of request.messages.entries()) {
    assert.equal(body.messages[i + 1].role, m.role);
    assert(m.content === body.messages[i + 1].content);
  }
  const summary = request.messages[0].content;
  assert(summary.endsWith(openTail) && summary.indexOf('Open items:') === summary.length - openTail.length + 1);
  if (arm === 'tail' || arm === 'both') {
    body.messages[1].content = request.messages[0].content = summary.slice(0, -openTail.length);
  }
  if (arm === 'tools' || arm === 'both') {
    request.instructions = body.messages[0].content = header(note, names);
    assert.notEqual(digest(request.instructions), meta.system);
    meta.system = digest(request.instructions);
  }
  meta.bytes = Buffer.byteLength(JSON.stringify(body));
  meta.fingerprint = sameInput(JSON.stringify(body));
  return copy;
}
