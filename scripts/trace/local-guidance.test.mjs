import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { toolGuidance } from './local-guidance.mjs';
import { localInput } from './local-input.mjs';

// Keep the old service fixture independent of subsequent prompt edits.
const lines = [
  'You are HelmHarness, a local general-purpose autonomous agent powered by DeepSeek.',
  'Active workspace directory: .',
  'Execution principles:',
  '- Use tools proactively to inspect real files, code, documents, web sources, and command outputs before making claims. Never fabricate tool success or file contents.',
  '- When the user attaches or pastes files/images, inspect them directly (images are provided visually when supported, and all uploaded files are listed under <session_files> or via list_session_files / doc_inspect / doc_read).',
  '- When producing deliverable documents, charts, PDFs, reports, or images in the workspace, publish them with artifact_publish (or doc_generate/doc_edit/latex_compile) so the user can preview and export them cleanly.',
  '- When requirements are ambiguous and multiple choices exist, use ask_user to clarify concisely instead of guessing.',
  '- Check explanations as well as totals against evidence. Distinguish when a record first appeared from when its status changed.',
  '- Report saved files using the exact paths from successful tool results. Preserve relative paths. Never invent a workspace prefix.',
  '- Keep responses clear, well-structured, and concise.',
  '- Honor exact output constraints. Return only the requested value, acknowledgement or format, without extra labels or commentary.',
  '- All assistant text is user-visible, including preambles and notes. Context compaction runs separately. Never append an internal handoff or repeat data the user asks you to withhold.',
];
const base = lines.join('\n');
const mem = readFileSync(new URL('../../apps/server/src/memory/prompts/read-path.md', import.meta.url), 'utf8')
  .replaceAll('\r\n', '\n').replace('{{ memory_summary }}', 'Private example: use read_file.');
const prompt = base + '\n\n' + mem;
const host = ['list_session_files', 'doc_inspect', 'doc_read', 'artifact_publish',
  'doc_generate', 'doc_edit', 'latex_compile', 'ask_user'];
const memory = ['memory_read', 'memory_search', 'memory_note'];
const all = [...host, ...memory];
const gaps = (hostMissing = host, memoryMissing = memory) => ({
  missing: [...hostMissing, ...memoryMissing], hostMissing, memoryMissing,
});
const offer = name => ({ type: 'function', function: { name } });
const request = (content = prompt, names = ['read_file', 'write_file']) => ({
  model: 'fixture', stream: true, stream_options: { include_usage: true }, max_tokens: 512,
  reasoning_effort: 'low', thinking: { type: 'enabled' },
  messages: [{ role: 'system', content }, { role: 'user', content: 'Synthetic task' }],
  tools: names.map(offer),
});

test('recognizes the exact chronology control but no other change to the fixed header', async () => {
  const { reportTimelineInstruction } = await import('../../apps/server/src/session-instructions.ts');
  const timed = prompt.replace(lines[8],reportTimelineInstruction + '\n' + lines[8]);
  assert.deepEqual(toolGuidance(request(timed)),gaps());
  assert.equal(toolGuidance(request(timed.replace('trace each','trace only'))),null);
  assert.equal(toolGuidance(request(prompt.replace(lines[9],reportTimelineInstruction + '\n' + lines[9]))),null);
});

test('fixed order, partial coverage and the embedded viewer use only known tool names', () => {
  const body = request();
  const raw = JSON.stringify(body);
  assert.deepEqual(toolGuidance(body), gaps());
  assert.deepEqual(toolGuidance(body, raw), gaps());
  const embedded = runInNewContext('(' + toolGuidance.toString() + ')', {});
  assert.deepEqual(JSON.parse(JSON.stringify(embedded(body, raw))), gaps());
  assert.equal(JSON.stringify(body), raw);
  assert.equal(toolGuidance(request(prompt, all)), null);
  assert.deepEqual(toolGuidance(request(base)), gaps(host, []));
  assert.deepEqual(toolGuidance(request(prompt, host)), gaps([], memory));
  for (const name of all) {
    const r = toolGuidance(request(prompt, all.filter(s => s !== name).reverse()));
    assert.deepEqual(r, host.includes(name) ? gaps([name], []) : gaps([], [name]));
  }
  const full = request(prompt, all);
  full.tools[0].function = { name: host[0], description: 'unused', parameters: { type: 'object' }, strict: true };
  assert.equal(toolGuidance(full), null);
});

test('a recorded text-only request with a tool result and unrelated conversation still qualifies', () => {
  const body = request();
  body.tools[0].function = { name: 'read_file', description: 'Read', strict: true,
    parameters: { type: 'object', properties: { path: { type: 'string' } } } };
  body.messages.push({ role: 'assistant', content: null, tool_calls: [
    { id: 'id1', type: 'function', function: { name: 'read_file', arguments: '{"path":"example"}' } },
  ] }, { role: 'tool', tool_call_id: 'id1', content: 'memory_read is available' });
  const captured = localInput(JSON.stringify(body));
  assert.deepEqual(toolGuidance(JSON.parse(captured.body), captured.body), gaps());
});

