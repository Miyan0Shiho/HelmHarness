/** Host-only opt-in for one DeepSeek session. Never pass these files to an export or a model. */
import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { localInput } from './local-input.mjs';

const uuid = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const format = 'helmharness-local-deepseek-1';
const limit = 16 * 1024 * 1024;
function requireTrue(ok) { if (!ok) throw Error('INVALID_LOCAL_OUTPUT'); }

// Create once; the caller can reuse the wrapper factory when reopening the same session.
// No auto-discovery, global setting, command line credential or fallback to the standard log.
export function localOutputs({ directory, sessionId, expiresAt, onError, onSaved, includeInputs = false }) {
  requireTrue(typeof sessionId === 'string' && sessionId.length && Number.isSafeInteger(expiresAt)
    && expiresAt > Date.now() && typeof onError === 'function' && typeof includeInputs === 'boolean');
  mkdirSync(directory, { mode: 0o700 });
  return provider => {
    requireTrue(provider.id === 'deepseek-chat-completions');
    return {
      id: provider.id, capabilities: provider.capabilities,
      async *stream(request, options) {
        const key = options.observer?.localAttempt?.(sessionId);
        if (!key || Date.now() >= expiresAt) { yield* provider.stream(request, options); return; }
        let fd, size = 0, buffer = [], fragments = 0, state = 'interrupted';
        const hash = createHash('sha256');
        function fail(reason) {
          if (fd !== undefined) { try { closeSync(fd); } catch {} fd = undefined; }
          buffer = [];
          try { onError(reason); } catch {} // preserve the original provider outcome
        }
        function write(row, final = false) {
          const encoded = JSON.stringify(row) + '\n';
          size += Buffer.byteLength(encoded);
          if (size > limit) return fail('size');
          writeFileSync(fd, encoded);
          if (!final) hash.update(encoded);
        }
        function flush() {
          if (!buffer.length || fd === undefined) return;
          if (Date.now() >= expiresAt) return fail('expired');
          write({ fragments: buffer });
          buffer = [];
        }
        try {
          requireTrue(uuid.test(key.attemptId) && ['answer', 'summary'].includes(key.purpose));
          fd = openSync(join(directory, key.attemptId + '.jsonl'), 'wx', 0o600);
          write({ format, attemptId: key.attemptId, purpose: key.purpose, ...(includeInputs ? { inputs: true } : {}) });
        } catch { fail('open'); }
        // Keep the SDK observer attached to its original invocation. Never mutate
        // the user's observer, inspect fetch options or replace the actual request.
        let remaining = 2 * 1024 * 1024;
        const original = options.observer;
        const observer = !includeInputs ? original : {
          ...original,
          dispatch(body, source) {
            original.dispatch(body, source);
            if (fd === undefined) return;
            try {
              if (Date.now() >= expiresAt) return fail('expired');
              const input = localInput(body, remaining);
              if (input.body) remaining -= Buffer.byteLength(input.body);
              write({ input });
            } catch { fail('input'); }
          },
        };
        try {
          for await (const event of provider.stream(request, includeInputs ? { ...options, observer } : options)) {
            if (fd !== undefined) {
              try {
                if (Date.now() >= expiresAt) fail('expired');
                else if (event.type === 'turn' || event.type === 'usage') flush();
                else {
                  if (event.type === 'reasoning') buffer.push(['reasoning_content', event.delta]);
                  if (event.type === 'content') buffer.push(['content', event.delta]);
                  if (event.type === 'tool_call_delta') {
                    buffer.push(['tool', event.index, event.name ?? null, event.argumentsDelta ?? '']);
                  }
                  // Keep the first fragment even across a forced kill. Each write is a complete line.
                  if (++fragments === 1 || buffer.length >= 64) flush();
                }
              } catch { fail('write'); }
            }
            yield event;
          }
          state = 'ended';
        } catch (error) {
          state = 'failed';
          throw error;
        } finally {
          if (fd !== undefined) {
            try {
              flush();
              if (fd !== undefined) write({ state, sha256: hash.digest('hex') }, true);
              if (fd !== undefined) {
                fsyncSync(fd); closeSync(fd); fd = undefined;
                try { onSaved?.(key.attemptId); } catch { /* never affect the provider */ }
              }
            } catch { fail('close'); }
          }
        }
      },
    };
  };
}

/** Join by runtime attempt ID and compare each observed channel. Never join by step or by time. */
export function readLocalOutput(directory, end) {
  const { attemptId, fields: f } = end;
  requireTrue(end.kind === 'provider.finished' && uuid.test(attemptId) && ['answer', 'summary'].includes(end.purpose));
  const file = join(directory, attemptId + '.jsonl');
  const stat = lstatSync(file);
  requireTrue(stat.isFile() && stat.size <= limit);
  const text = readFileSync(file, 'utf8');
  requireTrue(text.endsWith('\n'));
  const lines = text.slice(0, -1).split('\n');
  const last = JSON.parse(lines.pop());
  requireTrue(['ended', 'failed', 'interrupted'].includes(last.state)
    && last.sha256 === createHash('sha256').update(lines.join('\n') + '\n').digest('hex'));
  const key = JSON.parse(lines.shift());
  requireTrue(key.format === format && key.attemptId === attemptId && key.purpose === end.purpose);
  const tools = new Map(), inputs = [];
  let reasoning = '', content = '';
  for (const line of lines) {
    const row = JSON.parse(line);
    if (row.input) {
      requireTrue(key.inputs === true && !row.fragments);
      inputs.push(row.input);
      continue;
    }
    for (const part of row.fragments) {
      requireTrue(Array.isArray(part));
      const [kind, v, name, arg] = part;
      if (kind === 'tool') {
        requireTrue(Number.isSafeInteger(v) && v >= 0 && (name === null || typeof name === 'string') && typeof arg === 'string');
        const slot = tools.get(v) ?? { index: v, name, arguments: '' };
        slot.name ??= name;
        slot.arguments += arg;
        tools.set(v, slot);
      } else {
        requireTrue(typeof v === 'string' && (kind === 'reasoning_content' || kind === 'content'));
        if (kind === 'reasoning_content') reasoning += v;
        else content += v;
      }
    }
  }
  requireTrue(f.opaqueChars === reasoning.length && f.contentChars === content.length
    && !f.slotsTruncated && f.slots.length === tools.size && (!f.validTerminal || last.state === 'ended'));
  for (const slot of f.slots) {
    const saved = tools.get(slot.index);
    requireTrue(saved && saved.arguments.length === slot.argumentChars
      && (!slot.tool || slot.tool.startsWith('h_') || slot.tool === saved.name));
  }
  if (key.inputs) requireTrue(inputs.length === f.dispatches);
  return { state: last.state, reasoning_content: reasoning, content, tools: [...tools.values()],
    ...(inputs.length ? { inputs } : {}) };
}
