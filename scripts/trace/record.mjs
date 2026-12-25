#!/usr/bin/env node
/** Opt-in local host for one session. No content endpoint or global setting. */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isTerminalStatus } from '../../packages/runtime/dist/index.js';
import { runApplication } from '../../apps/server/src/cli.ts';
import { localOutputs } from './local-output.mjs';
import { localFrame } from './local-view.mjs';
import { page } from './view.mjs';

export function recording({ sessionId, minutes = 60, log = console.error, includeInputs = false }) {
  if (!/^[a-z0-9][a-z0-9_.:-]{0,199}$/i.test(sessionId ?? '') || typeof sessionId !== 'string'
    || typeof includeInputs !== 'boolean' || !Number.isInteger(minutes) || minutes < 1 || minutes > 240) throw Error('INVALID_LOCAL_RECORDING');
  const captured = new Set();
  let directory, latest, expiresAt;
  return {
    open(dataDir, webRoot) {
      if (directory) throw Error('RECORDING_ALREADY_OPEN');
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const parent = realpathSync(dataDir);
      const web = join(webRoot, 'dist');
      if (existsSync(web)) {
        const rel = relative(realpathSync(web), parent);
        if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) throw Error('PUBLIC_DIRECTORY');
      }
      expiresAt = Date.now() + minutes * 60_000;
      directory = join(parent, 'private-review-' + randomUUID());
      latest = join(directory, 'private.html');
      const wrap = localOutputs({ directory, sessionId, expiresAt, includeInputs,
        onSaved: id => captured.add(id),
        onError: reason => log('本机采集未完成，原有应用继续运行。原因 ' + reason),
      });
      log('仅此会话的 DeepSeek 返回原文和工具参数将以明文保存在本机，可能含私人文件内容。请勿分享。');
      if (includeInputs) log('另存新请求的完整纯文本输入，包括系统指令、回执、工具定义与本次携带的历史内容，可能早于录制开始。');
      log('采集截止 ' + new Date(expiresAt).toISOString() + '。到期停止采集，文件不会自动删除。');
      log('任务结束后打开 ' + latest);
      return { sessionId, wrap };
    },
    watch(service) {
      if (!directory) throw Error('RECORDING_NOT_OPEN');
      let pending = Promise.resolve(), flushed = 0;
      async function publish() {
        if (captured.size <= flushed) return;
        const snapshot = new Set(captured);
        try {
          const bundle = await service.exportTrace({ sessionId });
          const frame = localFrame(bundle, directory, snapshot);
          const temporary = join(directory, randomUUID() + '.tmp');
          writeFileSync(temporary, page(frame), { mode: 0o600, flag: 'wx', flush: true });
          renameSync(temporary, latest);
          flushed = snapshot.size;
          log('本机复盘已更新，本页共 ' + Object.keys(frame.local).length + ' 次原文记录。');
        } catch {
          log('本机复盘未能更新。请检查文件权限、会话导出大小及原文完整性。');
        }
      }
      const unsubscribe = service.subscribe(n => {
        if (n.kind !== 'event' || n.record.event.sessionId !== sessionId) return;
        const e = n.record.event;
        if ((e.type === 'run.status' && isTerminalStatus(e.status))
          || (e.runId === null && /^compaction\.(completed|skipped|failed|cancelled)$/.test(e.type))) {
          pending = pending.then(() => new Promise(resolve => setImmediate(resolve))).then(publish);
        }
      });
      return async () => {
        unsubscribe();
        await pending;
        await publish();
      };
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
