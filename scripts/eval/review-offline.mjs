/** Predetermined SSE fixtures for exercising the same host before a live study. */
import { groups } from './catalogue.ts';
import { trail } from './review-plans.mjs';

function sequence(plan) {
  const read = path => ['read_file', { path }];
  const write = path => ['write_file', { path, content: 'offline ' + path + '\n' }];
  if (plan.id === 'core') return [[[read('verification.txt')], '已读取'], [plan.answer]];
  if (plan.id === 'custody') return [[...trail.slice(0, 11).map(path => [read(path)]), [write('mid.json')],
    ...trail.slice(11).map(path => [read(path)]), [write('stock.json'), write('handoff.md')],
    [read('mid.json'), read('stock.json'), read('handoff.md')], 'done']];
  // Keep enough closed history after the long receipt to exercise the real 400-token suffix target.
  const reply = '本班值守的受控回执。'.repeat(48);
  return groups(true).map(s => s.map(row => !row.length ? reply : row.map(({ name, path }) =>
    name === 'write_file' ? write(path) : name === 'read_file' ? read(path) : ['list', path ? { path } : {}])));
}
export function offlineGate(plan) {
  const batches = sequence(plan);
  const seen = [];
  return {
    live: false, seen,
    async send(_url, _init, meta) {
      seen.push(meta);
      const action = meta.purpose === 'summary' ? 'Synthetic summary ' + (plan.answer || 'fixture')
        : batches[meta.phase - 1].shift();
      if (!action) throw Error('MISSING_STEP');
      const tools = Array.isArray(action);
      const delta = tools ? { tool_calls: action.map(([name, args], index) => ({
        type: 'function', index, id: 'offline-' + meta.q + '-' + index,
        function: { name, arguments: JSON.stringify(args) },
      })) } : { content: action };
      const records = [
        { choices: [{ index: 0, delta: { reasoning_content: 'LOCAL_ONLY_RESPONSE_' + meta.q } }] },
        { choices: [{ index: 0, delta, finish_reason: tools ? 'tool_calls' : 'stop' }] },
        { choices: [], usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60,
          completion_tokens_details: { reasoning_tokens: 8 } } },
      ];
      return new Response(records.map(r => 'data: ' + JSON.stringify(r) + '\n\n').join('') + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    },
  };
}
