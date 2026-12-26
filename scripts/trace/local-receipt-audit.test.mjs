import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { diagnose } from './diagnose.mjs';
import { localInputHistory } from './local-input-history.mjs';
import { localReadCounts } from './local-read-counts.mjs';
import { localReadDestinations } from './local-read-destinations.mjs';
import { wholeReadBody } from './local-read-receipt.mjs';
import { localReceiptAudit } from './local-receipt-audit.mjs';
import { localSplits } from './local-splits.mjs';
import { localSummaryClaims } from './local-summary-claims.mjs';

const dependencies = [localInputHistory, localReadCounts, localReadDestinations, wholeReadBody,
  localSplits, localSummaryClaims].map(f => f.toString()).join('\n');
const embedded = runInNewContext(dependencies + '\n(' + localReceiptAudit.toString() + ')', { TextEncoder });
const code = 'ABC012', path = 'private/表🍃.csv', header = 'source_line,code,description';
const target = '87,' + code + ',"private, example"';
const ordinary = header + '\n' + target + '\n';

// The analyzer consumes only the synthetic sealed messages and journal
// metadata below. Exercise both direct delivery and split summary inputs.
function fixture({ body = ordinary, split = false, name = path, replies = [], replay = false } = {}) {
  const events = [], rows = [], versions = new Map();
  const mark = text => {
    if (!versions.has(text)) versions.set(text, 'h_' + (versions.size + 1).toString(16).padStart(32, '0'));
    return { version: versions.get(text), chars: text.length, bytes: Buffer.byteLength(text) };
  };
  const lines = body.split('\n').length;
  const value = name + ' — lines 1-' + lines + ' of ' + lines + '\n' + body;
  const args = JSON.stringify({ path: name }), rawId = 'private-id', tool = 'read_file', call = 'ref';
  const proposal = { call, tool, arguments: mark(args) };
  const push = (kind, fields, scope) => {
    const e = { traceId: 'trace', runId: 'r', traceSeq: events.length + 1, kind, fields, ...scope };
    if (kind === 'journal.link') e.journalSeq = e.traceSeq;
    events.push(e);
    return e;
  };
  function turn(scope, messages, content, finish = 'stop', segment) {
    const q = rows.length + 1;
    const manifest = messages.map(m => m.role === 'assistant' ? { role: m.role, calls: [proposal] }
      : { role: m.role, content: mark(m.content), ...(m.role === 'tool' ? { call } : {}) });
    const projected = manifest.map(m => m.role === 'assistant' ? { ...m, content: mark('') } : m);
    push('model.requested', { messages: projected, segment }, scope);
    const attempt = { ...scope, attemptId: 'a' + q };
    push('provider.attempted', {}, attempt);
    const send = { ...attempt, dispatchId: 'd' + q };
    const body = JSON.stringify({ model: 'fixture', messages });
    const fields = { bytes: Buffer.byteLength(body), format: 'chat_completions', messages: manifest };
    const sdk = push('transport.dispatched', { ...fields, route: 'official' }, send);
    const wire = replay ? push('transport.forwarded', { ...fields, route: 'replay', transform: 'unchanged' }, send) : sdk;
    const tools = q === 1 ? [{ index: 0, name: tool, id: rawId, arguments: args }] : [];
    const slots = q === 1 ? [{ index: 0, tool, call, offered: true, argumentChars: args.length }] : [];
    const output = { content: mark(content), opaqueChars: code.length, calls: q === 1 ? [proposal] : [] };
    const end = push('provider.finished', { usageState: 'settled', validTerminal: true, finish, slots,
      slotsTruncated: false, dispatches: 1, contentChars: content.length, opaqueChars: code.length, output,
      usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 } }, send);
    rows.push({ seq: end.traceSeq, partial: finish === 'length', purpose: scope.purpose,
      saved: { state: 'ended', content, reasoning_content: code, tools,
        inputs: [{ seq: wire.traceSeq, source: replay ? 'forwarded' : 'sdk', body }] } });
    return output;
  }

  const origin = { purpose: 'answer', modelCallId: 'origin', step: 1 };
  const proposalOutput = turn(origin, [{ role: 'user', content: 'read' }], '', 'tool_calls');
  push('journal.link', { ...proposalOutput, type: 'message.assistant', role: 'assistant', finish: 'tool_calls' }, origin);
  const read = { path: mark(name), fileVersion: mark(body).version, bytes: Buffer.byteLength(body),
    exactUtf8: true, lines, start: 0, end: lines, selectedChars: body.length, returnedChars: body.length };
  const start = push('tool.executing', { call, tool, path: mark(name) });
  const returned = push('tool.returned', { call, tool, rawResult: mark(value), read, outcome: 'returned' });
  const receipt = push('journal.link', { role: 'tool', type: 'tool.finished', call, tool, content: mark(value), error: false });
  const unit = 'utf16_code_unit';
  if (!split) {
    const next = { purpose: 'answer', step: 2, modelCallId: 'answer' };
    push('context.budget', { stage: 'before', historyCandidates: 2, historyRange: [0, 2], countProjected: 2 }, next);
    turn(next, [{ role: 'assistant', content: null, tool_calls: [
      { type: 'function', id: rawId, function: { name: tool, arguments: args } },
    ] }, { role: 'tool', tool_call_id: rawId, content: value }], 'ack');
  } else {
    const summary = { purpose: 'summary', compactionId: 'split' };
    const prefix = 'TOOL RESULT (ok):\n', rendered = prefix + value;
    push('context.compaction', { planned: true, prefix: [1, 2], durableCount: 2 }, summary);
    push('context.segment', { stage: 'render', unit, sources: [{ ...receipt.fields, index: 0, historyIndex: 1,
      rendered: mark(rendered), included: [[0, value.length]], omitted: [], argumentRanges: [],
      contentRange: [prefix.length, rendered.length] }] }, summary);
    const cuts = [0, prefix.length + 3, rendered.indexOf(code) + 2, rendered.length];
    for (let i = 0; i < cuts.length - 1; i++) {
      const scope = { ...summary, modelCallId: 'split' + i }, prior = i ? code : '';
      const suffix = i ? ' (continues a prior message)' : '';
      const lead = 'Existing summary (may be bounded):\n' + prior + '\n\nConversation segment ' + (i + 1) + suffix + ':\n';
      const part = lead + rendered.slice(cuts[i], cuts[i + 1]), continues = cuts[i + 1] < rendered.length;
      const text = part + (continues ? '\n[... message continues in the next summary segment ...]\n' : '');
      push('context.segment', { stage: 'segment', unit, segment: i, prior: mark(prior), bounded: mark(prior),
        omitted: [], spans: [{ index: 0, historyIndex: 1, from: [cuts[i], cuts[i + 1]],
          to: [lead.length, part.length], continues }] }, scope);
      turn(scope, [{ role: 'user', content: text }], code, 'stop', i);
      push('context.segment', { stage: 'summary_output', unit, segment: i, generated: mark(code) }, scope);
    }
  }
  for (const [i, [input, text, finish]] of replies.entries()) {
    const scope = { purpose: 'summary', compactionId: 'additional', modelCallId: 'summary' + i };
    turn(scope, [{ role: 'user', content: input }], text, finish, i);
  }
  const n = rows.length;
  const data = { events, evidence: [], manifest: { scope: 'session', through: events.length },
    overview: { gaps: [], overall: { modelCalls: n, attempts: n, dispatches: n, terminals: n, pending: 0, settled: n,
      totalTokens: n * 5, provisionalTokens: 0 } } };
  return { rows, data, start, returned, receipt };
}
function inspect(b, through = b.data.manifest.through, query = code) {
  const args = [query, diagnose(b.data, through), b.data.events, b.rows];
  const result = localReceiptAudit(...args);
  assert.equal(JSON.stringify(embedded(...args)), JSON.stringify(result));
  assert.doesNotMatch(JSON.stringify(result), /private|ABC012|\.csv|source_line|description|tool_call_id|reasoning_content/);
  return result;
}
function reveal(b, parts) {
  return parts.map(p => {
    const item = b.rows[p.q - 1];
    assert.equal(item.seq, p.seq);
    const [input] = item.saved.inputs;
    assert.equal(p.wire, input.seq);
    return JSON.parse(input.body).messages[p.position - 1].content.slice(p.from, p.to);
  }).join('');
}

