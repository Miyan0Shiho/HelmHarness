/** Host-only opt-in for one DeepSeek session. Never pass these files to an export or a model. */
import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { localInput } from './local-input.mjs';
import { createRecordingDirectory } from './recording-directory.mjs';
import { fileLimit, format, maxAttempts, recordingFormat, uuid } from './local-files.mjs';

export { readLocalOutput } from './local-read.mjs';

function requireTrue(ok) { if (!ok) throw Error('INVALID_LOCAL_OUTPUT'); }

// No auto-discovery, global setting, command line credential or fallback to the standard log.
// The launcher passes a grant. Keep the original sealed-only format for isolated evaluation fixtures.
export function localOutputs({ directory, sessionId, expiresAt, onError, onSaved, onStarted, includeInputs = false, includeToolIds = false, grant }) {
  requireTrue(typeof sessionId === 'string' && sessionId.length && Number.isSafeInteger(expiresAt)
    && expiresAt > Date.now() && typeof onError === 'function' && typeof includeInputs === 'boolean'
    && typeof includeToolIds === 'boolean' && (!grant || !includeToolIds || includeInputs)
    && (!grant || (grant.inputs === includeInputs && grant.expiresAt === expiresAt)));
  if (grant) createRecordingDirectory(directory);
  else mkdirSync(directory, { mode: 0o700 });
  const active = new Set();
  const until = performance.now() + (expiresAt - Date.now());
  let stopped = false, used = 0;
  function expired(now = Date.now()) {
    if (now >= expiresAt || performance.now() >= until || (grant && now < grant.startedAt)) stopped = true;
    return stopped;
  }
  const wrap = provider => {
    requireTrue(provider.id === 'deepseek-chat-completions');
    return {
      id: provider.id, capabilities: provider.capabilities,
      async *stream(request, options) {
        const key = options.observer?.localAttempt?.(sessionId);
        const start = Date.now();
        if (key && grant && !stopped && (grant.attempts.size >= maxAttempts || used + 512 + 256 * active.size > 1024 ** 3)) {
          stopped = true;
          try { onError(grant.attempts.size >= maxAttempts ? 'limit' : 'quota'); } catch { /* capture is optional */ }
        }
        if (!key || expired(start)) {
          yield* provider.stream(request, options);
          return;
        }
        let fd, timer, drain, lastAt = start, size = 0, buffer = [], chars = 0, state = 'interrupted';
        const hash = createHash('sha256');
        const channels = new Set(), bindings = new Map();
        function warn(reason) {
          try { onError(reason); } catch {} // never affect the original provider outcome
        }
        function finish(reason) {
          clearTimeout(timer);
          clearTimeout(drain);
          active.delete(stop);
          buffer = [];
          if (fd !== undefined) {
            // A late trailer contains no new content. Reserve space for it before each data row.
            try {
              const last = { state: reason ? 'interrupted' : state, ...(reason ? { reason } : {}) };
              if (grant) hash.update(JSON.stringify(last));
              last.sha256 = hash.digest('hex');
              const footer = JSON.stringify(last) + '\n';
              writeFileSync(fd, footer);
              used += Buffer.byteLength(footer);
              fsyncSync(fd);
            } catch { reason = 'close'; }
            try { closeSync(fd); } catch { reason = 'close'; }
            fd = undefined;
            if (!reason) {
              try { onSaved?.(key.attemptId); } catch { /* optional local reader */ }
            }
          }
          if (reason) warn(reason);
        }
        function write(row, header = false) {
          const at = Date.now();
          if (expired(at) || at < lastAt) return finish('expired');
          lastAt = at;
          if (!header && grant) {
            // Each complete line seals the header and every byte up to this checkpoint.
            // Recovery never accepts a torn last line, even when there is no final trailer.
            row.at = at;
            row.sha256 = hash.copy().update(JSON.stringify(row)).digest('hex');
          }
          const encoded = JSON.stringify(row) + '\n';
          const bytes = Buffer.byteLength(encoded);
          if (size + bytes + 256 > fileLimit) return finish('size');
          if (grant && used + bytes + 256 * active.size > 1024 ** 3) return finish('quota');
          if (expired()) return finish('expired');
          writeFileSync(fd, encoded);
          hash.update(encoded);
          size += bytes;
          used += bytes;
        }
        function flush() {
          clearTimeout(drain);
          drain = undefined;
          if (!buffer.length || fd === undefined) return;
          write({ fragments: buffer });
          buffer = [];
          chars = 0;
        }
        function stop(reason = 'closed') {
          if (fd === undefined) return;
          try {
            if (reason !== 'expired' && !expired()) flush();
            if (fd !== undefined) finish(reason);
          } catch { finish('write'); }
        }
        function push(part) {
          if (part[0] === 'tool') {
            requireTrue(Number.isSafeInteger(part[1]) && part[1] >= 0 && (part[2] === null || typeof part[2] === 'string')
              && typeof part[3] === 'string');
          } else requireTrue(typeof part[1] === 'string');
          buffer.push(part);
          chars += part[0] === 'tool' ? (part[2]?.length ?? 0) + part[3].length + (part[4]?.length ?? 0) : part[1].length;
          // Persist the first sign of every channel alongside runtime provider.progress.
          if (!channels.has(part[0]) || buffer.length >= 64 || chars >= 16 * 1024 || expiresAt - Date.now() < 1000) {
            channels.add(part[0]);
            flush();
          } else if (!drain && grant) {
            drain = setTimeout(() => { try { flush(); } catch { finish('write'); } }, 500).unref();
          }
        }
        try {
          requireTrue(typeof key.attemptId === 'string' && uuid.test(key.attemptId) && ['answer', 'summary'].includes(key.purpose));
          grant?.begin(key.attemptId, key.purpose, start);
          fd = openSync(join(directory, key.attemptId + '.jsonl'), 'wx', 0o600);
          active.add(stop);
          timer = setTimeout(() => stop('expired'), Math.max(1, expiresAt - Date.now())).unref();
          write({ format: grant ? recordingFormat : format, attemptId: key.attemptId, purpose: key.purpose, ...(includeInputs ? { inputs: true } : {}),
            ...(includeToolIds ? { toolIds: true } : {}),
            ...(grant ? { recording: grant.id, start } : {}) }, true);
          try { onStarted?.(); } catch { /* only requests an optional metadata watermark */ }
        } catch { finish('open'); }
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
              if (expired()) return finish('expired');
              const input = localInput(body, remaining);
              if (input.body) remaining -= Buffer.byteLength(input.body);
              write({ input });
            } catch { finish('input'); }
          },
        };
        try {
          for await (const event of provider.stream(request, includeInputs ? { ...options, observer } : options)) {
            if (fd !== undefined) {
              try {
                if (expired()) finish('expired');
                else if (event.type === 'turn' || event.type === 'usage') flush();
                else if (event.type === 'reasoning') push(['reasoning_content', event.delta]);
                else if (event.type === 'content') push(['content', event.delta]);
                else if (event.type === 'tool_call_delta') {
                  const item = ['tool', event.index, event.name ?? null, event.argumentsDelta ?? ''];
                  if (includeToolIds && event.id != null) {
                    const prior = bindings.get(event.index);
                    requireTrue(typeof event.id === 'string' && /^[\x21-\x7e]{1,512}$/.test(event.id)
                      && (prior === undefined || prior === event.id));
                    if (prior === undefined) {
                      bindings.set(event.index, event.id);
                      item.push(event.id);
                    }
                  }
                  push(item);
                }
              } catch { finish('write'); }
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
              if (fd !== undefined) finish(expired() ? 'expired' : undefined);
            } catch { finish('close'); }
          }
        }
      },
    };
  };
  wrap.close = (reason = 'closed') => {
    for (const stop of active) stop(reason === 'expired' ? 'expired' : 'closed');
    stopped = true;
  };
  return wrap;
}
