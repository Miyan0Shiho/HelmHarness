import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachmentGuide, sessionBase } from '../src/session-instructions.ts';
import { memoryGuidance } from '../src/memory/read-path.ts';
import { loadPrompt, renderTemplate } from '../src/memory/prompts.ts';

const builtins = ['list_session_files','doc_inspect','doc_read','artifact_publish','doc_generate','doc_edit',
  'latex_compile','ask_user','memory_read','memory_search','memory_note'];

test('every subset of the 11 named capabilities keeps base, attachment and memory advice within the offered set', () => {
  for (let mask = 0; mask < 1 << builtins.length; mask++) {
    const names = builtins.filter((_, i) => Boolean(mask & (1 << i)));
    const block = memoryGuidance(names);
    const literal = 'Historical quote of memory_note and {{ memory_summary }}';
    const text = renderTemplate(block.template,{ memory_summary:literal });
    assert.equal(text.split(literal).length,2);
    const base = sessionBase('.',names);
    const files = attachmentGuide(names);
    for (const [instructions, reported] of [[base.text,base.toolHints], [files.text,files.toolHints],
      [block.template,block.toolHints]] as const) {
      const found = builtins.filter(n => instructions.includes(n));
      assert.deepEqual(found,reported);
      assert.ok(reported.every(n => names.includes(n)));
    }
    assert.equal(block.template.includes('<helm-mem-citation>'),
      names.includes('memory_read') || names.includes('memory_search'));
  }
});

test('full guidance keeps the original template while an empty catalog cannot request tools', () => {
  assert.equal(memoryGuidance(builtins).template,loadPrompt('read-path'));
  assert.deepEqual(attachmentGuide(builtins),attachmentGuide(undefined));
  assert.deepEqual(sessionBase('.',builtins),sessionBase('.',undefined));
  assert.equal(sessionBase('.',builtins).text.split('\n').length,12);
  assert.match(sessionBase('.',[]).text,/No tools are available/);
  assert.match(memoryGuidance([]).template,/updates are unavailable/);
  const review = ['read_file','doc_inspect','doc_read','list_session_files','memory_read','memory_search'];
  assert.match(sessionBase('.',review).text,/doc_inspect/);
  assert.doesNotMatch(sessionBase('.',review).text,/artifact_publish|doc_generate|ask_user/);
  assert.doesNotMatch(memoryGuidance(review).template,/memory_note/);
});
