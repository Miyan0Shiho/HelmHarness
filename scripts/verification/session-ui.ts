/** Controlled Chrome + HTTP/SSE + SQLite. No live model or user workspace. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { chromium } from 'playwright';
import type { Provider } from '../../packages/runtime/dist/index.js';
import { createApplication } from '../../apps/server/src/application.ts';

const base = realpathSync(tmpdir());
const temp = mkdtempSync(join(base, 'helm-session-ui-'));
const workspace = join(temp, 'workspace');
const other = join(temp, 'other');
const controlledFile = join(workspace, 'approved.txt');
let calls = 0;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const provider: Provider = {
  id: 'controlled-session-sync',
  async *stream(request) {
    calls++;
    const last = request.messages.at(-1);
    const prompt = last?.role === 'user' ? last.content : '';
    const tool = prompt === 'write' || prompt === 'pending' ? {
      id: 'write-' + calls, name: 'write_file',
      argumentsJson: JSON.stringify({
        path: prompt === 'write' ? 'approved.txt' : 'blocked.txt', content: 'explicit approval only\n',
      }),
    } : prompt === 'question' ? {
      id: 'ask-' + calls, name: 'ask_user',
      argumentsJson: JSON.stringify({ questions: [{
        id: 'scope', question: '选择范围', options: [{ label: '第一项' }, { label: '第二项' }],
      }] }),
    } : null;
    const content = tool ? '等待用户确认' : '完成 ' + (prompt || '工具');
    yield { type: 'content', delta: content };
    yield { type: 'turn', usage: null, message: {
      role: 'assistant', content, reasoning: '', toolCalls: tool ? [tool] : [],
      finishReason: tool ? 'tool_calls' : 'stop',
    } };
  },
};

try {
  mkdirSync(workspace);
  mkdirSync(other);
  mkdirSync(join(temp, '.git'));
  writeFileSync(join(workspace, 'draft.txt'), 'version one\n');
  writeFileSync(join(other, 'draft.txt'), 'another session\n');

  const app = await createApplication({
    dataDir: join(temp, 'data'), workspace, webRoot: resolve(import.meta.dirname, '../../apps/web'),
    demo: true, environment: {}, instructions: {}, worktreeRoot: join(temp, 'worktrees'),
    providerFactory: () => provider,
  });
  try {
    const origin = await app.listen(0);
    const a = await app.service.createSession({ cwd: workspace, title: '审查 A' });
    const b = await app.service.createSession({ cwd: other, title: '审查 B' });
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(12_000);
      const errors: string[] = [];
      const checks: string[] = [];
      let external = 0;
      page.on('pageerror', error => errors.push(error.message));
      page.on('response', response => {
        if (response.status() >= 500) errors.push(response.status() + ' ' + response.url());
      });
      await page.route('**/*', route => {
        if (new URL(route.request().url()).origin === origin) return route.continue();
        external++;
        return route.abort();
      });
      await page.goto(origin);

      const composer = page.locator('[data-composer-input][contenteditable="true"]');
      const send = page.locator('[data-composer-send]');
      const idle = page.locator('[data-composer-mode="prompt"]');
      const select = async (session: typeof a) => {
        await page.locator('[data-session-item="' + session.sessionId + '"] button').first().click();
        assert.ok(session.title);
        await page.waitForFunction(title => document.title.startsWith(title), session.title);
        await composer.waitFor();
      };
      const submit = async (text: string) => {
        await composer.fill(text);
        await send.click();
      };
      const paint = async () => page.evaluate(async () => {
        await fetch('/api/info');
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      });
      await select(a);

      // Record and block any stray authorization before it can reach the local service.
      const approvalUrl = origin + '/api/approvals/*';
      let unexpectedApprovals = 0;
      await page.route(approvalUrl, route => {
        unexpectedApprovals++;
        return route.fulfill({ status: 409, json: { error: { code: 'TEST_BLOCKED', message: 'unexpected approval' } } });
      });
      await submit('write');
      const approval = page.locator('[data-approval-bar]');
      await approval.waitFor();
      await composer.fill('');
      await composer.press('Control+Enter');
      // An IME confirmation or key repeat outside the editor also lacks a new decision.
      await page.evaluate(() => {
        for (const extra of [{ isComposing: true }, { repeat: true }]) {
          document.body.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true, ...extra,
          }));
        }
      });
      await paint();
      assert.equal(unexpectedApprovals, 0, 'Ctrl+Enter inside the composer must never authorize a tool');
      assert.equal((await app.service.getSession({ sessionId: a.sessionId })).approvals.length, 1);
      assert.ok(!existsSync(controlledFile));
      await page.unroute(approvalUrl);
      await page.locator('[data-approval-approve]').click();
      await idle.waitFor();
      assert.equal(readFileSync(controlledFile, 'utf8'), 'explicit approval only\n');
      checks.push('approval-isolated-from-composer');

      // Hold a browser stop until a second client has cancelled the old run and
      // the new run is already waiting for an independent approval.
      await submit('pending');
      await approval.waitFor();
      const previousApproval = await approval.getAttribute('data-approval-id');
      const previousActivity = (await app.service.getSession({ sessionId: a.sessionId })).activity;
      assert.ok(previousActivity.kind === 'run');
      const cancelUrl = origin + '/api/sessions/' + a.sessionId + '/cancel';
      const stop = page.locator('[data-composer-stop]');
      const releaseStop = deferred();
      await page.route(cancelUrl, async route => {
        await releaseStop.promise;
        await route.continue();
      }, { times: 1 });
      const sentStop = page.waitForRequest(cancelUrl);
      const delayed = page.waitForResponse(cancelUrl);
      try {
        await stop.click();
        const request = await sentStop;
        assert.deepEqual(request.postDataJSON(), { target: { kind: 'run', runId: previousActivity.run.runId } });
        await app.service.cancel({ sessionId: a.sessionId });
        await idle.waitFor();
        await app.service.submit({ sessionId: a.sessionId, requestId: 'other-client', text: 'pending' });
        await approval.waitFor();
        assert.notEqual(await approval.getAttribute('data-approval-id'), previousApproval);
      } finally { releaseStop.resolve(); }
      assert.equal((await delayed).status(), 409);
      await page.getByText('目标已结束或更换', { exact: false }).waitFor();
      assert.equal((await app.service.getSession({ sessionId: a.sessionId })).approvals.length, 1);
      await stop.click();
      await idle.waitFor();
      assert.equal((await app.service.getSession({ sessionId: a.sessionId })).approvals.length, 0);
      assert.ok(!existsSync(join(workspace, 'blocked.txt')));
      checks.push('stale-stop-and-current-approval');

      await submit('question');
      const option = page.locator('[data-question-option="scope:0"]');
      await option.waitFor();
      await composer.fill('');
      await composer.press('1');
      await paint();
      assert.equal(await composer.textContent(), '1');
      assert.equal(await option.getAttribute('aria-pressed'), 'false');
      await composer.fill('');
      await option.focus();
      await page.keyboard.press('2');
      assert.equal(await page.locator('[data-question-option="scope:1"]').getAttribute('aria-pressed'), 'true');
      await page.locator('[data-question-submit]').click();
      await idle.waitFor();
      checks.push('question-shortcut-respects-focus');

      // Deliver run completion over SSE before releasing the messages POST.
      for (const switchSession of [false, true]) {
        const prompt = switchSession ? 'switch' : 'same';
        const next = '保留草稿 ' + prompt;
        const gate = deferred();
        const endpoint = origin + '/api/sessions/' + a.sessionId + '/messages';
        await page.route(endpoint, async route => {
          const response = await route.fetch();
          await gate.promise;
          await route.fulfill({ response });
        }, { times: 1 });
        const confirmation = page.waitForResponse(res => res.url() === endpoint && res.request().method() === 'POST');
        try {
          await submit(prompt);
          await page.getByText('完成 ' + prompt, { exact: true }).first().waitFor();
          await idle.waitFor();
          if (switchSession) await select(b);
          await composer.fill(next);
        } finally {
          gate.resolve();
        }
        await (await confirmation).finished();
        await paint();
        assert.equal(await composer.textContent(), next, 'late POST erased a new draft');
        assert.equal(await send.isEnabled(), true);
        assert.equal(await idle.count(), 1);
        assert.equal(await page.locator('[data-composer-stop]').count(), 0);
        await composer.fill('');
        checks.push('late-ack-' + prompt);
      }

      await page.route(origin + '/api/sessions/' + a.sessionId, route => route.fulfill({
        status: 409, json: { error: { code: 'TEST_LOAD_BLOCKED', message: '测试暂时不可用' } },
      }), { times: 1 });
      await page.locator('[data-session-item="' + a.sessionId + '"] button').first().click();
      const loadError = page.locator('[data-session-load-error]');
      await loadError.waitFor();
      assert.equal(await composer.count(), 0, 'an unavailable session must not permit sending');
      assert.equal(await send.isEnabled(), false);
      await loadError.getByRole('button', { name: '重新加载' }).click();
      await composer.waitFor();
      await page.getByText('完成 switch', { exact: true }).first().waitFor();
      assert.equal(await loadError.count(), 0);
      checks.push('failed-selection-retry');

      // Choosing the command from its palette must replace the trigger at the caret.
      await composer.fill('/');
      await page.locator('[data-slash-popover]').getByText('/goal', { exact: true }).click();
      assert.equal((await composer.textContent())?.trim(), '/goal');
      await composer.fill('');
      checks.push('slash-command-replaced');

      assert.deepEqual(errors, []);
      assert.equal(external, 0);
      console.log(JSON.stringify({ status: 'passed', chrome: browser.version(), checks, calls, external, realModelCalls: 0 }));
    } finally { await browser.close(); }
  } finally { await app.close(); }
} finally {
  if (dirname(temp) === base && realpathSync(temp) === temp) {
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
