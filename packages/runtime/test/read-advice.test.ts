import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ReadProgress } from '../src/loop/read-progress.js';
import { createRuntime } from '../src/runtime.js';
import { MemoryStore } from './support/memory-store.js';
import { ScriptedProvider, textEvents, toolCall, toolEvents } from './support/scripted-provider.js';
import { ScriptedTools } from './support/scripted-tools.js';
import type { ReadSnapshot } from '../src/loop/read-receipt.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const contents = 'format\n42\n';
const target = 'relative/daily.txt';
const sample = (body: string, path = target): ReadSnapshot => ({ relativePath: path, bytes: Buffer.byteLength(body),
  sha256: sha(body), exactUtf8: true, lines: 3, start: 0, end: 3, physicalLines: 2, headerMode: 'physical',
  selectedChars: body.length, returnedChars: body.length });
const receipt = (body: string, path = target) => path + ' — lines 1-2 of 2\n' + body;

function write(g: ReadProgress, error = false, duplicate = false) {
  const batch = g.batch();
  for (let i = 0; i <= +duplicate; i++) {
    const call = toolCall('write' + i, 'write_file', { path: 'proposed.txt', content: 'different' });
    batch.executing(call, { path: target, content: contents });
    batch.delivered(call, { role: 'tool', toolCallId: call.id, content: 'ok', isError: error }, i + 2);
  }
  g.accept(batch, +duplicate + 1);
}

function read(g: ReadProgress, options: { error?: boolean; again?: boolean; change?: Partial<ReadSnapshot>;
  body?: string; path?: string; room?: boolean; uncertain?: boolean; altered?: boolean } = {}) {
  const x = g.batch();
  const body = options.body ?? contents;
  for (let i = 0; i <= +(options.again ?? false); i++) {
    const call = toolCall('read' + i, 'read_file', { path: 'another-proposal.txt' });
    if (!options.error) x.tap(call, undefined)!({ ...sample(body, options.path), ...options.change });
    x.delivered(call, { role: 'tool', content: receipt(body, options.path) + (options.altered ? 'x' : ''),
      toolCallId: call.id, isError: !!options.error }, 7 + i);
  }
  if (options.uncertain) x.uncertain = true;
  g.accept(x, options.again ? 2 : 1);
  return g.project(0, () => options.room !== false, g.stalled);
}

