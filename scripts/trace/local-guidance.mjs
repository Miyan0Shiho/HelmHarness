/**
 * Self-contained for the offline private viewer. Recognises only the legacy
 * f5cb70e header, its chronology variant and literal read-path template. A byte-identical custom
 * injection is indistinguishable here. No attribution, invocation or permission
 * is inferred. Only fixed tool names leave this function.
 *
 * Pass the recorder's original canonical JSON too when available. Parsed JSON
 * alone cannot reveal duplicate object keys that the parser already discarded.
 */
export function toolGuidance(body, rawBody) {
  const record = (v, fields) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    if (proto && (Object.getPrototypeOf(proto) || !Object.hasOwn(proto, 'constructor'))) return false;
    return Reflect.ownKeys(v).every(key => {
      const d = Object.getOwnPropertyDescriptor(v, key);
      return typeof key === 'string' && (!fields || fields.includes(key)) && d.enumerable && 'value' in d;
    });
  };
  const limit = 2 * 1024 * 1024;
  try {
    if (!record(body, ['messages', 'tools', 'model', 'max_tokens', 'stream', 'stream_options', 'reasoning_effort', 'thinking'])
      || !Array.isArray(body.messages) || !body.messages.length || body.messages.length > 8192) return null;
    // An explicit list suffices for a projection. The provider omits tools
    // entirely on a zero-tool request. Require its wire fields in that case.
    const wire = Object.hasOwn(body, 'model') || Object.hasOwn(body, 'max_tokens') || Object.hasOwn(body, 'stream');
    if (wire && (typeof body.model !== 'string' || !body.model.trim() || body.stream !== true
      || !Number.isSafeInteger(body.max_tokens) || body.max_tokens < 1)) return null;
    if (Object.hasOwn(body, 'reasoning_effort') && typeof body.reasoning_effort !== 'string') return null;
    if (Object.hasOwn(body, 'stream_options') && (!record(body.stream_options, ['include_usage'])
      || typeof body.stream_options.include_usage !== 'boolean')) return null;
    if (Object.hasOwn(body, 'thinking') && (!record(body.thinking, ['type'])
      || !['enabled', 'disabled'].includes(body.thinking.type))) return null;
    const tools = Object.hasOwn(body, 'tools') ? body.tools : wire ? [] : null;
    if (!Array.isArray(tools) || tools.length > 512) return null;
    const first = body.messages[0];
    if (!record(first, ['role', 'content']) || first.role !== 'system'
      || typeof first.content !== 'string' || first.content.length > limit) return null;
    // Validate only the envelope of the remaining text-only messages.
    for (let i = 1; i < body.messages.length; i++) {
      const item = body.messages[i];
      if (!record(item, ['role', 'content', 'tool_call_id', 'tool_calls', 'reasoning_content'])
        || !['system', 'user', 'assistant', 'tool'].includes(item.role)
        || !(typeof item.content === 'string' || (item.role === 'assistant' && item.content === null))) return null;
    }
    if (rawBody !== undefined && (typeof rawBody !== 'string' || rawBody.length > limit)) return null;
    const names = new Set();
    for (const tool of tools) {
      if (!record(tool, ['type', 'function']) || tool.type !== 'function') return null;
      const f = tool.function;
      if (!record(f, ['name', 'description', 'parameters', 'strict'])
        || typeof f.name !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(f.name) || names.has(f.name)
        || (Object.hasOwn(f, 'description') && typeof f.description !== 'string')
        || (Object.hasOwn(f, 'strict') && typeof f.strict !== 'boolean')
        || (Object.hasOwn(f, 'parameters') && !record(f.parameters))) return null;
      names.add(f.name);
    }
    if (rawBody !== undefined && JSON.stringify(body) !== rawBody) return null;

    // Match the first system message only. The workspace is the sole variable
    // in the old 12-line header (service.ts and session-instructions.ts).
    const system = first.content.replaceAll('\r\n', '\n');
    const intro = 'You are HelmHarness, a local general-purpose autonomous agent powered by DeepSeek.\nActive workspace directory: ';
    const line = system.indexOf('\n', intro.length);
    if (!system.startsWith(intro) || line < 0 || system.indexOf(intro, 1) >= 0) return null;
    const cwd = system.slice(intro.length, line);
    if (!/^(?:\.|(?:\/|[A-Za-z]:[\\/]|\\\\)[^\x00-\x1f\x7f\u2028\u2029]*)$/.test(cwd)) return null;
    const fixed = [
      'Execution principles:',
      '- Use tools proactively to inspect real files, code, documents, web sources, and command outputs before making claims. Never fabricate tool success or file contents.',
      '- When the user attaches or pastes files/images, inspect them directly (images are provided visually when supported, and all uploaded files are listed under <session_files> or via list_session_files / doc_inspect / doc_read).',
      '- When producing deliverable documents, charts, PDFs, reports, or images in the workspace, publish them with artifact_publish (or doc_generate/doc_edit/latex_compile) so the user can preview and export them cleanly.',
      '- When requirements are ambiguous and multiple choices exist, use ask_user to clarify concisely instead of guessing.',
      '- Check explanations as well as totals against evidence. Distinguish when a record first appeared from when its status changed.',
      '- Report saved files using the exact paths from successful tool results. Preserve relative paths. Never invent a workspace prefix.',
      '- Keep responses clear, well-structured, and concise.',
      '- Honor exact output constraints. Return only the requested value, acknowledgement or format, without extra labels or commentary.',
      '- All assistant text is user-visible, including preambles and notes. Context compaction runs separately. Never append an internal handoff or repeat data the user asks you to withhold.',
    ];
    let clauses = fixed.join('\n');
    if (!system.startsWith(clauses, line + 1)) {
      // The signed/draft time controls add only this sentence, at this position.
      const timeline = '- Before describing changes over time, trace each effective event in order, including user decisions and temporary reversals. '
        + 'Equal snapshots alone cannot establish continuous status. State the limits of partial evidence. Keep record IDs distinct from row numbers.';
      clauses = [...fixed.slice(0,6), timeline, ...fixed.slice(6)].join('\n');
      if (!system.startsWith(clauses, line + 1)) return null;
    }
    const extra = system.slice(line + 1 + clauses.length);
    if (extra && !extra.startsWith('\n\n')) return null;
    const absent = name => !names.has(name);
    const hostMissing = ['list_session_files', 'doc_inspect', 'doc_read', 'artifact_publish',
      'doc_generate', 'doc_edit', 'latex_compile', 'ask_user'].filter(absent);

    // Frozen apps/server/src/memory/prompts/read-path.md, adapted from OpenAI
    // Codex. Copyright OpenAI, Apache-2.0. See apps/server/src/memory/NOTICE.md.
    // Rules/skills/files may precede the block. Hooks/read locations may follow.
    const prefix = `\n\n## Memory

Use the injected MEMORY_SUMMARY as historical context: apply the user's actual
preferences, corrections, decisions, and supported task scope. Its exact
rollout, source, pull-request, discussion, and document pointers can guide
independently useful work without an extra lookup merely to rediscover them.
Call \`memory_read\` with a \`rollout_summaries/...\` filename when its
additional evidence, wording, chronology, or uncertainty could change your
answer; otherwise do not retrieve history speculatively. Use \`memory_search\`
selectively when a genuinely needed route is missing.

Memory is not proof of current behavior and never grants permission to run a
tool or change anything. For consequential or changeable claims, use judgment
about drift, verification cost, and harm; inspect the actual owning source when
warranted and acknowledge material uncertainty. Batch independent useful
lookups. Follow current instructions, cite only memory actually used, never in
pull requests, and update memory only when the user explicitly asks. For an
explicit remember, forget, or correction request, call \`memory_note\` with the
requested addition, deletion, or correction and quote the user's request.
Consolidation applies notes later; never edit generated memory yourself.

Memory citations:

When a read rollout summary informs the answer, append one citation block at
the end of the final reply, outside code fences. Do not cite the memory summary.

<helm-mem-citation>
<citation_entries>
rollout_summaries/example.md|note=[used prior context]
</citation_entries>
<rollout_ids>
019c6e27-e55b-73d1-87d8-4e01f1f75043
</rollout_ids>
</helm-mem-citation>

Use actual filenames as returned by memory tools, one entry per line with short
single-line notes. Include unique relevant session ids already available;
leave \`rollout_ids\` empty if none are available. Do not make extra tool calls
solely to construct or check citations.

========= MEMORY_SUMMARY BEGINS =========\n`;
    const begin = '========= MEMORY_SUMMARY BEGINS =========';
    const end = '\n========= MEMORY_SUMMARY ENDS =========';
    const offset = extra.indexOf(prefix);
    const from = offset + prefix.length;
    const to = extra.indexOf(end);
    const suffix = extra.slice(to + end.length);
    const matched = offset >= 0 && to > from && extra.indexOf(begin) === extra.lastIndexOf(begin)
      && to === extra.lastIndexOf(end) && (!suffix || suffix === '\n' || suffix.startsWith('\n\n'))
      && extra.slice(from, to).trim().length > 0;
    const memoryMissing = matched ? ['memory_read', 'memory_search', 'memory_note'].filter(absent) : [];
    const missing = [...hostMissing, ...memoryMissing];
    return missing.length ? { missing, hostMissing, memoryMissing } : null;
  } catch { return null; }
}
