import { localInputHistory } from './local-input-history.mjs';

/**
 * Embedded in the private viewer. Compare transcript-style lines in one
 * summary response to the actual input at its recorded transport boundary.
 * Only offsets and counts escape this call. A match says nothing about
 * whether a tool ran, or whether this response became a checkpoint.
 */
export function localSummaryClaims(q, report, current, rows) {
  try {
    if (!Number.isSafeInteger(q) || q < 1 || !Array.isArray(rows) || rows.length > 8192
      || !Array.isArray(current) || report.gaps.includes('unsupported')) return null;
    const request = report.requests[q - 1], attempt = request?.tries?.[0];
    if (request?.q !== q || request.purpose !== 'summary' || request.tries.length !== 1 || attempt.terminal !== true
      || !Number.isSafeInteger(attempt.end) || attempt.end > report.through
      || !['stop', 'length'].includes(attempt.finish)) return null;
    const seq = attempt.end, partial = attempt.finish === 'length';
    const matches = rows.filter(r => r.seq === seq);
    if (matches.length !== 1 || matches[0].partial !== partial) return null;
    const saved = matches[0].saved, input = saved?.inputs?.[0];
    if (!Array.isArray(saved?.inputs) || input?.skipped !== undefined) return null;

    // Bind only the chosen recording. Do not parse another request's private
    // body or look for a matching version of the text elsewhere on the page.
    const history = localInputHistory(matches, report, current);
    if (history.incomplete || history.records.length !== 1 || history.records[0].q !== q) return null;
    const start = current.find(e => e.traceSeq === request.seq), [route] = attempt.dispatches;
    // Independent, guarded one-step forks have a complete transport chain
    // but no runtime phase or compaction. Never attach them to a checkpoint.
    const isolated = request.compaction == null && request.run == null && report.requests.length === 1
      && report.runs.length === 0 && request.origin === 'forwarded' && attempt.source === 'guarded';
    if (!start?.modelCallId || !request.compaction && !isolated || !attempt.id || !route.id) return null;
    const forward = request.origin === 'forwarded', events = new Map();
    const kinds = ['model.requested', 'provider.attempted', 'transport.dispatched',
      'transport.forwarded', 'transport.blocked', 'provider.finished'];
    for (const e of current) {
      if (e.traceSeq > report.through || !kinds.includes(e.kind)) continue;
      if (e.modelCallId !== start.modelCallId && e.attemptId !== attempt.id && e.dispatchId !== route.id) continue;
      if (events.has(e.kind) || e.kind === 'transport.blocked' || e.modelCallId !== start.modelCallId
        || e.compactionId !== request.compaction || e.runId !== request.run || e.traceId !== start.traceId
        || e.processInstanceId !== start.processInstanceId
        || e.purpose !== 'summary' || e.kind !== 'model.requested' && e.attemptId !== attempt.id
        || !['model.requested', 'provider.attempted'].includes(e.kind) && e.dispatchId !== route.id) return null;
      events.set(e.kind, e);
    }
    const sdk = events.get('transport.dispatched'), effective = events.get('transport.forwarded');
    const end = events.get('provider.finished'), f = end?.fields;
    if (events.get('provider.attempted')?.traceSeq !== attempt.seq || sdk?.traceSeq !== route.seq
      || !(request.seq < attempt.seq && attempt.seq < route.seq && route.seq <= request.wire)
      || sdk.fields.format !== 'chat_completions' || end?.traceSeq !== seq
      || (effective ?? sdk).fields.route !== attempt.source) return null;
    if (forward) {
      if (effective?.traceSeq !== request.wire || route.seq >= request.wire
        || !['guarded', 'replay'].includes(attempt.source)) return null;
    } else if (effective || route.forwarded != null || attempt.source !== 'official') return null;

    // A length terminal can precede any summary_output event. Expose only
    // the received fragment, never a projected or subsequently edited text.
    const text = saved.content;
    if (f.validTerminal !== true || f.dispatches !== 1 || f.finish !== attempt.finish || f.usageState !== 'settled'
      || f.slotsTruncated !== false || ![f.slots, saved.tools, f.output?.calls].every(a => Array.isArray(a) && !a.length)
      || typeof text !== 'string' || text.length !== f.contentChars
      || text.length !== f.output.content?.chars || typeof saved.reasoning_content !== 'string'
      || saved.reasoning_content.length !== f.opaqueChars) return null;
    const result = { seq, partial, calls: 0, results: 0, missingCalls: 0, missingFirstLines: 0, limited: false, hits: [] };
    const maxBytes = 2 * 1024 * 1024, maxLine = 64 * 1024, maxClaims = 32;
    if (text.length > maxBytes) return { ...result, limited: true };
    const bytes = new TextEncoder().encode(text).length;
    if (bytes !== f.output.content.bytes) return null;
    if (bytes > maxBytes) return { ...result, limited: true };
    const { messages } = JSON.parse(input.body);
    if (messages.at(-1).role !== 'user' || messages.some((m, i) =>
      typeof m.content !== 'string' || m.role !== (i === messages.length - 1 ? 'user' : 'system'))) return null;
    if (!/^[ \t]*TOOL (?:CALL |RESULT \((?:ok|error)\):)/im.test(text)) return result;

    // Match the runtime formatter's grammar, including CRLF, Unicode line
    // breaks and indented headers. Offsets are UTF-16 code units in content.
    function* lines(value) {
      for (const m of value.matchAll(/[^\n\r\u2028\u2029]+/g)) {
        const line = m[0].trim();
        if (line) yield { line, offset: m.index + m[0].indexOf(line) };
      }
    }
    const claims = [], seen = new Map();
    function track(line) {
      if (line.length > maxLine) {
        result.limited = true;
        return null;
      }
      seen.set(line, false);
      return line;
    }
    let pending;
    for (const { line, offset } of lines(text)) {
      if (pending && !/^(TOOL (CALL|RESULT) |USER:|ASSISTANT:|SYSTEM:)/i.test(line)) pending.body = track(line);
      pending = null;
      const call = /^TOOL CALL [^(\s]{1,128}\(/i.test(line);
      if (!call && !/^TOOL RESULT \((ok|error)\):/i.test(line)) continue;
      if (claims.length === maxClaims) { result.limited = true; break; }
      const claim = { form: call ? 'call' : 'result', offset, length: line.length, heading: track(line) };
      if (!call) pending = claim;
      claims.push(claim);
    }
    // Store at most two lines per claim. Compare whole, trimmed lines
    // within each message. A result header and its body are independent.
    if (seen.size) for (const m of messages) {
      for (const { line } of lines(m.content)) if (seen.has(line)) seen.set(line, true);
    }
    for (const { form, offset, length, heading, body } of claims) {
      const hit = { form, offset, length, inInput: seen.get(heading) ?? null };
      if (form === 'call') {
        result.calls++;
        if (hit.inInput === false) result.missingCalls++;
      } else {
        result.results++;
        hit.firstLineInInput = seen.get(body) ?? null;
        if (hit.firstLineInInput === false) result.missingFirstLines++;
      }
      result.hits.push(hit);
    }
    return result;
  } catch { return null; }
}
