import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { diagnose } from './diagnose.mjs';
import { wholeReadBody } from './local-read-receipt.mjs';
import { bindLocalInputs } from './local-input.mjs';
import { localTables } from './local-tables.mjs';

const left = '\uFEFF"id","name","note"\r\n1,"ACME, 上海","一行\r\n二行"\r\n2,"写""引号",\r\n';
const right = 'id,name,note\n3,,\n4,山,ok';
const halves = [['reports/a.csv',left],['报告/二.csv',right]];

// Use the real single-export analyser so position, delivery, and coverage are
// independently derived from the synthetic journal, invocation and wire rows.
function fixture(batches = [[halves, '清单\n共 4 条，另一口径 6 行。']], source = 'forwarded', ask = false) {
  const events = [], rows = [], history = [], messages = [], turns = [], reads = [];
  const paths = new Map(), versions = new Map();
  let n = 0, scope = {}, step = 0;
  const id = () => 'h_' + (++n).toString(16).padStart(32, '0');
  const size = s => Buffer.byteLength(s);
  const text = s => ({ version: id(), chars: s.length, bytes: size(s) });
  function push(kind, fields) {
    const e = { kind, fields, purpose: 'answer', runId: 'r', traceSeq: events.length * 3 + 1, step, ...scope };
    events.push(e);
    return e;
  }
  function journal(type, fields, message) {
    const e = push('journal.link', { type, ...fields });
    e.journalSeq = events.length;
    if (message) { history.push(fields); messages.push(message); }
    return e;
  }
  function turn(files, content = '') {
    step++;
    scope = { modelCallId: id(), dispatchId: id(), attemptId: id() };
    const count = history.length, body = JSON.stringify({ model: 'fixture', stream: true, max_tokens: 512, messages });
    push('context.budget', { historyCandidates: count, historyRange: [0, count], countProjected: count });
    push('model.requested', { messages: history.slice() });
    push('provider.attempted', {});
    const manifest = { format: 'chat_completions', bytes: size(body), messages: history.slice(),
      model: 'fixture', maxOutputTokens: 512, dispatchIndex: 0 };
    const sdk = push('transport.dispatched', manifest);
    const wire = source === 'sdk' ? sdk : push('transport.forwarded', manifest);
    const slots = [], tools = [], calls = [], raw = [];
    for (const [index, [path,, args]] of files.entries()) {
      const call = id(), tool = 'read_file', value = args ?? JSON.stringify({ path });
      slots.push({ index, tool, call, offered: true, argumentChars: value.length });
      tools.push({ index, name: tool, arguments: value });
      calls.push({ call, tool, arguments: text(value) });
      raw.push({ id: call, type: 'function', function: { name: tool, arguments: value } });
    }
    const output = { role: 'assistant', finish: files.length ? 'tool_calls' : 'stop', content: text(content), calls, opaqueChars: 0 };
    const end = push('provider.finished', { slots, output, opaqueChars: 0, slotsTruncated: false, dispatches: 1,
      finish: output.finish, validTerminal: true });
    const inputs = bindLocalInputs([wire], [{ body }], wire.kind, end);
    const saved = { state: 'ended', inputs, content, tools, reasoning_content: 'private' };
    rows.push({ seq: end.traceSeq, purpose: 'answer', partial: false, saved });
    const assistant = journal('message.assistant', output, { role: 'assistant', content, tool_calls: raw });
    turns.push({ end, wire, assistant, saved });
    scope = {};
    for (const [i,[path, body]] of files.entries()) {
      if (!paths.has(path)) paths.set(path, text(path));
      if (!versions.has(body)) versions.set(body, id());
      const meta = { tool: 'read_file', call: calls[i].call };
      const prepared = text(JSON.stringify({ path, offset: 0, limit: 2000 })), effective = text(JSON.stringify({ path }));
      const permission = push('tool.decision', { ...meta, stage: 'permission', outcome: ask ? 'ask' : 'allow' });
      push('tool.decision', { ...meta, stage: 'prepare', outcome: 'ready', input: prepared });
      const approval = ask ? id() : null;
      if (ask) {
        journal('approval.requested', { ...meta, approval, input: effective });
        journal('approval.resolved', { approval, decision: 'approved' });
      }
      const file = paths.get(path), lines = body.split('\n').length;
      const value = path + ' — lines 1-' + lines + ' of ' + lines + '\n' + body;
      const receipt = text(value);
      const start = push('tool.executing', { ...meta, path: file, approval, effective, prepared });
      const finish = push('tool.returned', { ...meta, outcome: 'returned', rawResult: receipt,
        read: { fileVersion: versions.get(body), path: file, exactUtf8: true, bytes: size(body), start: 0, end: lines,
          lines, selectedChars: body.length, returnedChars: body.length } });
      const delivered = journal('tool.finished', { ...meta, role: 'tool', content: receipt, error: false },
        { role: 'tool', tool_call_id: meta.call, content: value });
      reads.push({ start, finish, delivered, permission });
    }
  }
  for (const [files, statement] of batches) {
    journal('message.user', { role: 'user', content: text('test') }, { role: 'user', content: 'test' });
    turn(files);
    turn([], statement);
  }
  const through = events.at(-1).traceSeq;
  const data = { manifest: { through, scope: 'session' }, events, evidence: [], overview: { gaps: [], overall: {} } };
  const run = (cursor = through) => localTables(rows, diagnose(data, cursor), events);
  return { run, data, events, rows, turns, reads };
}

