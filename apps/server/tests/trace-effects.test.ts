import assert from 'node:assert/strict';
import { test } from 'node:test';
import { effects, faultModes } from './fixtures/trace-effects.ts';

for (const mode of faultModes) {
  test('reopening after a worker stopped at ' + mode + ' compensates without replay', async () => {
    const { bundle: { events, overview }, control } = await effects(mode);
    assert.equal(control.requests, 1);
    assert.equal(overview.overall.dispatches, 1);
    const open = ['headers', 'tool_fragment', 'usage'].includes(mode);
    assert.equal(overview.overall.pending, Number(open));
    assert.equal(overview.overall.totalTokens, open ? 0 : 123);
    assert.equal(overview.overall.provisionalTokens, mode === 'usage' ? 123 : 0);
    assert.ok(overview.gaps.includes('interrupted'));
    assert.equal(overview.dropped, 0);
    const resume = events.findIndex(row => row.kind === 'session.resume');
    assert.ok(resume > 0);
    const tail = events.slice(resume);
    assert.equal(tail.filter(row => row.kind === 'request.duplicate').length, 1);
    assert.equal(tail.some(row => row.kind === 'tool.executing' || row.kind === 'model.requested'), false);
    const links = tail.filter(row => row.kind === 'journal.link');
    assert.ok(links.every(row => row.fields['source'] === 'recovered' && row.fields['externalEffect'] === 'unknown'));
    assert.ok(links.some(row => row.fields['status'] === 'interrupted'));
    const changed = events.filter(row => row.kind === 'tool.effect' && row.fields['stage'] === 'changed');
    assert.equal(changed.length, mode === 'after_checkpoint' ? 1 : 0);
    const started = events.filter(row => row.kind === 'tool.executing');
    if (mode === 'approval') {
      const prompt = events.find(row => row.fields['type'] === 'approval.requested');
      assert.ok(prompt);
      assert.ok(links.some(row => row.fields['approval'] === prompt.fields['approval'] && row.fields['decision'] === 'cancelled'));
    }
    if (open) {
      assert.equal(events.find(row => row.kind === 'transport.headers')?.fields['status'], 200);
      assert.equal(events.some(row => row.kind === 'provider.finished'), false);
      const fragments = events.filter(row => row.kind === 'provider.progress');
      assert.equal(fragments.length, Number(mode !== 'headers'));
      if (mode === 'tool_fragment') {
        assert.equal(fragments[0]?.fields['stage'], 'first_tool');
        const slots = fragments[0]?.fields['slots'] as { tool: string; argumentChars: number }[];
        assert.equal(slots[0]?.tool, 'write_file');
        assert.equal(slots[0]?.argumentChars, 8);
        assert(!JSON.stringify(fragments).includes('{"path"'));
      }
    }
    if (open || mode === 'approval') assert.equal(started.length, 0);
    else {
      assert.equal(started.length, 1);
      if (mode === 'after_checkpoint') assert.equal(changed[0]!.fields['afterVersion'], started[0]!.fields['proposedVersion']);
      else {
        assert.equal(events[resume - 1]!.fields['stage'], 'before');
        assert.equal(events.some(row => row.kind === 'tool.returned'), false);
      }
    }
  });
}

test('a write can succeed before the tool throws, later overwrite and restore preserve all versions', async () => {
  const { bundle: { events, overview } } = await effects('throw_and_restore');
  assert.deepEqual(overview.gaps, []);
  const changes = events.filter(row => row.kind === 'tool.effect' && row.fields['stage'] === 'changed');
  assert.equal(changes.length, 2);
  assert.deepEqual(changes.map(row => row.step), [0, 1]);
  assert.ok(changes.every(row => row.stepSource === 'call_link'));
  const [a, b] = changes;
  assert.notEqual(a!.fields['beforeVersion'], a!.fields['afterVersion']);
  assert.equal(a!.fields['afterVersion'], b!.fields['beforeVersion']);
  assert.equal(a!.fields['entry'], b!.fields['entry']);
  assert.notEqual(a!.fields['call'], b!.fields['call']);
  const attempt = events.find(row => row.kind === 'tool.returned' && row.fields['call'] === a!.fields['call']);
  assert.equal(attempt?.fields['outcome'], 'threw');
  assert.equal(events.at(-2)?.fields['stage'], 'restore_conflict');
  assert.equal(events.at(-1)?.fields['stage'], 'restore_applied');
  assert.equal(events.at(-1)?.fields['version'], a!.fields['beforeVersion']);
  assert.equal(events.at(-1)?.fields['force'], true);
});
