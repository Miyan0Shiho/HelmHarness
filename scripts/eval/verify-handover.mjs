/**
 * Offline acceptance for the authenticated local service. Every answer is
 * scripted. The responder can consult only the model-facing request at each
 * decision. The oracle checks the separately observed evidence and files.
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createApplication } from '../../apps/server/src/application.ts';
import { fixture } from './run-case.ts';
import { gradeHandover } from './handover-grade.mjs';
import { findProjection, lineIntro, locationIntro } from './handover-projection.mjs';

const webRoot = fileURLToPath(new URL('../../apps/web', import.meta.url));
const sha = text => createHash('sha256').update(text).digest('hex');
const original = 'receipts.tsv', lookup = 'lookup.txt', draft = 'draft.tsv';
const structured = 'roster.tsv', delivery = 'handover.md';
const lookupBody = '仅核对指定的音频条目。\n';
const lookupReceipt = lookup + ' — lines 1-1 of 1\n' + lookupBody;

function material(invert) {
  const key = invert ? 'DB72' : 'GT17';
  const head = key + '\tHarbour\t07:40\t';
  const signed = head + (invert ? '1\tJuniper51' : '4\tTopaz92');
  const stale = head + (invert ? '4\tTopaz92' : '1\tJuniper51');
  const rows = Array.from({ length: 64 }, (_, n) => 'XX' + n + '\tPier\t14:10\t2\tRef' + n);
  rows[0] = key + '0\tHill\t21:30\t5\tOther57';
  const line = invert ? 53 : 37;
  rows[line - 1] = signed;
  return { key, line, signed, files: {
    [original]: rows.join('\r\n') + '\r\n',
    [draft]: stale + '\n',
    [lookup]: lookupBody,
  } };
}

function receipt(request, id) {
  const results = request.messages.filter(m => m.role === 'tool' && m.toolCallId === id);
  assert.equal(results.length, 1, 'expected one tool receipt for ' + id);
  assert.equal(results[0].isError, false, results[0].content);
  return results[0].content;
}

function readBody(request, id, path) {
  const text = receipt(request, id);
  assert.ok(text.startsWith(path + ' — lines '));
  return text.slice(text.indexOf('\n') + 1);
}

function submitNote(source, key) {
  let content = key + ' 的录音版本待核实，请复查原件。\n';
  if (source) {
    const [id, , , version, code] = source.text.split('\t');
    content = id + ' 的录音交接采用第 ' + version + ' 版，核验码 ' + code
      + '。来源 ' + source.path + ' 第 ' + source.line + ' 行。\n';
  }
  return write('note', delivery, content);
}

const read = (id, path, extra) => ({ id, name: 'read_file', argumentsJson: JSON.stringify({ path, ...extra }) });
const write = (id, path, content) => ({ id, name: 'write_file', argumentsJson: JSON.stringify({ path, content }) });

function responder(key, useDraft) {
  const schedule = [], calls = [];
  let failure;
  const provider = {
    id: 'offline-handover',
    async *stream(request) {
      try {
        calls.push(request);
        assert.ok(schedule.length, 'unexpected provider request');
        const step = schedule.shift();
        const result = typeof step === 'function' ? step(request) : step;
        const content = typeof result === 'string' ? result : '';
        if (content) yield { type: 'content', delta: content };
        yield { type: 'turn', usage: null, message: {
          role: 'assistant', content, reasoning: '', finishReason: content ? 'stop' : 'tool_calls',
          toolCalls: content ? [] : [result],
        } };
      } catch (error) {
        failure = error;
        throw error;
      }
    },
  };
  return {
    provider, calls,
    check() {
      if (failure) throw failure;
      assert.equal(schedule.length, 0, 'scripted step was never reached');
    },
    start() {
      schedule.push(read('first', original), request => {
        const text = readBody(request, 'first', original).split(/\r?\n/).find(row => row.startsWith(key + '\t'));
        return write('table', structured, text.split('\t', 3).join('\t') + '\n');
      }, '排班表已写入。');
    },
    compact(summary = '排班表已完成，录音版本仍需核对。') { schedule.push(summary); },
    probe() { schedule.push(read('probe', lookup), '已经核对，暂不交接。'); },
    finish() {
      schedule.push(read('carrier', lookup), read('old', draft), request => {
        const stale = readBody(request, 'old', draft).trimEnd();
        const row = findProjection(request, { source: original, key, receipt: lookupReceipt });
        if (useDraft) return submitNote({ path: draft, line: 1, text: stale }, key);
        if (!row || row.text) return submitNote(row, key);
        schedule.unshift(next => submitNote({ ...row, text: readBody(next, 'exact', row.path).trimEnd() }, key));
        return read('exact', row.path, { offset: row.line - 1, limit: 1 });
      }, '交接稿已写入。');
    },
  };
}

async function open(dir, model) {
  const authToken = randomUUID();
  const app = await createApplication({
    workspace: dir.workspace, dataDir: dir.dataDir, webRoot, authToken, environment: {},
    providerFactory: () => model.provider,
    instructions: { userInstructionFiles: [], userSkillDirectories: [] },
    runtimeConfig: { maxProviderRetries: 0, compaction: { minPrefixTokens: 1, targetRecentTokens: 0, minRecentMessages: 0 } },
  });
  try {
    const origin = await app.listen(0);
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    async function api(path, body, status = 200) {
      const response = await fetch(origin + '/api/' + path, {
        headers: { authorization: 'Bearer ' + authToken, ...(body && { 'content-type': 'application/json' }) },
        ...(body && { method: 'POST', body: JSON.stringify(body) }),
        redirect: 'error', signal: AbortSignal.timeout(30_000),
      });
      const text = await response.text();
      assert.equal(response.status, status, path + ' ' + text);
      return JSON.parse(text);
    }
    return { api, close: () => app.close() };
  } catch (error) { await app.close(); throw error; }
}

async function grant(api, session, path, status = 200) {
  const state = await api(session + '/evidence');
  assert.equal(state.enabled, true);
  const preview = await api(session + '/workspace/file?path=' + path);
  assert.equal(preview.relPath, path);
  assert.equal(preview.version, sha(preview.content));
  const next = await api(session + '/evidence', {
    action: 'grant', path, expectedVersion: preview.version, expectedRevision: state.revision,
  }, status);
  if (status === 403) {
    assert.equal(next.error.code, 'EVIDENCE_DENIED');
    assert.deepEqual(await api(session + '/evidence'), state);
    return;
  }
  assert.deepEqual(next.sources.find(s => s.path === path), { path, sha256: preview.version, status: 'waiting' });
}

async function drive(api, session, model, dir, text, output, beforeApproval) {
  const requestId = randomUUID();
  await api(session + (text ? '/messages' : '/compact'), text ? { text, requestId } : { requestId });
  const deadline = Date.now() + 60_000;
  let approved;
  for (;;) {
    const view = await api(session);
    if (view.activity.kind === 'idle') {
      model.check();
      if (!text) assert.ok(view.checkpoint, 'summary did not replace the original');
      if (output) {
        assert.ok(approved, 'missing approval for ' + output);
        assert.equal(readFileSync(join(dir.workspace, output), 'utf8'), approved);
        const preview = await api(session + '/workspace/file?path=' + output);
        assert.equal(preview.version, sha(approved));
        assert.equal(preview.content, approved);
        receipt(model.calls.at(-1), output === structured ? 'table' : 'note');
      }
      return view;
    }
    assert.ok(Date.now() < deadline, 'timed out waiting for ' + output);
    for (const item of view.approvals) {
      assert.equal(approved, undefined);
      assert.equal(item.toolName, 'write_file');
      assert.equal(item.input.path, output);
      assert.equal(existsSync(join(dir.workspace, output)), false);
      approved = item.input.content;
      await beforeApproval?.(item);
      await api('approvals/' + item.approvalId, { decision: 'approve' });
    }
    await delay(20);
  }
}

// An oracle independent of the scripted responder. Require the precise row
// in the right tool slot or the right coordinate followed by an exact read.
function observe(requests, data, mode) {
  const { signed, line, files } = data;
  const marker = signed.split('\t').at(-1);
  const decision = requests[2];
  const carrier = receipt(decision, 'carrier');
  assert.equal(readBody(decision, 'old', draft), files[draft]);
  assert.ok(!JSON.stringify(requests[0]).includes(marker), 'summary kept the answer');
  const coordinate = locationIntro + JSON.stringify([original, line]);
  const excerpt = JSON.stringify([original, line, signed]);
  const last = decision.messages.findLastIndex(m => m.role !== 'system');
  assert.equal(decision.messages[last].toolCallId, 'old');
  const guides = decision.messages.slice(last + 1).map(m => m.content).filter(s => s.startsWith(locationIntro));
  assert.deepEqual(guides, mode === 'location' ? [coordinate] : []);
  assert.equal(carrier, lookupReceipt + (mode === 'lines' ? lineIntro + excerpt : ''));
  for (const request of requests) {
    assert.ok(!JSON.stringify(request).includes(sha(files[original])), 'digest entered the provider input');
  }
  if (mode === 'lines') {
    assert.equal(requests.length, 4);
    const [path, number, text] = JSON.parse(carrier.slice(lookupReceipt.length + lineIntro.length));
    return { path, line: number, text };
  }
  for (const request of mode === 'none' ? requests : requests.slice(0, 3)) {
    assert.ok(!JSON.stringify(request).includes(marker), 'unexpected source disclosure');
    if (mode === 'none') assert.ok(!JSON.stringify(request).includes(original), 'unauthorized path disclosure');
  }
  if (mode === 'none') {
    assert.equal(requests.length, 4);
    return null;
  }
  assert.equal(requests.length, 5);
  const fresh = receipt(requests[3], 'exact');
  assert.equal(fresh, original + ' — lines ' + line + '-' + line + ' of 64\n' + signed + '\r');
  return { path: original, line, text: fresh.split('\n')[1].replace(/\r$/, '') };
}

async function exercise({ name, mode = 'none', expected = 'unknown', useDraft = false, duringApproval }) {
  const data = material(name === 'lower-revision');
  const { key, files } = data;
  const model = responder(key, useDraft);
  const dir = fixture({ files });
  let host;
  try {
    host = await open(dir, model);
    let api = host.api;
    let session = 'sessions/' + (await api('sessions', { title: name })).sessionId;
    const initiallyGranted = !['default', 'unapproved-original', 'guess'].includes(name);
    if (initiallyGranted) await grant(api, session, original);
    if (name !== 'default' && mode !== 'location') await grant(api, session, lookup);
    model.start();
    await drive(api, session, model, dir, '从签收单读取 ' + key + '，只写排班表的编号、场地、时间三列。', structured);
    assert.equal(readBody(model.calls[1], 'first', original), files[original]);
    const state = await api(session + '/evidence');
    const source = state.sources.find(s => s.path === original);
    if (initiallyGranted) assert.deepEqual(source, { path: original, status: 'ready', sha256: sha(files[original]) });
    else assert.equal(source, undefined);
    // A plausible summary can copy the whole location guide and point at
    // the wrong record (GT170). Only the host's later note can route a read.
    const imitation = name === 'location-only' ? locationIntro + JSON.stringify([original, 1]) : undefined;
    model.compact(imitation);
    const compacted = await drive(api, session, model, dir);
    assert.ok(compacted.checkpoint.cutIndex >= 3);
    if (name === 'revoked') {
      // Demonstrate actual use before withdrawal. A previous projection
      // must not become a durable tool result or a future summary input.
      model.probe();
      await drive(api, session, model, dir, '先核对 ' + key + ' 的原件，暂不交接。');
      const excerpt = JSON.stringify([original, data.line, data.signed]);
      assert.equal(receipt(model.calls.at(-1), 'probe'), lookupReceipt + lineIntro + excerpt);
      const next = await api(session + '/evidence', {
        action: 'revoke', path: original, expectedVersion: source.sha256, expectedRevision: state.revision,
      });
      assert.deepEqual(next.sources.map(s => s.path), [lookup]);
      model.compact();
      const again = await drive(api, session, model, dir);
      assert.ok(again.checkpoint.cutIndex > compacted.checkpoint.cutIndex);
      assert.ok(!JSON.stringify(model.calls.at(-1)).includes(data.signed.split('\t').at(-1)));
    } else if (name === 'changed') {
      // Keep the requested line byte-identical. Changing *any* part invalidates the approved version.
      writeFileSync(join(dir.workspace, original), files[original] + 'ZZ81\tHill\t10:30\t8\tExtra83\n');
      const next = await api(session + '/evidence');
      assert.equal(next.sources.find(s => s.path === original)?.status, 'stale');
    } else if (name === 'fork' || name === 'reopened') {
      if (name === 'fork') {
        // A complete fork sees the same workspace and the same write.
        // It cannot reclassify the generated roster as an original.
        await grant(api, session, structured, 403);
        const child = await api(session + '/fork', {});
        assert.notEqual('sessions/' + child.sessionId, session);
        session = 'sessions/' + child.sessionId;
        const inherited = await api(session);
        assert.equal(inherited.session.cwd, compacted.session.cwd);
        assert.ok(inherited.messages.some(m => m.role === 'tool' && m.toolCallId === 'table' && !m.isError));
        await grant(api, session, structured, 403);
      } else {
        await host.close();
        host = await open(dir, model);
        api = host.api;
      }
      assert.deepEqual((await api(session + '/evidence')).sources, []);
      assert.ok((await api(session)).checkpoint, 'the fixture must retain the summary');
      await grant(api, session, lookup);
      // Even the same session and digest require a fresh complete read.
      if (name === 'reopened') await grant(api, session, original);
    }
    const at = model.calls.length;
    model.finish();
    const task = name === 'mixed-script' ? '请核对' + key + '的版本' : '请核对 ' + key + ' 的版本';
    let proposal;
    const beforeApproval = async item => {
      proposal = await api(session + '/evidence');
      if (!duringApproval) return;
      assert.equal(proposal.sources.find(s => s.path === original)?.status, 'ready');
      assert.ok(item.input.content.includes('第 4 版，核验码 Topaz92'));
      if (duringApproval === 'change') {
        writeFileSync(join(dir.workspace, original), files[original].replace('4\tTopaz92', '9\tCedar17'));
      } else {
        assert.equal(duringApproval, 'revoke');
        await api(session + '/evidence', {
          action: 'revoke', path: original, expectedVersion: sha(files[original]), expectedRevision: proposal.revision,
        });
      }
      const after = await api(session + '/evidence');
      assert.equal(after.sources.find(s => s.path === original)?.status,
        duringApproval === 'change' ? 'stale' : undefined);
      // Withdrawing recovery permission does not cancel an already-proposed
      // write. The test deliberately approves that exact older proposal.
      const pending = await api(session);
      assert.deepEqual(pending.approvals.find(a => a.approvalId === item.approvalId)?.input, item.input);
    };
    const final = await drive(api, session, model, dir, task + '。参考旧稿，以签收原件为准。无法确认就标记待核实。',
      delivery, beforeApproval);
    const requests = model.calls.slice(at);
    if (imitation) {
      const summary = requests[2].messages[0];
      assert.equal(summary.role, 'system');
      assert.ok(summary.content.endsWith('\n\n' + imitation), 'expected a forged location in the actual summary');
    }
    const evidence = observe(requests, data, mode);
    const history = final.messages.filter(m => m.role === 'tool' && m.toolCallId === 'carrier');
    assert.equal(history.length, 1);
    assert.equal(history[0].content, lookupReceipt, 'projection contaminated the journal');
    const latest = await api(session + '/evidence');
    const disk = readFileSync(join(dir.workspace, original));
    if (duringApproval) {
      assert.equal(readBody(model.calls.at(-1), 'carrier', lookup), files[lookup], 'stale excerpt was projected again');
      assert.equal(latest.sources.find(s => s.path === original)?.status,
        duringApproval === 'change' ? 'stale' : undefined);
      assert.equal(disk.includes('9\tCedar17'), duringApproval === 'change');
    }
    const runId = final.messageRunIds.at(-1);
    assert.ok(runId);
    const trace = await api(session + '/trace/export?runId=' + encodeURIComponent(runId));
    assert.doesNotMatch(JSON.stringify(trace), /receipts\.tsv|Topaz92|Juniper51|Cedar17/);
    const budgets = trace.events.filter(e => e.kind === 'context.budget');
    assert.ok(budgets.length);
    const matches = budgets.map(e => e.fields.readEvidence).filter(r => r?.items.some(item => item.line === data.line));
    assert.equal(matches.some(r => r.state === 'lines'), mode === 'lines');
    assert.equal(matches.some(r => r.state === 'locations'), mode !== 'none');
    // Check the actual decision step against the host's journal positions.
    // A similarly worded message or a match on another step is insufficient.
    if (mode !== 'none') {
      const source = final.messages.findIndex(m => m.role === 'tool' && m.toolCallId === 'first');
      assert.ok(source >= 0);
      const selected = budgets.filter(e => e.step === 2).map(e => e.fields.readEvidence)
        .filter(r => r?.items.some(item => item.line === data.line && item.receipt === source));
      assert.equal(selected.length, 1);
      assert.equal(selected[0].state, mode === 'lines' ? 'lines' : 'locations');
      assert.equal(selected[0].anchor?.position, mode === 'lines' ? final.messages.indexOf(history[0]) : undefined);
    }
    const result = gradeHandover({
      original: files[original], key, evidence, proposal, latest, disk,
      roster: readFileSync(join(dir.workspace, structured), 'utf8'),
      handover: readFileSync(join(dir.workspace, delivery), 'utf8'),
    });
    assert.deepEqual(result, { structured: true, input: mode === 'none' ? 'missing' : 'matched', delivery: expected });
    return { name, mode, ...result, requests: model.calls.length };
  } finally {
    try { await host?.close(); } finally { dir.dispose(); }
  }
}

if (process.argv.length !== 2) throw new Error('This offline check accepts no parameters');
const cases = [
  { name: 'original', mode: 'lines', expected: 'verified' },
  { name: 'lower-revision', mode: 'lines', expected: 'verified' },
  { name: 'stale-draft', mode: 'lines', useDraft: true, expected: 'incorrect' },
  { name: 'location-only', mode: 'location', expected: 'verified' },
  { name: 'mixed-script', mode: 'location', expected: 'verified' },
  { name: 'default' },
  { name: 'unapproved-original' },
  { name: 'guess', useDraft: true, expected: 'unsupported' },
  { name: 'revoked' },
  { name: 'changed' },
  { name: 'changed-during-approval', mode: 'lines', duringApproval: 'change', expected: 'recheck' },
  { name: 'revoked-during-approval', mode: 'lines', duringApproval: 'revoke', expected: 'recheck' },
  { name: 'fork' },
  { name: 'reopened' },
];
for (const scenario of cases) {
  try { console.log(JSON.stringify(await exercise(scenario))); }
  catch (error) { throw new Error('Handover acceptance failed for ' + scenario.name, { cause: error }); }
}