test('local-only CSV counts keep physical lines, logical records and each header separate', () => {
  const { run, events, rows, data, turns, reads } = fixture();
  const a = run();
  assert.deepEqual([a.covered,a.skipped,a.gaps,a.limited], [2,0,0,false]);
  const g = a.groups[0];
  assert.deepEqual(g.header, ['id','name','note']);
  assert.deepEqual([g.dataRows, g.physicalRows, g.withHeaders, g.withSingleHeader, g.physicalWithHeaders], [4,5,6,5,7]);
  assert.deepEqual(g.files.map(f => [f.path, f.dataRows, f.physicalRows]), [['reports/a.csv',2,3],['报告/二.csv',2,2]]);
  assert.deepEqual(g.mentions, [{ q: 2, seq: turns[1].end.traceSeq, line: 2, values: [4,6], kind: 'withHeaders', files: 2 }]);
  for (const [i,f] of g.files.entries()) {
    assert.deepEqual([f.q,f.seq,f.slot,f.returned,f.receipt,f.nextQ,f.input,f.nextEnd,f.message,f.boundary],
      [1,turns[0].end.traceSeq,i+1,reads[i].finish.traceSeq,reads[i].delivered.traceSeq,2,turns[1].wire.traceSeq,
        turns[1].end.traceSeq,i+3,'forwarded']);
  }
  const publicReport = diagnose(data);
  assert.doesNotMatch(JSON.stringify(a), /ACME|private|一行|另一口径/);
  assert.doesNotMatch(JSON.stringify(publicReport), /报告|ACME|reports\/a\.csv/);
  assert.doesNotMatch(localTables.toString(), /<\/script/i);
  const browser = runInNewContext(wholeReadBody.toString() + '\n(' + localTables.toString() + ')', { TextEncoder });
  assert.deepEqual(JSON.parse(JSON.stringify(browser(rows, publicReport, events))), a);
});

test('a CRLF table with an embedded line break keeps the same logical rows under both receipt conventions', () => {
  const f = fixture(), mark = f.reads[0].finish.fields.read;
  const original = f.run(), input = f.turns[1].saved.inputs[0];
  assert.equal(mark.lines, 5);
  Object.assign(mark, { physicalLines: 4, endsWithLf: true, lastPhysicalLineEmpty: false });
  assert.deepEqual(f.run(), original); // Physical metadata predates the header change.
  mark.headerMode = 'physical';
  assert.equal(f.run().covered, 1);
  input.body = input.body.replace('lines 1-5 of 5', 'lines 1-4 of 4');
  assert.deepEqual(f.run(), original);
  input.body = input.body.replace('lines 1-4 of 4', 'lines 1-4 of 5');
  assert.equal(f.run().covered, 1);
});

