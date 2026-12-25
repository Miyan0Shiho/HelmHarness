/** Judge distinct boundaries. A billable finish may have no usable content.
 * Only host-chosen, synthetic literals are tested. Never infer intent from a substring. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readLocalOutput } from '../trace/local-output.mjs';

export function outputState(end, output) {
  const f = end.fields;
  if (!f.validTerminal) return 'invalid_terminal';
  if (f.finish === 'length') return !output.content.trim() && !output.tools.length
    && f.usage?.completionTokens > 0 && f.usage.reasoningTokens === f.usage.completionTokens
    ? 'reasoning_only_limit' : 'length';
  if (f.finish === 'tool_calls' && output.tools.length && end.purpose === 'answer') return 'proposed_tools';
  if (f.finish !== 'stop' || output.tools.length) return 'unsupported_finish';
  return output.content.trim() ? 'text' : 'empty_text';
}

export function assessReview(bundle, directory, plan) {
  const events = bundle.events;
  const ends = events.filter(e => e.kind === 'provider.finished');
  return ends.map((end, index) => {
    const { meta, body } = JSON.parse(readFileSync(join(directory, 'input-' + (index + 1) + '.json'), 'utf8'));
    assert.equal(end.attemptId, meta.attemptId);
    const output = readLocalOutput(directory, end);
    const state = outputState(end, output);
    const usable = state === 'text' || state === 'proposed_tools';
    const summary = end.purpose === 'summary';
    const references = [];
    if (summary) {
      const data = body.messages.filter(m => m.role !== 'system').map(m => m.content);
      for (const id of plan.references ?? []) {
        if (!id || !plan.markers.includes(id) || !data.some(m => m.includes(id))) continue;
        references.push({ id, inReasoning: output.reasoning_content.includes(id), inText: output.content.includes(id) });
      }
    }
    // A detached comparison has no checkpoint, even with a perfect summary.
    const joined = summary && end.compactionId ? events.filter(e =>
      e.traceSeq > end.traceSeq && e.compactionId === end.compactionId && e.kind === 'journal.link'
      && ['compaction.completed', 'compaction.skipped', 'compaction.failed'].includes(e.fields.type)) : [];
    const checkpoint = !summary ? null : !end.compactionId ? 'detached'
      : joined.length === 1 ? joined[0].fields.type : 'unknown';
    return { q: meta.q, seq: end.traceSeq, purpose: end.purpose, replayed: meta.replayed === true,
      validTerminal: end.fields.validTerminal, usageState: end.fields.usageState, state, usable, references,
      missingReferences: references.filter(r => !r.inText).map(r => r.id), checkpoint };
  });
}
