/** Chrome, a temporary persisted session and controlled provider failures. No model calls. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { createApplication } from '../../apps/server/src/application.ts';
import { ProviderError, type Provider } from '../../packages/runtime/dist/index.js';

const base = realpathSync(tmpdir());
const temp = mkdtempSync(join(base, 'helm-provider-warning-'));
const workspace = join(temp, 'workspace');
const output = join(workspace, 'approved.txt');
const sentinel = 'PRIVATE-TRANSPORT-ERROR';
const lost = () => new ProviderError('provider_network', sentinel, { details: { providerOutcome: 'unknown' } });
const calls: string[] = [];
const provider: Provider = {
  id: 'controlled-provider-warning',
  async *stream(request, { signal }) {
    if (request.tools.length === 0) {
      calls.push('summary');
      throw lost();
    }
    const last = request.messages.at(-1);
    if (last?.role === 'tool') {
      assert.equal(last.isError, false);
      calls.push('after-write');
      throw lost();
    }
    assert.equal(last?.role, 'user');
    if (last.content.startsWith('写入')) {
      calls.push('write');
      yield { type: 'turn', usage: null, message: {
        role: 'assistant', content: '', reasoning: '', finishReason: 'tool_calls',
        toolCalls: [{ id: 'write-once', name: 'write_file', argumentsJson: JSON.stringify({
          path: 'approved.txt', content: 'written once\n',
        }) }],
      } };
      return;
    }
    if (last.content === '等待中止') {
      calls.push('stop');
      yield { type: 'content', delta: '正在等待中止信号' };
      if (!signal.aborted) await new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true }));
      return;
    }
    calls.push('continue');
    yield { type: 'turn', usage: null, message: {
      role: 'assistant', content: '收到新请求', reasoning: '', finishReason: 'stop', toolCalls: [],
    } };
  },
};

try {
  mkdirSync(workspace);
  mkdirSync(join(temp, '.git'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const errors: string[] = [];
  let external = 0;
  let posts = 0;
  const context = '后续任务需要核对这里的原始记录。'.repeat(80);
  try {
    for (const phase of ['initial', 'restart']) {
      const app = await createApplication({
        dataDir: join(temp, 'data'), workspace, webRoot: resolve(import.meta.dirname, '../../apps/web'),
        demo: true, environment: {}, instructions: {}, worktreeRoot: join(temp, 'worktrees'),
        providerFactory: () => provider,
      });
      try {
        if (phase === 'initial') await app.service.createSession({ cwd: workspace, title: '核对用量' });
        const origin = await app.listen(0);
        const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
        page.setDefaultTimeout(20_000);
        try {
          page.on('pageerror', error => errors.push(error.message));
          page.on('response', res => { if (res.status() >= 500) errors.push(res.url()); });
          await page.route('**/*', route => {
            const req = route.request();
            if (new URL(req.url()).origin !== origin) { external++; return route.abort(); }
            if (req.method() === 'POST' && /\/(?:messages|compact|rewind)$/.test(req.url())) posts++;
            return route.continue();
          });
          await page.goto(origin);
          const composer = page.locator('[data-composer-input][contenteditable="true"]');
          const warning = page.locator('[data-provider-warning="unknown"]');
          const submit = async (text: string) => {
            await composer.fill(text);
            await page.locator('[data-composer-send]').click();
          };
          const check = async (scope: RegExp) => {
            await warning.waitFor();
            assert.match(await warning.innerText(), scope);
            assert.match(await warning.innerText(), /可能已产生费用.*核对用量.*手动重试/);
            assert.ok(!(await page.locator('body').innerText()).includes(sentinel));
            assert.equal(readFileSync(output, 'utf8'), 'written once\n');
            assert.equal(await page.locator('[data-provider-warning]').count(), 1);
          };

          if (phase === 'initial') {
            await submit('写入文件后核对。' + context);
            await page.locator('[data-approval-approve]').waitFor();
            assert.equal(existsSync(output), false);
            await page.locator('[data-approval-approve]').click();
            await check(/模型请求/);
            assert.deepEqual(calls, ['write', 'after-write']);
            await page.locator('[data-turn-regenerate]').click();
            await page.locator('[data-resend-outcome-note]').waitFor();
            assert.equal(posts, 1, 'review must not issue a branch or retry');
            assert.equal((await app.service.listSessions()).length, 1);
          } else {
            // A new browser context and service over the original database have no in-memory state.
            await check(/模型请求/);
            assert.deepEqual(calls, ['write', 'after-write']);
            await submit('另起一次请求。' + context);
            await page.getByText('收到新请求', { exact: true }).first().waitFor();
            assert.equal(await warning.count(), 0);
            await page.locator('[data-composer-compact]').click();
            await check(/压缩请求/);
            await page.reload();
            await check(/压缩请求/);
            assert.deepEqual(calls, ['write', 'after-write', 'continue', 'summary']);
            await submit('等待中止');
            await page.getByText('正在等待中止信号').first().waitFor();
            await page.locator('[data-composer-stop]').click();
            const stopped = page.locator('[data-provider-warning="cancelled"]');
            await stopped.waitFor();
            await page.reload();
            await stopped.waitFor();
            assert.match(await stopped.innerText(), /如果请求已发出.*可能计费.*不会自动撤销/);
            assert.equal(await warning.count(), 0);
          }
        } finally { await page.close(); }
      } finally { await app.close(); }
    }
    assert.equal(posts, 4);
    assert.deepEqual(calls, ['write', 'after-write', 'continue', 'summary', 'stop']);
    assert.deepEqual(errors, []);
    assert.equal(external, 0);
    console.log(JSON.stringify({ mode: 'controlled_browser', status: 'passed', chrome: browser.version(),
      calls, posts, restart: true, manualSummary: true, cancelled: true, external, realModelCalls: 0 }));
  } finally { await browser.close(); }
} finally {
  if (dirname(temp) === base && realpathSync(temp) === temp) {
    rmSync(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
  }
}