test('a complete SDK input is labeled separately from a downstream transfer', () => {
  for (const source of ['sdk','forwarded']) for (const ask of [true,false]) {
    const a = fixture([[halves, '4 rows are reported as 5.']], source, ask).run();
    assert.equal(a.covered,2);
    assert.equal(a.groups[0].mentions[0].kind,'withSingleHeader');
    assert.ok(a.groups[0].files.every(f => f.boundary === source));
  }
});

test('the receipt stays invisible until its receiving input is sealed, and a mention needs a durable answer', () => {
  const { run, turns, rows, events, data } = fixture();
  const sent = turns[1].wire.traceSeq, end = turns[1].end.traceSeq;
  assert.equal(run(sent).covered,0);
  assert.equal(run(end-1).covered,0);
  assert.equal(run(end).covered,2);
  assert.deepEqual(run(end).groups[0].mentions,[]);
  assert.equal(run().groups[0].mentions.length,1);
  // Supplying a full archive at a restricted cursor must never touch later fields.
  const guard = list => list.map(r => (r.traceSeq ?? r.seq) <= sent ? r :
    new Proxy(r, { get(o,k) {
      if (k === 'traceSeq' || k === 'seq') return o[k];
      assert.fail('future event accessed');
    } }));
  const result = localTables(guard(rows), diagnose(data,sent), guard(events));
  assert.equal(result.covered,0);
  assert.equal(result.gaps,2);
});

test('counts at the answer cannot include future files, while a later reread retains every evidence link', () => {
  const three = ['third.csv',right];
  const a = fixture([[halves,'4 rows, or 6 with both headers. 6 rows versus 9 rows.'],
    [[halves[1],three],'No figures here.']]);
  const g = a.run().groups[0];
  assert.deepEqual([g.files.length,g.reads,g.repeats,g.dataRows,g.withHeaders], [3,4,1,6,9]);
  assert.equal(g.mentions.length,1);
  assert.deepEqual(g.mentions[0].values,[4,6]);
  assert.equal(g.mentions[0].files,2);
  assert.equal(g.files[1].repeats,1);
  assert.equal(g.files[1].again[0].nextEnd,a.turns[3].end.traceSeq);
  assert.equal(g.files[1].again[0].receipt,a.reads[2].delivered.traceSeq);
  assert.equal(a.run(a.turns[3].wire.traceSeq).groups[0].repeats,0);
});

test('new file versions remain distinct across equal and changed schemas, with no misleading combined match', () => {
  const changed = [halves[0][0],left.replace('ACME','ACME2')];
  const reshaped = [halves[0][0],'id,owner\n1,A\n2,B'];
  const a = fixture([[halves,'earlier'], [[changed],'6 rows versus 9 rows'],
    [[changed,reshaped,halves[0]],'6 rows versus 7 rows']]);
  const { groups, covered, gaps } = a.run();
  assert.deepEqual([covered,gaps,groups.length], [6,0,2]);
  const [before, after] = groups;
  assert.deepEqual([before.versionsChanged, after.versionsChanged, before.repeats], [1,1,2]);
  assert.deepEqual(before.files.map(f=>[f.versionCount,f.repeats]),[[3,1],[1,0],[3,1]]);
  assert.equal(after.files[0].versionCount,3);
  assert.deepEqual(before.mentions,[]);
  assert.equal(a.run(a.turns[1].assistant.traceSeq).groups[0].versionsChanged,0);
});

test('empty fields count, but malformed rows, header ambiguity and untrusted path text are omitted', () => {
  const valid = ['orders.csv','"item, name",units\n,\n"",2\n'];
  const invalid = ['a,b\n', 'a,b\n1,2\n\n', 'a,b\n1', 'a,b\n1,2,3', 'a,b\n"unterminated,2',
    'a,b\nx"y,1', 'a,b\n"x"bad,1', 'a,b\r1,2', 'a,A\n1,2', 'a,\n1,2', 'a,b\nx,\ud800',
    '17,23\n1,2', '"multi\nline",field\n1,2', '<img>,target\n1,2', 'a,b\nnul,\0'];
  const paths = ['../a.csv','/a.csv','a//b.csv','a/../../b.csv','bad\u202epath.csv','x:' + '/a.csv'];
  const files = [valid, ['readme.md',right], ...invalid.map((s,i)=>[i+'.csv',s]),
    ...paths.map(p=>[p,right])];
  const a = fixture([[files,'No totals']]).run();
  assert.equal(a.gaps, invalid.length + paths.length);
  assert.equal(a.skipped,1);
  assert.equal(a.covered,1);
  assert.equal(a.groups[0].dataRows,2);
  assert.deepEqual(a.groups[0].header,['item, name','units']);
});

