#!/usr/bin/env node
/** Offline paired measurements. Both paths must be trusted, locally built
 * checkouts. Exercise their real store interfaces on separate disposable DBs. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  base: { type: 'string' },
  runs: { type: 'string', default: '160' },
  pairs: { type: 'string', default: '8' },
  deltas: { type: 'string', default: '12' },
  branches: { type: 'string', default: '0' },
} });
assert.ok(values.base, 'Pass --base=<trusted local checkout with built dependencies>');
const runs = Number(values.runs);
const pairs = Number(values.pairs);
const deltas = Number(values.deltas);
const branches = Number(values.branches);
assert.ok(Number.isInteger(branches) && branches >= 0 && branches <= 2000);
assert.ok(Number.isInteger(runs) && runs >= 2 && runs <= 1000);
assert.ok(Number.isInteger(pairs) && pairs >= 2 && pairs <= 32 && pairs % 2 === 0);
assert.ok(Number.isInteger(deltas) && deltas >= 0 && deltas <= 100);

async function checkout(root) {
  const file = join(root, 'apps/server/src/storage/sqlite-store.ts');
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
  const info = {
    head: git(['rev-parse', 'HEAD']),
    storeHash: createHash('sha256').update(readFileSync(file)).digest('hex'),
    modified: !!git(['status', '--porcelain', '--untracked-files=normal', '--', 'apps/server/src', 'packages']),
  };
  const { SqliteStore } = await import(pathToFileURL(file).href);
  return { info, SqliteStore };
}

const base = await checkout(resolve(values.base));
const candidate = await checkout(fileURLToPath(new URL('../../', import.meta.url)));

function workload() {
  let at = 0;
  const history = [];
  const batches = [];
  for (let index = 0; index < runs; index++) {
    const sessionId = 'source', runId = 'run-' + index, requestId = 'req-' + index;
    const batch = { reserve: { sessionId, runId, requestId, at: ++at }, events: [] };
    batches.push(batch);
    function append(type, fields) {
      batch.events.push({ sessionId, runId, type, at: ++at, id: 'event-' + at, ...fields });
      if (fields.message) history.push(fields.message);
    }
    append('message.user', { requestId, message: { role: 'user', content: 'Inspect file ' + index } });
    for (let j = 0; j < deltas; j++) append('assistant.delta', { channel: 'reasoning', text: 'fragment '.repeat(24) });
    const path = 'file-' + index + '.txt';
    const call = { id: 'read-' + index, name: 'read_file', argumentsJson: JSON.stringify({ path }) };
    append('message.assistant', { usage: null, message: {
      role: 'assistant', content: '', reasoning: 'inspect', toolCalls: [call], finishReason: 'tool_calls',
    } });
    append('tool.started', { toolCallId: call.id, toolName: call.name, input: { path }, approvalId: null });
    append('tool.finished', { toolName: call.name, message: {
      role: 'tool', toolCallId: call.id, content: 'result-' + index + ' abc'.repeat(128), isError: false,
    } });
    append('message.assistant', { usage: null, message: {
      role: 'assistant', content: 'done ' + index, reasoning: '', toolCalls: [], finishReason: 'stop',
    } });
    append('run.status', { status: 'completed', error: null, reason: null, finishReason: 'stop' });
  }
  return { batches, history, events: at - runs };
}
const { batches, history, events } = workload();

async function measure({ SqliteStore }) {
  const dir = mkdtempSync(join(tmpdir(), 'hh-history-bench-'));
  let store;
  try {
    store = SqliteStore.open({ filePath: join(dir, 'bench.sqlite') });
    await store.createSession({ sessionId: 'source', cwd: dir });
    const start = performance.now();
    for (const { reserve, events } of batches) {
      assert.equal((await store.reserveRun(reserve)).kind, 'created');
      for (const event of events) await store.appendEvent(event);
    }
    const appendMs = performance.now() - start;
    const shortStart = performance.now();
    await store.forkSession({ sourceSessionId: 'source', sessionId: 'short', messageCount: 4 });
    const shortMs = performance.now() - shortStart;
    const fullStart = performance.now();
    await store.forkSession({ sourceSessionId: 'source', sessionId: 'full' });
    const fullMs = performance.now() - fullStart;
    for (const [id, expected] of [['source', history], ['short', history.slice(0, 4)], ['full', history]]) {
      const snapshot = await store.loadSession(id);
      assert.equal(snapshot.activeRun, null);
      assert.deepEqual(snapshot.messages, expected);
    }
    if (!branches) return { appendMs, shortMs, fullMs };
    await store.createSession({ sessionId: 'unrelated', cwd: dir });
    for (let i = 0; i < branches; i++) {
      const sourceSessionId = i === 0 ? 'short' : 'branch-' + Math.floor((i - 1) / 3);
      await store.forkSession({ sourceSessionId, sessionId: 'branch-' + i, messageCount: 0 });
    }
    const timings = [];
    const leaf = 'branch-' + (branches - 1);
    for (let i = 0; i < 5; i++) {
      const begin = performance.now();
      const family = await store.listSessionBranches(leaf);
      timings.push(performance.now() - begin);
      assert.equal(family.length, branches + 3);
      const members = new Map(family.map(row => [row.sessionId, row]));
      assert.equal(members.size, family.length);
      assert.equal(members.get('source').messageCount, history.length);
      assert.equal(members.get('full').messageCount, history.length);
      assert.equal(members.get('short').messageCount, 4);
      assert.deepEqual(family.filter(row => row.isCurrent).map(row => row.sessionId), [leaf]);
      for (let j = 0; j < branches; j++) {
        const branch = members.get('branch-' + j);
        assert.equal(branch.parentSessionId, j === 0 ? 'short' : 'branch-' + Math.floor((j - 1) / 3));
        assert.equal(branch.messageCount, 0);
      }
    }
    return { appendMs, shortMs, fullMs, familyMs: median(timings) };
  } finally {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function median(samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
}
const samples = [];
await measure(base);
await measure(candidate);
for (let i = 0; i < pairs; i++) {
  const order = i % 2 ? ['candidate', 'base'] : ['base', 'candidate'];
  const sample = { order };
  for (const key of order) sample[key] = await measure(key === 'base' ? base : candidate);
  samples.push(sample);
}
const summary = {};
for (const key of Object.keys(samples[0].base)) {
  summary[key] = {
    base: median(samples.map(s => s.base[key])),
    candidate: median(samples.map(s => s.candidate[key])),
    medianPairedChangePercent: median(samples.map(s => 100 * (s.candidate[key] / s.base[key] - 1))),
    candidateFaster: samples.filter(s => s.candidate[key] < s.base[key]).length,
  };
}
console.log(JSON.stringify({
  node: process.version, platform: process.platform, arch: process.arch,
  base: base.info, candidate: candidate.info,
  workload: { runs, deltas, events, messages: history.length, branches, pairs, warmupPairs: 1 },
  benchmarkHash: createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex'),
  summary, samples,
}, null, 2));
