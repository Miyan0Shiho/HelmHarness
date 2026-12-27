/** Exercise tree/search over HTTP and controlled delayed Git replies in a temporary workspace. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { createApplication } from '../../apps/server/src/application.ts';

const base = realpathSync(tmpdir());
const temp = mkdtempSync(join(base, 'helm-workspace-ui-'));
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
          timer = setTimeout(() => reject(new Error(operation + ' did not reach the HTTP handler')), 15_000);
        }),
      ]);
    } finally { clearTimeout(timer); }
  };
  return { promise, resolve, wait };
}

try {
  mkdirSync(workspace);
  mkdirSync(join(temp, '.git'));
  mkdirSync(join(workspace, 'source', 'deep'), { recursive: true });
  writeFileSync(join(workspace, 'source', 'deep', 'leaf.txt'), 'nested\n');
  writeFileSync(join(workspace, 'alpha.txt'), 'needle in the workspace\n');
  writeFileSync(join(workspace, '.hidden.txt'), 'hidden\n');
  let calls = 0;
  const app = await createApplication({
    dataDir: join(temp, 'data'), workspace, webRoot: resolve(import.meta.dirname, '../../apps/web'),
    demo: true, environment: {}, instructions: {}, worktreeRoot: join(temp, 'worktrees'),
    providerFactory: () => ({
      id: 'controlled-workspace',
      async *stream() { calls++; throw new Error('no model turns expected'); },
    }),
  });
  try {
    const origin = await app.listen(0);
    const { sessionId } = await app.service.createSession({ cwd: workspace, title: '工作区交互' });
    const root = origin + '/api/sessions/' + sessionId + '/workspace';
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(12_000);
      const errors: string[] = [];
      const checks: string[] = [];
      const requests: string[] = [];
      const statuses: number[] = [];
      page.on('pageerror', error => errors.push(error.message));
      page.on('request', req => {
        if (req.url().startsWith(root + '/')) requests.push(req.url().slice(root.length));
      });
      page.on('response', response => {
        if (response.status() >= 400) statuses.push(response.status());
      });
      await page.route('**/*', route => {
        if (new URL(route.request().url()).origin === origin) return route.continue();
        errors.push('external request');
        return route.abort();
      });
      await page.goto(origin, { waitUntil: 'networkidle' });
      await page.locator('[data-composer-input][contenteditable="true"]').waitFor();
      const paint = async () => page.evaluate(async () => {
        await fetch('/api/info');
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      });
      const put = async (path: string) => {
        const status = await page.evaluate(async input => (await fetch(input.url, {
          method: 'PUT', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ path: input.path, content: 'changed' }),
        })).status, { url: root + '/file', path });
        assert.equal(status, 200);
        await paint();
      };
      const tab = page.locator('[data-workspace-tab]');
      const entry = (path: string) => tab.locator('[data-workspace-entry="' + path + '"]');
      const mode = (name: string) => tab.locator('[data-workspace-mode="' + name + '"]').click();
      const rootRequests = () => requests.filter(path => path === '/tree').length;
      await put('before-open.txt');
      await page.locator('[data-workbench-toggle]').click();
      await entry('before-open.txt').waitFor();
      await paint();
      assert.equal(rootRequests(), 1, 'opening after a workspace event requested the directory twice');
      checks.push('single-initial-tree');

      const hiddenReady = deferred(), showHidden = deferred(), doneHidden = deferred();
      await page.route(root + '/tree?showHidden=1', async route => {
        const response = await route.fetch();
        hiddenReady.resolve();
        await showHidden.promise;
        try { await route.fulfill({ response }); }
        finally { doneHidden.resolve(); }
      }, { times: 1 });
      try {
        await tab.getByTitle('显示隐藏文件').click();
        await hiddenReady.wait('Hidden directory');
        await tab.getByTitle('隐藏点文件').click();
        await entry('alpha.txt').waitFor();
      } finally { showHidden.resolve(); }
      await doneHidden.wait('Hidden directory release');
      await paint();
      assert.equal(await entry('.hidden.txt').count(), 0);
      assert.equal(rootRequests(), 2);
      checks.push('late-hidden-tree');

      const search = tab.locator('[data-workspace-search]');
      await search.fill('alpha');
      await tab.getByText('alpha.txt', { exact: true }).waitFor();
      await page.route(root + '/search?*', route => route.fulfill({
        status: 409, json: { error: { code: 'SEARCH_CHANGED', message: 'search changed' } },
      }), { times: 1 });
      await search.fill('unavailable');
      await tab.getByRole('alert').getByText(/SEARCH_CHANGED/).waitFor();
      assert.equal(await tab.getByText('alpha.txt', { exact: true }).count(), 0);
      await search.fill('deep');
      await tab.getByText('source/deep', { exact: true }).click();
      await entry('source/deep/leaf.txt').waitFor();
      assert.equal(await search.inputValue(), '');
      checks.push('failed-search-and-folder-jump');

      await mode('grep');
      const grep = tab.locator('[data-workspace-grep]');
      await grep.fill('needle');
      await tab.getByText('needle in the workspace', { exact: true }).waitFor();
      await grep.fill('[');
      await tab.getByRole('alert').getByText(/INVALID_PATTERN/).waitFor();
      assert.equal(await tab.getByText('needle in the workspace', { exact: true }).count(), 0);
      await grep.fill('clear-me');
      await tab.getByText('检索中…').waitFor();
      await grep.fill('');
      await paint();
      assert.equal(await tab.getByText('检索中…').count(), 0);
      assert.equal(await tab.getByRole('alert').count(), 0);
      checks.push('grep-rejection-and-clear');

      await page.locator('[data-workbench-tab="sources"]').click();
      await page.locator('[data-sources-tab]').waitFor();
      const hiddenCount = requests.length;
      await put('while-hidden.txt');
      assert.deepEqual(requests.slice(hiddenCount), ['/file'], 'a hidden pane requested work after a change');
      await page.locator('[data-workbench-tab="workspace"]').click();
      await mode('files');
      await entry('while-hidden.txt').waitFor();
      await entry('source/deep/leaf.txt').waitFor();
      checks.push('hidden-pane-and-expanded-folders');

      // Keep an old manual diff refresh in flight while another path loads.
      const refreshing = deferred(), finishOld = deferred(), oldDone = deferred();
      const nextReady = deferred(), finishNext = deferred();
      let alphaCount = 0;
      await page.route(root + '/git*', async route => {
        const path = new URL(route.request().url()).searchParams.get('path');
        const oldRefresh = path === 'alpha.txt' && ++alphaCount === 2;
        if (oldRefresh) { refreshing.resolve(); await finishOld.promise; }
        if (path === 'beta.txt') { nextReady.resolve(); await finishNext.promise; }
        const marker = path === 'alpha.txt' ? 'ALPHA_DIFF' : 'BETA_DIFF';
        try {
          await route.fulfill({ json: {
            isGitRepo: true, branch: 'controlled', diffTruncated: path === 'beta.txt',
            files: ['alpha.txt', 'beta.txt'].map(name => ({ path: name, status: 'modified' })),
            ...(path ? { diff: '@@ -1 +1 @@\n-old\n+' + marker + '\n' } : {}),
          } });
        } finally { if (oldRefresh) oldDone.resolve(); }
      });
      await mode('git');
      await tab.getByText('alpha.txt', { exact: true }).click();
      await tab.getByText(/ALPHA_DIFF/).waitFor();
      try {
        await tab.getByTitle('刷新 Git 状态').click();
        await refreshing.wait('Git refresh');
        await tab.getByText('beta.txt', { exact: true }).click();
        await nextReady.wait('Second Git path');
        assert.equal(await tab.getByText(/ALPHA_DIFF/).count(), 0);
        finishNext.resolve();
        await tab.getByText(/BETA_DIFF/).waitFor();
      } finally { finishNext.resolve(); finishOld.resolve(); }
      await oldDone.wait('Old Git diff');
      await paint();
      assert.equal(await tab.getByText(/ALPHA_DIFF/).count(), 0);
      assert.equal(await tab.getByText(/BETA_DIFF/).count(), 1);
      await tab.getByText('差异内容已截断。').waitFor();
      checks.push('manual-git-refresh-and-path-change');

      await page.route(root + '/git*', route => route.fulfill({
        status: 409, json: { error: { code: 'GIT_CHANGED', message: 'git changed' } },
      }), { times: 1 });
      await tab.getByTitle('刷新 Git 状态').click();
      await tab.getByRole('alert').getByText(/GIT_CHANGED/).waitFor();
      assert.equal(await tab.getByText(/BETA_DIFF/).count(), 0);
      await tab.getByTitle('刷新 Git 状态').click();
      await tab.getByText(/BETA_DIFF/).waitFor();
      assert.equal(await tab.getByRole('alert').count(), 0);
      checks.push('failed-diff-and-retry');

      assert.equal(calls, 0);
      assert.deepEqual(errors, []);
      assert.deepEqual(statuses, [409, 400, 409]);
      console.log(JSON.stringify({ checks, rootRequests: rootRequests(), statuses, calls, realModelCalls: 0 }));
    } finally { await browser.close(); }
  } finally { await app.close(); }
} finally {
  if (dirname(temp) === base && realpathSync(temp) === temp) {
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
