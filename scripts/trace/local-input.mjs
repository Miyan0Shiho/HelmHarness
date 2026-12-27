/** Only a second explicit switch permits raw, text-only SDK bodies. Never access Request,
 * URL, headers, response objects, cookies, or the environment from this recorder. */
const limit = 2 * 1024 * 1024;
const keys = new Set(['model', 'messages', 'stream', 'stream_options', 'reasoning_effort', 'max_tokens', 'tools', 'thinking']);
const messageKeys = new Set(['role', 'content', 'tool_call_id', 'tool_calls', 'reasoning_content']);
const callKeys = new Set(['type', 'id', 'function']);
const fnKeys = new Set(['name', 'arguments']);
const streamKeys = new Set(['include_usage']);
const thinkingKeys = new Set(['type']);
const toolKeys = new Set(['type', 'function']);
const toolFnKeys = new Set(['name', 'description', 'parameters', 'strict']);
const reasons = new Set(['size', 'nontext', 'format']);
function hasKeys(v, allowed) {
  return !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every(k => allowed.has(k));
}
function isCall(c) {
  return hasKeys(c, callKeys) && c.type === 'function' && typeof c.id === 'string'
    && hasKeys(c.function, fnKeys) && typeof c.function.name === 'string'
    && typeof c.function.arguments === 'string';
}

function isTool(t) {
  return hasKeys(t, toolKeys) && t.type === 'function' && hasKeys(t.function, toolFnKeys)
    && typeof t.function.name === 'string' && (t.function.description == null || typeof t.function.description === 'string')
    && (t.function.strict == null || typeof t.function.strict === 'boolean');
}

export function localInput(body, remaining = limit) {
  if (typeof body !== 'string') return { skipped: 'format' };
  if (Buffer.byteLength(body) > Math.min(remaining, limit)) return { skipped: 'size' };
  try {
    const v = JSON.parse(body);
    if (!hasKeys(v, keys) || typeof v.model !== 'string' || v.stream !== true || !Array.isArray(v.messages)
      || !Number.isSafeInteger(v.max_tokens) || v.max_tokens < 1
      || (v.reasoning_effort != null && typeof v.reasoning_effort !== 'string')
      || (v.stream_options != null && (!hasKeys(v.stream_options, streamKeys) || typeof v.stream_options.include_usage !== 'boolean'))
      || (v.thinking != null && (!hasKeys(v.thinking, thinkingKeys) || !['enabled', 'disabled'].includes(v.thinking.type)))
      || (v.tools != null && (!Array.isArray(v.tools) || !v.tools.every(isTool)))) return { skipped: 'format' };
    for (const m of v.messages) {
      if (!hasKeys(m, messageKeys) || !['system', 'assistant', 'tool', 'user'].includes(m.role)
        || (m.tool_call_id != null && typeof m.tool_call_id !== 'string')
        || (m.reasoning_content != null && typeof m.reasoning_content !== 'string')
        || (m.tool_calls != null && (!Array.isArray(m.tool_calls) || !m.tool_calls.every(isCall)))) {
        return { skipped: 'format' };
      }
      if (m.content !== null && typeof m.content !== 'string') return { skipped: 'nontext' };
    }
    return { body };
  } catch { return { skipped: 'format' }; }
}

/** Verify the boundary and order. Never label an SDK payload as the downstream
 * forwarded request. The checksum on the companion covers the exact body string. */
export function bindLocalInputs(rows, inputs, kind = 'transport.dispatched', end) {
  if (!['transport.dispatched', 'transport.forwarded'].includes(kind) || !rows.length
    || rows.length !== inputs.length) throw Error('MISSING_LOCAL_BOUNDARY');
  const seen = new Set();
  let remaining = limit;
  if (end && (end.kind !== 'provider.finished' || end.dispatchId !== rows.at(-1).dispatchId
    || end.fields.dispatches !== rows.length)) throw Error('WRONG_LOCAL_DISPATCH');
  return inputs.map((input, index) => {
    const row = rows[index];
    if (row.kind !== kind || row.attemptId !== rows[0].attemptId || !row.dispatchId || seen.has(row.dispatchId)
      || !Number.isSafeInteger(row.traceSeq) || (index && row.traceSeq <= rows[index - 1].traceSeq)
      || (end && (row.traceSeq >= end.traceSeq || ['traceId', 'purpose', 'runId', 'modelCallId', 'attemptId',
        'processInstanceId', 'compactionId'].some(key => row[key] !== end[key])))
      || (kind === 'transport.dispatched' && row.fields.dispatchIndex !== index)) throw Error('WRONG_LOCAL_DISPATCH');
    seen.add(row.dispatchId);
    const meta = { seq: row.traceSeq, source: kind === 'transport.dispatched' ? 'sdk' : 'forwarded' };
    if (reasons.has(input.skipped) && input.body === undefined) return { ...meta, skipped: input.skipped };
    if (input.skipped !== undefined || localInput(input.body, remaining).skipped) throw Error('INVALID_LOCAL_INPUT');
    remaining -= Buffer.byteLength(input.body);
    const request = JSON.parse(input.body);
    const f = row.fields;
    if (f.format !== 'chat_completions' || f.bytes !== Buffer.byteLength(input.body)
      || f.maxOutputTokens !== request.max_tokens || (!/^h_[a-f\d]{32}$/.test(f.model) && f.model !== request.model)
      || (f.thinking ?? null) !== (request.thinking?.type ?? null) || (f.effort ?? null) !== (request.reasoning_effort ?? null)) {
      throw Error('MISMATCHED_LOCAL_INPUT');
    }
    return { ...meta, body: input.body };
  });
}