test('maps a physical CSV line to a full read and compares each summary input and output independently', () => {
  const b = fixture({ replies: [[target, '🍃 ' + code], ['other', 'header\r\n' + target + '\r\n'],
    [target, 'x' + code + ' ' + code + '9 ' + code + '-test'], ['other', code, 'length']] });
  const before = structuredClone(b);
  const value = inspect(b);
  assert.deepEqual(b, before);
  assert.deepEqual([value.incomplete, value.limited, value.hits.length], [false, false, 1]);
  const [hit] = value.hits;
  assert.deepEqual([hit.origin, hit.source, hit.returned, hit.line, hit.sourceLine], [1, 8, 7, 2, 87]);
  assert.equal(reveal(b, hit.pathPieces), path);
  assert.equal(reveal(b, hit.pieces), target);
  assert.deepEqual(hit.summaries.map(s => [s.q, s.inputWhole, s.whole, s.partial]),
    [[3, true, false, false], [4, false, true, false], [6, false, false, true]]);
  for (const s of hit.summaries)
    assert.equal(b.rows[s.q - 1].saved.content.slice(s.offset, s.offset + s.length), code);
});

test('waits for all pieces of a split receipt and keeps a replay distinct', () => {
  const b = fixture({ split: true, replay: true });
  assert.deepEqual(inspect(b, b.rows[3].seq - 1).hits, []);
  const [hit] = inspect(b).hits;
  assert.deepEqual(hit.pathPieces.map(p => p.q), [2, 3]);
  assert.deepEqual(hit.pieces.map(p => p.q), [3, 4]);
  assert.equal(reveal(b, hit.pathPieces), path);
  assert.equal(reveal(b, hit.pieces), target);
  assert.deepEqual(hit.summaries.map(s => [s.q, s.whole, s.replay]), [[4, false, true]]);
  b.rows[2].saved.inputs = [];
  assert.deepEqual(inspect(b).hits, []);
});

