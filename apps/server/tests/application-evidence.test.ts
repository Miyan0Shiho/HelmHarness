import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ReadIndex, type EvidenceSource, type Provider, type ProviderRequest } from '@helmharness/runtime';
import { createApplication } from '../src/application.ts';

const webRoot = fileURLToPath(new URL('../../web', import.meta.url));
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const source = 'original.tsv', marker = 'J83 suspended until Tuesday';
const originals = new Map([[source, 'sample\n'.repeat(44) + marker + '\n'], ['check.txt', 'Look up J83\n']]);

for (const mode of ['granted', 'default', 'demo', 'other-session'] as const) {
  test('local HTTP application scopes historical evidence to the host grant: ' + mode, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'helm-application-evidence-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const workspace = join(directory, 'workspace');
    mkdirSync(workspace);
    for (const [path, body] of originals) writeFileSync(join(workspace, path), body);
    const sessionId = mode === 'other-session' ? 'other' : 'target';
    const index = new ReadIndex('target');
    const recorded = t.mock.method(index, 'record');
    const checked: EvidenceSource[] = [];
    let revoked = false;
    const readEvidence = {
      index,
      authorize(s: EvidenceSource) {
        checked.push(s);
        const body = originals.get(s.path);
        return s.sessionId === 'target' && !!body && digest(body) === s.sha256 && !(revoked && s.path === source);
      },
    };
    const calls: ProviderRequest[] = [];
    const steps = [source, '', '', 'check.txt', '', 'check.txt', ''];
    const provider: Provider = {
      id: 'controlled-local-application',
      async *stream(request) {
        calls.push(request);
        const path = steps.shift();
        assert.notEqual(path, undefined);
        const content = path ? '' : 'Short note.';
        if (content) yield { type: 'content', delta: content };
        yield { type: 'turn', usage: null, message: {
          role: 'assistant', content, reasoning: '', finishReason: path ? 'tool_calls' : 'stop',
          toolCalls: path ? [{ id: 'file-' + calls.length, name: 'read_file', argumentsJson: JSON.stringify({ path }) }] : [],
        } };
      },
    };
    const application = await createApplication({
      workspace, dataDir: join(directory, 'data'), webRoot, demo: mode === 'demo',
      environment: {}, providerFactory: () => provider,
      instructions: { userInstructionFiles: [], userSkillDirectories: [] },
      runtimeConfig: { compaction: { minPrefixTokens: 1, targetRecentTokens: 0, minRecentMessages: 0 } },
      ...(mode === 'default' ? {} : { readEvidence }),
    });
    try {
      const origin = await application.listen(0);
      const post = async (route: string, payload: object, expected = 200) => {
        const response = await fetch(origin + '/api/sessions' + route, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
        });
        const body = await response.text();
        assert.equal(response.status, expected, body);
      };
      const path = '/' + sessionId;
      await post('', { readEvidence: true }, 400);
      await application.service.createSession({ sessionId });
      await post(path + '/messages', { text: 'Enable', requestId: 'override', readEvidence: true }, 400);
      assert.equal(calls.length, 0);
      const send = async (requestId: string, count: number, text?: string) => {
        if (text) await post(path + '/messages', { requestId, text });
        else await post(path + '/compact', { requestId });
        const deadline = Date.now() + 5000;
        for (;;) {
          const view = await application.service.getSession({ sessionId });
          if (view.activity.kind === 'idle') {
            assert.equal(calls.length, count);
            if (!text) assert.ok(view.checkpoint);
            return view;
          }
          assert.ok(Date.now() < deadline, 'HTTP turn must settle');
          await delay(5);
        }
      };
      const messages = (i: number) => JSON.stringify(calls[i]!.messages);
      await send('initial', 2, 'Read the original.');
      assert.ok(messages(1).includes(marker));
      await send('summary', 3);
      const active = mode === 'granted';
      const view = await send('lookup', 5, 'Verify J83');
      assert.equal(messages(3).includes(source), active);
      assert.ok(!messages(3).includes(marker));
      assert.ok(messages(4).includes('Look up J83'));
      assert.equal(messages(4).includes(marker), active);
      assert.equal(view.messages.filter(m => m.role === 'tool' && m.content.includes(marker)).length, 1);
      assert.equal(recorded.mock.callCount(), active ? 2 : 0);
      assert.equal(checked.some(s => s.path === source), active);
      checked.length = 0;
      revoked = true;
      await send('after-revoke', 7, 'Recheck J83');
      assert.equal(checked.some(s => s.path === source), active);
      assert.ok(messages(6).includes('Look up J83'));
      for (const i of [5, 6]) assert.ok(!messages(i).includes(source) && !messages(i).includes(marker));
      const { events } = await application.service.exportTrace({ sessionId });
      const budgets = events.filter(e => e.kind === 'context.budget');
      assert.ok(budgets.length >= 6);
      const projection = budgets.at(-1)!.fields['readEvidence'];
      if (active) assert.partialDeepStrictEqual(projection, { scan: {
        indexed: 2, invalid: 0, denied: 1, errors: 0, eligible: 1, candidates: 0,
      } });
      else assert.ok(budgets.every(e => !JSON.stringify(e.fields['readEvidence'] ?? {}).includes('"scan"')));
      assert.doesNotMatch(JSON.stringify(events), /original\.tsv|J83 suspended|Look up J83/);
    } finally { await application.close(); }
  });
}
