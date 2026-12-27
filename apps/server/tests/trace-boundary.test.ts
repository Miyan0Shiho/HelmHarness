import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { TraceStore } from '../src/observability/trace-store.ts';

const fixture = fileURLToPath(new URL('./fixtures/trace-boundary.ts', import.meta.url));
const manifest = ['model.requested', 'transport.dispatched', 'transport.forwarded'];
const order = ['model.requested', 'provider.attempted', 'transport.dispatched', 'transport.forwarded',
  'transport.headers', 'usage.observed', 'usage.observed', 'provider.finished'];

for (const target of [...manifest, 'usage.observed', 'provider.finished']) {
  test('the committed metadata prefix survives process termination at ' + target, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'helm-metadata-exit-'));
    try {
      const child = spawn(process.execPath, [fixture, dir, target], {
        cwd: dir, windowsHide: true, env: {}, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000, killSignal: 'SIGKILL',
      });
      let stopped = false, error = '';
      child.stderr.on('data', data => { error += data.toString(); });
      child.stdout.once('data', data => { if (data.toString() === '1') stopped = child.kill('SIGKILL'); });
      const [code, signal] = await once(child, 'close');
      assert.ok(stopped && (signal === 'SIGKILL' || process.platform === 'win32' && code !== 0), error || 'Missed exit');
      const trace = new TraceStore(dir, { enabled: false });
      try {
        const { events, overview, evidence } = trace.export({ sessionId: 'test-session' }, 0);
        const prefix = order.slice(0, order.indexOf(target) + 1);
        assert.deepEqual(events.map(e => e.kind), ['session.opened', ...order, ...prefix]);
        assert.ok(events.every((e, i) => e.traceSeq === i + 1 && e.captureMode === 'metadata'));
        assert.deepEqual(evidence, []);
        assert.ok(!JSON.stringify(events).includes('private-inventory-'));
        for (const kind of manifest.filter(name => prefix.includes(name))) {
          const pair = events.filter(e => e.kind === kind);
          assert.equal(pair.length, 2);
          const messages = pair[1]!.fields['messages'] as { role: string; opaqueChars?: number; call?: string;
            calls?: { call: string; tool: string }[] }[];
          assert.equal(messages.length, 97);
          assert.deepEqual(messages.slice(0, 3).map(m => m.role), ['user', 'assistant', 'tool']);
          assert.equal(messages[1]!.opaqueChars, 'private-inventory-reasoning'.length);
          assert.equal(messages[1]!.calls?.[0]?.tool, 'read_file');
          assert.match(messages[2]!.call ?? '', /^h_[a-f0-9]{32}$/);
          assert.equal(messages[1]!.calls?.[0]?.call, messages[2]!.call);
          assert.deepEqual(pair[0]!.fields['messages'], pair[1]!.fields['messages']);
        }
        const pending = target !== 'model.requested' && target !== 'provider.finished';
        const totals = overview.overall;
        assert.equal(totals.modelCalls, 2);
        assert.equal(totals.dispatches, 1 + Number(prefix.includes('transport.dispatched')));
        assert.equal(totals.replayedDispatches, 1 + Number(prefix.includes('transport.forwarded')));
        assert.equal(totals.pending, Number(pending));
        assert.equal(totals.provisionalTokens, target === 'usage.observed' ? 11 : 0);
        assert.equal(totals.totalTokens, target === 'provider.finished' ? 22 : 11);
        assert.equal(overview.dropped + overview.removed, 0);
        assert.deepEqual(overview.gaps, ['disabled', 'interrupted', ...(pending ? ['pending'] : [])]);
      } finally { trace.close(); }
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
  });
}
