#!/usr/bin/env node
/** Offline integration of the isolated, tool-free handoff recordings.
 * Verify each historical wire input, then use the independently captured
 * terminal fields. No live transport, no model key, no new inference. */
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { diagnose } from '../trace/diagnose.mjs';
import { archivePrefix } from './field-replay.mjs';
import { lastDecision, lastSchedule } from './release-last.mjs';
import { releasePlan } from './release-study.mjs';
import { reviewFrame } from './review-page.mjs';
import { replayResponse } from './review-replay.mjs';
import { digest, runStudy } from './review-session.mjs';
import { compareSSE } from './review-wire.mjs';

const read = (dir, name) => JSON.parse(readFileSync(join(dir,'local-only',name + '.json'),'utf8'));
const keys = value => Object.keys(value).sort();
const fingerprint = value => digest(JSON.stringify(value));

export async function checkHandoffs(text, license, root, dest) {
  const plan = releasePlan(text,license,'pressure');
  const steps = { 11: 3, 24: 11, 31: 15 };
  assert(plan.stages[0].reopen);
  mkdirSync(dest, { mode: 0o700 });
  const results = [];
  for (const { q, id } of lastSchedule().filter(s => s.arm === 'closed')) {
    const source = join(root, q === 11 ? 'ruff-control' : 'ruff-carry');
    const sample = join(root,id);
    const before = read(source,'input-' + q);
    const expected = lastDecision(before,'closed');
    const recorded = read(sample,'input-1');
    const frame = reviewFrame(sample);
    const ends = frame.data.events.filter(e => e.kind === 'provider.finished');
    assert.equal(ends.length,1);
    const end = ends[0], raw = frame.local[end.traceSeq];
    const wire = JSON.stringify(expected.body);
    assert(end.fields.validTerminal && end.fields.finish === 'stop' && raw.tools.length === 0);
    assert(raw.content.trim() && raw.inputs.length === 1 && raw.inputs[0].body === wire);
    assert(JSON.stringify(recorded.body) === wire && fingerprint(recorded.request) === fingerprint(expected.request));
    assert(compareSSE(join(sample,'local-only'),end,read(sample,'wire-1')));
    const replay = archivePrefix(source,q-1);
    const directory = join(dest,id);
    let finalCalls = 0;
    const run = await runStudy({
      ...plan, legacyToolHints: true, legacyReadHeader: true, captureToolIds: true,
      compaction: { summarySplit: 'legacy' }, preserveRecentReads: q !== 11,
      stages: [plan.stages[0], { ...plan.stages[1], reportAtStep: steps[q] }],
    }, directory, {
      live: false, replay,
      async send(_url, init, meta) {
        assert(++finalCalls === 1 && meta.purpose === 'answer' && meta.phase === 2 && meta.q === q);
        if (init.body !== wire) throw Error('MISMATCH_Q' + q);
        return replayResponse(join(sample,'local-only'),end);
      },
    });
    assert.equal(replay.copied,q-1);
    assert.equal(finalCalls,1);
    assert.equal(run.stopped,null);
    assert.equal(run.calls,q);
    assert.equal(run.phases.length,2);
    const phase = run.phases[1];
    assert(phase.status === 'failed' && phase.error === 'TOOL_LOOP_LIMIT');
    assert(phase.finalText === raw.content);
    const files = read(source,'result').phases[q === 11 ? 0 : 1].files;
    assert.deepEqual(keys(phase.files),keys(files));
    assert(keys(files).every(name => digest(phase.files[name]) === digest(files[name])));
    const check = reviewFrame(directory), a = diagnose(check.data);
    const last = a.requests.at(-1);
    assert.equal(last.q,q);
    assert.deepEqual(last.inputs.map(i => i.kind),
      ['instruction_render','summary_envelope','final_report_guide','current_user']);
    assert(a.budgets.some(b => b.q === q && b.reportOnly && b.action === 'fits'));
    const result = check.local[last.tries.at(-1).end];
    assert(result.content === raw.content && result.reasoning_content === raw.reasoning_content);
    assert(result.inputs[0].body === wire && result.tools.length === 0);
    assert(!check.data.events.some(e => e.traceSeq >= last.seq &&
      ['tool.executing','tool.effect','tool.returned'].includes(e.kind)));
    results.push({ id, step: steps[q], matched: q, wire: digest(wire), files: keys(files).length, code: phase.error });
  }
  return { live: 0, results };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 6) throw Error('Usage: release-last-replay.mjs CHANGELOG.md LICENSE STUDIES NEW_DIRECTORY');
  globalThis.fetch = async () => { throw Error('OFFLINE_ONLY'); };
  const [, , log, notice, root, dest] = process.argv;
  console.log(JSON.stringify(await checkHandoffs(readFileSync(log,'utf8'),readFileSync(notice,'utf8'),root,dest)));
}
