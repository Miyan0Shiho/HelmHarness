/** Only a second explicit switch permits raw, text-only SDK bodies. Never access Request,
 * URL, headers, response objects, cookies, or the environment from this recorder. */
const limit = 2 * 1024 * 1024;
const keys = new Set(['model', 'messages', 'stream', 'stream_options', 'reasoning_effort', 'max_tokens', 'tools', 'thinking']);
const messageKeys = new Set(['role', 'content', 'tool_call_id', 'tool_calls', 'reasoning_content']);
const reasons = new Set(['size', 'nontext', 'format']);
function hasKeys(v, allowed) {
  return !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every(k => allowed.has(k));
}
function isCall(c) {
  return c?.type === 'function' && typeof c.id === 'string' && typeof c.function?.name === 'string'
    && typeof c.function.arguments === 'string';
}

export function localInput(body, remaining = limit) {
  if (typeof body !== 'string') return { skipped: 'format' };
  if (Buffer.byteLength(body) > Math.min(remaining, limit)) return { skipped: 'size' };
  try {
    const v = JSON.parse(body);
    if (!hasKeys(v, keys) || typeof v.model !== 'string' || v.stream !== true || !Array.isArray(v.messages)
      || !Number.isSafeInteger(v.max_tokens) || v.max_tokens < 1
      || (v.tools != null && !Array.isArray(v.tools))) return { skipped: 'format' };
    for (const m of v.messages) {
      if (!hasKeys(m, messageKeys) || !['system', 'assistant', 'tool', 'user'].includes(m.role)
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
export function bindLocalInputs(rows, inputs, kind = 'transport.dispatched') {
  if (!['transport.dispatched', 'transport.forwarded'].includes(kind) || !rows.length
    || rows.length !== inputs.length) throw Error('MISSING_LOCAL_BOUNDARY');
  return inputs.map((input, index) => {
    const row = rows[index];
    if (row.kind !== kind || row.attemptId !== rows[0].attemptId || !row.dispatchId
      || (kind === 'transport.dispatched' && row.fields.dispatchIndex !== index)) throw Error('WRONG_LOCAL_DISPATCH');
    const meta = { seq: row.traceSeq, source: kind === 'transport.dispatched' ? 'sdk' : 'forwarded' };
    if (reasons.has(input.skipped) && input.body === undefined) return { ...meta, skipped: input.skipped };
    if (localInput(input.body).skipped) throw Error('INVALID_LOCAL_INPUT');
    const request = JSON.parse(input.body);
    const f = row.fields;
    if (f.format !== 'chat_completions' || f.bytes !== Buffer.byteLength(input.body)
      || f.maxOutputTokens !== request.max_tokens || (!f.model?.startsWith('h_') && f.model !== request.model)
      || f.thinking !== request.thinking?.type || f.effort !== request.reasoning_effort) {
      throw Error('MISMATCHED_LOCAL_INPUT');
    }
    return { ...meta, body: input.body };
  });
}
