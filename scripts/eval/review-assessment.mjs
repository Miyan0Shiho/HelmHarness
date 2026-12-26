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

// Compare literal, code-formatted file references with exact successful write receipts.
// Mark for review only. No rewriting of the assistant's answer or inference about other paths.
export function unverifiedPaths(request, output, outputs) {
  const warnings = [];
  if (!request.instructions.split('\n').includes('Active workspace directory: .')) return warnings;
  const proposals = new Map();
  const written = new Set();
  for (const m of request.messages) {
    if (m.role === 'assistant') for (const c of m.toolCalls) {
      if (c.name !== 'write_file') continue;
      try {
        const { path, content } = JSON.parse(c.argumentsJson);
        if (outputs.includes(path) && typeof content === 'string') {
          proposals.set(c.id, { path, bytes: Buffer.byteLength(content) });
        }
      } catch { /* invalid proposals are not evidence */ }
    }
    if (m.role === 'tool' && m.isError === false) {
      const v = proposals.get(m.toolCallId);
      if (v && m.content === 'Wrote ' + v.bytes + ' bytes to ' + v.path) written.add(v.path);
    }
  }
  if (!written.size) return warnings;
  for (const m of output.content.matchAll(/`((?:[a-z]:)?[\\/][^`\r\n]{1,512})`/gi)) {
    const basename = m[1].split(/[\\/]/).at(-1);
    if (written.has(basename) && !request.instructions.includes(m[1])
      && !request.messages.some(v => v.content?.includes(m[1]))) {
      warnings.push({ receipt: basename, start: m.index + 1, length: m[1].length });
    }
  }
  return warnings;
}

export function assessReview(bundle, directory, plan) {
  const events = bundle.events;
  const ends = events.filter(e => e.kind === 'provider.finished');
  const inputs = ends.map((end, i) => end.fields.usageState === 'notDispatched' ? null :
    JSON.parse(readFileSync(join(directory, 'input-' + (i + 1) + '.json'), 'utf8')));
  return ends.map((end, index) => {
    if (!inputs[index]) return { q: index + 1, seq: end.traceSeq, purpose: end.purpose, replayed: false,
      validTerminal: false, usageState: 'notDispatched', state: 'not_dispatched', usable: false,
      references: [], unverifiedPaths: [], missingReferences: [], checkpoint: null };
    const { meta, body, request } = inputs[index];
    assert.equal(end.attemptId, meta.attemptId);
    const output = readLocalOutput(directory, end);
    const state = outputState(end, output);
    const usable = state === 'text' || state === 'proposed_tools';
    const summary = end.purpose === 'summary';
    const references = [];
    if (summary) {
      const data = body.messages.filter(m => m.role !== 'system').map(m => m.content);
      const next = inputs.slice(index + 1).find(v => v?.meta.purpose === 'answer');
      for (const id of plan.references ?? []) {
        if (!id || !plan.markers.includes(id) || !data.some(m => m.includes(id))) continue;
        const nextVisible = [];
        for (const [i, m] of next?.body.messages.entries() ?? []) {
          if (m.content?.includes(id)) nextVisible.push({ index: i, role: m.role });
          if (m.tool_calls?.some(t => t.function.arguments.includes(id))) nextVisible.push({ index: i, role: 'proposal' });
        }
        references.push({ id, inReasoning: output.reasoning_content.includes(id), inText: output.content.includes(id),
          nextQ: next?.meta.q ?? null, nextVisible: next ? nextVisible : null });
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
      unverifiedPaths: !summary && state === 'text' ? unverifiedPaths(request, output, plan.outputs) : [],
      missingReferences: references.filter(r => !r.inText).map(r => r.id), checkpoint };
  });
}
