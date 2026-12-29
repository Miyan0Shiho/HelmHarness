import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HistoryMessage, SessionFileRecord, StageCheckpointView, ToolCall } from '../src/api/types.ts';
import { extractSources, sourceTag } from '../src/lib/sources.ts';
import { receiptFilePath } from '../src/lib/tool-receipts.ts';
import { groupMessagesIntoTurns } from '../src/lib/turns.ts';
import type { LiveToolEntry } from '../src/stores/sessions-store.ts';

function proposal(name: string, id = 'x', path = 'proposed.txt'): ToolCall {
  return { name, id, argumentsJson: JSON.stringify({ path, url: 'https://proposal.test/', content: 'text' }) };
}
function ask(...toolCalls: ToolCall[]): HistoryMessage {
  return { role: 'assistant', toolCalls, content: '', reasoning: '', finishReason: 'tool_calls' };
}
function receipt(content: string, isError = false, toolCallId = 'x', structuredContent?: unknown) {
  return { role: 'tool' as const, content, isError, toolCallId, structuredContent };
}
function input(messages: HistoryMessage[], options: {
  liveTools?: Record<string, LiveToolEntry>;
  messageRunIds?: (string | null)[];
  checkpoints?: StageCheckpointView[];
  sessionFiles?: SessionFileRecord[];
} = {}) {
  return {
    messages, messageRunIds: messages.map(() => 'r'), checkpoints: [], sessionFiles: [],
    liveTools: {}, observability: null, cutIndex: 0, ...options,
  };
}
function files(extracted: ReturnType<typeof extractSources>) {
  return extracted.workspaceSources.map(item => [item.relPath, sourceTag(item)]);
}
function stage(runId: string, toolName: string, ...paths: string[]): StageCheckpointView {
  return {
    checkpointId: 'cp-' + runId, runId, createdAt: 1, scopeNotice: '', nonRecoverableOps: [],
    files: paths.map(relPath => ({
      relPath, entryId: runId + relPath, toolName, toolCallId: 'x', beforeExists: false, afterExists: true,
      externallyModified: false, diffPreview: '', currentSha256: 'a'.repeat(64),
    })),
  };
}
function turn(data: ReturnType<typeof input>) {
  const first = groupMessagesIntoTurns(data).activeTurns[0]!;
  return { stats: first.stats, nodes: first.processSteps.flatMap(step => step.kind === 'assistant_step' ? step.tools : []) };
}

test('approval, denial, execution failure and cross-run results never supply a successful source', () => {
  for (const name of ['write_file', 'read_file', 'web_fetch', 'browser_navigate']) {
    const call = ask(proposal(name));
    for (const data of [
      input([call]),
      input([call, receipt('https://denied.test/', true)]),
      input([call, receipt('failed', true, 'x', { targetUrl: 'https://failed.test/' })]),
      input([call, receipt('Wrote 1 bytes to wrong.txt')], { messageRunIds: ['r', 'elsewhere'] }),
      input([call, { role: 'user', content: 'intervening' }, receipt('Wrote 1 bytes to wrong.txt')]),
    ]) {
      const result = extractSources(data);
      assert.deepEqual(result.workspaceSources, []);
      assert.deepEqual(result.webSources, []);
      assert.equal(result.unconfirmedTargets, 0);
      const { stats } = turn(data);
      assert.equal(stats.errorCount + stats.unconfirmedCount, 1);
      assert.doesNotMatch(stats.summaryLabel, /成功|修改|查阅|网页操作/);
    }
  }
});

test('a successful read uses the adapter receipt, never the proposed path, even after reload', () => {
  const actual = receipt('目录/实际..txt — lines 1-1 of 1\ntext');
  const data = input([ask(proposal('read_file')), actual], { liveTools: { x: {
    runId: 'r', toolCallId: 'x', toolName: 'read_file', status: 'done', message: actual,
    input: { path: '目录/实际..txt' }, startedAt: 0, finishedAt: 1, subcalls: [],
  } } });
  for (const view of [data, input(structuredClone(data.messages))]) {
    const sources = extractSources(view);
    assert.deepEqual(files(sources), [['目录/实际..txt', '读取请求成功']]);
    assert.equal(sources.unconfirmedTargets, 0);
  }
  for (const content of ['unrecognized format', '../outside — lines 1-1 of 1\ntext', 'C:\\outside — EOF (0 lines)\n']) {
    const sources = extractSources(input([ask(proposal('read_file')), receipt(content)]));
    assert.deepEqual(files(sources), []);
    assert.equal(sources.unconfirmedTargets, 1);
  }
});

test('empty reads and past-end offsets identify a target only when the adapter header is unambiguous', () => {
  const read = ask(proposal('read_file'));
  for (const content of [
    'actual.txt — EOF (0 lines)\n', 'actual.txt: offset 100 is past the end (1 line).',
    'actual.txt — lines 1-1 of 1\nbody',
  ]) {
    assert.deepEqual(files(extractSources(input([read, receipt(content)]))), [['actual.txt', '读取请求成功']]);
    // POSIX allows a filename to contain what looks like a receipt header.
    const ambiguous = extractSources(input([read, receipt('different.txt — lines 1-1 of 1\n' + content)]));
    assert.deepEqual(ambiguous.workspaceSources, []);
    assert.equal(ambiguous.unconfirmedTargets, 1);
  }
});

