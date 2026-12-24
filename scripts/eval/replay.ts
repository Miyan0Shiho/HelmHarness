import type { Exercise } from './cases.ts';

/** Local SSE over an injected transport. No credential lookup, DNS or HTTP. */
export function replayTransport(task: Exercise): typeof fetch {
  let step = 0;
  return async () => {
    const next = task.replay[step++];
    const content = task.transition && step === task.replay.length + 1 ? '已读取'
      : task.transition === 'compact' && step === task.replay.length + 2 ? '保留编号 ' + task.answer
      : task.answer;
    const delta = next ? {
      tool_calls: [{
        index: 0, id: 'offline-' + step, type: 'function',
        function: { name: next.name, arguments: JSON.stringify(next.input) },
      }],
    } : { content };
    const chunk = { choices: [{ index: 0, delta, finish_reason: next ? 'tool_calls' : 'stop' }] };
    return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  };
}
