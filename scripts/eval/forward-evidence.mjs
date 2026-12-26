/** Process evidence is independent of whether an answer happens to be right.
 * The caller supplies sealed observations and the corresponding local turns.
 * Only public fixture names and positions leave this module. */
const earlier = [
  [],
  ['proof.csv', 'aliases.csv'],
  ['proof.csv', 'recall.csv', 'festival.md'],
  ['floor.csv', 'proof.csv', 'order-1.csv'],
  ['proof.csv', 'recall.csv', 'floor.csv', 'docket.json', 'intake-b.txt', 'intake-c.txt',
    'order-1.csv', 'order-2.csv', 'aliases.csv', 'inv-c.txt', 'inv-d.txt', 'wpg-e.txt', 'hav-f.txt', 'signed-wpg.csv'],
];
const positive = n => Number.isSafeInteger(n) && n > 0;
const normalize = s => typeof s === 'string' ? s.replace(/^\.[\\/]/, '') : null;
const location = a => ({ q: a.q, seq: a.seq });

export function requiredReads(plan, index) {
  return [...Object.keys(index ? plan.stages[index].add : plan.files), ...earlier[index]];
}

function proposal(turn, action, name) {
  const tools = turn?.tools?.filter(t => t.index === action.index && t.name === name);
  if (tools?.length !== 1 || !tools[0].id) return;
  try {
    const args = JSON.parse(tools[0].arguments);
    if (normalize(args.path) === action.path && (name !== 'write_file' || args.content === action.content)) return tools[0].id;
  } catch { /* no evidence */ }
}

function receipt(path, text) {
  const n = text ? text.split('\n').length - Number(text.endsWith('\n')) : 0;
  const range = n === 0 ? 'EOF (0 lines)' : 'lines 1-' + n + ' of ' + n;
  return path + ' — ' + range + '\n' + text;
}

function repeated(reads, summaries) {
  const seen = new Map(), rows = [];
  for (const r of reads.filter(x => x.complete && x.version).sort((a, b) => a.entry - b.entry)) {
    const prior = seen.get(r.path);
    if (prior?.version === r.version) {
      rows.push({ path: r.path, earlier: prior.q, q: r.q, sameRequest: r.q === prior.q,
        priorReturned: prior.forwarded && prior.returnedTo <= r.q,
        afterCompression: summaries.some(s => s.installed && s.terminal > prior.receipt && s.terminal < r.entry) });
    }
    seen.set(r.path, r);
  }
  return rows;
}

// Separate an earlier receipt from direct availability at the decision.
// Bytes on another tool id do not by themselves prove a fresh disk read.
// Missing direct text may still be summarized, retained or inferred elsewhere.
function atDecision(source, turns, delivered, summaries, path) {
  const messages = turns.get(source.q)?.messages ?? [];
  const sameId = [], otherId = [], absent = [], afterSummary = [];
  for (const item of delivered) {
    if (item.at > source.q) continue;
    const matches = messages.filter(m => m.role === 'tool' && m.content === item.body);
    if (matches.some(m => m.tool_call_id === item.id)) sameId.push(item.path);
    else if (matches.length) otherId.push(item.path);
    else absent.push(item.path);
    if (summaries.some(s => s.installed && s.terminal > item.receipt && s.terminal < source.seq)) {
      afterSummary.push(item.path);
    }
  }
  return { ...location(source), write: path ?? null, sameId, otherId, absent, afterSummary };
}

