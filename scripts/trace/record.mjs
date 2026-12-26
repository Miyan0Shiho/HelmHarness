#!/usr/bin/env node
/** Opt-in local host for one session. No content endpoint or global setting. */
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isTerminalStatus } from '../../packages/runtime/dist/index.js';
import { runApplication } from '../../apps/server/src/cli.ts';
import { localOutputs } from './local-output.mjs';
import { privateDirectory, recordingGrant } from './local-files.mjs';
import { attemptIndex, privateBook } from './local-book.mjs';
import { snapshot } from './view.mjs';

export function recording({ sessionId, minutes = 60, log = console.error, includeInputs = false }) {
  if (!/^[a-z0-9][a-z0-9_.:-]{0,199}$/i.test(sessionId ?? '') || typeof sessionId !== 'string'
    || typeof log !== 'function' || typeof includeInputs !== 'boolean' || !Number.isInteger(minutes) || minutes < 1 || minutes > 240) throw Error('INVALID_LOCAL_RECORDING');
  let directory, latest, grant, wrap, watching = false;
  let changed = () => {}, started = () => {};
  return {
    open(dataDir, webRoot) {
      if (directory) throw Error('RECORDING_ALREADY_OPEN');
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const parent = privateDirectory(dataDir, webRoot);
      const start = Date.now(), expiresAt = start + minutes * 60_000;
      directory = join(parent, 'private-review-' + randomUUID());
      latest = join(directory, 'private.html');
      grant = recordingGrant(directory, start, expiresAt, includeInputs);
      wrap = localOutputs({ directory, sessionId, expiresAt, includeInputs, includeToolIds: includeInputs, grant, onSaved: () => changed(), onStarted: () => started(),
        onError(reason) {
          changed();
          log('本机采集未完成，原有应用继续运行。原因 ' + reason);
        },
      });
      grant.init();
      log('仅此会话的 DeepSeek 返回原文和工具参数将以明文保存在本机，可能含私人文件内容。请勿分享。');
      if (includeInputs) log('另存响应工具调用 ID 和新请求的完整纯文本输入，包括系统指令、回执、工具定义与本次携带的历史内容，可能早于录制开始。');
      log('采集截止 ' + new Date(expiresAt).toISOString() + '。到期停止采集，文件不会自动删除。');
      log('首次调用收口后可打开，刷新查看后续记录 ' + latest);
      log('异常中断可导出同一会话的诊断记录，再运行 node scripts/trace/local-rebuild.mjs <诊断导出> "' + directory + '"');
      return { sessionId, wrap };
    },
    watch(service) {
      if (!directory) throw Error('RECORDING_NOT_OPEN');
      if (watching) throw Error('RECORDING_ALREADY_WATCHED');
      watching = true;
      const index = attemptIndex(grant);
      const book = privateBook({ directory, grant, index });
      let initial = 0, timer, queued = false, dirty = false, closed = false, next = 0;
      // A pre-existing session can be larger than any single export. Skip only a
      // waterline observed before the first capture, never infer a grant by time.
      let binding;
      function bind() {
        if (grant.traceId || closed) return;
        binding ??= Promise.resolve().then(async () => {
          try {
            const head = service.listTraceEvents ? await service.listTraceEvents({ sessionId, limit: 1 })
              : await service.getTrace({ sessionId });
            grant.bind(head.traceId);
            if (!grant.attempts.size && Number.isSafeInteger(head.through)) initial = head.through;
          } catch { /* a new session can be created after startup */ }
          finally { binding = undefined; }
        });
        return binding;
      }
      started = bind;
      let pending = bind();
      async function publish(final = false) {
        if (!grant.attempts.size) return;
        try {
          let after = Math.max(initial, book.after), target;
          for (let i = 0; ; i++) {
            if (i >= 4096) throw Error('TOO_MANY_PARTS');
            const bundle = await service.exportTrace({ sessionId, after, ...(target === undefined ? {} : { through: target }) });
            const base = snapshot(bundle);
            const range = bundle.manifest.range;
            target ??= range?.target ?? base.through;
            if (!Number.isSafeInteger(target) || base.through < after || base.through > target
              || (range && (range.after !== after || range.target !== target
                || range.next !== (base.through < target ? base.through : null)))
              || (base.through === after && base.through < target)
              || bundle.events.some(r => r.traceSeq <= after)) throw Error('INVALID_RECORDING_RANGE');
            grant.bind(bundle.overview.traceId);
            index.observe(bundle);
            await book.publish(base, base.through < target, bundle.manifest.size, !final);
            if (base.through === target) break;
            after = base.through;
          }
          const s = book.summary;
          log('本机复盘已更新，共 ' + s.volumes + ' 页，已附原文 ' + s.attached + ' / ' + s.matched
            + ' 次，缺口 ' + s.gaps + ' 次，跳过输入 ' + s.skippedInputs + ' 份，尚未关联 '
            + Math.max(0, grant.attempts.size - s.matched) + ' 次。');
        } catch {
          log('本机复盘未能更新。已保留原有文件，请检查权限或使用同一会话的诊断导出离线重建。');
        }
      }
      // Coalesce rapid attempts. A single running refresh and one dirty flag
      // bound work while the model continues or waits for user approval.
      function schedule(terminal = false) {
        if (closed || !grant.attempts.size) return;
        dirty = true;
        if (queued || (timer && !terminal)) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
          timer = undefined;
          queued = true;
          pending = pending.then(async () => {
            dirty = false;
            await publish();
            next = Date.now() + 1500;
            queued = false;
            if (dirty) schedule();
          });
        }, terminal ? 20 : Math.max(125, next - Date.now())).unref();
      }
      changed = schedule;
      const unsubscribe = service.subscribe(n => {
        if (n.kind !== 'event' || n.record.event.sessionId !== sessionId) return;
        const e = n.record.event;
        if (!grant.traceId) bind();
        if ((e.type === 'run.status' && isTerminalStatus(e.status))
          || (e.runId === null && /^compaction\.(completed|skipped|failed|cancelled)$/.test(e.type))) schedule(true);
      });
      schedule();
      const deadline = setTimeout(() => { void stop('expired'); }, Math.max(1, grant.expiresAt - Date.now())).unref();
      function stop(reason) {
        if (!closed) {
          closed = true;
          clearTimeout(deadline);
          clearTimeout(timer);
          unsubscribe();
          wrap.close(reason);
          pending = Promise.all([pending, binding]).then(() => publish(true));
        }
        return pending;
      }
      return () => stop();
    },
    get output() { return latest; },
  };
}

export function parseRecording(args) {
  const argv = [];
  let sessionId, minutes, includeInputs = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--session') {
      if (sessionId !== undefined) throw Error('DUPLICATE_SESSION');
      sessionId = args[++i];
    } else if (args[i] === '--minutes') {
      if (minutes !== undefined) throw Error('DUPLICATE_DURATION');
      minutes = Number(args[++i]);
    } else if (args[i] === '--include-inputs') {
      if (includeInputs) throw Error('DUPLICATE_INPUTS');
      includeInputs = true;
    } else argv.push(args[i]);
  }
  return { argv, recorder: recording({ sessionId, minutes, includeInputs }) };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  const help = 'pnpm trace:record --session <session-id> [--minutes 60] [--include-inputs] [--workspace <path>] [--data-dir <path>] [--port <port>]';
  if (args.includes('--help') || args.includes('-h')) console.log(help);
  else {
    try {
      const { argv, recorder } = parseRecording(args);
      await runApplication(argv, recorder);
    } catch {
      console.error('需要一个明确的会话编号和 1 至 240 分钟的有效期。' + help);
      process.exitCode = 1;
    }
  }
}
