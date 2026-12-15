import { setImmediate as yieldEventLoop } from 'node:timers/promises';
import { getQuickJS, type QuickJSDeferredPromise } from 'quickjs-emscripten';
import type { JsonValue, ToolExecutionContext, ToolResult } from '@helmharness/runtime';
import { JsonValueSchema } from '../storage/schemas.ts';

const MAX_OUTPUT_BYTES = 65_536;
const MAX_TRANSPORT_BYTES = 4 * 1024 * 1024;
const MAX_INPUT_BYTES = 1024 * 1024;
const MAX_CALLS = 64;
const MAX_CPU_SLICE_MS = 2_000;

const bootstrap = `
(() => {
  const serialize = value => JSON.stringify(value, (_key, item) => {
    if (typeof item === 'function' || typeof item === 'symbol' || typeof item === 'bigint'
      || typeof item === 'undefined' || (typeof item === 'number' && !Number.isFinite(item)))
      throw new TypeError('Only lossless JSON values may cross the tool boundary');
    return item;
  });
  const formatForLog = value => {
    if (typeof value === 'string') return value;
    if (value === undefined) return 'undefined';
    if (value === null) return 'null';
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint' || typeof value === 'symbol') return String(value);
    if (typeof value === 'function') return '[Function' + (value.name ? ': ' + value.name : '') + ']';
    if (value instanceof Error) return value.stack || (value.name + ': ' + value.message);
    const seen = new WeakSet();
    try {
      return JSON.stringify(value, (_k, v) => {
        if (typeof v === 'bigint') return v.toString() + 'n';
        if (typeof v === 'function') return '[Function]';
        if (typeof v === 'symbol') return String(v);
        if (typeof v === 'number' && !Number.isFinite(v)) return String(v);
        if (typeof v === 'object' && v !== null) {
          if (seen.has(v)) return '[Circular]';
          seen.add(v);
        }
        return v;
      });
    } catch {
      return String(value);
    }
  };
  const call = async (name, args = {}) => {
    const envelope = JSON.parse(await __dispatch(String(name), serialize(args)));
    if (!envelope.ok) {
      const error = new Error(envelope.message);
      error.name = 'ToolCallError';
      error.toolResult = envelope.result;
      throw error;
    }
    return envelope.result;
  };
  globalThis.tools = new Proxy(Object.create(null), {
    get: (_target, name) => name === 'call' ? call : typeof name === 'string' && name !== 'then'
      ? args => call(name, args) : undefined
  });
  const log = (...values) => __output(values.map(formatForLog).join(' '));
  globalThis.console = Object.freeze({ log, info: log, warn: log, error: log });
  globalThis.inspect = log;
  globalThis.__serializeCompletion = serialize;
})();
`;

