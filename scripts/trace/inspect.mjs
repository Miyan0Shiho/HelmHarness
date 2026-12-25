#!/usr/bin/env node
/** Bounded, read-only analysis for a terminal or a model with a small context.
 * No HTTP, SQLite or project imports. Untrusted content stays inside JSON. */
import { pathToFileURL } from 'node:url';
import { readTimeline } from './unpack.mjs';
import { diagnose } from './diagnose.mjs';

const size = value => Buffer.byteLength(JSON.stringify(value));
const cap = 16384;
function integer(s, min) {
  if (!/^(0|[1-9]\d{0,15})$/.test(s) || !Number.isSafeInteger(+s) || +s < min) throw new Error('INVALID_NUMBER');
  return +s;
}

function select(d, bundle, key) {
  const { requests, actions, files, through } = d;
  if (key === 'summary') return {
    outcome: d.outcome, events: d.captured, scope: d.scope, totals: d.totals, counts: d.counts,
    runs: d.runs.length, files: files.length, issues: d.anomalies.length, tracked: d.markers.map(m => m.label),
    limits: d.limitations,
    queries: ['requests', 'q1', 'actions', 'a1', 'files', 'f1', 'events', 's1', 'mLABEL',
      'anomalies', 'workload', 'runs', 'controls', 'budgets', 'sources', 'summaries', 'recovery', 'memory', 'hooks'],
  };
  if (key === 'requests') return requests.map(q => ({
    q: q.q, seq: q.seq, purpose: q.purpose, step: q.step, origin: q.origin, wire: q.wire, inputs: q.inputs.length,
    tries: q.tries.map(t => ({ end: t.end, state: t.state, tokens: t.tokens, issue: t.issue, finish: t.finish })),
  }));
  if (key === 'actions') return actions.map((a, i) => ({
    a: i + 1, q: a.originQ, seq: a.seq, tool: a.tool, approval: a.approval, execution: a.execution, error: a.error,
    entered: a.entered, returned: a.returned, receipt: a.observedAt, nextInput: a.nextReceiptQ, disk: a.disk,
  }));
  if (key === 'events') return bundle.events.filter(e => e.traceSeq <= through).map(e => ({
    seq: e.traceSeq, step: e.step, kind: e.kind, purpose: e.purpose, journal: e.journalSeq,
  }));
  if (key === 'controls') return { goals: d.goals, questions: d.questions, steering: d.steering };
  if (key === 'recovery') return { processes: d.processes, boundaries: d.boundaries, resume: d.resume,
    duplicate: d.duplicate, restores: d.restores };
  if (key === 'sources') return d.instructions;
  if (key === 'memory') return d.memoryJobs;
  if (['anomalies', 'files', 'budgets', 'workload', 'runs', 'summaries', 'hooks', 'clips', 'markers',
    'repeats', 'changedReads', 'argumentOnly', 'detached'].includes(key)) return d[key];
  if (/^m[A-Za-z0-9_.-]{1,64}$/.test(key)) return d.markers.find(m => m.label === key.slice(1));
  if (!/^[qafs]\d+$/.test(key)) throw new Error('INVALID_SELECTOR');
  const id = integer(key.slice(1), 1);
  if (key.startsWith('f')) return files[id - 1];
  if (key.startsWith('a')) return actions[id - 1];
  if (key.startsWith('q')) {
    const q = requests[id - 1];
    if (!q) return;
    // Put the actionable summary before a potentially long position list.
    const { inputs, ...rest } = q;
    const tools = actions.flatMap((a, i) => a.originQ === id || a.rootQ === id
      ? [{ a: i + 1, tool: a.tool, source: a.seq, returned: a.returned, receipt: a.observedAt }] : []);
    return { ...rest, tools, budgets: d.budgets.filter(b => b.q === id), inputs };
  }
  // Never expose a later event, even if its exact id was supplied as a selector.
  const event = id <= through && bundle.events.find(e => e.traceSeq === id);
  if (!event) return;
  const refs = new Set(), stack = [event.fields];
  while (stack.length) {
    const value = stack.pop();
    if (!value || typeof value !== 'object') continue;
    if (value.catalog) refs.add(value.catalog);
    if (value.detail) refs.add(value.detail);
    else if (value.version && ['positions', 'reviewed', 'truncated'].includes(value.state)) refs.add(value.version);
    for (const v of Object.values(value)) if (v && typeof v === 'object') stack.push(v);
  }
  return { event, evidence: bundle.evidence.filter(e => refs.has(e.version)) };
}