test('bad evidence cannot be replaced by a coincident path, size or adjacent proposal', () => {
  const file = ['input.csv',right];
  const alter = [
    f => { f.reads[0].finish.fields.read.exactUtf8 = false; },
    f => { f.reads[0].finish.fields.read.start = 1; },
    f => { f.reads[0].finish.fields.read.returnedChars--; },
    f => { f.reads[0].finish.fields.read.bytes++; },
    f => { f.reads[0].finish.fields.read.lines++; },
    f => { f.reads[0].finish.fields.read.path = { ...f.reads[0].start.fields.path, version: 'h_'+ 'a'.repeat(32) }; },
    f => { f.reads[0].permission.fields.outcome = 'deny'; },
    f => { f.reads[0].finish.fields.outcome = 'error'; },
    f => { f.reads[0].delivered.fields.content = { ...f.reads[0].delivered.fields.content,version:'h_'+'b'.repeat(32) }; },
    f => { f.turns[0].saved.tools.push(f.turns[0].saved.tools[0]); },
    f => { f.turns[0].saved.tools[0].arguments = f.turns[0].saved.tools[0].arguments.replace('input','other'); },
    f => { f.turns[0].end.fields.slots[0].offered = false; },
    f => { f.turns[0].end.fields.slotsTruncated = true; },
    f => { f.turns[1].wire.fields.bytes++; },
    f => { f.turns[1].wire.dispatchId = 'another'; },
    f => { f.turns[1].saved.inputs[0].source = 'sdk'; },
    f => { f.turns[1].saved.inputs[0].body = f.turns[1].saved.inputs[0].body.replace('input.csv —','other.csv —'); },
    f => { f.turns[1].saved.inputs[0].body = f.turns[1].saved.inputs[0].body.replace('input.csv','other.csv'); },
    f => { f.turns[1].saved.inputs[0].body = f.turns[1].saved.inputs[0].body.replace('tool_call_id','tool_call_Xx'); },
    f => { f.turns[1].saved.inputs[0].skipped = 'size'; },
    f => { f.turns[1].saved.inputs = []; },
    f => { f.turns[1].saved.inputs.push(f.turns[1].saved.inputs[0]); },
    f => { f.turns[1].saved.state = 'partial'; },
    f => { f.rows[1].partial = true; },
    f => { f.rows.shift(); },
    f => { f.rows.push(f.rows.at(-1)); },
    f => { f.data.overview.gaps.push('dropped'); },
  ];
  for (const [i, mutation] of alter.entries()) {
    const f = fixture([[[file],'done']]);
    mutation(f);
    const result = f.run();
    assert.equal(result.covered,0,'mutation ' + i);
    assert.equal(result.groups.length,0,'mutation ' + i);
  }
});

test('one version referring to incompatible content is ambiguous, not a harmless repeat', () => {
  const f = fixture([[[halves[0], [halves[0][0],left.replace('ACME','ABCD')]],'done']]);
  f.reads[1].finish.fields.read.fileVersion = f.reads[0].finish.fields.read.fileVersion;
  assert.deepEqual(f.run(), { groups: [], covered: 0, skipped: 0, gaps: 2, limited: false });
});

test('a duplicate path key is never resolved by the JSON parser last-key policy', () => {
  const file = ['valid.csv',right,'{"p\\u0061th":"stale.csv","path":"valid.csv"}'];
  const result = fixture([[[file],'done']]).run();
  assert.equal(result.covered,0);
  assert.equal(result.gaps,1);
});

