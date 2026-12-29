/** Verify real uploads, delayed replies and attachment ownership without an external model. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { chromium } from 'playwright';
import type { Provider } from '../../packages/runtime/dist/index.js';
import { createApplication } from '../../apps/server/src/application.ts';

const base = realpathSync(tmpdir());
const temp = mkdtempSync(join(base, 'helm-composer-ui-'));
const workspace = join(temp, 'workspace');
const other = join(temp, 'other');

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  const wait = async (operation: string) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(operation + ' did not reach the HTTP handler')), 15_000);
        }),
      ]);
    } finally { clearTimeout(timer); }
  };
  return { promise, resolve, wait };
}

const finishRun = deferred();
const prompts: string[] = [];
const provider: Provider = {
  id: 'controlled-composer',
  async *stream(request) {
    const last = request.messages.at(-1);
    assert.ok(last?.role === 'user');
    prompts.push(last.content);
    if (last.content === 'hold') await finishRun.promise;
    const content = '已接收消息 ' + prompts.length;
    yield { type: 'content', delta: content };
    yield { type: 'turn', usage: null, message: {
      role: 'assistant', content, reasoning: '', toolCalls: [], finishReason: 'stop',
    } };
  },
};

try {
  mkdirSync(workspace);
  mkdirSync(other);
  mkdirSync(join(temp, '.git'));
  const app = await createApplication({
    dataDir: join(temp, 'data'), workspace, webRoot: resolve(import.meta.dirname, '../../apps/web'),
    demo: true, environment: {}, instructions: {}, worktreeRoot: join(temp, 'worktrees'),
    providerFactory: () => provider,
  });
  try {
    const origin = await app.listen(0);
    const a = await app.service.createSession({ cwd: workspace, title: '附件 A' });
    const b = await app.service.createSession({ cwd: other, title: '附件 B' });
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
      const url = origin + '/api/sessions/' + a.sessionId;
      const requests: { path: string; body: { requestId: string; text?: string; attachments?: string[] } }[] = [];
      const deletes: string[] = [];
      const httpErrors: number[] = [];
      page.on('response', response => {
        if (response.status() >= 400) httpErrors.push(response.status());
      });
      page.on('request', request => {
        if (request.method() === 'DELETE') deletes.push(request.url());
        const path = new URL(request.url()).pathname;
        if (request.method() === 'POST' && /\/(messages|steer|goals)$/.test(path)) {
          requests.push({ path, body: request.postDataJSON() });
        }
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
      const paint = async () => page.evaluate(async () => {
        await fetch('/api/info');
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      });
      await select(a);
      const input = page.locator('[data-composer] input[type="file"]');
      const attachment = (name: string) => page.locator('[data-composer-attachments]').getByText(name, { exact: true });
      const detach = (name: string) => page.getByRole('button', { name: '从消息移除 ' + name, exact: true });
      const problem = page.locator('[data-composer-upload-error]');
      const hint = page.locator('[data-composer-attachment-hint]');
      const file = (name: string) => ({
        name, mimeType: name.endsWith('.pdf') ? 'application/pdf' : 'text/plain',
        buffer: Buffer.from('text contents of ' + name),
      });
      const getId = (name: string) => {
        const record = app.service.files.listFiles(a.sessionId).find(f => f.originalName === name);
        assert.ok(record, name + ' must be registered');
        return record.fileId;
      };

      // First and last succeed. The middle file is a real invalid PDF.
      const rejected = page.waitForResponse(response => response.status() === 422 && response.url() === url + '/files');
      await composer.fill('分析成功的附件');
      await input.setInputFiles(['alpha.txt', 'broken.pdf', 'beta.txt'].map(file));
      await rejected;
      await paint();
      assert.equal(await attachment('alpha.txt').count(), 1, 'a later upload failure discarded the first attachment');
      await attachment('beta.txt').waitFor();
      await problem.getByText(/broken\.pdf/).waitFor();
      assert.equal(await send.isDisabled(), true);
      await select(b);
      assert.equal(await problem.count(), 0);
      assert.equal(await page.locator('[data-composer-attachments]').count(), 0);
      await select(a);
      await attachment('alpha.txt').waitFor();
      await attachment('beta.txt').waitFor();
      assert.equal(await composer.textContent(), '分析成功的附件');
      await problem.getByRole('button').click();
      assert.equal(await send.isEnabled(), true);
      checks.push('partial-upload-and-switch');

      const firstId = getId('alpha.txt');
      const secondId = getId('beta.txt');
      await detach('beta.txt').click();
      await attachment('alpha.txt').click();
      const row = page.locator('[data-session-file="' + secondId + '"]');
      await row.waitFor();
      assert.equal(await attachment('beta.txt').count(), 0);
      assert.equal(getId('beta.txt'), secondId);
      assert.deepEqual(deletes, []);
      await row.getByRole('button', { name: '添加到消息 beta.txt' }).click();
      await attachment('beta.txt').waitFor();
      assert.ok(await row.getByRole('button', { name: '从会话删除 beta.txt' }).isDisabled());
      checks.push('detach-and-reattach');

      await composer.fill('/goal 分析附件');
      await hint.getByText(/创建目标/).waitFor();
      assert.ok(await send.isDisabled());
      await composer.press('Enter');
      await paint();
      assert.equal(requests.length, 0);
      assert.equal(await composer.textContent(), '/goal 分析附件');
      await composer.fill('两份文件');
      checks.push('no-attachment-goal');

      const uploaded = deferred();
      const allowUpload = deferred();
      await page.route(url + '/files', async route => {
        if (route.request().method() !== 'POST') return route.continue();
        const response = await route.fetch();
        uploaded.resolve();
        await allowUpload.promise;
        return route.fulfill({ response });
      });
      try {
        await input.setInputFiles(file('late.txt'));
        await uploaded.wait('Upload');
        assert.ok(await send.isDisabled());
        await select(b);
        await composer.fill('另一个草稿');
      } finally { allowUpload.resolve(); }
      await paint();
      assert.equal(await page.locator('[data-composer-attachments]').count(), 0);
      assert.equal(app.service.files.listFiles(b.sessionId).length, 0);
      await select(a);
      await attachment('late.txt').waitFor();
      assert.equal(await composer.textContent(), '两份文件');
      await page.unroute(url + '/files');
      checks.push('late-upload-owner');

      // Simulate deleting a selected file from a second client. A refresh
      // must not silently remove the pending selection before submission.
      const staleId = getId('late.txt');
      const deleted = await page.evaluate(async path => (await fetch(path, { method: 'DELETE' })).status,
        url + '/files/' + staleId);
      assert.equal(deleted, 200);
      await paint();
      await send.click();
      await page.locator('[data-composer] [role="alert"]').getByText(/ATTACHMENT_UNAVAILABLE/).waitFor();
      assert.deepEqual(requests[0]?.body.attachments, [firstId, secondId, staleId]);
      assert.equal(prompts.length, 0);
      assert.equal(await composer.textContent(), '两份文件');
      await detach('late.txt').click();
      checks.push('stale-attachment-keeps-text');

      const holdNextSubmit = async () => {
        const held = deferred(), release = deferred();
        await page.route(url + '/messages', async route => {
          const response = await route.fetch();
          held.resolve();
          await release.promise;
          return route.fulfill({ response });
        }, { times: 1 });
        return { held: () => held.wait('Submit'), release: release.resolve };
      };
      const first = await holdNextSubmit();
      try {
        await send.click();
        await first.held();
        await page.getByText('已接收消息 1', { exact: true }).waitFor();
        await select(b);
        assert.equal(await composer.textContent(), '另一个草稿');
        await select(a);
        await idle.waitFor();
        assert.ok(await send.isDisabled());
        assert.ok(await detach('alpha.txt').isDisabled());
        await composer.press('Enter');
        await input.setInputFiles(file('next.txt'));
        await attachment('next.txt').waitFor();
      } finally { first.release(); }
      await attachment('alpha.txt').waitFor({ state: 'detached' });
      await attachment('next.txt').waitFor();
      await page.waitForFunction(() => !document.querySelector('[data-composer-input]')?.textContent);
      assert.equal(await attachment('beta.txt').count(), 0);
      assert.equal(requests.length, 2, 'a remounted composer duplicated the held submit');
      assert.deepEqual(requests[1]?.body.attachments, [firstId, secondId]);
      assert.ok(prompts[0]?.includes(firstId) && prompts[0].includes(secondId));
      assert.ok(!prompts[0].includes(staleId) && !prompts[0].includes(getId('next.txt')));
      checks.push('delayed-submit-and-next-upload');

      await detach('next.txt').click();
      await composer.fill('hold');
      await send.click();
      await page.locator('[data-composer-mode="steer"]').waitFor();
      await input.setInputFiles(file('steer.txt'));
      await attachment('steer.txt').waitFor();
      await hint.getByText(/改航/).waitFor();
      assert.ok(await send.isDisabled());
      await composer.press('Enter');
      await composer.fill('保留这条消息');
      await composer.press('Enter');
      await paint();
      assert.equal(requests.length, 3);
      assert.ok(await send.isDisabled());
      assert.equal(await composer.textContent(), '保留这条消息');
      finishRun.resolve();
      await idle.waitFor();
      await hint.waitFor({ state: 'detached' });
      checks.push('no-attachment-steer');

      const last = await holdNextSubmit();
      try {
        await send.click();
        await last.held();
        await page.getByText('已接收消息 3', { exact: true }).waitFor();
        await select(b);
        await select(a);
        await composer.fill('另一次编辑');
        await composer.fill('保留这条消息');
      } finally { last.release(); }
      await attachment('steer.txt').waitFor({ state: 'detached' });
      assert.equal(await composer.textContent(), '保留这条消息');
      assert.equal(requests.length, 4);
      assert.deepEqual(requests[3]?.body.attachments, [getId('steer.txt')]);
      assert.ok(prompts[2]?.includes(getId('steer.txt')));
      assert.equal(prompts.length, 3);
      checks.push('retyped-identical-text');

      // Attachment IDs are scoped to the source session. Regenerate must
      // enter a text-only review instead of replaying the old manifest.
      const turn = page.locator('[data-conversation-turn]').first();
      const edit = turn.locator('[data-edit-resend-input]');
      await turn.locator('[data-turn-regenerate]').click();
      await turn.locator('[data-resend-attachment-note]').waitFor();
      assert.equal(await edit.inputValue(), '两份文件');
      assert.equal(prompts.length, 3);
      const resend = turn.getByRole('button', { name: '仅重发文字' });
      await edit.fill('核对过的文字');
      const rewindPath = url + '/rewind';
      const paused = deferred(), resume = deferred();
      const initial = await app.service.getSession({ sessionId: a.sessionId });
      const bodies: { messageCount: number; newPrompt: string; expectedLastSeq: number; requestId: string }[] = [];
      await page.route(rewindPath, async route => {
        bodies.push(route.request().postDataJSON());
        paused.resolve();
        await resume.promise;
        if (bodies.length === 2) {
          // The server receives this branch request but the tab loses its response.
          const accepted = await route.fetch();
          if (!accepted.ok()) return route.fulfill({ response: accepted });
          return route.abort();
        }
        return route.continue();
      });
      const conflict = page.waitForResponse(response => response.url() === rewindPath);
      try {
        await resend.click();
        await paused.wait('Edit');
        assert.ok(await edit.isDisabled());
        const { requestId, ...body } = bodies[0]!;
        assert.match(requestId, /^[a-f0-9-]{36}$/);
        assert.deepEqual(body, { messageCount: 0, newPrompt: '核对过的文字', expectedLastSeq: initial.lastSeq });
        await app.service.submit({ sessionId: a.sessionId, text: 'another client', requestId: 'external-edit' });
        await page.getByText('已接收消息 4', { exact: true }).waitFor();
        await idle.waitFor();
      } finally { resume.resolve(); }
      const denied = await conflict;
      assert.equal(denied.status(), 409);
      assert.equal((await denied.json()).error.code, 'CHECKPOINT_HISTORY_CHANGED');
      await turn.locator('[data-edit-resend-input]:enabled').waitFor();
      assert.equal(await edit.inputValue(), '核对过的文字');
      assert.equal((await app.service.listSessions()).length, 2);
      checks.push('stale-resend-keeps-edit');

      const lost = page.waitForEvent('requestfailed', request => request.url() === rewindPath);
      await resend.click();
      await lost;
      await turn.locator('[data-edit-resend-input]:enabled').waitFor();
      assert.equal(bodies.length, 2);
      assert.ok(bodies[1]!.expectedLastSeq > bodies[0]!.expectedLastSeq);
      assert.notEqual(bodies[1]!.requestId, bodies[0]!.requestId);
      const receiptKey = 'helmharness.v2.rewind.' + a.sessionId;
      const saved = await page.evaluate(key => sessionStorage.getItem(key), receiptKey);
      assert.ok(saved && saved.includes(bodies[1]!.requestId));
      assert.ok(!saved.includes('核对过的文字'));
      await page.reload();
      await select(a);
      await turn.locator('[data-turn-regenerate]').click();
      await edit.fill('核对过的文字');
      await resend.click();
      await page.getByText('已接收消息 5', { exact: true }).waitFor();
      assert.deepEqual(bodies[2], bodies[1]);
      assert.equal(await page.evaluate(key => sessionStorage.getItem(key), receiptKey), null);
      assert.equal(prompts[4], '核对过的文字');
      assert.equal(prompts.length, 5);
      assert.equal((await app.service.listSessions()).length, 3);
      assert.equal(getId('alpha.txt'), firstId);
      checks.push('explicit-text-only-branch', 'lost-branch-receipt-reload');

      // Lose both the POST response and the first read-only reconciliation.
      // Reloading and retrying the unedited draft may only read the receipt.
      await select(a);
      const beforeLoss = requests.length;
      const sameText = '再次处理这条任务';
      const dropAcknowledgement = async () => {
        await page.route(url + '/messages', async route => {
          const accepted = await route.fetch();
          if (!accepted.ok()) return route.fulfill({ response: accepted });
          return route.abort();
        }, { times: 1 });
        await page.route(url + '/messages/*', route => route.abort(), { times: 1 });
      };
      await dropAcknowledgement();
      await composer.fill(sameText);
      await send.click();
      await page.locator('[data-composer] [role="alert"]').getByText(/尚未确认/).waitFor();
      await page.getByText('已接收消息 6', { exact: true }).waitFor();
      await idle.waitFor();
      assert.equal(await composer.textContent(), sameText);
      assert.equal(requests.length, beforeLoss + 1);
      const firstRequest = requests[beforeLoss]!.body.requestId;
      assert.ok(firstRequest);
      await page.reload();
      await select(a);
      assert.equal(await composer.textContent(), sameText);
      const recovered = page.waitForResponse(r => r.url() === url + '/messages/' + firstRequest);
      await send.click();
      assert.equal((await recovered).status(), 200);
      await page.waitForFunction(() => !document.querySelector('[data-composer-input]')?.textContent);
      assert.equal(requests.length, beforeLoss + 1);
      assert.equal(prompts.length, 6);
      // Re-entering the same text after confirmation is a new request.
      await composer.fill(sameText);
      await send.click();
      await page.getByText('已接收消息 7', { exact: true }).waitFor();
      assert.equal(requests.length, beforeLoss + 2);
      assert.notEqual(requests[beforeLoss + 1]!.body.requestId, firstRequest);
      assert.deepEqual(prompts.slice(5), [sameText, sameText]);
      checks.push('lost-prompt-receipt-reload', 'intentional-new-prompt');

      // Only the text draft survives reload. Losing an attachment chip must
      // not be interpreted as an intentional, second text-only submission.
      await idle.waitFor();
      await dropAcknowledgement();
      await composer.fill('核对附件');
      await input.setInputFiles(file('lost.txt'));
      await attachment('lost.txt').waitFor();
      await send.click();
      await page.locator('[data-composer] [role="alert"]').getByText(/尚未确认/).waitFor();
      await page.getByText('已接收消息 8', { exact: true }).waitFor();
      const original = requests.at(-1)!.body;
      assert.deepEqual(original.attachments, [getId('lost.txt')]);
      await page.reload();
      await select(a);
      assert.equal(await attachment('lost.txt').count(), 0);
      const lookup = page.waitForResponse(r => r.url() === url + '/messages/' + original.requestId);
      await send.click();
      assert.equal((await lookup).status(), 200);
      await page.locator('[data-composer] [role="alert"]').getByText(/已接收.*附件.*未发送/).waitFor();
      assert.equal(await composer.textContent(), '核对附件');
      assert.equal(requests.length, beforeLoss + 3);
      assert.equal(prompts.length, 8);
      checks.push('lost-prompt-attachment-reload');

      assert.ok(requests.every(r => r.path === '/api/sessions/' + a.sessionId + '/messages'));
      assert.deepEqual(deletes, [url + '/files/' + staleId]);
      assert.deepEqual(httpErrors, [422, 409, 409]);
      assert.deepEqual(errors, []);
      assert.equal(external, 0);
      console.log(JSON.stringify({ checks, calls: prompts.length, httpErrors, external, realModelCalls: 0 }));
    } finally {
      finishRun.resolve();
      await browser.close();
    }
  } finally { await app.close(); }
} finally {
  if (dirname(temp) === base && realpathSync(temp) === temp) {
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
