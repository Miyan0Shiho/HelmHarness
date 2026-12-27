/** Real Chrome panel, controlled task HTTP replies. No OS tasks are launched. */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { createApplication } from '../../apps/server/src/application.ts';

const base = realpathSync(tmpdir());
const temp = mkdtempSync(join(base, 'helm-tasks-ui-'));
const workspace = join(temp, 'workspace');
const errors: string[] = [];
const checks: string[] = [];
let modelCalls = 0;

try {
  mkdirSync(workspace);
  mkdirSync(join(temp, '.git'));
  const app = await createApplication({
    dataDir: join(temp, 'data'), workspace, webRoot: resolve(import.meta.dirname, '../../apps/web'),
    demo: true, environment: {}, instructions: {}, worktreeRoot: join(temp, 'worktrees'),
    providerFactory: () => ({
      id: 'controlled-tasks',
      async *stream() { modelCalls++; throw new Error('no model turns expected'); },
    }),
  });
  try {
    const origin = await app.listen(0);
    const { sessionId } = await app.service.createSession({ cwd: workspace, title: '面板验证' });
    const root = origin + '/api/sessions/' + sessionId + '/tasks';
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(10_000);
      page.on('pageerror', e => errors.push(e.message));
      await page.route('**/*', route => {
        if (new URL(route.request().url()).origin === origin) return route.continue();
        errors.push('external request');
        return route.abort();
      });
      const tasks = ['A', 'B'].map(id => ({
        id, name: 'fixture-' + id, startedAt: 1, totalOutputBytes: 5, storedOutputBytes: 5,
        discardedOutputBytes: 0, stdinClosed: false, status: 'running',
      }));
      const writes: { id: string; text: string }[] = [];
      const release = Promise.withResolvers<void>();
      let stopped = false;
      const outputReads: string[] = [];
      const releaseOldOutput = Promise.withResolvers<void>();
      let delayOldOutput = false;
      await page.route(root, route => route.fulfill({ json: { tasks } }));
      await page.route(root + '/**', async route => {
        const request = route.request();
        const [id, action] = new URL(request.url()).pathname.split('/').slice(-2);
        const task = tasks.find(t => t.id === id)!;
        if (action === 'output') {
          outputReads.push(id!);
          if (id === 'A' && delayOldOutput) {
            delayOldOutput = false;
            await releaseOldOutput.promise;
          }
          return route.fulfill({ json: { task, text: 'log-' + id, totalBytes: 5 } });
        }
        if (action === 'input') {
          writes.push({ id: id!, text: request.postDataJSON().text });
          await release.promise;
        } else if (action === 'stop' && id === 'A') {
          stopped = true;
          task.status = 'stopped';
        } else errors.push('unexpected endpoint ' + request.url());
        return route.fulfill({ json: task });
      });
      const tab = page.locator('[data-tasks-tab]');
      const row = (id: string) => tab.locator('[data-task-id="' + id + '"]');
      const stdin = tab.getByRole('textbox');
      const paint = async () => page.evaluate(async () => {
        await fetch('/api/info');
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      });
      await page.goto(origin);
      await page.locator('[data-workbench-toggle]').click();
      await page.locator('[data-workbench-tab="tasks"]').click();
      await tab.getByText('log-A').waitFor();
      await stdin.fill('draft-A');
      delayOldOutput = true;
      const isOld = (url: string) => url.startsWith(root + '/A/output?');
      const held = page.waitForRequest(request => isOld(request.url()));
      const oldResponse = page.waitForResponse(response => isOld(response.url()));
      try {
        await tab.getByTitle('刷新任务列表').click();
        await held;
        await row('B').click();
        await tab.getByText('log-B').waitFor();
      } finally { releaseOldOutput.resolve(); }
      await oldResponse;
      await paint();
      assert.equal(await tab.getByText('log-B').count(), 1);
      checks.push('delayed-refresh-keeps-current-log');
      assert.equal(await stdin.inputValue(), '');
      checks.push('new-task-empty-input');

      await stdin.fill('draft-B');
      const submitted = page.waitForRequest(root + '/B/input');
      const finished = page.waitForResponse(root + '/B/input');
      try {
        await stdin.press('Enter');
        await submitted;
        await stdin.press('Enter');
        await stdin.fill('changed-B');
        await stdin.fill('draft-B');
        await row('A').click();
        await tab.getByText('log-A').waitFor();
        assert.equal(await stdin.inputValue(), 'draft-A');
        await stdin.fill('new-A');
        await paint();
        assert.deepEqual(writes, [{ id: 'B', text: 'draft-B\n' }]);
      } finally { release.resolve(); }
      await finished;
      await paint();
      assert.equal(await stdin.inputValue(), 'new-A');
      assert.equal(await tab.getByText('log-B').count(), 0);
      await row('B').click();
      await tab.getByText('log-B').waitFor();
      assert.equal(await stdin.inputValue(), 'draft-B');
      checks.push('single-send', 'delayed-ack-preserves-both-drafts');

      outputReads.length = 0;
      await row('A').getByRole('button', { name: '停止任务 fixture-A' }).click();
      await row('A').getByText('stopped').waitFor();
      await paint();
      assert.equal(stopped, true);
      assert.ok(!outputReads.includes('A'));
      assert.equal(await tab.getByText('log-B').count(), 1);
      assert.equal(await stdin.inputValue(), 'draft-B');
      checks.push('stopping-another-task-keeps-output');

      const last = page.waitForResponse(root + '/B/input');
      await stdin.press('Enter');
      await last;
      await paint();
      assert.equal(await stdin.inputValue(), '');
      assert.deepEqual(writes, [{ id: 'B', text: 'draft-B\n' }, { id: 'B', text: 'draft-B\n' }]);
      checks.push('confirmed-send-clears-unchanged-draft');
      assert.deepEqual(errors, []);
      assert.equal(modelCalls, 0);
      console.log(JSON.stringify({ status: 'passed', chrome: browser.version(), checks, modelCalls }));
    } finally { await browser.close(); }
  } finally { await app.close(); }
} finally {
  assert.equal(dirname(temp), base);
  rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