// Split arrays at element boundaries, preserving their original offsets.
// Avoid truncating a JSON scalar or emitting an invalid surrogate sequence.
function* blocks(value, path = []) {
  if (path.length > 40 || size(path) > 512) throw new Error('UNSUPPORTED_STRUCTURE');
  if (size(value) <= 5800) { yield { path, value }; return; }
  if (Array.isArray(value)) {
    let start = 0, used = 0;
    for (let i = 0; i < value.length; i++) {
      const length = size(value[i]) + 1;
      if (used && used + length > 5800) {
        yield { path, start, value: value.slice(start, i) };
        used = 0;
        start = i;
      }
      if (length > 5800) {
        yield* blocks(value[i], [...path, i]);
        start = i + 1;
      } else used += length;
    }
    if (used) yield { path, start, value: value.slice(start) };
  } else if (value && typeof value === 'object') {
    for (const [k, child] of Object.entries(value)) if (child !== undefined) yield* blocks(child, [...path, k]);
  } else if (typeof value === 'string') {
    const chars = [...value];
    for (let start = 0; start < chars.length; start += 900) yield { path, codePointStart: start, value: chars.slice(start, start + 900).join('') };
  } else throw new Error('UNSUPPORTED_STRUCTURE');
}

export function inspect(bundle, args = []) {
  const flags = args.filter(s => s.startsWith('--')), positional = args.filter(s => !s.startsWith('--'));
  if (positional.length > 1 || flags.some(s => !/^--(through|page)=\d+$/.test(s))
    || new Set(flags.map(s => s.split('=')[0])).size !== flags.length) throw new Error('INVALID_ARGS');
  const option = name => flags.find(s => s.startsWith('--' + name + '='))?.split('=')[1];
  const key = positional[0] ?? 'summary';
  const page = integer(option('page') ?? '1', 1);
  const through = integer(option('through') ?? String(bundle.manifest.through), 0);
  if (through > bundle.manifest.through) throw new Error('INVALID_CURSOR');
  const d = diagnose(bundle, through);
  const selected = select(d, bundle, key);
  if (selected === undefined) throw new Error('NOT_AVAILABLE');
  const output = { untrustedData: true, through, partial: d.partial, gaps: d.gaps, key, page, next: null, blocks: [] };
  let current = 1, used = 0;
  for (const block of blocks(selected)) {
    const cost = size(block) + 1;
    if (cost > 7200) throw new Error('OVERSIZED_ITEM');
    if (used + cost > 15100) {
      if (current === page) { output.next = page + 1; break; }
      current++;
      used = 0;
    }
    if (current === page) output.blocks.push(block);
    used += cost;
  }
  if (!output.blocks.length) throw new Error('NO_SUCH_PAGE');
  if (size(output) + 1 > cap) throw new Error('OUTPUT_LIMIT');
  return output;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const [input, ...args] = process.argv.slice(2);
    if (!input) throw new Error('EXPECTED_FILE_SELECTOR_THROUGH_PAGE');
    const { bundle } = await readTimeline(input);
    console.log(JSON.stringify(inspect(bundle, args)));
  } catch (e) {
    console.error(/^[A-Z_]{3,50}$/.test(e.message) ? e.message : 'INVALID_INPUT');
    process.exitCode = 1;
  }
}
