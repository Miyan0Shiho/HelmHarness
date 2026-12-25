/** Pure browser-side search over one received attempt. Never include these
 * results in the ordinary report or in an exported note by default. */
export function localMatches(saved, term, partial = false) {
  if (typeof term !== 'string' || !term.length || term.length > 256) throw Error('INVALID_LITERAL');
  const fields = ['input', 'reasoning', 'content', 'tools'];
  const result = Object.fromEntries(fields.map(k => [k, { state: 'unknown', samples: [] }]));
  if (!saved) return result;
  const seen = new Set();
  function look(field, label, value) {
    if (typeof value !== 'string' || !value.length) return;
    const row = result[field];
    if (row.state === 'unknown') row.state = 'absent';
    const i = value.indexOf(term);
    if (i < 0) return;
    row.state = 'found';
    if (seen.has(label) || row.samples.length >= 12) return;
    seen.add(label);
    const end = i + term.length;
    row.samples.push({ label, before: (i > 48 ? '…' : '') + value.slice(Math.max(0, i - 48), i),
      after: value.slice(end, end + 64) + (value.length > end + 64 ? '…' : '') });
  }
  let gap = !saved.inputs?.length;
  for (const input of saved.inputs ?? []) {
    if (!input.body) { gap = true; continue; }
    const prefix = (input.source === 'forwarded' ? '转交' : 'SDK') + ' #' + input.seq + ' · ';
    const request = JSON.parse(input.body);
    const roles = { system: '系统指令', user: '用户消息', assistant: '历史正文', tool: '工具回执' };
    for (const message of request.messages) {
      look('input', prefix + roles[message.role], message.content);
      look('input', prefix + '历史推理', message.reasoning_content);
      for (const c of message.tool_calls ?? []) {
        look('input', prefix + '历史工具名', c.function.name);
        look('input', prefix + '历史参数', c.function.arguments);
      }
    }
    for (const tool of request.tools ?? []) look('input', prefix + '工具定义', JSON.stringify(tool));
  }
  if (gap && result.input.state !== 'found') result.input.state = 'unknown';
  look('reasoning', '本次推理', saved.reasoning_content);
  look('content', '本次正文', saved.content);
  for (const slot of saved.tools) {
    look('tools', '本次工具名', slot.name);
    look('tools', '本次参数', slot.arguments);
  }
  for (const field of fields.slice(1)) {
    const slot = result[field];
    if (slot.state !== 'found' && (partial || saved.state !== 'ended')) slot.state = 'partial';
    else if (slot.state === 'unknown') slot.state = 'empty';
  }
  return result;
}