test('a repeated identifier does not imply the same source row or a complete quotation', () => {
  const another = '91,"' + code + '","a ""quoted"" caption"';
  const body = '\uFEFF' + [header, '52,ZZ199,"two', '87,' + code + ',false positive"', target,
    '19,ABC0123,other', '22,Z8,' + code, another].join('\r\n');
  const b = fixture({ body, replies: [[another, target], ['other', target + ',extra'], [target, '> ' + another]] });
  const { hits } = inspect(b);
  assert.deepEqual(hits.map(v => [v.line, v.sourceLine]), [[4, 87], [7, 91]]);
  assert.deepEqual(hits.map(v => reveal(b, v.pieces)), [target, another]);
  assert.deepEqual(hits.map(v => v.summaries.map(s => [s.inputWhole, s.whole])),
    [[[false, true], [false, false], [true, false]], [[true, false], [false, false], [false, false]]]);
});

test('only the currently visible and verified terminal may supply the row or summary', () => {
  const b = fixture({ replies: [[ordinary, target]] });
  assert.deepEqual(inspect(b, b.rows[1].seq - 1).hits, []);
  const before = inspect(b, b.rows[2].seq - 1);
  assert.deepEqual(before.hits[0].summaries, []);
  assert.equal(inspect(b).hits[0].summaries[0].whole, true);
  b.rows[2].saved.content = 'future ' + code;
  assert.deepEqual(inspect(b, b.rows[2].seq - 1), before);
  assert.deepEqual(inspect(b).hits[0].summaries, []);
  b.rows[2].saved.inputs = [];
  assert.deepEqual(inspect(b).hits[0].summaries, []);
  for (const edit of [
    x => { x.start.fields.tool = 'other'; }, x => { x.returned.fields.read.exactUtf8 = false; },
    x => { x.receipt.fields.error = true; }, x => { x.rows[0].saved.tools[0].id = 'wrong'; },
    x => { delete x.rows[0].saved; }, x => { delete x.rows[1].saved.inputs; },
    x => { x.rows.push(x.rows[0]); }, x => { x.data.overview.gaps.push('corrupt'); },
    x => { x.data.events[1].kind = 'capture.gap'; }, x => { x.rows[1].saved.inputs[0].source = 'forwarded'; },
  ]) {
    const x = fixture({ replies: [[ordinary, ordinary]] });
    edit(x);
    assert.deepEqual(inspect(x).hits, [], edit.toString());
  }
});

test('rejects ambiguous tables, partial fields and arbitrary search text', () => {
  const b = fixture();
  for (const query of [null, 'private', '', '012', code + '.', code + ' ', code + '\n', 'a1'.repeat(40)])
    assert.deepEqual(inspect(b, undefined, query).hits, []);
  assert.deepEqual(inspect(fixture({ name: 'private.txt' })).hits, []);
  for (const body of [ordinary.replace('source_line', 'rank'), ordinary.replace('code', 'other'),
    ordinary.replace('description', 'code'), ordinary.replace('87,', '-2,'), ordinary.replace('87,', '9.1,'),
    ordinary.replace('87,', '9999999999999999999999999999,'), ordinary.replace('87,', '87,,'),
    ordinary + '7,Z1,"unterminated', ordinary.replace(code, code + '9')]) {
    assert.deepEqual(inspect(fixture({ body })).hits, []);
  }
  const many = fixture({ body: header + '\n' + (target + '\n').repeat(65) });
  assert.deepEqual(inspect(many), { hits: [], incomplete: true, limited: true });
});
