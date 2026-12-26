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
  const words = /(?<![A-Za-z0-9_-])(?:[A-Z]{2,8}(?:-[A-Z]{0,4})?\d{1,8}|[A-Z]\d{3,8})(?![A-Za-z0-9_-])/g;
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

/**
 * Join only complete, identical reasoning strings from earlier answer attempts.
 * An identical string is evidence of equality, never proof of authorship.
 * With no term, suggest identifiers that previously occurred in the leading
 * instruction, have left that instruction and survive in historical reasoning.
 * Nothing here goes into a public export, durable index or live model context.
 */
export function historicalReasoning(rows, term = null) {
  if (term !== null && (typeof term !== 'string' || !term.length || term.length > 256)) throw Error('INVALID_LITERAL');
  const prior = new Map(), instructions = new Map(), groups = new Map();
  let covered = 0, gaps = 0, limited = false, hits = 0;
  const words = /(?<![A-Za-z0-9_-])(?:[A-Z]{2,8}(?:-[A-Z]{0,4})?\d{1,8}|[A-Z]\d{3,8})(?![A-Za-z0-9_-])/g;
  function visit(value, accept) {
    if (typeof value !== 'string' || !value.length) return;
    if (term !== null) {
      if (value.includes(term)) accept(term);
      return;
    }
    words.lastIndex = 0;
    let m;
    while (!limited && (m = words.exec(value))) accept(m[0]);
  }
  function inspect(row, input) {
    const request = JSON.parse(input.body);
    const first = request.messages[0];
    const system = first?.role === 'system' ? first.content : '';
    if (term === null && !system) { gaps++; return; }
    covered++;
    const earlier = new Map();
    const elsewhere = new Set(), here = new Set();
    const note = id => {
      if (term !== null || instructions.has(id)) elsewhere.add(id);
    };
    visit(system, id => {
      here.add(id);
      if (here.size > 8192) limited = true;
    });
    for (const [i,m] of request.messages.entries()) {
      visit(m.content, note);
      for (const t of m.tool_calls ?? []) {
        visit(t.function.name, note);
        visit(t.function.arguments, note);
      }
      if (m.role !== 'assistant') { visit(m.reasoning_content, note); continue; }
      visit(m.reasoning_content, id => {
        if (term === null && (!instructions.has(id) || here.has(id))) return;
        const origin = prior.get(m.reasoning_content);
        const match = origin && origin < input.seq ? origin : null;
        const old = earlier.get(id);
        if (!old) earlier.set(id, { origin: match, message: i + 1 });
        else if (old.origin !== match) old.origin = null;
      });
    }
    for (const tool of request.tools ?? []) visit(JSON.stringify(tool), note);
    if (limited) return;
    for (const [id,v] of earlier) {
      if (++hits > 4096 || (groups.size >= 64 && !groups.has(id))) { limited = true; return; }
      const group = groups.get(id) ?? { id, steps: [] };
      group.steps.push({ seq: row.seq, input: input.seq, boundary: input.source,
        message: v.message, origin: v.origin, only: !elsewhere.has(id),
        previousInstruction: !here.has(id) ? instructions.get(id) ?? null : null });
      groups.set(id,group);
    }
    for (const id of here) {
      instructions.set(id, row.seq);
      if (instructions.size > 8192) { limited = true; return; }
    }
  }
  let last = 0;
  for (const row of rows) {
    const { seq, purpose, saved, partial } = row;
    if (limited) break;
    if (purpose !== 'answer') continue;
    if (!Number.isSafeInteger(seq) || seq <= last) throw Error('UNORDERED_ATTEMPTS');
    last = seq;
    const inputs = saved?.inputs ?? [];
    const item = inputs[0];
    if (inputs.length !== 1 || !item?.body || !['sdk','forwarded'].includes(item.source)
      || !Number.isSafeInteger(item.seq) || item.seq >= seq) gaps++;
    else inspect(row,item);
    const text = saved?.reasoning_content;
    if (text) prior.set(text, partial || saved.state !== 'ended' || prior.has(text) ? null : seq);
  }
  return { groups: [...groups.values()], covered, gaps, limited };
}
