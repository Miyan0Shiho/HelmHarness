/** Pure browser-side search over one received attempt. Never include these
 * results in the ordinary report or in an exported note by default. */
export function localMatches(saved, term, partial = false) {
  if (typeof term !== 'string' || !term.length || term.length > 256) throw Error('INVALID_LITERAL');
  const fields = ['input', 'reasoning', 'content', 'tools'];
  const result = Object.fromEntries(fields.map(k => [k, { state: 'unknown', samples: [], occurrences: 0 }]));
  if (!saved) return result;
  function look(field, label, value, position = {}) {
    if (typeof value !== 'string' || !value.length) return;
    const row = result[field];
    if (row.state === 'unknown') row.state = 'absent';
    let i = value.indexOf(term);
    if (i < 0) return;
    row.state = 'found';
    // Keep representative excerpts even if the first message is repetitive.
    let taken = 0;
    while (i >= 0) {
      row.occurrences++;
      const end = i + term.length;
      if (taken < 2 && row.samples.length < 12) {
        row.samples.push({ label, ...position, offset: i, before: (i > 48 ? '…' : '') + value.slice(Math.max(0, i - 48), i),
          after: value.slice(end, end + 64) + (value.length > end + 64 ? '…' : '') });
        taken++;
      }
      i = value.indexOf(term, end);
    }
  }
  let gap = !saved.inputs?.length;
  for (const input of saved.inputs ?? []) {
    if (!input.body) { gap = true; continue; }
    const prefix = (input.source === 'forwarded' ? '转交' : 'SDK') + ' #' + input.seq + ' · ';
    const request = JSON.parse(input.body);
    const roles = { system: '系统指令', user: '用户消息', assistant: '历史正文', tool: '工具回执' };
    for (const [i, message] of request.messages.entries()) {
      const pos = { message: i + 1 };
      look('input', prefix + roles[message.role], message.content, pos);
      look('input', prefix + '历史推理', message.reasoning_content, pos);
      for (const [j,c] of (message.tool_calls ?? []).entries()) {
        const where = { ...pos, slot: j + 1 };
        look('input', prefix + '历史工具名', c.function.name, where);
        look('input', prefix + '历史参数', c.function.arguments, where);
      }
    }
    for (const tool of request.tools ?? []) look('input', prefix + '工具定义', JSON.stringify(tool));
  }
  if (gap && result.input.state !== 'found') result.input.state = 'unknown';
  if (!gap && saved.inputs.length === 1 && ['sdk','forwarded'].includes(saved.inputs[0].source)) {
    result.input.boundary = saved.inputs[0].source;
  }
  look('reasoning', '本次推理', saved.reasoning_content);
  look('content', '本次正文', saved.content);
  for (const slot of saved.tools) {
    look('tools', '本次工具名', slot.name, { slot: slot.index + 1 });
    look('tools', '本次参数', slot.arguments, { slot: slot.index + 1 });
  }
  for (const field of fields.slice(1)) {
    const slot = result[field];
    if (slot.state !== 'found' && (partial || saved.state !== 'ended')) slot.state = 'partial';
    else if (slot.state === 'unknown') slot.state = 'empty';
  }
  return result;
}

/** Only compare adjacent, fully covered answer inputs at the same boundary.
 * Summary prompts are a different projection. Neither a gap nor a role change
 * proves the model lost, ignored or subsequently recalled anything. */
export function literalPath(rows) {
  const steps = [];
  const started = new Set();
  let prev, appeared = false;
  const once = (kind, row) => {
    if (started.has(kind)) return;
    started.add(kind);
    steps.push({ kind, at: row.seq });
  };
  for (const row of rows) {
    const { result, purpose } = row;
    if (purpose === 'summary') {
      if (result.input.state === 'found') once('summarySource', row);
      if (result.content.state === 'found') once('summaryText', row);
      continue;
    }
    if (purpose !== 'answer') continue;
    const state = result.input.state;
    if (state === 'found') once('answerInput', row);
    if (!result.input.boundary || (state !== 'found' && state !== 'absent')) {
      prev = undefined;
      appeared = false;
    } else {
      if (prev?.boundary !== result.input.boundary) {
        prev = undefined;
        appeared = false;
      }
      if (prev && prev.state !== state && appeared) {
        steps.push({ kind: state === 'found' ? 'returned' : 'removed', from: prev.seq, at: row.seq });
      }
      if (state === 'found') appeared = true;
      prev = { seq: row.seq, state, boundary: result.input.boundary };
    }
    for (const k of ['reasoning', 'content', 'tools']) if (result[k].state === 'found') once(k,row);
  }
  return steps;
}

/** Suggest identifiers not observed in the text fields of the current or
 * earlier captured inputs. No oracle, similarity metric or automatic verdict.
 * The caller supplies only attempts visible at the current replay cursor. */
export function identifierLeads(rows) {
  const known = new Set(), listed = new Set(), leads = [];
  let gaps = 0, covered = 0, limited = false;
  const words = /(?<![A-Za-z0-9_-])[A-Z]{2,8}(?:-[A-Z]{0,4})?\d{1,8}(?![A-Za-z0-9_-])/g;
  function visit(value, accept) {
    if (typeof value !== 'string' || !value.length) return;
    words.lastIndex = 0;
    let m;
    while (!limited && (m = words.exec(value))) accept(m[0]);
  }
  function remember(id) {
    known.add(id);
    if (known.size > 8192) limited = true;
  }
  for (const { seq, purpose, saved, partial } of rows) {
    if (limited) break;
    if (!['answer','summary'].includes(purpose)) continue;
    const inputs = saved?.inputs ?? [];
    const whole = inputs.length === 1 && !!inputs[0].body;
    if (whole) covered++;
    if (!whole || partial || saved?.state !== 'ended') gaps++;
    for (const input of inputs) {
      if (!input.body) continue;
      const request = JSON.parse(input.body);
      for (const m of request.messages) {
        visit(m.content, remember);
        visit(m.reasoning_content, remember);
        for (const c of m.tool_calls ?? []) {
          visit(c.function.name, remember);
          visit(c.function.arguments, remember);
        }
      }
      for (const tool of request.tools ?? []) visit(JSON.stringify(tool), remember);
    }
    // If this attempt has no unambiguous input we can only remember its
    // outputs. Never treat their reappearance as a fresh first occurrence.
    function inspect(field, text) {
      visit(text, id => {
        if (known.has(id) || listed.has(id)) return;
        listed.add(id);
        if (listed.size > 8192) { limited = true; return; }
        if (!whole) return;
        if (leads.length === 64) { limited = true; return; }
        leads.push({ id, seq, purpose, field, gaps });
      });
    }
    if (!saved) continue;
    inspect('content', saved.content);
    for (const slot of saved.tools) inspect('arguments', slot.arguments);
    inspect('reasoning', saved.reasoning_content);
  }
  return { leads, gaps, covered, limited };
}