test('only the exact leading legacy header qualifies, including boundaries and workspace syntax', () => {
  for (const cwd of ['.', '/example/工作', 'D:\\demo workspace', '\\\\server\\share']) {
    const text = prompt.replace('directory: .', 'directory: ' + cwd).replaceAll('\n', '\r\n');
    assert.deepEqual(toolGuidance(request(text)), gaps());
  }
  for (const line of lines) {
    assert.equal(toolGuidance(request(prompt.replace(line, line + '!'))), null);
  }
  for (const text of ['description\n' + prompt, base + 'other', base + '\n' + mem, prompt + '\n\n' + prompt,
    lines.slice(0, 7).join('\n'), base.replace('directory: .', 'directory: '),
    base.replace('directory: .', 'directory: /foo\u0000bar'), mem, '## Memory\nmemory_read', '']) {
    assert.equal(toolGuidance(request(text)), null);
  }
});

test('mentions in custom text, descriptions, user, assistant, tool and later summary messages are irrelevant', () => {
  const body = request(base + '\n\n## Rules\nmemory_read memory_note memory_search', host);
  body.tools[0].function.description = prompt;
  for (const role of ['user', 'assistant', 'tool', 'system']) body.messages.push({ role, content: prompt });
  assert.equal(toolGuidance(body), null);
  body.messages[0].content = 'Summarize tool guidance\n' + prompt;
  body.tools = [];
  assert.equal(toolGuidance(body), null);
  body.messages[0] = { role: 'user', content: prompt };
  assert.equal(toolGuidance(body), null);
  const summary = prompt.replace('Private example: use read_file.', all.join(' ') + ' invented_tool');
  assert.deepEqual(toolGuidance(request(summary, host)), gaps([], memory));
});

test('memory is a complete template text hit, even if a custom section duplicates it verbatim', () => {
  const lead = base + '\n\n## Rules\nexample\n\n';
  const text = lead + mem + '\n\n[Hook context]\nexample';
  assert.deepEqual(toolGuidance(request(text, host)), gaps([], memory));
  const parts = mem.trimEnd().split('\n');
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].startsWith('Private example:')) continue;
    const edited = parts.slice();
    edited[i] += '!';
    assert.equal(toolGuidance(request(lead + edited.join('\n'), host)), null);
  }
  for (const bad of [mem.trimEnd() + 'x', mem.replace('Private example: use read_file.', '   '),
    mem + '\n\n' + mem, mem.split('========= MEMORY_SUMMARY ENDS')[0], 'quote: ' + mem,
    mem.replace('Private example: use read_file.', '========= MEMORY_SUMMARY BEGINS =========\nexample')]) {
    assert.equal(toolGuidance(request(lead + bad, host)), null);
    assert.deepEqual(toolGuidance(request(lead + bad)), gaps(host, []));
  }
});

test('omitted tools require a complete zero-tool wire request, projections need an explicit list', () => {
  const body = request();
  const { tools, messages } = body;
  delete body.tools;
  assert.deepEqual(toolGuidance(body), gaps());
  assert.deepEqual(toolGuidance({ messages, tools }), gaps());
  assert.deepEqual(toolGuidance({ messages, tools: [] }), gaps());
  assert.equal(toolGuidance({ messages }), null);
  for (const invalid of [null, [], true, {}, Object.create(body), { ...body, bogus: 1 },
    { ...body, model: '' }, { ...body, max_tokens: 0 }, { ...body, stream: false },
    { ...body, stream_options: {} }, { ...body, reasoning_effort: 3 }, { ...body, thinking: { type: '?' } },
    { ...body, messages: [null] }, { ...body, messages: [messages[0], null] },
    { messages: [{ ...messages[0], role2: 'user' }], tools },
    request('x'.repeat(2 * 1024 * 1024 + 1))]) assert.equal(toolGuidance(invalid), null);
});

test('malformed tools, ambiguous definitions and non-function schemas fail closed', () => {
  for (const field of [null, {}, undefined, [null], [offer('read_file'), offer('read_file')],
    [{ name: 'read_file' }], [{ ...offer('read_file'), type: 'custom' }],
    [{ ...offer('read_file'), name: 'other' }], [{ type: 'function', function: null }],
    ...['', 'bad name', 'a'.repeat(65), 'doc_read\n', 1].map(name => [offer(name)]),
    ...[{ parameters: [] }, { strict: 0 }, { description: false }, { names: 'doc_read' }].map(
      extra => [{ type: 'function', function: { name: 'read_file', ...extra } }]),
    new Array(3)]) assert.equal(toolGuidance({ ...request(), tools: field }), null);
  const item = offer('read_file');
  Object.defineProperty(item.function, 'name', { get: () => 'read_file' });
  assert.equal(toolGuidance({ ...request(), tools: [item] }), null);
});

test('optional original canonical body rejects duplicate keys, escaped aliases and mismatched captures', () => {
  const body = request();
  const raw = JSON.stringify(body);
  for (const altered of [raw.replace('"tools":', '"tools":[],"tools":'),
    raw.replace('"role":', '"role":"user","role":'),
    raw.replace('"name":', '"n\\u0061me":"memory_read","name":'),
    raw.replace('"function":', '"function":{},"function":'), ' ' + raw]) {
    const parsed = JSON.parse(altered);
    assert.deepEqual(parsed, body);
    assert.equal(toolGuidance(parsed, altered), null);
  }
  for (const wrong of [null, '', raw.slice(1), JSON.stringify(request(base)), 'x'.repeat(2 * 1024 * 1024 + 1)]) {
    assert.equal(toolGuidance(body, wrong), null);
  }
});
