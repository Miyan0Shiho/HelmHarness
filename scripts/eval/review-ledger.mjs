/** One durable reservation before each outbound call across all contexts and output arms. */
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { estimateCny, reviewLimits } from './transport.ts';

function check(ok, code) { if (!ok) throw Error(code); }
const reserve = reviewLimits.reserveCny;
const money = n => +n.toFixed(8);
function measured(usage, cap) {
  if (!usage) return false;
  const { promptTokens: input, completionTokens: output, totalTokens: total, reasoningTokens: reasoning,
    cachedPromptTokens: hit, cacheMissPromptTokens: miss } = usage;
  return [input, output, total, reasoning ?? 0, hit ?? 0, miss ?? 0].every(x => Number.isSafeInteger(x) && x >= 0)
    && input > 0 && output <= cap && total === input + output && (reasoning ?? 0) <= output
    && (hit ?? 0) <= input && (miss ?? 0) <= input && (hit == null || miss == null || hit + miss === input);
}

export function ledger(directory, previous, upperBound, priorAttempts = 0) {
  check(Number.isSafeInteger(priorAttempts) && priorAttempts >= 0 && priorAttempts <= reviewLimits.perCase,
    'INVALID_PRIOR_COUNT');
  check(lstatSync(directory).isDirectory() && Number.isFinite(upperBound) && previous >= 0
    && previous <= upperBound, 'INVALID_LIMITS');
  const path = (n, suffix) => join(directory, String(n).padStart(3, '0') + '-' + suffix + '.json');
  const read = f => JSON.parse(readFileSync(f, 'utf8'));
  const write = (f, data) => writeFileSync(f, JSON.stringify(data), { flag: 'wx', mode: 0o600, flush: true });
  function status() {
    let attempts = 0, known = 0, cost = 0, tokens = 0, held = 0, stopped = null;
    while (existsSync(path(attempts + 1, 'reserve'))) {
      check(!stopped && priorAttempts + ++attempts <= reviewLimits.perCase, 'BROKEN_SEQUENCE');
      const rec = read(path(attempts, 'reserve'));
      check(rec.reserve === reserve && rec.prior === money(previous + cost)
        && (rec.priorAttempts ?? 0) === priorAttempts && rec.ceiling === upperBound && rec.sequence === attempts, 'LIMIT_MISMATCH');
      if (!existsSync(path(attempts, 'result'))) { stopped = 'unknown_usage'; held = reserve; break; }
      const end = read(path(attempts, 'result'));
      check(end.attemptId === rec.attemptId, 'UNMATCHED_RESULT');
      if (!end.usage) { stopped = 'unknown_usage'; held = reserve; break; }
      check(measured(end.usage, rec.cap), 'INVALID_USAGE');
      cost = money(cost + estimateCny(end.usage));
      tokens += end.usage.totalTokens;
      known++;
      stopped = end.stopped;
    }
    const files = readdirSync(directory).length;
    check(files === attempts * 2 - (attempts && !existsSync(path(attempts, 'result')) ? 1 : 0), 'BROKEN_LEDGER');
    return { attempts, known, tokens, cost, held, bound: money(previous + cost + held), stopped };
  }
  let pending;
  return {
    status,
    reserve(meta) {
      const s = status();
      check(!s.stopped && !pending, 'STOPPED');
      check(priorAttempts + s.attempts < reviewLimits.perCase && money(s.bound + reserve) <= upperBound, 'LIMIT_REACHED');
      check((meta.cap === 8192 || meta.cap === 2048) && Number.isInteger(meta.bytes)
        && meta.bytes > 0 && meta.bytes <= reviewLimits.bytes, 'LIMIT_VIOLATION');
      const sequence = s.attempts + 1;
      write(path(sequence, 'reserve'), { ...meta, sequence, priorAttempts, prior: s.bound, reserve, ceiling: upperBound, time: Date.now() });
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
