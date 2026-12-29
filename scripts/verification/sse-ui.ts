/** Disconnect the exact SSE response of an isolated Chrome session mid-run. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { createApplication } from '../../apps/server/src/application.ts';
import type { ServerResponse } from 'node:http';
import type { Provider } from '../../packages/runtime/dist/index.js';

const base = realpathSync(tmpdir());
const temp = mkdtempSync(join(base, 'helm-reconnect-ui-'));
const workspace = join(temp, 'workspace');
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  const wait = async (operation: string) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(operation + ' timed out')), 15_000);
        }),
      ]);
    } finally { clearTimeout(timer); }
  };
  return { promise, resolve, wait };
}

const middle = deferred(), stored = deferred(), finish = deferred();
const provider: Provider = {
  id: 'controlled-reconnect',
  async *stream(request) {
    calls++;
    if (request.messages.some(message => message.role === 'user' && message.content === '子调用断线')) {
      const last = request.messages.at(-1);
      if (last?.role === 'tool') {
        assert.equal(last.isError, false);
        assert.equal(last.toolCallId, 'parent');
        assert.match(last.content, /handled/);
        yield { type: 'turn', usage: null, message: {
          role: 'assistant', content: '子调用已结束', reasoning: '', toolCalls: [], finishReason: 'stop',
        } };
      } else {
        const code = `
          await tools.read_file({path: 'proof.txt'});
          try { await tools.write_file({path: 'denied.txt', content: 'never'}); } catch {}
          try { await tools.read_file({path: 'missing.txt'}); } catch {}
          return 'handled';
        `;
        yield { type: 'turn', usage: null, message: {
          role: 'assistant', content: '', reasoning: '', finishReason: 'tool_calls',
          toolCalls: [{ id: 'parent', name: 'run_code', argumentsJson: JSON.stringify({ code, timeoutMs: 90_000 }) }],
        } };
      }
      return;
    }
    yield { type: 'reasoning', delta: 'reason' };
    yield { type: 'content', delta: 'first' };
    await middle.promise;
    yield { type: 'content', delta: ' second' };
    stored.resolve();
    await finish.promise;
    yield { type: 'content', delta: ' third' };
    yield { type: 'turn', usage: null, message: {
      role: 'assistant', content: 'first second third', reasoning: 'reason', toolCalls: [], finishReason: 'stop',
    } };
  },
};
let calls = 0;

try {
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'proof.txt'), 'only the raw subcall sees this text\n');
  mkdirSync(join(temp, '.git'));
  const app = await createApplication({
    dataDir: join(temp, 'data'), workspace, webRoot: resolve(import.meta.dirname, '../../apps/web'),
    demo: true, environment: {}, instructions: {}, worktreeRoot: join(temp, 'worktrees'),
    providerFactory: () => provider,
  });
  try {
    const origin = await app.listen(0);
    const b = await app.service.createSession({ title: '另一个会话' });
    const a = await app.service.createSession({ title: '断线验证' });
    const stream = '/api/sessions/' + a.sessionId + '/stream';
    const sockets: { response: ServerResponse; after: number }[] = [];
    app.app.server.on('request', (request, response) => {
      const url = new URL(request.url!, origin);
      if (url.pathname === stream) sockets.push({ response, after: Number(url.searchParams.get('after')) });
    });

    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(15_000);
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      page.on('response', response => { if (response.status() >= 400) errors.push(response.url()); });
      await page.route('**/*', route => {
        if (new URL(route.request().url()).origin === origin) return route.continue();
        errors.push('external request');
        return route.abort();
      });

      const select = async (session: typeof a) => {
        if (!(await page.title()).startsWith(session.title!)) {
          await page.locator('[data-session-item="' + session.sessionId + '"] button').first().click();
        }
        await page.waitForFunction(title => document.title.startsWith(title), session.title!);
        await page.locator('[data-composer-input][contenteditable="true"]').waitFor();
      };
      const cut = async (duringGap: () => Promise<void>) => {
        const current = sockets.at(-1);
        assert.ok(current && !current.response.destroyed);
        const before = await app.service.getSession({ sessionId: a.sessionId });
        const arrived = deferred(), release = deferred();
        let requested = -1;
        await page.route(origin + stream + '?*', async route => {
          requested = Number(new URL(route.request().url()).searchParams.get('after'));
          arrived.resolve();
          await release.promise;
          return route.continue();
        }, { times: 1 });
        current.response.destroy();
        try {
          await arrived.wait('Reconnection');
          assert.equal(requested, before.lastSeq, 'a new EventSource must use the last applied cursor');
          await duringGap();
          const latest = await app.service.getSession({ sessionId: a.sessionId });
          assert.ok(latest.lastSeq > requested);
        } finally { release.resolve(); }
      };
      const streaming = page.locator('[data-streaming-turn] .hh-prose');
      await page.goto(origin, { waitUntil: 'networkidle' });
      await select(a);
      await page.locator('[data-composer-input]').fill('一次流式回答');
      await page.locator('[data-composer-send]').click();
      await streaming.getByText('first', { exact: true }).waitFor();
      await cut(async () => {
        middle.resolve();
        await stored.wait('Middle delta');
        assert.equal(await streaming.innerText(), 'first');
      });
      await streaming.getByText('first second', { exact: true }).waitFor();
      const open = await app.service.getSession({ sessionId: a.sessionId });
      assert.equal(open.messages.length, 1, 'partial output must not be inserted into durable history');
      assert.equal(open.activity.kind, 'run');
      assert.deepEqual(open.partialAssistant, { runId: open.activity.run.runId, content: 'first second', reasoning: 'reason' });

      await select(b);
      assert.equal(await streaming.count(), 0);
      await select(a);
      await page.locator('[data-composer-mode="steer"]').waitFor();
      assert.equal(await streaming.count(), 1, 'returning to a running session lost the partial answer');
      assert.equal(await streaming.innerText(), 'first second');
      await page.reload({ waitUntil: 'networkidle' });
      await select(a);
      await streaming.getByText('first second', { exact: true }).waitFor();
      assert.equal(sockets.at(-1)?.after, open.lastSeq);

      await cut(async () => {
        finish.resolve();
        const until = Date.now() + 15_000;
        while ((await app.service.getSession({ sessionId: a.sessionId })).activity.kind !== 'idle') {
          assert.ok(Date.now() < until, 'terminal event not committed');
          await new Promise(resolve => setTimeout(resolve, 25));
        }
      });
      await page.locator('[data-composer-mode="prompt"]').waitFor();
      await page.locator('[data-final-report]').getByText('first second third', { exact: true }).waitFor();
      assert.equal(await page.locator('[data-final-report]').count(), 1);
      assert.equal(await streaming.count(), 0);
      const terminal = await app.service.getSession({ sessionId: a.sessionId });
      assert.equal(terminal.messages.length, 2);
      assert.equal(terminal.partialAssistant, undefined);
      assert.equal((await app.service.getSession({ sessionId: b.sessionId })).messages.length, 0);
      assert.equal(calls, 1);

      // The first child returns before the gap. The second is denied without
      // starting, the third fails and the parent catches both errors.
      await page.locator('[data-composer-input]').fill('子调用断线');
      await page.locator('[data-composer-send]').click();
      await page.locator('[data-approval-bar]').waitFor();
      const pending = await app.service.getSession({ sessionId: a.sessionId });
      assert.equal(pending.approvals[0]?.toolName, 'write_file');
      await cut(async () => {
        await page.locator('[data-approval-deny]').click();
        const until = Date.now() + 15_000;
        while ((await app.service.getSession({ sessionId: a.sessionId })).activity.kind !== 'idle') {
          assert.ok(Date.now() < until, 'nested run not committed');
          await new Promise(resolve => setTimeout(resolve, 25));
        }
      });
      await page.locator('[data-final-report]').getByText('子调用已结束', { exact: true }).waitFor();
      const records = await app.service.events({ sessionId: a.sessionId, afterSeq: terminal.lastSeq });
      const receipts = records.flatMap(({ event }) => event.type === 'tool.subcall.finished' ? [event] : []);
      assert.deepEqual(receipts.map(e => [e.parentToolCallId, e.toolName, e.message.isError]), [
        ['parent', 'read_file', false], ['parent', 'write_file', true], ['parent', 'read_file', true],
      ]);
      assert.ok(!records.some(({ event }) => event.type === 'tool.subcall.started' && event.toolName === 'write_file'));
      assert.equal(existsSync(join(workspace, 'denied.txt')), false);
      const verifyChildren = async (reloaded: boolean) => {
        const toggle = page.locator('[data-work-process-toggle]').last();
        await toggle.getByText(/2 项子调用未成功/).waitFor();
        await toggle.click();
        const rows = page.locator('[data-tool-subcalls] [data-tool-row]');
        await rows.nth(2).waitFor();
        assert.equal(await rows.count(), receipts.length);
        for (const [index, event] of receipts.entries()) {
          const row = rows.nth(index);
          assert.equal(await row.getAttribute('data-tool-id'), event.message.toolCallId);
          assert.equal(await row.getAttribute('data-tool-status'), event.message.isError ? 'error' : 'done');
          await row.click();
          const output = page.locator('[data-tool-subcalls] [data-tool-output]');
          const raw = page.locator('[data-tool-subcalls] [data-tool-raw-receipt]');
          if (reloaded) {
            assert.equal(await output.count(), 0, 'observations cannot recreate raw child output');
            assert.equal(await raw.count(), 0);
            await page.locator('[data-tool-subcalls] [data-trace-only]').waitFor();
          } else {
            assert.equal(await output.textContent(), event.message.content);
            await raw.click();
            assert.deepEqual(JSON.parse((await output.textContent())!), event.message, 'preserve the entire child receipt');
          }
          await row.click();
        }
        await rows.nth(1).getByText('已拒绝').waitFor();
        await toggle.click();
      };
      await verifyChildren(false);
      await page.reload({ waitUntil: 'networkidle' });
      await select(a);
      await verifyChildren(true);
      assert.equal(calls, 3);
      assert.deepEqual(errors, []);
      console.log(JSON.stringify({ cursors: sockets.map(s => s.after), socketCuts: 3, calls,
        originalChildReceipts: receipts.length, historicalChildStatuses: receipts.length, realModelCalls: 0 }));
    } finally {
      middle.resolve();
      finish.resolve();
      await browser.close();
    }
  } finally { await app.close(); }
} finally {
  if (dirname(temp) === base && realpathSync(temp) === temp) {
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