/** QuickJS has its own heap and no host capabilities unless explicitly bound below. */
export async function runJavaScript({ code, timeoutMs, context }: {
  readonly code: string;
  readonly timeoutMs: number;
  readonly context: ToolExecutionContext;
}): Promise<ToolResult> {
  const engine = await getQuickJS();
  const runtime = engine.newRuntime();
  runtime.setMemoryLimit(56 * 1024 * 1024);
  runtime.setMaxStackSize(1024 * 1024);
  const vm = runtime.newContext();
  const abort = new AbortController();
  const signal = AbortSignal.any([context.signal, abort.signal]);
  const deadline = Date.now() + timeoutMs;
  let sliceDeadline = deadline;
  let cpuInterrupted = false;
  runtime.setInterruptHandler(() => {
    const now = Date.now();
    if (now >= sliceDeadline && now < deadline) cpuInterrupted = true;
    return signal.aborted || now >= deadline || now >= sliceDeadline;
  });
  const output: string[] = [];
  let outputBytes = 0;
  let callCount = 0;
  let failedCalls = 0;
  let completed = false;
  let failure: string | null = null;
  let accepting = true;
  let disposed = false;
  const pending = new Set<Promise<void>>();
  const promises = new Set<QuickJSDeferredPromise>();
  let wakeResolver: (() => void) | null = null;
  const notifyWake = () => {
    const fn = wakeResolver;
    wakeResolver = null;
    fn?.();
  };
  const timeout = setTimeout(() => {
    failure ??= 'JavaScript elapsed timeout exceeded.';
    abort.abort();
    notifyWake();
  }, timeoutMs);
  timeout.unref?.();
  const onAbortWake = () => notifyWake();
  signal.addEventListener('abort', onAbortWake, { once: true });

  const recordOutput = (text: string): void => {
    outputBytes += Buffer.byteLength(text, 'utf8');
    if (outputBytes > MAX_OUTPUT_BYTES) throw new Error('JavaScript output exceeds 64 KiB; filter or summarize results.');
    output.push(text);
  };
  const encode = (value: JsonValue): string => {
    const text = JSON.stringify(value);
    if (Buffer.byteLength(text, 'utf8') > MAX_TRANSPORT_BYTES) throw new Error('Tool result exceeds the 4 MiB JavaScript transport limit.');
    return text;
  };
  const errorMessage = (error: unknown): string => {
    if (error instanceof Error) return error.message;
    if (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string') return error.message;
    return String(error);
  };
  const executeJobs = (): void => {
    sliceDeadline = Math.min(deadline, Date.now() + MAX_CPU_SLICE_MS);
    const jobs = runtime.executePendingJobs(64);
    if (jobs.error !== undefined) {
      const error = vm.dump(jobs.error);
      jobs.error.dispose();
      throw new Error(errorMessage(error));
    }
  };
  try {
    const dispatch = vm.newFunction('__dispatch', (nameHandle, inputHandle) => {
      if (!accepting || signal.aborted) throw new Error('Programmatic execution is closed or cancelled.');
      callCount += 1;
      if (callCount > MAX_CALLS) throw new Error('Programmatic tool call limit exceeded (64).');
      const name = vm.getString(nameHandle);
      if (name === 'run_code') throw new Error('Recursive run_code calls are forbidden.');
      const text = vm.getString(inputHandle);
      if (Buffer.byteLength(text, 'utf8') > MAX_INPUT_BYTES) throw new Error('Tool arguments exceed 1 MiB.');
      const input = JsonValueSchema.parse(JSON.parse(text));
      const deferred = vm.newPromise();
      promises.add(deferred);
      const work = (async () => {
        let envelope: JsonValue;
        try {
          const result = await context.invokeTool!(name, input, { signal });
          envelope = { ok: !result.isError, result: JsonValueSchema.parse(result), message: result.isError ? result.content : '' };
        } catch (error) {
          envelope = { ok: false, message: errorMessage(error), result: null };
        }
        if (typeof envelope === 'object' && envelope !== null && !Array.isArray(envelope) && envelope.ok === false) failedCalls += 1;
        if (disposed) return;
        try {
          const handle = vm.newString(encode(envelope));
          deferred.resolve(handle);
          handle.dispose();
        } catch (error) {
          const handle = vm.newError(errorMessage(error));
          deferred.reject(handle);
          handle.dispose();
        }
        notifyWake();
      })();
      pending.add(work);
      void work.then(() => { pending.delete(work); notifyWake(); }, () => { pending.delete(work); notifyWake(); });
      return deferred.handle;
    });
    vm.setProp(vm.global, '__dispatch', dispatch);
    dispatch.dispose();
    const emit = vm.newFunction('__output', handle => { recordOutput(vm.getString(handle)); });
    vm.setProp(vm.global, '__output', emit); emit.dispose();
    const complete = vm.newFunction('__complete', () => { completed = true; accepting = false; notifyWake(); });
    vm.setProp(vm.global, '__complete', complete); complete.dispose();
    const fail = vm.newFunction('__fail', handle => {
      failure = vm.getString(handle).slice(0, 4096);
      completed = true; accepting = false; notifyWake();
    });
    vm.setProp(vm.global, '__fail', fail); fail.dispose();
    sliceDeadline = Math.min(deadline, Date.now() + MAX_CPU_SLICE_MS);
    vm.unwrapResult(vm.evalCode(bootstrap, 'helmharness-code-api.js')).dispose();
    sliceDeadline = Math.min(deadline, Date.now() + MAX_CPU_SLICE_MS);
    const program = vm.unwrapResult(vm.evalCode(`(async () => {\n${code}\n})().then(value => {
      if (value !== undefined) __output(__serializeCompletion(value));
      __complete();
    }).catch(error => __fail(String(error) + (error && error.stack ? '\\n' + error.stack : '')))`, 'helmharness-program.js'));
    try {
      while (true) {
        if (signal.aborted || Date.now() >= deadline) {
          failure ??= context.signal.aborted ? 'JavaScript execution cancelled.' : 'JavaScript elapsed timeout exceeded.';
          abort.abort();
          break;
        }
        executeJobs();
        if (completed && pending.size === 0 && !runtime.hasPendingJob()) break;
        if (runtime.hasPendingJob()) {
          await yieldEventLoop();
        } else {
          // Event-driven wakeup (zero 500Hz busy-polling!)
          const remaining = Math.max(10, Math.min(250, deadline - Date.now()));
          await new Promise<void>(resolve => {
            const timer = setTimeout(() => {
              if (wakeResolver === done) wakeResolver = null;
              resolve();
            }, remaining);
            timer.unref?.();
            const done = () => { clearTimeout(timer); resolve(); };
            wakeResolver = done;
          });
        }
      }
    } finally { program.dispose(); }
  } catch (error) {
    failure = context.signal.aborted ? 'JavaScript execution cancelled.'
      : signal.aborted || Date.now() >= deadline ? 'JavaScript elapsed timeout exceeded.'
        : cpuInterrupted ? `JavaScript CPU slice budget exceeded (${MAX_CPU_SLICE_MS} ms).`
          : 'JavaScript failed: ' + errorMessage(error).slice(0, 4096);
  } finally {
    accepting = false;
    abort.abort();
    clearTimeout(timeout);
    signal.removeEventListener('abort', onAbortWake);
    await Promise.allSettled([...pending]);
    disposed = true;
    runtime.setInterruptHandler(() => false);
    runtime.setMemoryLimit(-1);
    for (const deferred of promises) deferred.dispose();
    vm.dispose();
    runtime.dispose();
  }
  const text = output.join('\n');
  return {
    content: failure === null ? (text || 'JavaScript completed without emitted output.') : [text, failure].filter(Boolean).join('\n'),
    isError: failure !== null,
    structuredContent: { calls: callCount, failedCalls, output, ...(failure === null ? {} : { error: failure }) },
  };
}