test('only explicit tool receipts or checkpoint records can identify a write target', () => {
  const write = ask(proposal('write_file'));
  const data = input([write, receipt('Wrote 4 bytes to actual.txt')]);
  assert.deepEqual(files(extractSources(data)), [['actual.txt', '写入请求成功']]);
  assert.match(turn(data).stats.summaryLabel, /写操作成功 1 次/);
  assert.doesNotMatch(turn(data).stats.summaryLabel, /修改/);
  const changed = extractSources({ ...data, checkpoints: [stage('r', 'write_file', 'actual.txt')] });
  assert.deepEqual(files(changed), [['actual.txt', '有变更记录']]);
  const unknown = extractSources(input([write, receipt('ok')]));
  assert.deepEqual(files(unknown), []);
  assert.equal(unknown.unconfirmedTargets, 1);
  const patch = input([ask(proposal('apply_patch')), receipt('Applied patch.')], {
    checkpoints: [stage('r', 'apply_patch', 'a.txt', 'b.txt')],
  });
  assert.deepEqual(files(extractSources(patch)), [['a.txt', '有变更记录'], ['b.txt', '有变更记录']]);
  assert.match(turn(patch).stats.summaryLabel, /写操作成功 1 次/);
});

test('a confirmed publication keeps the same source after a later call replaces the stage entry', () => {
  const identity = { workspaceRelPath: 'Report.pdf' };
  const write = receipt('Wrote 5 bytes to report.pdf', false, 'first', identity);
  const edit = receipt('Edited REPORT.pdf (1 replacement, 5 bytes).', false, 'x', identity);
  const data = input([
    ask(proposal('write_file', 'first')), write, ask(proposal('edit')), edit,
  ], { checkpoints: [stage('r', 'edit', 'Report.pdf')] });
  assert.equal(receiptFilePath('write_file', write), 'Report.pdf');
  assert.equal(receiptFilePath('edit', edit), 'Report.pdf');
  for (const view of [data, JSON.parse(JSON.stringify(data))]) {
    assert.deepEqual(files(extractSources(view)), [['Report.pdf', '有变更记录']]);
  }
  // Without a confirmed alias the spellings may be distinct files.
  const distinct = input([
    ask(proposal('write_file', 'first')), { ...write, structuredContent: undefined },
    ask(proposal('edit')), edit,
  ], { checkpoints: data.checkpoints });
  assert.deepEqual(files(extractSources(distinct)), [['Report.pdf', '有变更记录'], ['report.pdf', '写入请求成功']]);
  assert.deepEqual(files(extractSources({ ...data, checkpoints: [stage('r', 'edit', 'Report.pdf', 'report.pdf')] })),
    [['Report.pdf', '有变更记录'], ['report.pdf', '有变更记录']]);
});

test('document receipts prefer the committed name, keeping older artifact spellings and distinct files intact', () => {
  for (const name of ['doc_generate', 'doc_edit', 'latex_compile']) {
    const artifact = { workspaceRelPath: 'ledger.pdf' };
    const write = (metadata: unknown) => receipt('raw', false, 'doc', metadata);
    const published = write({ artifact, workspaceRelPath: 'Ledger.pdf' });
    assert.equal(receiptFilePath(name, published), 'Ledger.pdf');
    assert.equal(receiptFilePath(name, write({ artifact })), 'ledger.pdf');
    assert.equal(receiptFilePath(name, write({ artifact, workspaceRelPath: '../unsafe' })), undefined);
    assert.equal(receiptFilePath(name, { ...published, isError: true }), undefined);
    const data = input([
      ask(proposal(name, 'doc')), published, ask(proposal('write_file')), receipt('Wrote 1 bytes to LEDGER.pdf'),
    ], { checkpoints: [stage('r', 'write_file', 'Ledger.pdf')] });
    assert.deepEqual(files(extractSources(data)), [['Ledger.pdf', '有变更记录']]);
    const distinct = { ...data, checkpoints: [stage('r', 'write_file', 'Ledger.pdf', 'ledger.pdf')] };
    assert.deepEqual(files(extractSources(distinct)), [['Ledger.pdf', '有变更记录'], ['ledger.pdf', '有变更记录']]);
  }
});

test('invalid, rejected and unrelated receipts never promote a published name to a successful file', () => {
  for (const workspaceRelPath of ['../outside', 'C:/private', '', null]) {
    const write = receipt('Wrote 5 bytes to proposed.txt', false, 'x', { workspaceRelPath });
    const result = extractSources(input([ask(proposal('write_file')), write]));
    assert.deepEqual(result.workspaceSources, []);
    assert.equal(result.unconfirmedTargets, 1);
  }
  const name = { workspaceRelPath: 'unconfirmed.txt' };
  assert.equal(receiptFilePath('write_file', receipt('failed', true, 'x', name)), undefined);
  assert.equal(receiptFilePath('read_file', receipt('ok', false, 'x', name)), undefined);
  assert.equal(receiptFilePath('apply_patch', receipt('ok', false, 'x', name)), undefined);
});