test('numeric coincidences outside nearby row counts are not presented as matches', () => {
  for (const text of ['4 and 6', '4 行\n6 行', '4 行。6 行', 'Q4 and 6 rows', '4.2 or 6 rows',
    '#4 or 6 rows', '4% and 6 rows', '4 rows, 0.6 probability', '4 rows and ' + 'x'.repeat(100) + ' 6 records',
    '第4行和第6行', '第 **4** 行，另有 6 条', 'line 4 and 6 rows', '4 rows. 6 rows later', '行文中有 4 和 6']) {
    assert.deepEqual(fixture([[halves,text]]).run().groups[0].mentions, []);
  }
  const duplicates = [...halves, ['z1.csv','key,c\n1,x\n2,y'], ['z2.csv','key,c\n3,a\n4,b']];
  assert.ok(fixture([[duplicates,'4 or 6 rows']]).run().groups.every(g=>!g.mentions.length));
  const f = fixture([[halves,'no numbers']]);
  f.turns[1].saved.reasoning_content = '4 or 6 rows';
  assert.deepEqual(f.run().groups[0].mentions, []);
});

test('large, skipped or corrupt private inputs give no counts and no data fragments', () => {
  const f = fixture();
  const [v] = f.turns[1].saved.inputs;
  v.body = 'x'.repeat(2*1024*1024+1);
  assert.equal(f.run().limited, true);
  assert.equal(f.run().covered,0);
  v.body = '{';
  assert.equal(f.run().gaps,2);
  delete v.body;
  v.skipped = 'size';
  assert.equal(f.run().gaps,2);
});

test('only a committed answer that still carries every receipt can supply a numeric lead', () => {
  const f = fixture([[halves,'earlier'],[[['notes.md',right]],'4 行和 6 行']]);
  const input = f.turns[3].saved.inputs[0], original = input.body;
  assert.equal(f.run().groups[0].mentions[0].q,4);
  input.body = original.replace('ACME','ACMx');
  const group = f.run().groups[0];
  assert.equal(group.dataRows,4);
  assert.deepEqual(group.mentions,[]);
  input.body = original;
  f.turns[3].saved.inputs = [];
  assert.deepEqual(f.run().groups[0].mentions,[]);

  const fresh = fixture([[halves,'prelude'], [[halves[0]],'6 rows including 2 headers, 4 records']]);
  const sent = fresh.turns[3].saved.inputs[0];
  sent.body = sent.body.replace('ACME','ACMx');
  assert.deepEqual(fresh.run().groups[0].mentions[0].values, [4,6]);
  const reply = fresh.turns[3].assistant;
  reply.fields = { ...reply.fields, content: { ...reply.fields.content, version: 'h_'+'e'.repeat(32) } };
  assert.deepEqual(fresh.run().groups[0].mentions,[]);
});

test('gaps inside a read and duplicate admissions, execution or transfer boundaries suppress attribution', () => {
  const insert = (f,e,extra) => f.events.splice(f.events.indexOf(e)+1,0,{ ...e,traceSeq: e.traceSeq+1,...extra });
  const mutate = [
    f => insert(f,f.reads[0].start,{ kind: 'capture.gap', fields: { lostKind: 'tool.returned' } }),
    f => insert(f,f.reads[0].start),
    f => insert(f,f.reads[0].finish),
    f => insert(f,f.reads[0].delivered),
    f => insert(f,f.events.find(e=>e.fields.type === 'approval.requested')),
    f => insert(f,f.events.find(e=>e.fields.type === 'approval.resolved')),
    f => insert(f,f.turns[1].wire),
    f => insert(f,f.turns[1].end),
    f => insert(f,f.events.find(e=>e.kind === 'provider.attempted')),
  ];
  for (const [i, change] of mutate.entries()) {
    const f = fixture([[[halves[0]],'done']],'forwarded',true);
    change(f);
    assert.equal(f.run().covered,0,'mutation '+i);
  }
});

