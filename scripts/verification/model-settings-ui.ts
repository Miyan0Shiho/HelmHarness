/** Verify the production settings view against a local service and two independent clients. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { createApplication } from '../../apps/server/src/application.ts';

const root = realpathSync(tmpdir());
const temp = mkdtempSync(join(root, 'helm-settings-ui-'));
const workspace = join(temp, 'workspace');
const errors: string[] = [];

async function settingsPage(browser: Browser, origin: string) {
  const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
  page.setDefaultTimeout(15_000);
  page.on('pageerror', error => errors.push(error.name));
  await page.route('**/*', route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    errors.push('external request');
    return route.abort();
  });
  await page.goto(origin);
  await page.locator('[data-nav-settings]').click();
  await page.locator('[data-settings-tab="model"]').click();
  await page.locator('[data-setting-fast-model]').waitFor();
  return page;
}

async function save(page: Page, status: number) {
  const reply = page.waitForResponse(r => r.request().method() === 'PUT' && new URL(r.url()).pathname === '/api/settings');
  await page.locator('[data-setting-save]').click();
  assert.equal((await reply).status(), status);
  await page.waitForFunction(() => document.querySelector('fieldset[data-settings-model]')?.matches(':enabled'));
}

try {
  mkdirSync(workspace);
  const app = await createApplication({
    dataDir: join(temp, 'data'), workspace, webRoot: resolve(import.meta.dirname, '../../apps/web'),
    environment: {}, demo: true, instructions: {}, worktreeRoot: join(temp, 'worktrees'),
  });
  try {
    const origin = await app.listen(0);
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const [first, second] = await Promise.all([settingsPage(browser, origin), settingsPage(browser, origin)]);
      const key = first.locator('[data-setting-apikey]');
      await key.fill('local-draft-fixture');
      assert.ok(await first.locator('[data-setting-test-connection]').isDisabled());
      await first.locator('[data-setting-origin]').fill('https://gateway.invalid/v1');
      assert.equal(await key.inputValue(), '');
      await first.locator('[data-setting-fast-model]').fill('local-fast');
      await second.locator('[data-setting-fast-model]').fill('second-draft');
      await save(first, 200);
      assert.equal(app.service.settings().provider.fastModel, 'local-fast');
      assert.equal(app.service.settings().hasApiKey, false);
      assert.doesNotMatch(await first.locator('body').innerText(), /local-draft-fixture/);
      await save(second, 409);
      await second.locator('[data-settings-stale]').waitFor();
      assert.equal(app.service.settings().provider.fastModel, 'local-fast');
      assert.equal(await second.locator('[data-setting-fast-model]').inputValue(), 'second-draft');
      assert.ok(await second.locator('[data-setting-save]').isDisabled());
      await second.getByRole('button', { name: '载入最新配置' }).click();
      const fast = second.locator('[data-setting-fast-model]');
      assert.equal(await fast.inputValue(), 'local-fast');
      assert.equal(await second.locator('[data-setting-origin]').inputValue(), 'https://gateway.invalid/v1');
      await fast.fill('');
      await save(second, 200);
      assert.equal(app.service.settings().provider.fastModel, undefined);
      assert.deepEqual(errors, []);
      console.log(JSON.stringify({
        status: 'passed', chrome: browser.version(), staleStatus: 409, preservedDraft: true,
        clearedFastModel: true, clearedDraftKey: true, external: 0, modelCalls: 0,
      }));
    } finally { await browser.close(); }
  } finally { await app.close(); }
} finally {
  assert.equal(dirname(temp), root);
  rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
