import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { textToolSignal } from './local-text-tools.mjs';

const forms = [
  ['｜｜DSML｜｜ ', 'calls'], ['||DSML|| ', 'calls'],
  ['｜DSML｜', 'tool_calls'], ['|DSML|', 'tool_calls'],
];
function sample([mark, root] = forms[0], value = 'private-marker') {
  const start = '<' + mark + root + '>\r\n';
  const invoke = '<' + mark + 'invoke name="fake_action">';
  const param = '<' + mark + 'parameter name="fake_field" string="true">';
  const endParam = '</' + mark + 'parameter>';
  const endInvoke = '</' + mark + 'invoke>';
  const end = '</' + mark + root + '>';
  const body = invoke + '\n' + param + value + endParam + '\n' + endInvoke;
  return { start, invoke, param, endParam, endInvoke, end, body, full: start + body + '\r\n' + end };
}
const f = sample();

test('textToolSignal recognizes only the outer shape and returns no tool data', () => {
  for (const form of forms) {
    const { start, invoke, param, endParam, endInvoke, end, full } = sample(form, '合成例子🍃 <tag/> {"x":1}\n');
    const first = param + 'opaque' + endParam;
    const second = param.replace('true', 'false') + 'false' + endParam;
    const third = param.replace(' string="true"', '') + endParam;
    const nested = invoke + first + second + third + endInvoke;
    const empty = invoke + endInvoke;
    for (const content of [full, '\uFEFF\r\n \t\r\n   ' + full + '\n\t', start + empty + end,
      start + nested + '\r\n' + empty + end]) {
      const result = textToolSignal(content, 0);
      assert.deepEqual(result, { state: 'complete' });
      assert.deepEqual(Reflect.ownKeys(result), ['state']);
    }
  }
});

test('every cut after an unambiguous invocation begins is partial, including cuts within closing tags', () => {
  for (const form of forms) {
    const { start, invoke, full } = sample(form);
    const threshold = start.length + invoke.indexOf('fake_action') + 1;
    for (let i = 0; i < threshold; i++) assert.equal(textToolSignal(full.slice(0, i), 0), null, String(i));
    for (let i = threshold; i < full.length; i++) {
      assert.deepEqual(textToolSignal(full.slice(0, i), 0), { state: 'partial' }, String(i));
    }
  }
});

test('illustrations, quotes, code blocks, explanations and embedded snippets do not trigger a warning', () => {
  const partial = f.start + f.invoke + '\n' + f.param + 'opaque';
  for (const value of [f.full, partial]) {
    for (const prefix of ['示例如下\n', 'before ', '> ', '“', '    ', '\r\n\t', '`', '```xml\n', '~~~\n', '<pre>']) {
      assert.equal(textToolSignal(prefix + value, 0), null);
    }
  }
  for (const suffix of ['.', '”', ' 说明', '\nnext', '\n```', f.full]) assert.equal(textToolSignal(f.full + suffix, 0), null);
  for (const value of ['plain answer', '%3C%7CDSML', '工具返回成功', '<tool_calls><invoke name="a"></invoke></tool_calls>',
    f.full.replaceAll('<', '&lt;'), f.body, f.start, f.start + f.end, f.start + f.param + f.endParam + f.end]) {
    assert.equal(textToolSignal(value, 0), null);
  }
});

test('contradictory syntax and mixed delimiters are not silently labelled as truncation', () => {
  for (const value of [
    f.full.replace('fake_action', ''), f.full.replace('fake_action', 'bad name'),
    f.full.replace('fake_field', ''), f.full.replace('true', 'TRUE'),
    f.full.replace(f.param, 'text'), f.full.replace(f.invoke, f.invoke + 'explanation'),
    f.full.replace(f.endParam, ''), f.full.replace(f.endInvoke, ''), f.full.replace(f.end, f.endParam),
    f.full.replace(f.end, sample(forms[1]).end), f.full.replace(f.endParam, sample(forms[1]).endParam),
    f.full.replace('DSML', 'dsml'), f.full.replace(f.endInvoke, f.endInvoke + f.endInvoke),
  ]) assert.equal(textToolSignal(value, 0), null);
});

test('require an explicit numeric zero slot count and a primitive string without coercion', () => {
  const hostile = new Proxy({}, { get() { throw new Error('must not inspect'); } });
  for (const value of [1, -1, NaN, null, undefined, false, '0', 0n, [], hostile]) {
    assert.equal(textToolSignal(f.full, value), null);
    assert.equal(textToolSignal(f.full.slice(0, -1), value), null);
    assert.equal(textToolSignal(value, 0), null);
  }
});

test('bounded input is inspected through its end, with oversized names or input left unclassified', () => {
  const n = 1_048_576 - sample(forms[1], '').full.length;
  const content = sample(forms[1], '<'.repeat(n)).full;
  assert.deepEqual(textToolSignal(content, 0), { state: 'complete' });
  assert.equal(textToolSignal(content + '\n', 0), null);
  assert.equal(textToolSignal(content.slice(0, -1) + '?', 0), null);
  assert.deepEqual(textToolSignal(f.full.replace('fake_action', 'x'.repeat(256)), 0), { state: 'complete' });
  assert.equal(textToolSignal(f.full.replace('fake_action', 'x'.repeat(257)), 0), null);
});

test('the same self-contained function works in the private viewer without interpreting model text', () => {
  const source = textToolSignal.toString();
  assert.doesNotMatch(source, /<\/script/i);
  const sandbox = { marker: 0 };
  const embedded = runInNewContext('(' + source + ')', sandbox, { contextCodeGeneration: { strings: false, wasm: false } });
  const value = sample(forms[0], 'globalThis.marker = 1; <b>opaque</b>').full;
  for (const content of [value, value.slice(0, -1), '> ' + value]) {
    assert.equal(JSON.stringify(embedded(content, 0)), JSON.stringify(textToolSignal(content, 0)));
  }
  assert.equal(sandbox.marker, 0);
});
