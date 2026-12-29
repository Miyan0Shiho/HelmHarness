/** Real browser and local SQLite. The provider is a deterministic fixture with no network. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { chromium } from 'playwright';
import type { Provider } from '../../packages/runtime/dist/index.js';
import { createApplication } from '../../apps/server/src/application.ts';

const root = resolve(import.meta.dirname, '../..');
const base = realpathSync(tmpdir());
const temp = mkdtempSync(join(base, 'helm-p0-browser-'));
const workspace = join(temp, 'workspace');
const ticket = 'ORDER-' + randomUUID().slice(0, 8);
const partial = 'TRUNCATED-UNUSABLE';
let reads = 0;
let summaries = 0;
let turns = 0;
const provider: Provider = {
  id: 'controlled-compaction',
  async *stream(request) {
    const last = request.messages.at(-1);
    let content: string;
    let limited = false;
    if (!request.tools.length) {
      summaries++;
      assert.ok(JSON.stringify(request.messages).includes(ticket));
      limited = summaries === 2;
      content = limited ? partial : '已读取交接记录。编号为 ' + ticket;
    } else if (last?.role === 'tool') {
      assert.ok(!last.isError && last.content.includes(ticket));
      content = '已读取交接记录';
    } else {
      turns++;
      if (turns === 1) {
        assert.ok(request.tools.some(tool => tool.name === 'read_file'));
        reads++;
        yield { type: 'turn', usage: null, message: {
          role: 'assistant', content: '', reasoning: '', finishReason: 'tool_calls',
          toolCalls: [{ id: 'read-1', name: 'read_file', argumentsJson: '{"path":"record.txt"}' }],
        } };
        return;
      }
      if (turns === 5 || turns === 6) {
        limited = true;
        content = turns === 5 ? '' : '仅保留这段未完成的回复';
      } else if (turns === 4) {
        assert.equal(request.messages[0]?.role, 'system');
        assert.ok(request.messages[0]?.content.includes(ticket));
        assert.ok(!JSON.stringify(request.messages).includes(partial));
        assert.ok(!request.messages.some(message => message.role === 'tool'));
        content = ticket;
      } else content = '已确认第' + turns + '段';
    }
    yield { type: 'turn', usage: null, message: { role: 'assistant', content, reasoning: '',
      finishReason: limited ? 'length' : 'stop', toolCalls: [] } };
  },
};

try {
  mkdirSync(workspace);
  mkdirSync(join(temp, '.git'));
  writeFileSync(join(workspace, 'record.txt'), '交接编号 ' + ticket + '\n');
  const app = await createApplication({
    dataDir: join(temp, 'data'), workspace, webRoot: join(root, 'apps', 'web'),
    demo: true, environment: {}, instructions: {}, worktreeRoot: join(temp, 'worktrees'),
    providerFactory: () => provider,
  });
  try {
    const origin = await app.listen(0);
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(12_000);
      let external = 0;
      let errors = 0;
      page.on('pageerror', () => errors++);
      page.on('response', response => { if (response.status() >= 500) errors++; });
      await page.route('**/*', route => {
        if (new URL(route.request().url()).origin === origin) return route.continue();
        external++;
        return route.abort();
      });
      await page.goto(origin);
      await page.locator('[data-new-session-btn]').click();
      await page.locator('[data-new-session-title]').fill('压缩恢复验证');
      await page.locator('[data-create-session-submit]').click();
      // The composer is mounted while the new session is still loading.
      const composer = page.locator('[data-composer-input][contenteditable="true"]');
      await composer.waitFor();
      const session = (await app.service.listSessions()).find(item => item.title === '压缩恢复验证');
      assert.ok(session);
      const view = () => app.service.getSession({ sessionId: session.sessionId });
      async function submit(text: string) {
        await composer.fill(text);
        await page.locator('[data-composer-send]').click();
      }
      async function send(text: string, reply: string) {
        await submit(text);
        await page.getByText(reply, { exact: true }).first().waitFor();
      }
      const context = '保留交接记录，后续仍需根据编号继续核对。'.repeat(64);
      await send('读取 record.txt 并记住编号。' + context, '已读取交接记录');
      await send('第二段。' + context, '已确认第2段');
      await page.locator('[data-composer-compact]').click();
      await page.locator('[data-compaction-banner="completed"]').waitFor();
      await page.locator('[data-compaction-divider]').waitFor();
      const first = await view();
      assert.ok(first.checkpoint);
      assert.ok(first.checkpoint.summary.includes(ticket));
      assert.equal(first.checkpoint.cutIndex, 4);
      assert.equal(first.messages.length, 6);
      await send('第三段。' + context, '已确认第3段');
      const before = await view();
      // Deliver the SSE failure before the POST acknowledgement, deterministically.
      const banner = page.locator('[data-compaction-banner="failed"]');
      const sessionUrl = origin + '/api/sessions/' + encodeURIComponent(session.sessionId);
      const compactUrl = sessionUrl + '/compact';
      await page.route(compactUrl, async route => {
        const response = await route.fetch();
        await banner.waitFor();
        await route.fulfill({ response });
      }, { times: 1 });
      const confirmation = page.waitForResponse(compactUrl);
      await page.locator('[data-composer-compact]').click();
      const original = await confirmation;
      await original.finished();
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      assert.equal(await page.locator('[data-compaction-banner]').getAttribute('data-compaction-banner'), 'failed');
      assert.equal(await page.locator('[data-composer-compact]').isEnabled(), true);
      assert.ok((await banner.innerText()).includes('length'));
      const after = await view();
      assert.deepEqual(after.checkpoint, first.checkpoint);
      assert.deepEqual(after.messages, before.messages);

      // Replay the same request through the real server and return that
      // acknowledgement while the browser has no newer SSE record to save it.
      const body = original.request().postData();
      const { compactionId } = await original.json() as { compactionId: string };
      assert.ok(body && compactionId);
      await page.route(compactUrl, route => route.continue({ postData: body }), { times: 1 });
      const [replayed, refreshed] = await Promise.all([
        page.waitForResponse(compactUrl), page.waitForResponse(sessionUrl),
        page.locator('[data-composer-compact]').click(),
      ]);
      assert.deepEqual(await replayed.json(), { compactionId, duplicate: true });
      await refreshed.finished();
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      assert.equal((await view()).lastSeq, after.lastSeq);
      assert.equal((await view()).activity.kind, 'idle');
      assert.equal(await page.locator('[data-composer-compact]').isEnabled(), true);
      assert.equal(await page.locator('[data-composer-stop]').count(), 0);
      assert.ok(await banner.isVisible());
      await send('只给出之前交接的编号。', ticket);
      assert.equal(summaries, 2);
      assert.equal(turns, 4);
      // A completed HTTP stream can contain zero reply tokens, or just a fragment.
      const limited = page.locator('[data-incomplete-response="length"]');
      await submit('测试空回复触顶');
      await limited.first().waitFor();
      assert.match(await limited.first().innerText(), /没有生成正文/);
      await submit('测试部分回复触顶');
      await limited.nth(1).waitFor();
      assert.match(await limited.nth(1).innerText(), /未完成/);
      assert.equal(await page.locator('[data-partial-reply]').innerText(), '仅保留这段未完成的回复');
      const observed = await app.service.getObservability({ sessionId: session.sessionId });
      const failed = observed.runs.filter(run => run.error?.code === 'INCOMPLETE_RESPONSE');
      assert.equal(failed.length, 2);
      assert.ok(failed.every(run => run.status === 'failed' && run.finishReason === 'length'));
      await send('只回答下一段', '已确认第7段');
      await page.reload();
      await limited.nth(1).waitFor();
      await page.getByText('已确认第7段', { exact: true }).first().waitFor();
      assert.equal(await limited.count(), 2);
      assert.equal(turns, 7);
      assert.equal(reads, 1);
      assert.equal(errors, 0);
      assert.equal(external, 0);
      console.log(JSON.stringify({ mode: 'controlled_browser', status: 'passed', chrome: browser.version(),
        reads, summaries, turns, originalHistory: after.messages.length, covered: first.checkpoint.cutIndex,
        preservedAfterFailure: true, failedBeforeAcknowledgement: true, duplicateStayedIdle: true, continuedFromSummary: true,
        incompleteRuns: failed.length, warningsAfterReload: await limited.count(),
        errors, external, realModelCalls: 0 }));
    } finally { await browser.close(); }
  } finally { await app.close(); }
} finally {
  if (dirname(temp) === base && realpathSync(temp) === temp) {
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
