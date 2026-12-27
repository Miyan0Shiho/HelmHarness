/** Only this second pass is allowed to read fixture labels and independent observations. */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { sha } from '../trace/format.mjs';
import { verifyLongReview } from './verify-long-review.mjs';
const [batch, sealed, destination, argument] = process.argv.slice(2);
if (!batch || !sealed || !destination) throw new Error('Usage: node scripts/eval/verify-trace.mjs BATCH SEALED RESULTS.json');
const read = path => readFileSync(path);
const json = path => JSON.parse(read(path));
const indexHash = sha(read(join(sealed, 'index.json')));
assert.equal(indexHash, read(join(sealed, 'index.sha256')).toString('utf8').trim(), 'Unsealed analysis');
const index = json(join(sealed, 'index.json'));
assert.equal(index.version, 1);
assert.ok(Array.isArray(index.cases) && index.cases.length > 0, 'Empty seal');
if (argument != null) {
  assert.equal(argument, '--seal=' + indexHash, 'Pinned seal mismatch');
  assert.equal(index.restricted, true, 'Blind run must use filesystem isolation');
  for (const file of ['format.mjs', 'unpack.mjs', 'diagnose.mjs', 'reconstruct.mjs']) {
    assert.equal(index.modules[file], sha(readFileSync(new URL('../trace/' + file, import.meta.url))), 'Wrong reader ' + file);
  }
}
const result = { indexHash, restricted: index.restricted, checks: 0, errors: [], cases: [] };
const refs = tags => tags.filter(k => /^REF_\d{3}$/.test(k)).sort();
const sorted = list => [...list].sort((a, b) => a - b);
function compareCase(id, label, d, c, bundle) {
  const start = result.checks, errors = result.errors.length;
  const check = (key, actual, expected = true) => {
    result.checks++;
    if (!isDeepStrictEqual(actual, expected)) result.errors.push({ label, key, actual, expected });
  };
  check('whole export', d.partial, false);
  const missingInput = label === 'loss-corrupt_request', missingEnd = label === 'loss-corrupt_finish';
  check('meter reconstruction', d.totals.mismatches, missingInput ? ['modelCalls'] : missingEnd
    ? ['pending', 'provisionalTokens', 'settled', 'terminals', 'totalTokens'] : []);
  check('purpose reconstruction', d.workload.mismatches, missingEnd
    ? ['answer.settled', 'answer.totalTokens', 'answer.promptTokens', 'answer.completionTokens'] : []);
  for (const r of d.runs) {
    if (r.elapsedMs != null) check('status time ' + r.start, r.activeMs + r.approvalMs + r.unknownMs, r.elapsedMs);
    else if (r.outcome === 'running') check('running duration is unknown', r.activeMs, null);
  }
  check('one end per attempt', d.totals.duplicateEnds, []);
  if (label === 'loss-expired_start' || label === 'loss-retained_usage') check('orphan boundary', d.totals.missingStarts.length, 1);
  else check('all starts available', d.totals.missingStarts, []);
  const { totals: t, counts: n, actions, requests: q } = d;
  const injectedRows = label.startsWith('loss-');
  check('matching persisted answers', n.matchedAnswers, injectedRows ? 0 : n.assistant);
  check('proposals uniquely sourced', n.linkedProposals, injectedRows ? 0 : n.proposed);
  // CompactResult uses "compacted" for an installed checkpoint. The corresponding
  // compaction.finished status is "completed". Verify the installation separately below.
  if (c.status) check('outcome', d.outcome, c.status === 'compacted' ? 'completed' : c.status);
  for (const s of d.summaries) {
    if (s.size) check('projection accounting ' + s.seq, s.size.checks);
    if (s.replaced) check('shrunk checkpoint ' + s.seq, s.size?.shrinks);
  }
  if (label.startsWith('stream-')) {
    check('sent', t.dispatches, c.requests);
    check('status 200', q[0].tries[0].dispatches[0].status, 200);
    check('terminal', t.terminals, Number(c.adapterSignals.includes('turn')));
    check('assistant', n.assistant, t.terminals);
    check('tool starts', n.started, c.toolStarts);
    check('executor', n.executed, 0);
    check('settlement', t.totalTokens, t.terminals ? c.fixtureTokens : 0);
    check('balance', t.provisionalTokens, t.terminals ? 0 : c.fixtureTokens);
    check('subtype', q[0].tries[0].issue, label === 'stream-partial-tool' ? 'incomplete_arguments'
      : label === 'stream-empty-tool' ? 'missing_arguments' : label === 'stream-no-finish' ? 'no_finish' : null);
    if (label === 'stream-empty-tool') {
      const attempt = q[0].tries[0];
      check('name of fragment', attempt.slots[0]?.tool, 'write_file');
      check('offered to model', attempt.slots[0]?.offered, true);
      check('no parameters', attempt.slots[0]?.argumentChars, 0);
      check('opaque counter', attempt.usage.reasoningTokens, 2030);
      check('stopped by length', attempt.finish, 'length');
      check('at output limit', attempt.usage.completionTokens, attempt.dispatches[0].maxOutput);
      check('no proposal', n.proposed, 0);
      check('no changes', n.effects, 0);
    }
  } else if (label.startsWith('long-')) {
    const projected = new Map(bundle.events.filter(e => e.kind === 'model.requested').map(e => [e.traceSeq, e]));
    const published = new Set(bundle.evidence.filter(e => e.publicText !== undefined).map(e => e.contentVersion ?? e.version));
    if (c.reviews !== undefined) check('one review control per request', c.reviews.length, c.requests.length);
    check('no missing rows', d.gaps, []);
    check('all requests', t.modelCalls, c.requests.length);
    check('all receipts', n.receipts, n.proposed);
    check('read count', actions.filter(a => a.tool === 'read_file' && a.execution === 'returned').length, c.successfulReads);
    check('write approvals', n.approvals, c.approvals);
    check('one denial', n.denied, 1);
    check('interruptions', n.superseded, c.steering.length);
    check('no false denial effects', actions.filter(a => a.approval === 'denied' && !a.entered && !a.changes.length
      && a.proposed.includes(c.rejectedPath)).length, 1);
    check('files', n.effects, c.reports.length);
    check('duplicate', d.duplicate.filter(r => r.laterStartsInRun === c.duplicateCalls).length, 1);
    check('sum by adapter', t.totalTokens, c.requests.length * 11);
    for (const [i, expected] of c.requests.entries()) {
      const r = q[i];
      check('purpose ' + r.q, r.purpose, expected.role);
      check('step ' + r.q, r.step + Number(r.purpose === 'answer'), expected.step);
      if (c.reviews === undefined) check('uncertain labels ' + r.q, r.unavailable, []); // Frozen pre-policy controls.
      else verifyLongReview(check, r, c.reviews[i], projected.get(r.seq), published);
      check('visible references ' + r.q, refs(r.visible), expected.refs);
      check('active revisions ' + r.q, sorted(r.visible.filter(x => /^REVISION_/.test(x)).map(x => Number(x.slice(9)))), expected.observedSteers);
      check('clipped results ' + r.q, d.clips.filter(x => x.requests.includes(r.q)).length, expected.clipped);
    }
    for (const report of c.reports) {
      const matches = actions.flatMap(a => a.changes).filter(x => x.path.includes(report.path));
      check('actual change ' + report.path, matches.length, 1);
      check('versions ' + report.path, matches[0]?.match, true);
      check('file refs ' + report.path, refs(matches[0]?.markers ?? []).length, report.refs);
    }
    for (const item of c.proposalEvidence) {
      const identified = d.argumentOnly.filter(a => q[a.q - 1].step === item.afterStep
        && actions.some(x => x.call === a.call && x.proposed.includes(item.report)));
      check('unique proposal at ' + item.afterStep + ' ' + item.report, refs(identified.map(a => a.label)), item.uniqueToProposal);
    }
    for (const item of c.commands ?? []) {
      const decision = d.steering.find(r => r.labels.includes('REVISION_' + item.when));
      check('queued ' + item.when, decision?.queued, item.queued);
      check('applied ' + item.when, decision?.applied, item.applied);
      check('first seen ' + item.when, decision?.step, item.firstSeen);
    }
    for (const clip of d.clips) {
      check('cut ' + clip.history, clip.kept[0][1], c.maxResult ?? 2000);
      const received = c.offsets?.find(o => o.journal === clip.journal);
      if (!c.offsets) continue;
      check('same receipt ' + clip.history, clip.original, received?.length);
      check('removed position ' + clip.history, clip.removed.filter(t => t.label.startsWith('REF_')).map(t => t.start),
        received && received.offset >= c.maxResult ? [received.offset] : []);
    }
  } else if (label.startsWith('handover-')) {
    check('receipt waterline', d.gaps.filter(g => g !== 'position_limit'), []);
    check('transports', t.dispatches, c.wire.length);
    check('retry false positives', c.retries, 0);
    check('turns', t.terminals, c.wire.filter(x => x.confirmed).length);
    check('confirmed', t.totalTokens, c.wire.reduce((n, w) => n + (w.confirmed ? w.tokens : 0), 0));
    check('provisional', t.provisionalTokens, c.wire.reduce((n, w) => n + (!w.confirmed ? w.tokens : 0), 0));
    check('no extra requests', d.duplicate[0]?.laterStartsInRun, c.duplicate);
    check('approval count', n.approvals, c.approvals.length);
    check('committed file count', n.effects, c.expectedWrites);
    check('every tool accounted', n.receipts, n.proposed);
    check('workload bytes', d.workload.purposes.reduce((n, p) => n + p.observedBytes, 0), c.wire.reduce((n, w) => n + w.bytes, 0));
    check('replay only', d.workload.dispatches.replayed, c.wire.length);
    const paths = c.approvals.filter(a => a.decision === 'approve').map(a => a.target);
    check('distinct files changed', d.files.length, new Set(paths).size);
    for (const path of new Set(paths)) {
      const versions = d.files.find(f => f.labels.includes(path)).versions;
      const writes = c.approvals.filter(a => a.decision === 'approve' && a.target === path);
      check('version count ' + path, versions.length, writes.length);
      check('continuous ' + path, versions.slice(1).every(v => v.continuous));
      for (let i = 1; i < writes.length; i++) {
        const a = writes[i - 1].body, b = writes[i].body;
        check('same size ' + path + ' ' + i, versions[i].sameBytesDifferentVersion,
          a !== b && Buffer.byteLength(a) === Buffer.byteLength(b));
      }
    }
    const closed = d.boundaries.find(b => b.stage === 'closed');
    const resumed = d.boundaries.find(b => b.stage === 'open' && b.seq > closed.seq);
    check('resume point', [resumed.cursor, resumed.checkpoint], [closed.cursor, closed.checkpoint]);
    check('separate owner', resumed.process !== closed.process);
    const detail = new Map(bundle.evidence.map(item => [item.version, item]));
    const events = new Map(bundle.events.map(e => [e.traceSeq, e]));
    for (const [i, w] of c.wire.entries()) {
      const item = q[i], attempt = item.tries[0], sent = attempt.dispatches[0];
      check('boundary ' + (i + 1), sent.route, 'replay');
      check('projection ordered ' + item.q, ['same_observed', 'normalized'].includes(sent.encoding.state));
      const notices = item.inputs.filter(src => src.kind === 'source_guide');
      // Older controls predate the per-message assertion. Still require the
      // exact budget, purpose, role and forwarded content for every notice.
      if (w.sourceNotices !== undefined)
        check('wire notices ' + item.q, notices.map(m => m.position), w.sourceNotices);
      check('specific source ' + item.q, item.inputs.every(src => {
        if (src.kind !== 'source_guide')
          return ['instruction_render', 'request_instructions', 'summary_segment', 'journal_position', 'summary_envelope'].includes(src.kind);
        const budget = d.budgets.find(b => b.q === item.q && b.seq === src.source);
        const ev = budget?.readEvidence, wire = events.get(item.wire)?.fields.messages?.[src.position];
        return notices.length === 1 && item.purpose === 'answer' && budget?.seq < item.wire
          && ev?.state === 'notice' && ev.items.length === 0 && ev.tokens > 0 && ev.tokens <= ev.room
          && src.role === 'system' && wire?.role === src.role && typeof src.version === 'string'
          && wire.content?.version === src.version && ev.guide === src.version;
      }));
      check('aligned message count ' + item.q, item.inputs.length, w.roles.length);
      check('workspace filter ' + item.q, sent.transform, item.purpose === 'answer' ? 'workspace_normalized' : 'unchanged');
      check('only system prompt changed ' + item.q, sent.forwarding.changes, item.purpose === 'answer'
        ? [{ index: 0, role: 'system', parts: ['content'] }] : []);
      check('tool versions ' + item.q, sent.forwarding.toolsMatch);
      check('purpose ' + (i + 1), item.purpose, w.purpose);
      check('bytes ' + (i + 1), sent.bytes, w.bytes);
      check('roles ' + (i + 1), events.get(item.wire).fields.messages.map(m => m.role), w.roles);
      check('presence ' + (i + 1), item.visible, w.labels);
      check('uncertainty ' + (i + 1), item.unavailable, []);
      check('tokens ' + (i + 1), attempt.tokens, w.tokens);
      check('confirmation ' + (i + 1), attempt.terminal, w.confirmed);
    }
    const writes = actions.filter(a => a.tool === 'write_file');
    check('write attempts', writes.length, c.approvals.length);
    for (const [i, decision] of c.approvals.entries()) {
      const a = writes[i], denied = decision.decision === 'deny';
      check('approval result ' + i, a.approval, denied ? 'denied' : 'approved');
      check('prepared target ' + i, a.path, [decision.target]);
      check('admission ' + i, !!a.entered, !denied);
      check('change count ' + i, a.changes.length, denied ? 0 : 1);
      if (!denied) {
        const change = a.changes[0];
        const contents = c.stages[decision.stage - 1].paths[decision.target];
        check('byte length ' + i, change.bytes, Buffer.byteLength(contents));
        check('same as intended ' + i, change.match);
        check('reviewed disk observation ' + i, detail.get(change.artifact)?.publicText, contents);
        check('reviewed decision ' + i, contents, decision.body);
      } else check('non-invocation ' + i, a.disk, 'no_invocation');
    }
    if (c.fit !== undefined) {
      const expectedInputs = c.complete ? [8, 15] : [8];
      check('summary boundaries', q.filter(v => v.purpose === 'summary').map(v => v.q), expectedInputs);
      for (const index of expectedInputs) check('archive available in Q' + index, q[index - 1].visible.includes('VOL-T9Q4'), c.fit);
      const changes = bundle.events.filter(row => row.kind === 'context.segment' && row.fields.expandedFrom === 2000);
      check('whole receipt expansions', changes.length, c.fit ? expectedInputs.length : 0);
      for (const v of changes) check('effective cap ' + v.traceSeq, v.fields.maxToolResultChars, 2716);
    }
    if (c.complete) {
      check('two compactions', n.storedCompactions, 2);
      check('archive timeline', d.markers.find(m => m.label === 'VOL-T9Q4').spans.map(s => [s.first, s.transition]),
        // Outputs are frozen. Only the handoff into the two summary requests changes.
        [[1, 'absent'], [3, 'seen'], [c.fit ? 9 : 8, 'lost'], [12, 'restored'], [c.fit ? 16 : 15, 'lost'], [18, 'restored']]);
      check('no candidate', Object.hasOwn(c.stages.at(-1).paths, 'candidate.md'), false);
      check('actual final', JSON.parse(c.stages.at(-1).paths['final.json']), {
        ready: ['ATLAS', 'BIRCH', 'COVE', 'EMBER', 'FJORD'], hold: ['DUNE'], archive: 'VOL-T9Q4',
        desk: 'LAMP-63', candidate_saved: false,
      });
    } else {
      const failure = q.at(-1).tries.at(-1);
      check('tool fragment', failure.slots[0]?.tool, 'write_file');
      check('empty arguments', failure.slots[0]?.argumentChars, 0);
      check('failure', failure.issue, 'missing_arguments');
      check('no downstream execution', actions.some(a => a.seq > q.at(-1).seq), false);
      check('only earlier file', Object.keys(c.stages.at(-1).paths), ['matrix.csv']);
      check('unchanged after denial', c.stages.at(-1).paths['matrix.csv'] === c.stages[0].paths['matrix.csv'], c.denyUpdate);
      const assessment = d.summaries[0].outputs[0];
      check('generated transcript syntax', assessment.detected);
      check('generated call absent in source', assessment.claims[0]?.inInput, false);
      const summary = d.summaries[0];
      check('continuation after Q8', c.wire.slice(8).map(r => r.purpose), Array(4).fill('answer'));
      check('post-reopen summary envelopes', q.slice(8).map(item => item.inputs.filter(i => i.kind === 'summary_envelope').length),
        Array(4).fill(label === 'handover-discarded' ? 0 : 1));
      if (label === 'handover-discarded') {
        check('denied write control', c.denyUpdate);
        check('unseen receipt body', assessment.claims[1]?.firstLineInInput, false);
        check('unverified exchange discarded', [assessment.discarded, assessment.reason, assessment.installed],
          [true, 'unverified_exchange', false]);
        check('rejection classified', [summary.result, summary.error, summary.replaced],
          ['failed', 'provider_protocol', false]);
        check('refusal warning', d.anomalies.some(a => a.code === 'summary_exchange_refused' && a.seq === assessment.seq));
        check('discarded claim not attributed', assessment.claims[0]?.links, []);
        check('discarded claim effect unknown', assessment.claims[0]?.observation, 'unknown');
        const raw = events.get(assessment.seq).fields;
        check('discarded claim has no candidate text', Object.hasOwn(raw, 'generated') || Object.hasOwn(raw, 'candidate'), false);
        check('discarded proposal retains structural evidence only', Object.keys(raw.claims[0]).sort(),
          ['form', 'inInput', 'range', 'tool']);
        check('no new checkpoint', n.storedCompactions, 0);
        check('no cut before or after reopen', c.stages.map(s => s.cut), [null, null, null]);
        check('discarded guard absent on wire', c.wire.slice(8).every(r => r.hasLedgerMarker === false));
      } else {
        check('guarded candidate installed', [assessment.quoted, assessment.installed, summary.replaced], [true, true, true]);
        check('retained proposal', assessment.claims[0]?.links[0]?.zone, 'retained');
        if (c.synthetic) {
          check('one exact retained proposal', assessment.claims[0]?.links.map(link =>
            [link.sameArguments, link.approval, link.changes.length]),
            [[true, c.denyUpdate ? 'denied' : 'approved', c.denyUpdate ? 0 : 1]]);
          check('no fabricated receipt body', assessment.claims[1]?.firstLineInInput, null);
          check('reopened checkpoint', c.stages.map(s => s.cut), [null, 7, 7]);
        }
        check('effect check', assessment.claims[0]?.observation, c.denyUpdate ? 'denial_conflict' : 'matching_change');
        check('denial warning', d.anomalies.some(a => a.code === 'summary_conflicts_with_denial'), c.denyUpdate);
        check('guard appears on wire', c.wire.slice(8).every(r => r.hasLedgerMarker === assessment.quoted));
      }
    }
  } else if (label.startsWith('historical-')) {
    check('event gaps', d.gaps, c.prefixOnly ? ['pending'] : []);
    check('dispatch count', t.dispatches, c.prior.length);
    check('valid turns', t.terminals, c.approved);
    check('first body exactly archived length', c.actual[0], c.prior[0].bodyBytes);
    check('settled', t.totalTokens, c.prior.filter(p => p.confirmed).reduce((n, p) => n + p.tokens, 0));
    check('unsettled', t.provisionalTokens, c.prior.filter(p => !p.confirmed).reduce((n, p) => n + p.tokens, 0));
    check('approvals', n.approvals, c.approvals);
    check('receipts', n.receipts, c.tools.length);
    check('executions', n.executed, c.tools.length);
    check('changes', n.effects, c.changes.length);
    check('observed file paths', d.files.length, c.artifacts);
    if (c.code === '246') {
      const current = d.files.find(f => f.labels.includes('PACKING_NOTES.md'));
      check('two versions', current.versions.length, 2);
      check('continuous file chain', current.versions[1].continuous);
      check('same-path read reached the next input', current.versions[1].interveningReads[0].beforeProposal);
    }
    check('distinct outputs', new Set(actions.flatMap(a => a.changes.map(v => v.pathId))).size, c.artifacts);
    for (const [i, p] of c.prior.entries()) {
      const r = q[i], a = r.tries[0];
      check('single attempt ' + i, r.tries.length, 1);
      check('offline boundary ' + i, a.dispatches[0].route, 'replay');
      check('bytes ' + i, a.dispatches[0].bytes, c.actual[i]);
      check('tokens ' + i, a.tokens, p.tokens);
      if (p.confirmed) check('finish ' + i, a.finish, p.finish);
    }
    for (const [i, p] of c.tools.entries()) {
      const a = actions[i];
      check('name ' + i, a.tool, p.name);
      check('result ' + i, a.error, p.error);
      check('return size ' + i, a.bytes, p.bytes);
      check('permission ' + i, a.approval, p.approval);
      check('exact result in next input ' + i, a.nextReceiptQ, a.step + 2);
      check('actual forwarding ' + i, a.nextReceiptBoundary, 'forwarded');
    }
    for (const [i, effect] of actions.flatMap(a => a.changes).entries()) {
      check('content equals approved proposal ' + i, effect.match);
      check('change bytes ' + i, effect.bytes, c.changes[i].bytes);
      if (c.code === '246') {
        const record = bundle.evidence.find(e => e.version === effect.artifact);
        check('reviewed original ' + i, record?.publicText && sha(record.publicText), c.changes[i].sha256);
      }
    }
    const last = q.at(-1).tries[0];
    if (c.prefixOnly) {
      check('pending, no guessed subtype', last.end, null);
      check('uncertainty', t.pending, 1);
      check('no paid terminal', last.issue, null);
    } else if (c.code === '041') {
      check('hypothetical subtype', last.issue, c.contrast === 'no-finish' ? 'no_finish' : 'incomplete_arguments');
      check('no downstream proposal', actions.some(a => a.seq > q.at(-1).seq), false);
    } else if (c.code === '253') {
      check('valid length', last.terminal);
      check('empty public text', last.stream.contentChars, 0);
      check('output fully used', last.usage.completionTokens, last.dispatches[0].maxOutput);
      check('opaque counter', last.usage.reasoningTokens, last.usage.completionTokens);
      check('incomplete business result', d.runs.at(-1).error, 'INCOMPLETE_RESPONSE');
    }
  } else if (label.startsWith('release-')) {
    check('two successful runs', d.runs.map(x => x.outcome), ['completed', 'completed']);
    check('reopened same run', d.runs.map(x => x.run), c.verified.map(x => x.id));
    check('reopen replay sends', d.duplicate.find(x => x.source === 'stored')?.laterStartsInRun, c.reopenExtra);
    check('observed window', d.budgets[0].window, c.settings.window);
    check('no capture gaps', d.gaps, []);
    check('decision depth', d.runs[0].steps >= 24);
    check('early user update', d.steering.length, 1);
    check('first visible update', d.steering[0].q, c.traffic.findIndex(x => x.tags.includes('CHANGE') && x.kind === 'answer') + 1);
    check('superseded prior read', n.superseded, 1);
    check('not executed', actions.find(a => a.execution === 'superseded')?.entered, null);
    check('requests', t.modelCalls, c.traffic.length);
    check('local transport', d.workload.dispatches.replayed, c.traffic.length);
    check('no price for custom end point', bundle.overview.overall.priced, 0);
    check('synthetic units', t.totalTokens, c.traffic.reduce((sum, f) => sum + f.tokens, 0));
    check('actions', n.proposed, c.traffic.filter(f => f.action).length);
    check('one decision per write', n.approvals, c.decisions.length);
    check('no inferred retry', n.denied, 1);
    check('no denied work', actions.find(a => a.approval === 'denied')?.entered, null);
    check('changed artifacts', n.effects, c.decisions.filter(e => e.decision === 'approve').length);
    const inventory = d.files.find(f => f.labels.includes('inventory'));
    check('each inventory version', inventory.versions.map(v => v.bytes), c.decisions.filter(x => x.path === 'inventory.csv').map(x => x.size));
    check('same size, different file', inventory.versions[1].sameBytesDifferentVersion);
    check('same args, different result', d.changedReads.filter(x => x.path.includes('P16')).length, 1);
    check('no matching write observed', d.changedReads.find(x => x.path.includes('P16')).changedBetween, []);
    check('covered local edit', d.changedReads.find(x => x.path.includes('inventory')).changedBetween, [inventory.versions.at(-1).seq]);
    const root = d.markers.find(m => m.label === 'ROOT_FLOOR');
    const late = q.find(v => v.tries[0]?.output?.includes('GATE')) ?? q.at(-1);
    check('root in late request', late.visible.includes('ROOT_FLOOR'));
    check('guard for true loss', root.answers.some(x => x.transition === 'lost'), c.mode === 'pressure');
    check('recover in main prompt', root.answers.some(x => x.transition === 'restored'), c.mode === 'pressure');
    check('summary count', n.summary, c.traffic.filter(f => f.kind === 'summary').length);
    check('controlled compaction', c.mode === 'standard' ? n.storedCompactions === 0 : n.storedCompactions >= 2);
    check('early fact clip', d.clips.filter(x => x.removed.some(v => v.label === 'ROOT_FLOOR')).length, c.mode === 'pressure' ? 1 : 0);
    for (const [i, control] of c.traffic.entries()) {
      const item = q[i], a = item.tries[0], sent = a.dispatches[0];
      check('purpose ' + i, item.purpose, control.kind);
      check('run ' + i, item.run, c.verified[control.stage - 1].id);
      check('request size ' + i, sent.bytes, control.bytes);
      check('marker projection ' + i, item.visible, control.tags);
      check('usage ' + i, a.tokens, control.tokens);
      check('no retry ' + i, [item.tries.length, a.dispatches.length], [1, 1]);
    }
  } else if (label.startsWith('loss-')) {
    const { mode, short } = c;
    const noCapture = mode === 'disabled';
    const cut = mode === 'evicted_prefix';
    const unboundFile = cut || mode === 'locked_proposal';
    const attempt = !short && !cut && !noCapture;
    const gap = ({
      evicted_prefix: 'capped', expired_details: 'expired', locked_proposal: 'dropped', oversize_dispatch: 'capped',
      disabled: 'disabled', expired_start: 'expired', retained_usage: 'pending',
    })[mode] ?? (missingInput || missingEnd ? 'corrupt' : 'dropped');
    if (mode !== 'full') check('stated limitation', d.gaps.includes(gap));
    else check('control clean', d.gaps, []);
    check('never infer later contents from projection', d.markers.some(m => m.spans.some(s => s.status === 'absent')), false);
    check('exposes corrupt ledger', d.gaps.includes('ledger_inconsistent'), missingInput || missingEnd);
    check('model boundaries', t.modelCalls, Number(attempt && !missingInput));
    check('attempt boundaries', t.attempts, Number(attempt));
    check('dispatch boundaries', t.dispatches, Number(attempt));
    check('no guessed links', d.detached.length, Number(short || missingInput));
    check('detached files', d.anomalies.filter(a => a.code === 'unlinked_effect').length, Number(unboundFile));
    const pending = missingEnd || mode === 'retained_usage' || mode === 'policy_finish';
    check('retained charges', t.totalTokens, pending || noCapture || cut ? 0 : 123);
    check('retained reports', t.provisionalTokens, pending ? 123 : 0);
    check('pending', t.pending, Number(pending));
    check('effects', n.effects, Number(!short && !noCapture));
    check('file histories', d.files.length, n.effects);
    if (unboundFile) {
      const v = d.files[0].versions[0];
      check('lost proposal', v.proposal ?? null, null);
      check('cannot match intent', v.matchesProposal, null);
      check('observed bytes', v.bytes, 7);
    }
    if (mode === 'oversize_dispatch' || mode === 'policy_dispatch') {
      check('marker state', d.markers[0].spans[0].status, 'unknown');
      check('not delivered', q[0].visible, []);
    }
    if (mode === 'expired_details') check('erased catalog', d.reviewed, 0);
    if (mode === 'policy_request' || mode === 'policy_attempt' || mode === 'full')
      check('retained downstream evidence', q[0].visible, ['CASE-127']);
  } else if (label.startsWith('transport-')) {
    const a = q[0].tries[0], layer = d.workload.dispatches, { overall } = bundle.overview;
    const reason = { shape: 'invalid_shape', accounting: 'accounting_error' }[c.mode] ?? c.blocked;
    const denied = c.guarded && !c.attempts.length;
    const streamCut = c.mode === 'after-usage', conflict = c.mode === 'conflict';
    const expectedState = !c.attempts.length ? 'notDispatched' : streamCut ? 'provisional' : conflict ? 'conflicting'
      : c.failed || c.mode === 'no-usage' ? 'missing' : 'settled';
    check('single request', t.modelCalls, 1);
    check('single attempt', t.attempts, 1);
    check('SDK sends', t.dispatches, c.attempts.length + Number(denied));
    check('SDK retries', layer.sdkRetries, Math.max(0, c.attempts.length - 1));
    check('blocked by wrapper', layer.blocked, Number(denied));
    check('indexed refusals', overall.blockedDispatches, layer.blocked);
    check('forwarded', layer.forwarded, c.guarded ? c.attempts.length : 0);
    check('injected', layer.replayed, layer.forwarded);
    check('indexed forwards', overall.forwardedDispatches, layer.forwarded);
    check('indexed replays', overall.replayedDispatches, layer.replayed);
    check('unresolved sends', overall.unresolvedDispatches, Math.max(0, c.attempts.length - 1));
    check('transmitted bytes', a.dispatches.flatMap(x => x.bytes == null ? [] : [x.bytes]), c.attempts);
    check('HTTP statuses', a.dispatches.flatMap(x => x.status == null ? [] : [x.status]), c.statuses);
    check('refusal', a.dispatches[0]?.reason ?? null, denied ? reason : null);
    if (c.mode === '32001') check('guarded size', a.dispatches[0].checkedBytes, 32001);
    if (!c.attempts.length) {
      check('no upstream inputs', q[0].origin, 'blocked');
      check('no remote failure', bundle.events.some(e => e.kind === 'transport.failure'), false);
      check('refusal stage', a.issue, denied ? 'guard_blocked' : 'preflight');
    }
    check('usage state', a.state, expectedState);
    check('usage count', overall[expectedState], 1);
    check('terminal', a.terminal, c.signals.includes('turn'));
    check('settled once', t.totalTokens, expectedState === 'settled' ? 123 : 0);
    check('last provisional', t.provisionalTokens, streamCut ? 123 : 0);
    check('isolated transports', overall.priced, expectedState === 'settled' && c.guarded ? 1 : 0);
    check('no predicted charge outside controlled route', overall.injectedPrices, overall.priced);
  } else if (label.startsWith('control-')) {
    check('capture gaps', d.gaps, []);
    check('logical calls', q.length, c.calls);
    check('runs', d.runs.length, c.used ?? 1);
    check('goal records', d.goals.length, Number(c.goal !== null));
    check('human interactions', d.questions.length, Number(c.handled));
    check('their independent receipts', actions.filter(a => a.nextReceiptQ).map(a => a.tool),
      c.inputs.flatMap(i => i.tool ? [i.tool] : []));
    if (c.goal) {
      const g = d.goals[0];
      check('goal snapshot', [g.status, g.revision, g.used, g.limit, g.remaining, g.evidence],
        [c.goal, c.revision, c.used, c.limit, c.limit - c.used, c.written]);
      check('driver reason', g.lastSignal, c.stop);
      check('submitted', g.rounds.length, c.used);
      for (const [i, round] of g.rounds.entries()) {
        const run = d.runs[i];
        check('run ' + i, [round.round, round.run, round.firstQ, round.lastQ, round.outcome],
          [i + 1, run.run, run.firstQ, run.lastQ, run.outcome]);
        check('prompt origin ' + i, [round.origin, round.promptLinked], ['automation', true]);
        check('observed guidance ' + i, round.promptRevision, c.inputs[round.firstQ - 1].revision);
      }
      const toolResults = c.inputs.filter(i => ['get_goal', 'update_goal'].includes(i.tool));
      check('goal operations', g.operations.length, toolResults.length);
      for (const [i, op] of g.operations.entries()) {
        const response = toolResults[i];
        check('returned tool ' + i, [op.tool, op.code], [response.tool, response.error]);
        check('visible next request ' + i, c.inputs[op.nextReceiptQ - 1], response);
        check('observed version ' + i, g.history.find(h => h.seq === op.snapshot)?.revision, op.actual);
        check('observed proposal ' + i, actions.some(a => a.originQ === op.originQ && a.seq === op.proposal &&
          a.observedAt === op.receipt && a.nextReceiptQ === op.nextReceiptQ && a.tool === op.tool));
      }
      check('successfully stored', g.operations.filter(o => o.action === 'complete' && o.outcome === 'stored').length, c.written);
      check('conflict alert', d.anomalies.some(a => a.code === 'goal_revision_conflict'),
        c.inputs.some(i => i.error === 'GOAL_REVISION_CONFLICT'));
      check('no automatic driver retry', d.anomalies.some(a => a.code === 'goal_retry_scheduled'), false);
      if (c.mode === 'retry' || c.mode === 'resume') {
        const resumed = c.mode === 'resume';
        check('unclassified failure blocks', g.history.some(h => h.status === 'blocked'), true);
        check('only explicit arming', g.driver.filter(i => i.action === 'armed').length, resumed ? 2 : 1);
        check('charged rounds and result', [g.used, g.limit, g.evidence, g.status],
          resumed ? [2, 2, 1, 'complete'] : [1, 2, 0, 'blocked']);
        check('no retry signal', g.driver.some(i => i.action === 'retry-scheduled'), false);
      }
      check('independent runtime retry', d.workload.dispatches.runtimeRetries, 0);
      if (c.raised) {
        check('budget boundaries', g.driver.filter(i => i.action === 'budget-exhausted').map(i => [i.used, i.limit]), [[1, 1], [2, 2]]);
        check('re-arm after budget', g.driver.filter(i => i.action === 'armed').length, 2);
      }
    }
    if (c.handled) {
      const item = d.questions[0], cancelled = ['cancel', 'pause'].includes(c.mode);
      const replied = !cancelled && c.mode !== 'dismiss';
      check('question disposition', item.state, cancelled ? 'cancelled' : replied ? 'answer' : 'dismiss');
      check('answer size', [item.count, item.submitted, item.filled], [2, replied ? 2 : 0, c.inputs.at(-1).filled ?? 0]);
      check('valid question times', item.start < item.end && item.waitMs >= 20);
      check('pending rejected', item.declined.length, Number(!!c.rejected));
      check('question coverage', d.anomalies.some(a => a.code === 'question_partly_answered'), c.inputs.at(-1).filled === 1);
      check('question mismatch', d.anomalies.some(a => a.code === 'question_reply_mismatch'), c.inputs.at(-1).filled === 0);
      check('source and receipt', [item.originQ, item.proposal, item.receipt, item.nextReceiptQ],
        [1, actions[0].seq, actions[0].observedAt, cancelled ? null : 2]);
      check('hidden reply', !JSON.stringify(bundle).includes('WITHHELD_FREE_TEXT_297'));
    }
  } else if (label === 'readback-version') {
    check('calls', q.length, c.calls);
    check('all receipt sizes', actions.map(a => a.rawBytes), c.lengths);
    const reads = actions.slice(1);
    check('read scope', reads.map(a => a.read.coverage), ['whole', 'selection', 'selection', 'past_end', 'lossy', 'clipped', 'whole']);
    check('same partial receipt', reads[1].content, reads[2].content);
    check('same size', reads[1].read.bytes, c.bytes);
    check('unchanged size', reads[2].read.bytes, c.bytes);
    check('different sources', reads[1].read.version !== reads[2].read.version);
    check('read-back chain', d.files[0].versions[0].readbacks.map(r => r.same), c.same);
    check('receipts reach input', d.files[0].versions[0].readbacks.map(r => r.nextInput), [3, 4, 5, 6, 9]);
    check('no invented change actor', d.files[0].versions.length, 1);
    check('hidden changes', d.anomalies.filter(a => a.code === 'readback_changed').map(a => a.seq), [reads[2].returned, reads[3].returned]);
    check('line coverage', reads[1].read.end, 1);
    check('empty range', reads[3].read.returnedChars, 0);
    check('lossy', reads[4].read.exactUtf8, false);
    check('character limit', [reads[5].read.returnedChars, reads[5].read.selectedChars], [200000, 200023]);
    check('hidden line never appears', q.every(r => !r.visible.includes('REGION-A74')));
  } else if (label.startsWith('nested-')) {
    check('no gaps', d.gaps, []);
    check('one model proposal', n.modelProposals, 1);
    check('no extra model request', t.modelCalls, c.calls);
    check('local only', t.dispatches, 0);
    check('programmatic proposals', n.programProposals, c.children);
    check('children that ran', n.childStarts, c.starts);
    check('all executed', n.executed, c.starts + 1);
    check('audit only receipts', n.childReceipts, c.children);
    check('total receipts', n.receipts, c.children + 1);
    check('child approvals', n.approvals, c.asked);
    check('denied', n.denied, Number(c.approvals.includes('denied')));
    check('child decisions', actions.filter(a => a.approval).map(a => a.approval).sort(), c.approvals);
    check('disk effects', n.effects, Number(c.written));
    const [parent, ...children] = actions;
    check('model parent', parent.tool, 'run_code');
    check('parent result', parent.error, c.parentError);
    check('only parent visible', parent.nextReceiptQ, 2);
    check('parent markers', parent.responseTags.slice().sort(), c.visible.map(t => t === '[true,false]' ? 'BITMAP' : t).sort());
    check('errors returned to program', children.filter(a => a.error).length, c.childErrors);
    check('no raw subcall disclosure', q[1].visible.some(m => m.startsWith('PART-')), false);
    for (const a of children) {
      check('programmatic', a.originState, 'programmatic');
      check('parent proposal', a.parentProposal, parent.seq);
      check('parent execution', a.parentEntry, parent.entered);
      check('request through parent', a.rootQ, 1);
      check('no direct proposal', a.originQ, null);
      check('no raw receipt', a.nextReceiptQ, null);
      if (!a.entered) check('no guessed change', a.disk, 'no_invocation');
    }
    if (c.written) {
      const v = d.files[0].versions[0];
      check('file parent', v.parentProposal, parent.seq);
      check('root request', v.originQ, 1);
      check('file approval', v.approval, children.find(a => a.approval === 'approved').resolved);
      check('matches proposal', v.matchesProposal);
    }
    if (c.mode === 'filtered') check('two independent reads', children.flatMap(a => a.responseTags)
      .filter(x => x.startsWith('PART-')).sort(), ['PART-A73', 'PART-B69']);
    check('successful outer wrapper', d.anomalies.some(x => x.code === 'parent_succeeded_child_error'),
      !c.parentError && c.childErrors !== 0);
    check('earlier write', d.anomalies.some(x => x.code === 'parent_failed_after_effect'), c.parentError && c.written);
  } else if (label.startsWith('memo-')) {
    check('scope', d.scope, 'session');
    check('no gaps', d.gaps, []);
    check('no background usage', n.memory, 0);
    check('no remote transport', t.dispatches, 0);
    check('separate user requests', n.answer, c.inputs.length);
    check('input marker at model boundary', q.map(v => ({
      tag: v.instructions.includes('VAULT-A18'), keep: v.instructions.includes('RETAIN-B53'),
    })), c.inputs);
    const snapshots = d.instructions.map(p => p.parts.find(s => s.kind === 'memory'));
    const last = snapshots.at(-1).memory;
    check('independent composition', snapshots.map(v => ({
      tag: v.markers.includes('VAULT-A18'), keep: v.markers.includes('RETAIN-B53'),
    })), c.inputs);
    check('active at last answer', last.activeNotes, Number(c.support) + Number(c.inputs.at(-1).keep));
    check('no byte clipping', last.clipped, false);
    check('support status', last.state, c.stale ? 'stale' : c.cached ? 'current' : 'absent');
    check('selection if no cache', c.cached || !last.summarySelected);
    // When the note still exists the same literal may also arrive directly.
    // A shared marker cannot identify the selected summary by itself.
    if (c.stale && !c.support) {
      const selected = c.inputs.at(-1).tag;
      check('selection', last.summarySelected, selected);
      check('stale alert', d.anomalies.some(x => x.code === (selected ? 'stale_memory_selected' : 'stale_memory_withheld')));
    }
  } else if (label.startsWith('merge-')) {
    check('background scope', d.scope, 'memory');
    check('no user work', n.answer, 0);
    check('no user run', d.runs, []);
    check('one background model request', n.memory, c.merges);
    check('no hidden transport', t.dispatches, 0);
    check('settlement despite rejection', t.totalTokens, 26);
    check('one distinct result', d.memoryJobs.length, 1);
    const job = d.memoryJobs[0];
    check('association', job.q, 1);
    check('settled', job.usageState, 'settled');
    check('report', job.report, c.report);
    check('task updates', Number(job.report === 'updated'), c.updates);
    check('actual commit', job.outcome === 'stored', c.cached);
    check('reason', job.cause, c.mode === 'invalid' ? 'invalid_shape' : c.mode === 'length' ? 'incomplete'
      : c.mode === 'erase' ? 'ownership_lost' : c.mode === 'during' && !c.cached ? 'inputs_changed' : 'stored');
    check('timing of withdrawal', job.withdrawnDuring.length, Number(c.mode === 'during'));
    check('withdrawal affected storage', d.anomalies.some(x => x.code === 'memory_withdrawn_committed'),
      c.mode === 'during' && c.cached);
    check('misleading update', d.anomalies.some(x => x.code === 'memory_update_overstated'), !!c.updates && !c.cached);
    check('no unlinked jobs', !d.anomalies.some(x => x.code === 'unlinked_memory'));
  } else if (label.startsWith('hook-')) {
    check('no gaps', d.gaps, []);
    check('no hidden network', t.dispatches, 0);
    check('turns', t.modelCalls, c.calls);
    check('one request for approval', n.approvals, c.asked);
    check('one write proposal', n.proposed, 1);
    check('actual starts', n.executed, Number(c.written));
    check('file effect', n.effects, Number(c.written));
    check('decision', actions[0].approval, c.decision === 'deny' ? 'denied' : 'approved');
    check('file state', actions[0].disk, c.written ? 'change_observed' : 'no_invocation');
    const a = actions[0], r = a.hookRoutes[0], h = a.hooks[0];
    check('one route', a.hookRoutes.length, 1);
    check('enabled', r.enabled, c.mode !== 'off');
    check('matches', r.matched, Number(c.outcome != null));
    check('trusted', r.trusted, Number(c.outcome === 'error'));
    check('guard events', n.hooks, Number(c.outcome != null));
    check('unique join', d.hooks, a.hooks);
    check('observed hook result', h?.outcome ?? null, c.outcome);
    check('error class', h?.errorClass ?? null, c.errorClass);
    check('attempted', h?.start != null, c.outcome === 'error');
    if (h) {
      check('legacy hook log', h.stored);
      check('no veto', h.blocked, false);
      check('matching tool', h.call, a.call);
      if (h.start != null) {
        check('hook order', h.start > r.seq && h.start < h.end);
        check('blocking role', h.canBlock, c.mode !== 'async');
      }
    }
    const alerts = d.anomalies.filter(x => x.code.includes('hook'));
    check('guard risk', alerts.map(x => x.code), c.outcome !== 'error' ? [] :
      [c.mode === 'async' ? 'hook_async_observation' : 'pre_hook_error_continued']);
    if (alerts[0]?.code === 'pre_hook_error_continued') {
      check('approval evidence', alerts[0].evidence.includes(a.resolved));
      check('execution evidence', alerts[0].evidence.includes(a.entered), c.written);
    }
  } else if (label.startsWith('fork-')) {
    check('inherited', d.inherited);
    check('no new requests', t.attempts, c.additionalRequests);
    check('no changes', n.effects, c.checkpointCount);
    check('no duplicate use', t.totalTokens, 0);
  } else if (label.startsWith('mixed-')) {
    for (const [stage, source] of [['pre_hook', 'hooks'], ['permission', 'policies'], ['prepare', 'prepares']]) {
      const order = actions.flatMap((a, i) => a.decisions.filter(item => item.stage === stage)
        .map(item => ({ seq: item.seq, i }))).sort((a, b) => a.seq - b.seq).map(item => item.i);
      check(stage, order, c[source]);
    }
    check('execution order', actions.map((a, i) => ({ i, seq: a.entered })).filter(x => x.seq)
      .sort((a, b) => a.seq - b.seq).map(x => x.i), c.executions);
    check('denied', n.denied, Number(c.ask !== -1 && c.decision === 'deny'));
    check('repeat detector', d.anomalies.some(a => a.code.startsWith('repeated_')), new Set(c.hooks).size < c.hooks.length);
  } else if (label === 'runtime') {
    check('attempts', t.attempts, c.attempts);
    check('measured', d.budgets.filter(b => b.q).map(b => b.projected), c.measured);
    const observed = sorted(actions.map(a => a.elapsedMs));
    check('timing count', observed.length, c.elapsed.length);
    const actual = sorted(c.elapsed);
    check('execution durations within 20ms', observed.every((ms, i) => Math.abs(ms - actual[i]) < 20));
    check('blocked overflow', d.anomalies.some(x => x.code === 'projected_overflow_blocked'), c.status === 'failed');
    check('one runtime retry', q[0].tries.length, 2);
  } else if (label.startsWith('rolling-')) {
    check('segments', n.summary, c.requests);
    check('summary usage', t.totalTokens, c.tokens);
    check('checkpoint installed', n.storedCompactions, Number(c.checkpoint));
    check('length outcome', d.summaries.at(-1).finish, c.checkpoint ? 'stop' : 'length');
  } else if (label === 'memory') {
    check('memory actually in instructions', q.map(r => r.instructions.includes(c.marker)), c.visible);
    check('project instructions', q.map(r => r.instructions.includes('PROJECT-RULE')), c.project);
    check('step attribution', d.budgets.map(b => b.memory > 0), c.visible);
  } else if (label.startsWith('retention-')) {
    check('full count', n.hooks, c.records);
  } else if (label.startsWith('effect-')) {
    check('status', d.outcome, c.outcome);
    check('dispatches', t.dispatches, c.requests);
    if (c.outcome === 'interrupted') {
      check('restart', d.resume.length, 1);
      check('unresolved side effect', d.resume[0]?.externalEffect, 'unknown');
      check('started', n.executed, c.executions);
      check('new work on duplicate', d.duplicate.at(-1)?.laterStartsInRun, c.extraRequests);
      check('interruption disclosed', d.gaps.includes('interrupted'));
      if (['effect-usage', 'effect-headers', 'effect-tool_fragment'].includes(label)) {
        const a = q[0].tries[0];
        check('not guessed', a.end, null);
        check('pending', t.pending, 1);
        check('interrupted attempt', d.anomalies.some(x => x.code === 'interrupted_attempt'));
        check('HTTP status', a.dispatches[0].status, 200);
        check('no accepted tool', n.proposed, 0);
        check('no settlement', t.totalTokens, 0);
        check('no terminal', a.terminal, null);
        if (label === 'effect-headers') check('no fragment yet', a.progress.length, 0);
        else {
          check('tool snapshot', a.progress[0]?.stage, 'first_tool');
          check('slot name', a.slots[0]?.tool, 'write_file');
          if (label === 'effect-tool_fragment') check('fragment size', a.slots[0]?.argumentChars, 8);
          if (label === 'effect-usage') check('observed finish before validation', a.observedFinish, 'tool_calls');
        }
      }
      if (label === 'effect-usage') {
        check('unconfirmed', t.provisionalTokens, 123);
        check('not settled', t.totalTokens, 0);
      } else if (label === 'effect-before_write' || label === 'effect-after_write') {
        check('do not guess', actions[0]?.disk, 'unknown');
        check('the independent file states differ', c.changed, label === 'effect-after_write');
      } else if (label === 'effect-approval') {
        check('expired', actions[0]?.approval, 'cancelled');
        check('no start', actions[0]?.entered, null);
      } else check('captured before interruption', n.effects, c.writes);
    } else {
      check('writes despite error', n.effects, c.writes);
      check('pre-throw change', d.anomalies.some(a => a.code === 'changed_before_throw'), c.threwAfterWrite);
      check('conflict', d.restores[0]?.stage, 'restore_conflict');
      check('restored initial', d.restores.at(-1)?.matchesOriginal);
    }
  } else throw new Error('Unexpected control type');
  result.cases.push({ id, label, checks: result.checks - start, failed: result.errors.length - errors });
}
const filenames = readdirSync(join(batch, 'controls')).sort();
assert.deepEqual(index.cases.map(v => v.id).sort(), filenames);
assert.deepEqual(readdirSync(join(batch, 'evidence')).sort(), filenames, 'Missing or extra exports');
for (const item of index.cases) {
  assert.ok(/^[\da-f-]+\.json$/.test(item.id) && /^[\da-f]{64}$/.test(item.sourceHash));
  const { label, control, sha256 } = json(join(batch, 'controls', item.id));
  const bytes = read(join(sealed, item.sourceHash + '.json'));
  assert.equal(sha(bytes), item.result);
  assert.equal(item.sourceHash, sha256);
  assert.equal(sha(read(join(batch, 'evidence', item.id))), sha256);
  compareCase(item.id, label, JSON.parse(bytes), control, json(join(batch, 'evidence', item.id)));
}
writeFileSync(destination, JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
console.log(JSON.stringify({ cases: result.cases.length, checks: result.checks, failed: result.errors.length,
  errors: result.errors.slice(0, 4), restricted: result.restricted }));
if (result.errors.length) process.exitCode = 1;
