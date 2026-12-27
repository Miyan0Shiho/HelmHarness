/** One durable reservation before each outbound call across all contexts and output arms. */
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { estimateCny, fieldLimits, releaseLimits, reviewLimits } from './transport.ts';

function check(ok, code) { if (!ok) throw Error(code); }
const money = n => +n.toFixed(8);
function measured(usage, cap) {
  if (!usage) return false;
  const { promptTokens: input, completionTokens: output, totalTokens: total, reasoningTokens: reasoning,
    cachedPromptTokens: hit, cacheMissPromptTokens: miss } = usage;
  return [input, output, total, reasoning ?? 0, hit ?? 0, miss ?? 0].every(x => Number.isSafeInteger(x) && x >= 0)
    && input > 0 && output <= cap && total === input + output && (reasoning ?? 0) <= output
    && (hit ?? 0) <= input && (miss ?? 0) <= input && (hit == null || miss == null || hit + miss === input);
}

export function ledger(directory, previous, upperBound, priorAttempts = 0, profile = 'review') {
  check(profile === 'review' || profile === 'field' || profile === 'release', 'UNKNOWN_PROFILE');
  const limits = profile === 'release' ? releaseLimits : profile === 'field' ? fieldLimits : reviewLimits;
  const reserve = limits.reserveCny;
  const max = limits.maxBatch ?? limits.perCase;
  check(Number.isSafeInteger(priorAttempts) && priorAttempts >= 0 && priorAttempts <= max,
    'INVALID_PRIOR_COUNT');
  check(lstatSync(directory).isDirectory() && Number.isFinite(upperBound) && Number.isFinite(previous) && previous >= 0
    && previous <= upperBound, 'INVALID_LIMITS');
  const path = (n, suffix) => join(directory, String(n).padStart(3, '0') + '-' + suffix + '.json');
  const read = f => JSON.parse(readFileSync(f, 'utf8'));
  const write = (f, data) => writeFileSync(f, JSON.stringify(data), { flag: 'wx', mode: 0o600, flush: true });
  function validate(rec, ids) {
    check(typeof rec.attemptId === 'string' && rec.attemptId.length > 0 && !ids.has(rec.attemptId), 'INVALID_ATTEMPT');
    check((rec.cap === 8192 || (profile === 'review' && rec.cap === 2048)) && Number.isInteger(rec.bytes)
      && rec.bytes > 0 && rec.bytes <= limits.bytes, 'LIMIT_VIOLATION');
    ids.add(rec.attemptId);
  }
  function restore(ids) {
    let attempts = 0, known = 0, cost = 0, tokens = 0, held = 0, stopped = null;
    while (existsSync(path(attempts + 1, 'reserve'))) {
      check(!stopped && priorAttempts + ++attempts <= max, 'BROKEN_SEQUENCE');
      const rec = read(path(attempts, 'reserve'));
      validate(rec, ids);
      check((rec.profile ?? 'review') === profile && rec.reserve === reserve && rec.prior === money(previous + cost)
        && (rec.priorAttempts ?? 0) === priorAttempts && rec.ceiling === upperBound && rec.sequence === attempts, 'LIMIT_MISMATCH');
      if (!existsSync(path(attempts, 'result'))) { stopped = 'unknown_usage'; held = reserve; break; }
      const end = read(path(attempts, 'result'));
      check(end.attemptId === rec.attemptId, 'UNMATCHED_RESULT');
      if (!end.usage) { stopped = 'unknown_usage'; held = reserve; break; }
      check(measured(end.usage, rec.cap) && end.finish && (end.stopped === null || (typeof end.stopped === 'string'
        && end.stopped.length > 0)), 'INVALID_USAGE');
      const actual = estimateCny(end.usage);
      check(actual <= reserve || end.stopped === 'cost_reserve_exceeded', 'BROKEN_LEDGER');
      cost = money(cost + actual);
      tokens += end.usage.totalTokens;
      known++;
      stopped = end.stopped;
    }
    const files = readdirSync(directory).length;
    check(files === attempts * 2 - (attempts && !existsSync(path(attempts, 'result')) ? 1 : 0), 'BROKEN_LEDGER');
    return { attempts, known, tokens, cost, held, bound: money(previous + cost + held), stopped };
  }
  const status = () => restore(new Set());
  let pending;
  return {
    status,
    reserve(meta) {
      const ids = new Set();
      const s = restore(ids);
      check(!s.stopped && !pending, 'STOPPED');
      check(priorAttempts + s.attempts < max && money(s.bound + reserve) <= upperBound, 'LIMIT_REACHED');
      validate(meta, ids);
      const sequence = s.attempts + 1;
      write(path(sequence, 'reserve'), { ...meta, profile, sequence, priorAttempts, prior: s.bound, reserve, ceiling: upperBound, time: Date.now() });
      pending = { sequence, attemptId: meta.attemptId, cap: meta.cap };
    },
    settle(attempt, call, reason) {
      check(pending && pending.attemptId === attempt.attemptId, 'UNMATCHED_RESULT');
      const usage = call?.finishReason && measured(call.usage, pending.cap) ? call.usage : null;
      const stopped = !usage ? 'unknown_usage' : estimateCny(usage) > reserve ? 'cost_reserve_exceeded' : reason ?? null;
      write(path(pending.sequence, 'result'), { attemptId: pending.attemptId, usage, stopped, time: Date.now(),
        status: call?.status ?? null, finish: call?.finishReason ?? null });
      pending = undefined;
      return status();
    },
  };
}
