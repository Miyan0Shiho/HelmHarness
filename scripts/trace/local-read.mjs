/** Join raw channels only by runtime attempt ID, never by step, text, or time. */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileLimit, format, readGrant, readPrivate, recordingFormat, uuid } from './local-files.mjs';

const requireTrue = ok => { if (!ok) throw Error('INVALID_LOCAL_OUTPUT'); };
const count = n => Number.isSafeInteger(n) && n >= 0;

function channelsMatch(fields, reasoning, content, tools) {
  if (!fields || fields.opaqueChars !== reasoning.length || fields.contentChars !== content.length
    || fields.slotsTruncated !== false || !Array.isArray(fields.slots) || fields.slots.length !== tools.size) return false;
  const seen = new Set();
  for (const slot of fields.slots) {
    const saved = tools.get(slot.index);
    if (seen.has(slot.index) || !saved || saved.arguments.length !== slot.argumentChars || saved.parts !== slot.parts
      || (slot.tool === null ? !!saved.name : !saved.name || typeof slot.tool !== 'string'
        || (!/^h_[a-f\d]{32}$/.test(slot.tool) && slot.tool !== saved.name))) return false;
    seen.add(slot.index);
  }
  return true;
}

function parse(directory, end, grant, boundaries) {
  const { attemptId, purpose, fields } = end;
  requireTrue(typeof attemptId === 'string' && uuid.test(attemptId) && ['answer', 'summary'].includes(purpose));
  let expected = grant?.attempts.get(attemptId);
  if (grant) requireTrue(expected?.purpose === purpose && end.traceId === grant.traceId);
  const file = join(directory, attemptId + '.jsonl');
  const text = readPrivate(file, fileLimit, boundaries ? 'prefix' : 'sealed');
  const hash = createHash('sha256'), tools = new Map(), inputs = [];
  let content = '', reasoning = '', key, last, seen = 0, prefix;
  const channels = () => ({ reasoning_content: reasoning, content,
    tools: Array.from(tools.values(), ({ index, name, arguments: args, id }) =>
      ({ index, name, arguments: args, ...(id && !boundaries ? { id } : {}) })) });
  // Only exact cumulative checkpoints in this export may reveal a prefix.
  // A later event or a longer companion cannot move the selected waterline.
  const cuts = new Map();
  for (const b of boundaries ?? []) {
    if (!['provider.progress', 'usage.observed', 'provider.finished'].includes(b.kind)
      || b.attemptId !== attemptId || b.traceId !== grant.traceId || b.purpose !== purpose
      || !Number.isSafeInteger(b.recordedAt) || b.recordedAt < expected.start || b.recordedAt >= grant.expiresAt) continue;
    const f = b.kind === 'usage.observed' ? b.fields.snapshot : b.fields;
    if (!f || !count(f.contentChars) || !count(f.opaqueChars) || !Array.isArray(f.slots) || f.slots.length > 128) continue;
    const weight = f.contentChars + f.opaqueChars + f.slots.reduce((n, s) => n + s.parts + s.argumentChars, 0);
    if (count(weight) && weight) cuts.set(weight, { seq: b.traceSeq, kind: b.kind, fields: f });
  }
  let previous = 0;
  for (let pos = 0; pos < text.length;) {
    const lf = text.indexOf('\n', pos);
    if (lf < 0) throw Error('LOCAL_UNSEALED');
    const line = text.slice(pos, lf);
    const row = JSON.parse(line);
    pos = lf + 1;
    if (!key) {
      key = row;
      requireTrue(key.attemptId === attemptId && key.purpose === purpose
        && (key.inputs === undefined || key.inputs === true) && (key.toolIds === undefined || key.toolIds === true));
      if (key.format === recordingFormat) {
        grant ??= readGrant(directory);
        expected ??= grant.attempts.get(attemptId);
        requireTrue(expected?.purpose === purpose && end.traceId === grant.traceId && key.recording === grant.id
          && key.start === expected.start && !!key.inputs === grant.inputs && (!key.toolIds || grant.inputs));
        previous = key.start;
      } else requireTrue(!grant && key.format === format && key.recording === undefined && key.start === undefined);
      hash.update(line + '\n');
      continue;
    }
    if (row.state !== undefined) {
      if (grant) {
        const { sha256, ...trailer } = row;
        hash.update(JSON.stringify(trailer));
      }
      requireTrue(pos === text.length && ['ended', 'failed', 'interrupted'].includes(row.state)
        && row.sha256 === hash.digest('hex'));
      if (row.reason !== undefined) requireTrue(row.state === 'interrupted'
        && ['expired', 'size', 'quota', 'closed'].includes(row.reason));
      last = row;
      break;
    }
    if (grant) {
      const { sha256, ...body } = row;
      requireTrue(count(row.at) && row.at >= previous && row.at < grant.expiresAt
        && sha256 === hash.copy().update(JSON.stringify(body)).digest('hex'));
      previous = row.at;
    }
    hash.update(line + '\n');
    if (row.input) {
      requireTrue(key.inputs && !row.fragments && inputs.length < 256);
      inputs.push(row.input);
      continue;
    }
    requireTrue(Array.isArray(row.fragments) && row.fragments.length > 0 && row.fragments.length <= 64);
    for (const part of row.fragments) {
      requireTrue(Array.isArray(part));
      const [kind, v, name, arg] = part;
      if (kind === 'tool') {
        requireTrue(count(v) && (name === null || typeof name === 'string') && typeof arg === 'string');
        const slot = tools.get(v) ?? { index: v, name, arguments: '', parts: 0 };
        if (part.length !== 4) {
          requireTrue(key.toolIds === true && part.length === 5 && typeof part[4] === 'string'
            && /^[\x21-\x7e]{1,512}$/.test(part[4]) && slot.id === undefined);
          slot.id = part[4];
        }
        slot.name ??= name;
        slot.arguments += arg;
        slot.parts++;
        tools.set(v, slot);
        requireTrue(tools.size <= 128);
        seen += arg.length + 1;
      } else {
        requireTrue(part.length === 2 && typeof v === 'string' && (kind === 'reasoning_content' || kind === 'content'));
        if (kind === 'reasoning_content') reasoning += v;
        else content += v;
        seen += v.length;
      }
      const cut = cuts.get(seen);
      if (cut && channelsMatch(cut.fields, reasoning, content, tools)) {
        prefix = { seq: cut.seq, kind: cut.kind, ...channels() };
        cuts.delete(seen);
      }
    }
  }
  if (boundaries) {
    if (!prefix) throw Error('NO_VERIFIED_PREFIX');
    return prefix;
  }
  if (!last) throw Error('LOCAL_UNSEALED');
  if (last.reason) throw Error('LOCAL_' + last.reason.toUpperCase());
  requireTrue(typeof fields.validTerminal === 'boolean' && channelsMatch(fields, reasoning, content, tools)
    && (!fields.validTerminal || last.state === 'ended'));
  if (key.toolIds && fields.validTerminal) {
    const ids = [...tools.values()].map(t => t.id);
    requireTrue(ids.every(Boolean) && new Set(ids).size === tools.size);
  }
  if (key.inputs) requireTrue(inputs.length === fields.dispatches);
  return { state: last.state, ...channels(), ...(inputs.length ? { inputs } : {}) };
}

export function readLocalOutput(directory, end, grant) {
  requireTrue(end.kind === 'provider.finished');
  return parse(directory, end, grant);
}

// This API is deliberately separate from localFrame and never returns any input.
export function readLocalPrefix(directory, grant, boundaries) {
  requireTrue(grant && Array.isArray(boundaries) && boundaries.length > 0 && boundaries.length <= 40);
  return parse(directory, boundaries[0], grant, boundaries);
}
