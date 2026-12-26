import { localInputHistory } from './local-input-history.mjs';
import { localReadCounts } from './local-read-counts.mjs';
import { localReadDestinations } from './local-read-destinations.mjs';
import { localSplits } from './local-splits.mjs';
import { localSummaryClaims } from './local-summary-claims.mjs';

/**
 * Private viewer only. Locate a code in a verified historical CSV receipt
 * and check for literal repetitions in subsequent summary responses.
 * Each receipt stands alone. No claim about current disk state, semantic
 * retention or the cause of a subsequent answer follows from a text match.
 */
export function localReceiptAudit(code, report, current, rows) {
  const result = { hits: [], incomplete: false, limited: false };
  const none = limited => ({ hits: [], incomplete: true, limited });
  if (typeof code !== 'string' || code.length > 64 || !/^[A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)*$/.test(code)
    || !/[0-9]/.test(code)) return none(false);
  const limit = new Error(), cap = () => { throw limit; };
  const maxResponse = 2 * 1024 * 1024;
  let work = 32 * 1024 * 1024, checks = 4 * 1024 * 1024;
  const spend = n => { if ((work -= n) < 0) cap(); };

  // Preserve UTF-16 offsets in the original text. Count embedded LF in a
  // quoted field, but only expose records occupying one physical line.
  function records(text, first) {
    const matches = [];
    let start = first, field = first, line = 1, initial = 1;
    let quoted = false, closed = false, width = 0, header = null, values = [];
    for (let i = first; i <= text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === undefined) return null;
        if (c === '\n') line++;
        if (c === '"') {
          if (text[i + 1] === '"') i++;
          else { quoted = false; closed = true; }
        }
        continue;
      }
      if (c === '"' && i === field) { quoted = true; continue; }
      if (c === '\r' && text[i + 1] !== '\n') return null;
      if (c !== ',' && c !== '\n' && c !== '\r' && c !== undefined) {
        if (closed || c === '"') return null;
        continue;
      }
      if (c === undefined && start === i) break;
      if (++width > 128) return null;
      if (!header || width <= 2) {
        const value = closed ? text.slice(field + 1, i - 1).replaceAll('""', '"') : text.slice(field, i);
        values.push(value);
      }
      closed = false;
      if (c === ',') { field = i + 1; continue; }
      if (!header) {
        if (width < 2 || line !== 1 || !/^source[ _-]?line$/i.test(values[0])
          || !/^(?:code|rule[ _-]?(?:code|id))$/i.test(values[1])) return [];
        if (new Set(values.map(v => v.toLowerCase())).size !== width) return null;
        header = values;
      } else if (width !== header.length) return null;
      else if (values[1] === code) {
        const sourceLine = Number(values[0]);
        if (!/^[1-9]\d*$/.test(values[0]) || !Number.isSafeInteger(sourceLine) || initial !== line) {
          result.incomplete = true;
        } else {
          if (matches.length >= 64 || i - start > 65536) cap();
          matches.push({ from: start, to: i, line, sourceLine });
        }
      }
      if (c === '\r') i++;
      start = field = i + 1;
      initial = ++line;
      width = 0;
      values = [];
    }
    return matches;
  }

  function mention(text) {
    for (let i = text.indexOf(code); i !== -1; i = text.indexOf(code, i + code.length)) {
      if (!/[\w-]/.test(text[i - 1] ?? '') && !/[\w-]/.test(text[i + code.length] ?? '')) return i;
    }
    return -1;
  }

  try {
    if (report.gaps.includes('unsupported')) return none(false);
    const history = localInputHistory(rows, report, current);
    if (history.incomplete) return none(history.limited);
    const splits = localSplits(rows, report, current, true);
    const routes = localReadDestinations(history, splits, report, current);
    const counts = localReadCounts(routes, history, rows, report, current);
    if (counts.incomplete) return none(splits.limited || counts.limited);
    const verified = new Set(counts.checks.map(c => c.source));
    const points = new Map(history.records.map(p => [p.q, p]));
    const saved = new Map();
    for (const row of rows) if (row.seq <= report.through) saved.set(row.seq, row.saved);
    const inputs = new Map(), candidates = [], originals = new Set();
    result.incomplete = history.skipped.some(s => s.why !== 'blocked');
    function messages(p) {
      if (!inputs.has(p.end)) inputs.set(p.end, JSON.parse(saved.get(p.end).inputs[0].body).messages);
      return inputs.get(p.end);
    }
    function receipt(d) {
      if (!verified.has(d.source)) { result.incomplete = true; return; }
      // Wait for a complete copy, even when the rule appeared near the start
      // of a split receipt. A later read cannot explain an earlier response.
      const direct = d.answer && (!d.summary || d.answer.q < d.summary.last);
      const parts = direct ? [{ ...d.answer, from: 0, to: d.length }] : d.summary.pieces;
      const ranges = [], strings = [];
      let size = 0;
      spend(d.length);
      for (const part of parts) {
        const p = points.get(part.q), msg = messages(p)[part.position - 1];
        const value = msg.content.slice(part.from, part.to);
        strings.push(value);
        ranges.push({ part, p, start: size, end: size + value.length });
        size += value.length;
      }
      const text = strings.join(''), nl = text.indexOf('\n');
      if (size !== d.length || nl < 0 || !text.includes(code)) return;
      const pathEnd = text.lastIndexOf(' — ', nl);
      if (pathEnd < 0 || !/\.csv$/i.test(text.slice(0, pathEnd))) return;
      const found = records(text, nl + 1 + Number(text[nl + 1] === '\uFEFF'));
      if (!found) { result.incomplete = true; return; }
      function pieces(from, to) {
        const list = [];
        for (const { part, p, start, end } of ranges) {
          if (end <= from || start >= to) continue;
          list.push({ q: p.q, seq: p.end, wire: p.wire, position: part.position, replay: p.replay,
            from: part.from + Math.max(0, from - start), to: part.from + Math.min(end, to) - start });
        }
        return list;
      }
      for (const { from, to, line, sourceLine } of found) {
        if (candidates.length >= 64) cap();
        const row = text.slice(from, to);
        originals.add(row);
        const hit = { source: d.source, action: d.action, origin: d.origin, returned: report.actions[d.action - 1].returned,
          line, sourceLine, pathPieces: pieces(0, pathEnd), pieces: pieces(from, to), summaries: [] };
        candidates.push({ row, hit, ready: ranges.at(-1).p.end });
      }
    }
    for (const d of routes.reads) receipt(d);
    if (!candidates.length) return result;
    candidates.sort((a, b) => a.hit.source - b.hit.source || a.hit.line - b.hit.line);
    result.hits = candidates.map(c => c.hit);

    // A repeated identifier alone does not associate a summary with a
    // particular source. Compare each distinct literal row separately.
    function complete(value, set) {
      for (const m of value.matchAll(/[^\r\n\u2028\u2029]+/g)) if (originals.has(m[0])) set.add(m[0]);
    }
    let links = 0;
    for (const p of history.records) {
      if (p.purpose !== 'summary' || !candidates.some(c => c.ready <= p.end)) continue;
      if ((checks -= report.captured + saved.size + report.requests.length) < 0) cap();
      // Verify the terminal before testing for presence or absence of a
      // particular identifier, including when no transcript claim exists.
      const proof = localSummaryClaims(p.q, report, current, rows);
      if (!proof || proof.seq !== p.end) { result.incomplete = true; continue; }
      const text = saved.get(p.end).content;
      if (proof.limited && (text.length > maxResponse || new TextEncoder().encode(text).length > maxResponse)) cap();
      spend(text.length);
      const offset = mention(text);
      if (offset < 0) continue;
      const before = new Set(), after = new Set();
      for (const m of messages(p)) complete(m.content, before);
      complete(text, after);
      for (const { row, hit, ready } of candidates) {
        if (ready > p.end) continue;
        if (++links > 2048) cap();
        hit.summaries.push({ q: p.q, seq: p.end, offset, length: code.length, whole: after.has(row),
          inputWhole: before.has(row), partial: proof.partial, replay: p.replay });
      }
    }
    return result;
  } catch (e) { return none(e === limit); }
}