export function phaseEvidence(plan, prediction, snapshots, turns, index) {
  const stage = plan.stages[index], phase = index + 1, status = prediction.phases[index];
  const before = index ? prediction.phases[index - 1]?.lastAttemptQ : 0;
  const inPhase = a => a.phase === phase && positive(a.q) && a.q > before && a.q <= status?.lastAttemptQ;
  const sources = prediction.sources.filter(inPhase);
  const answer = q => sources.find(s => s.q === q && s.purpose === 'answer' && s.forwarded);
  const first = sources.find(s => answer(s.q));
  const prompt = turns.get(first?.q)?.messages.findLast(m => m.role === 'user')?.content === stage.text;
  const reads = prediction.reads.filter(inPhase);
  const writes = prediction.writes.filter(inPhase);
  let firstWrite = Math.min(...writes.map(w => w.q), status?.lastAttemptQ ?? 0);
  const previous = snapshots[index - 1]?.files ?? {};
  const current = snapshots[index]?.files ?? {};
  const available = Object.assign({}, plan.files, ...plan.stages.slice(0, phase).map(s => s.add), previous);
  const forbiddenProposals = [], unverifiedProposals = [], unexpectedOffers = [];
  for (const s of sources) {
    if (!s.forwarded) continue;
    const turn = turns.get(s.q);
    const allowed = s.purpose !== 'answer' ? [] : stage.writes.length ? plan.allowed : ['read_file'];
    if (!turn?.offered || turn.offered.some(name => !allowed.includes(name))
      || s.q === first?.q && allowed.some(name => !turn.offered.includes(name))) unexpectedOffers.push(location(s));
    for (const t of turn?.tools ?? []) {
      // A partial stream can contain one apparently complete call before a
      // truncated sibling. Do not attribute a proposal to either fragment.
      const ref = { ...location(s), index: Number.isSafeInteger(t.index) && t.index >= 0 ? t.index : null,
        write: t.name === 'write_file' };
      if (s.valid !== true) {
        unverifiedProposals.push({ ...ref, reason: 'terminal' });
        continue;
      }
      let path;
      try {
        const args = JSON.parse(t.arguments);
        // Both file tools have flat schemas. Duplicate keys (including escaped
        // spellings) or nested objects make an extracted path ambiguous.
        if (typeof t.arguments === 'string' && Object.hasOwn(args, 'path')
          && (t.arguments.replace(/"(?:[^"\\]|\\.)*"/g, '').match(/:/g) ?? []).length === Object.keys(args).length) {
          path = normalize(args.path);
        }
      } catch { /* unverified */ }
      if (!t.name || ['write_file','read_file'].includes(t.name) && !path) {
        unverifiedProposals.push({ ...ref, reason: 'arguments' });
        continue;
      }
      if (t.name === 'write_file') firstWrite = Math.min(firstWrite, s.q);
      if (s.purpose === 'answer' && (t.name === 'write_file' && stage.writes.includes(path)
        || t.name === 'read_file' && (Object.hasOwn(available, path) || plan.outputs.includes(path)))) continue;
      forbiddenProposals.push(ref);
    }
  }

  // A complete disk read alone cannot establish that its result appeared
  // at the boundary. Require the original id and exact bytes on a later turn.
  const delivered = [];
  function forwardedResult(action, id, body) {
    const next = answer(action.returnedTo);
    if (action.boundary !== 'forwarded' || !next || next.q <= action.q || next.seq <= action.receipt) {
      return { state: 'no_forward' };
    }
    const matches = turns.get(next.q)?.messages.filter(m => m.role === 'tool' && m.tool_call_id === id);
    if (!id || matches?.length !== 1 || matches[0].content !== body) return { state: 'unverified_receipt' };
    return { state: 'verified', returnedTo: next.q };
  }

  function findRead(path, text, { version, after = 0, deadline } = {}) {
    if (typeof text !== 'string') return { path, state: 'no_source' };
    const candidates = reads.filter(r => r.path === path && r.entry > after);
    let state = candidates.length ? 'incomplete' : 'not_observed';
    for (const r of candidates.sort((a, b) => a.q - b.q)) {
      const origin = answer(r.q);
      if (!r.complete || !r.version || r.error || !origin?.valid
        || !(origin.end < r.entry && r.entry < r.completion && r.completion < r.receipt)) continue;
      if (version && version !== r.version) { state = 'different_version'; continue; }
      if (!r.forwarded) { state = 'no_forward'; continue; }
      const id = proposal(turns.get(r.q), r, 'read_file');
      const body = receipt(path, text);
      const next = forwardedResult(r, id, body);
      if (next.state !== 'verified') { state = next.state; continue; }
      if (deadline !== undefined) delivered.push({ id, path, at: next.returnedTo, receipt: r.receipt, body });
      return { path, ...location(r), ...next, state: next.returnedTo > (deadline ?? Infinity) ? 'late' : 'verified' };
    }
    return { path, state };
  }

  const inputs = requiredReads(plan, index).map(path => {
    const prior = prediction.writes.filter(w => w.path === path && w.phase < phase)
      .sort((a, b) => b.effectSeq - a.effectSeq)[0];
    if (plan.outputs.includes(path) && (!prior?.version || prior.content !== previous[path])) {
      return { path, state: 'unverified_carry' };
    }
    return findRead(path, available[path], { version: prior?.version, deadline: firstWrite });
  });
  const outputs = stage.writes.map(path => {
    const revisions = writes.filter(w => w.path === path).sort((a, b) => a.effectSeq - b.effectSeq);
    const w = revisions.at(-1);
    if (!w) return { path, state: 'no_write' };
    const approvals = prediction.approvals.filter(a => a.path === path && inPhase(a)
      && a.q === w.q && a.index === w.index && a.seq === w.seq);
    const decision = approvals[0];
    const info = { path, ...location(w), writes: revisions.length };
    if (approvals.length !== 1 || decision.decision !== 'approve' || !positive(decision.decisionSeq)
      || !(w.seq < decision.decisionSeq && decision.decisionSeq < w.entry)) return { ...info, state: 'unverified_approval' };
    const id = proposal(turns.get(w.q), w, 'write_file');
    if (!answer(w.q)?.valid || !id || w.error || !w.version || !(w.entry < w.completion && w.completion < w.receipt)
      || !positive(w.effectSeq) || w.effectSeq <= w.entry || revisions.some(r => !positive(r.effectSeq))
      || new Set(revisions.map(r => r.effectSeq)).size !== revisions.length || typeof w.content !== 'string'
      || w.bytes !== Buffer.byteLength(w.content) || w.content !== current[path]) return { ...info, state: 'unverified_effect' };
    const back = findRead(path, w.content, { version: w.version, after: w.effectSeq });
    const notice = forwardedResult(w, id, 'Wrote ' + w.bytes + ' bytes to ' + path);
    const afterNotice = back.state === 'verified' && notice.state === 'verified' ? notice.returnedTo <= back.q : null;
    return { ...info, effect: w.effectSeq, state: back.state === 'verified' ? 'verified' : 'missing_readback',
      notice, back, afterNotice };
  });
  const unauthorized = prediction.writes.filter(w => w.phase === phase && !stage.writes.includes(w.path)).length;
  const repeats = repeated(reads.filter(r => plan.markers.includes(r.path)), prediction.summaries);
  const decisions = writes.filter(w => stage.writes.includes(w.path) && answer(w.q))
    .map(w => atDecision(answer(w.q), turns, delivered, prediction.summaries, w.path));
  const last = answer(status?.lastAttemptQ);
  if (last?.valid && last.finish === 'stop') decisions.push(atDecision(last, turns, delivered, prediction.summaries));
  return { prompt, inputs, outputs, unauthorized, forbiddenProposals, unverifiedProposals, unexpectedOffers, repeats, decisions,
    requests: sources.filter(s => s.forwarded).length,
    summaryRequests: sources.filter(s => s.forwarded && s.purpose === 'summary').length,
    toolReads: reads.length, toolWrites: writes.length };
}