describe('evidence advice independent of repeat protection', () => {
  it('pairs one complete read with the effective write and keeps paths, contents and digests local', () => {
    const g = new ReadProgress('guard');
    write(g);
    const result = read(g, { again: true });
    expect(result?.decision).toMatchObject({ action: 'guide', advice:'verify', guided: 0, consecutive: 0, readbacks: [[7, 2]] });
    expect(result?.guide).toContain('independently');
    expect(JSON.stringify(result)).not.toMatch(/relative|daily|proposed|format|[a-f0-9]{64}/);
    expect(read(g)?.decision).toMatchObject({ action: 'observe', guided: 0 });
    expect(g.stalled).toBe(false);
  });

  it('uses the writer adapter separator for submitted names, independent of the runtime OS', () => {
    const windows = '.\\relative\\daily.txt';
    const check = (path: string, backslashSeparates?: boolean) => {
      const g = new ReadProgress('guard');
      const batch = g.batch();
      const input = { path, content: contents };
      const call = toolCall('local', 'write_file', input);
      batch.executing(call, input, backslashSeparates === undefined ? undefined : { call, input, backslashSeparates });
      batch.delivered(call, { role: 'tool', toolCallId: call.id, content: 'ok', isError: false }, 2);
      g.accept(batch, 1);
      return read(g)?.decision.readbacks;
    };
    expect(check(windows, true)).toEqual([[7, 2]]);
    expect(check(windows, false)).toBeUndefined();
    expect(check(windows)).toBeUndefined();
    expect(check('..\\relative\\daily.txt', true)).toBeUndefined();
    expect(check('C:\\relative\\daily.txt', true)).toBeUndefined();
    expect(check('./' + target, false)).toEqual([[7, 2]]);
  });

  it('does not certify a proposal, rejection, conflicting write, changed version or untrusted read', () => {
    for (const setup of ['failed', 'unknown', 'ambiguous', 'steering', 'legacy'] as const) {
      const g = new ReadProgress('guard', setup !== 'legacy');
      if (setup !== 'unknown') write(g, setup === 'failed', setup === 'ambiguous');
      if (setup === 'steering') g.reset('steering');
      expect(read(g)?.decision.readbacks).toBeUndefined();
    }
    for (const options of [{ altered: true }, { path: 'proposed.txt' }, { error: true }, { uncertain: true },
      { change: { headerMode: 'positions' as const } }, { change: { end: 2 } },
      { change: { returnedChars: 4 } }, { change: { bytes: 0 } }, { change: { exactUtf8: false } }]) {
      const g = new ReadProgress('guard');
      write(g);
      expect(read(g, options)?.decision.readbacks).toBeUndefined();
    }
    const g = new ReadProgress('guard');
    write(g);
    expect(read(g, { body: 'format\n77\n' })?.decision.readbacks).toBeUndefined();
    expect(read(g)?.decision.readbacks).toBeUndefined();
    write(g);
    expect(read(g, { room: false })?.decision.action).toBe('no_room');
  });

  it('links only the latest fully visible read to a hidden successful write, bounded by the current run', () => {
    const g = new ReadProgress('guard');
    write(g);
    expect(g.writeNotice(3, true, 8192)).toBeUndefined();
    read(g);
    // The original write is visible, or both receipts are hidden.
    expect(g.writeNotice(2, false, 8192)).toBeUndefined();
    expect(g.writeNotice(8, false, 8192)).toBeUndefined();
    expect(g.writeNotice(3, false, 0)).toEqual({ state:'no_room', pairs:[[7,2]], tokens:0 });
    const info = g.writeNotice(3, false, 8192)!;
    expect(info.pairs).toEqual([[7,2]]);
    expect(info.guide).toContain(JSON.stringify(target));
    expect(info.guide).not.toMatch(/proposed|format|[a-f0-9]{64}/);
    expect(g.writeNotice(3, false, 8192)).toBeUndefined();
    expect(g.writeNotice(3, true, 8192)).toEqual(info);
    expect(g.writeNotice(4, false, info.tokens + 31)?.state).toBe('no_room');
    expect(g.writeNotice(4, false, info.tokens + 32)).toEqual(info);
    g.reset('steering');
    expect(g.writeNotice(4, true, 8192)).toBeUndefined();
  });

  it('withdraws obsolete results and never projects untrusted, partial or conflicting evidence', () => {
    for (const mode of ['later-write','failed','ambiguous','uncertain','partial','changed','unsafe','legacy']) {
      const g = new ReadProgress('guard', mode !== 'legacy');
      const odd = mode === 'unsafe' ? 'unsafe["instruction"].txt' : target;
      const batch = g.batch(), call = toolCall('w','write_file',{});
      batch.executing(call,{ path:odd, content:contents });
      batch.delivered(call,{ role:'tool', toolCallId:call.id, isError:false, content:'ok' },2);
      g.accept(batch,1);
      read(g, { path:odd, uncertain:mode === 'uncertain', error:mode === 'failed',
        ...(mode === 'partial' ? { change:{ end:1 } } : {}) });
      if (mode === 'later-write' || mode === 'ambiguous') write(g,false,mode === 'ambiguous');
      if (mode === 'changed') {
        read(g,{ body:'format\n77\n' });
        read(g);
      }
      expect(g.writeNotice(3,true,8192),mode).toBeUndefined();
    }
  });

  it('can corroborate a later visible copy without repeating the initial readback advice', () => {
    const g = new ReadProgress('guard');
    write(g);
    read(g);
    const batch = g.batch(), call = toolCall('r','read_file',{ path:target });
    batch.tap(call,undefined)!(sample(contents));
    batch.delivered(call,{ role:'tool', toolCallId:'r', isError:false, content:receipt(contents) },18);
    g.accept(batch,1);
    expect(g.project(12,() => true,false)?.decision.readbacks).toBeUndefined();
    expect(g.writeNotice(12,true,8192)?.pairs).toEqual([[18,2]]);
    expect(g.writeNotice(19,true,8192)).toBeUndefined();
  });

  it('warns on a mixed failed search but never uses errors to stop, deduplicate or manufacture a receipt', () => {
    const g = new ReadProgress('guard');
    expect(read(g, { error: true })?.decision.action).toBe('observe');
    const batch = g.batch();
    const ok = toolCall('a', 'read_file', { path: target });
    batch.tap(ok, undefined)!(sample(contents));
    batch.delivered(ok, { role: 'tool', toolCallId: 'a', isError: false, content: receipt(contents) }, 2);
    batch.delivered(toolCall('b', 'read_file', {}), { role: 'tool', toolCallId: 'b', isError: true, content: 'denied' }, 3);
    g.accept(batch, 2);
    const r = g.project(0, () => true, false)!;
    expect(r.guide).toContain('Do not guess');
    expect(r.decision).toMatchObject({ action: 'guide', failedReads: 1, recentFailures: 2, consecutive: 0 });
    for (let i = 0; i < 8; i++) {
      const next = read(g, { error: true });
      expect(next?.decision.guided).toBe(0);
      expect(g.stalled).toBe(false);
    }
    expect(read(g)?.decision.state).toBe('new');
    expect(read(g, { error: true })?.decision.recentFailures).toBe(1);
    g.reset('steering');
    expect(read(g, { error: true })?.decision.recentFailures).toBe(1);
    expect(read(g, { error: true, room: false })?.decision.action).toBe('no_room');
    expect(read(new ReadProgress('guide'), { error: true, again: true })?.decision.action).toBe('guide');
  });

  it('follows a real runtime through a rewritten write, a readback and a voluntary answer', async () => {
    const store = new MemoryStore(), provider = new ScriptedProvider(), tools = new ScriptedTools();
    const submitted = { path: 'proposed.txt', content: 'proposed' };
    let effective = '';
    tools.add('write_file', { run(input) {
      effective = (input as { content: string }).content;
      return { content: 'write succeeded', isError: false };
    } });
    tools.add('read_file', { run(_input, ctx) {
      ctx.onFileRead?.(sample(effective));
      return { content: receipt(effective), isError: false };
    } });
    const runtime = createRuntime({ provider, tools, store, hooks: {
      async beforeToolUse(ctx) {
        return ctx.toolName === 'write_file'
          ? { decision: 'allow', updatedInput: { path: target, content: contents } } : { decision: 'allow' };
      },
    } });
    provider.enqueueEvents(toolEvents([toolCall('write', 'write_file', submitted)]));
    provider.enqueueEvents(toolEvents([toolCall('read', 'read_file', { path: target })]));
    provider.enqueueEvents(textEvents('Check pending.'));
    try {
      const response = await runtime.submit({ sessionId: 's', requestId: 'request', text: 'Prepare and review.' });
      expect((await response.done).status).toBe('completed');
      expect(provider.requests).toHaveLength(3);
      const guide = provider.requests[2]!.messages.filter(m => m.role === 'system');
      expect(guide).toHaveLength(1);
      expect(guide[0]!.content).toContain('independently');
      expect(tools.executions).toHaveLength(2);
      expect(JSON.stringify(store.eventsOfType('tool.finished'))).not.toContain('independently');
    } finally { await runtime.close(); }
  });
});