test('a failed request can leave a recorded change, without becoming a successful write', () => {
  const data = input([ask(proposal('write_file')), receipt('cancelled', true)], {
    checkpoints: [stage('r', 'write_file', 'partial.txt')],
  });
  assert.deepEqual(files(extractSources(data)), [['partial.txt', '有变更记录']]);
  assert.equal(turn(data).stats.errorCount, 1);
  assert.doesNotMatch(turn(data).stats.summaryLabel, /写操作成功/);
});

test('duplicate call ids need a complete ordered group, stale live entries cannot close a proposal', () => {
  const proposalX = proposal('write_file');
  const ok = receipt('Wrote 1 bytes to actual.txt');
  const denied = receipt('denied', true);
  const liveTools = { x: {
    runId: 'r', toolCallId: 'x', toolName: 'write_file', status: 'done' as const, message: ok,
    input: { path: 'stale.txt' }, startedAt: 0, finishedAt: 1, subcalls: [],
  } };
  for (const messages of [
    [ask(proposalX)], [ask(proposalX, proposalX), ok], [ask(proposalX), ok, denied],
    [ask(proposalX), { ...ok, isError: undefined } as unknown as HistoryMessage],
  ]) {
    const data = input(messages, { liveTools });
    const { nodes, stats } = turn(data);
    assert.ok(nodes.every(n => n.status === 'pending' && n.result === undefined && n.input === undefined));
    assert.equal(stats.unconfirmedCount, nodes.length);
    assert.deepEqual(files(extractSources(data)), []);
  }
  const data = input([ask(proposalX, proposalX), ok, denied], { liveTools });
  assert.deepEqual(turn(data).nodes.map(n => n.status), ['done', 'error']);
  assert.deepEqual(files(extractSources(data)), [['actual.txt', '写入请求成功']]);
});

test('search and fetch use returned metadata, excluding request endpoints, snippets and linked URLs', () => {
  const data = input([
    ask(proposal('web_search')),
    receipt('Request: POST https://endpoint.test/\nSnippet: https://spam.test/', false, 'x', {
      results: [
        { title: '标题', url: 'https://search.test/(a)' },
        { title: 'other', url: 'https://search.test/(a)' },
        { url: 'https://user:pass@private.test/' }, { url: 'javascript:void(0)' }, null,
      ],
    }),
    ask(proposal('web_fetch')),
    receipt('https://linked.test/', false, 'x', { targetUrl: 'https://actual.test/page.', title: '页面' }),
    ask(proposal('browser_navigate')), receipt('Navigated to https://browser.test/.'),
  ]);
  assert.deepEqual(extractSources(data).webSources.map(s => [s.url, s.title, s.kind]), [
    ['https://search.test/(a)', '标题', 'search'], ['https://actual.test/page.', '页面', 'fetch'],
    ['https://browser.test/', 'browser.test', 'browser'],
  ]);
});

test('session uploads are not workspace files, and a workspace reference is independent of any failed call', () => {
  const upload: SessionFileRecord = {
    fileId: '1', source: 'upload', originalName: 'upload.pdf', workspaceRelPath: null, mimeType: 'application/pdf',
    format: 'pdf', sizeBytes: 42, createdAt: 1,
  };
  const reference = { ...upload, fileId: '2', source: 'workspace_ref' as const, workspaceRelPath: 'proposed.txt' };
  const result = extractSources(input([
    ask(proposal('doc_read')), receipt('A', false, 'x', { target: 'upload.pdf' }),
    ask(proposal('write_file')), receipt('denied', true),
    ask(proposal('read_image')), receipt('B', false, 'x', { path: 'image.png' }),
    ask(proposal('doc_generate')), receipt('C', false, 'x', { artifact: { workspaceRelPath: 'final.pdf' } }),
  ], { sessionFiles: [upload, reference] }));
  assert.deepEqual(result.attachments, [upload]);
  assert.deepEqual(files(result), [
    ['image.png', '读取请求成功'], ['final.pdf', '写入请求成功'], ['proposed.txt', '已引用'],
  ]);
});

test('shell runs, process interactions and writes count separately even with more than three categories', () => {
  const names = ['list', 'edit', 'shell', 'task_read', 'task_wait', 'task_status', 'web_search', 'run_code'];
  const { stats } = turn(input([
    ask(...names.map(name => proposal(name, name))), ...names.map(name => receipt('result', false, name)),
  ]));
  assert.equal(stats.toolCallCount, names.length);
  for (const label of ['查阅 1 次', '写操作成功 1 次', '运行 1 次命令', '进程交互 3 次', '网页操作 1 次', '编排 1 次代码']) {
    assert.ok(stats.summaryLabel.includes(label), stats.summaryLabel);
  }
});