test('a selection narrower than the file cannot be reconciled with a claimed complete read', () => {
  const [path,body] = halves[1];
  const file = args => [[path,body,JSON.stringify({ path,...args })]];
  for (const args of [{ limit: 1 },{ offset: 1 },{ extra: true },{ limit: 0 }]) {
    assert.equal(fixture([[file(args),'done']]).run().covered,0);
  }
  assert.equal(fixture([[file({ limit: 3, offset: 0 }),'done']]).run().covered,1);
});

test('a generated mix of LF, CRLF, Unicode, embedded quotes, separators and empty fields round trips', () => {
  const values = ['', '"', '甲,乙', 'X\n\nY', '🧾', '  ', '"x"', 'A\nB, "c"', '\n', '\n尾行\n'];
  const quote = s => '"' + s.replaceAll('"','""') + '"';
  const expected = [];
  const files = Array.from({ length: 40 }, (_,i) => {
    const lines = [(i%3 ? '' : '\uFEFF') + (i%2 ? '编号,名称,备注' : '"编号",名称,"备注"')];
    const n = i%7+1, lf = i%2 ? '\n' : '\r\n';
    let physical = n;
    for (let j = 0; j < n; j++) {
      const row = [String(j),values[(i+j)%values.length],values[(i+3*j+2)%values.length]];
      physical += row.join('').split('\n').length - 1;
      lines.push(row.map(quote).join(','));
    }
    expected.push([n,physical]);
    return [i+'.CSV',lines.join('\n').replaceAll('\n',lf) + (i%4 < 2 ? lf : '')];
  });
  const result = fixture([[files,'done']]).run(), [g] = result.groups;
  assert.equal(result.groups.length,1);
  assert.equal(result.covered,files.length);
  assert.deepEqual(g.files.map(f=>[f.dataRows,f.physicalRows]),expected);
  assert.equal(g.withHeaders,g.dataRows+files.length);
  assert.equal(g.physicalWithHeaders,g.physicalRows+files.length);
});

test('a private SDK copy cannot replace a separately observed downstream input', () => {
  const f = fixture(), before = f.turns[1].saved.inputs[0];
  const sdk = f.events.find(e=>e.kind === 'transport.dispatched' && e.step === f.turns[1].end.step);
  f.turns[1].saved.inputs = [{ ...before, seq: sdk.traceSeq, source: 'sdk' }];
  assert.equal(f.run().covered,0);
  assert.equal(f.run().gaps,2);
});

test('a replacement that no longer parses still invalidates a formerly unambiguous path', () => {
  for (const body of ['', 'new,header\n1', 'new,header\n1,"unfinished']) {
    const change = [halves[0][0],body];
    const f = fixture([[halves,'earlier'], [[change],'4 行或 6 行']]);
    const { groups: [g], covered, gaps } = f.run();
    assert.deepEqual([g.files[0].versionCount,g.versionsChanged,g.dataRows,covered,gaps], [2,1,4,2,1]);
    assert.deepEqual(g.mentions,[]);
  }
});

test('a file exceeding the column budget leaves the result marked incomplete', () => {
  const header = Array.from({length:129},(_,i)=>'col'+i).join(',');
  const a = fixture([[[['wide.csv',header+'\n'+header]],'done']]).run();
  assert.equal(a.limited,true);
  assert.deepEqual(a.groups,[]);
});

test('a detached volume cannot borrow private payloads to infer a missing proposal', () => {
  const f = fixture();
  for (const cutoff of [f.turns[0].end.traceSeq, f.turns[0].assistant.traceSeq, f.reads[0].start.traceSeq]) {
    const events = f.events.filter(e => e.traceSeq >= cutoff);
    const report = diagnose({ ...f.data,events });
    const snapshot = localTables(f.rows,report,events);
    assert.equal(snapshot.covered,0);
    assert.deepEqual(snapshot.groups,[]);
  }
});

test('a capture gap during the originating invocation or answer prevents a confident association', () => {
  for (const t of [0,1]) {
    const f = fixture(), at = f.turns[t].wire;
    f.events.splice(f.events.indexOf(at)+1,0,{ ...at,kind: 'capture.gap',traceSeq: at.traceSeq+1,
      fields: { lostKind: 'provider.progress' } });
    assert.equal(f.run().covered,0);
  }
});
