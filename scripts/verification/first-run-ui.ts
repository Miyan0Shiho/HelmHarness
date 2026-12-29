/** Cold settings, the built-in demo, real file I/O and reopening the same SQLite store. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { chromium, type Browser } from 'playwright';
import { createApplication } from '../../apps/server/src/application.ts';
import { sandboxAvailable } from '../../apps/server/src/execution/index.ts';

const base = realpathSync(tmpdir());
const temp = mkdtempSync(join(base, 'helm-first-run-'));
const workspace = join(temp, 'workspace');
const output = join(workspace, 'helm-demo.txt');
const original = '这是我的第一次工具调用。';
const errors: string[] = [];

async function visit(browser: Browser, demo: boolean, session?: string) {
  const app = await createApplication({
    workspace, dataDir: join(temp, demo ? 'demo' : 'empty'), webRoot: resolve(import.meta.dirname, '../../apps/web'),
    demo, instructions: {}, environment: {}, worktreeRoot: join(temp, 'worktrees'),
  });
  try {
    const origin = await app.listen(0);
    const sessionId = session ?? (await app.service.createSession({ title: '初次使用' })).sessionId;
    assert.equal(app.service.settings().hasApiKey, false);
    const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
    try {
      page.setDefaultTimeout(20_000);
      page.on('pageerror', error => errors.push(error.name));
      await page.route('**/*', route => {
        if (new URL(route.request().url()).origin === origin) return route.continue();
        errors.push('external request');
        return route.abort();
      });
      await page.goto(origin);
      await page.locator('[data-session-item="' + sessionId + '"] button').first().click();
      const input = page.locator('[data-composer-input]');
      const send = page.locator('[data-composer-send]');
      const reports = page.locator('[data-final-report]');
      await input.waitFor();
      if (session) {
        await reports.nth(1).getByText(original, { exact: false }).first().waitFor();
        assert.equal(await page.locator('[data-approval-bar]').count(), 0);
        assert.equal(readFileSync(output, 'utf8'), original);
        return sessionId;
      }
      if (!demo) {
        await page.locator('[data-composer-no-key]').waitFor();
        await page.getByText(/请先配置模型密钥/).waitFor();
        assert.doesNotMatch(await page.locator('body').innerText(), /准备就绪|写入示例文件/u);
        await page.locator('[data-composer-no-key] button').click();
        await page.locator('[data-setting-apikey]').waitFor();
        assert.ok(await page.locator('[data-setting-test-connection]').isDisabled());
      } else {
        await page.getByRole('button', { name: '写入示例文件', exact: true }).click();
        assert.equal((await input.innerText()).trim(), 'WRITE helm-demo.txt\n' + original);
        assert.equal((await app.service.getSession({ sessionId })).messages.length, 0);
        await send.click();
        await page.locator('[data-approval-bar]').waitFor();
        assert.ok(!existsSync(output), 'the suggested demo write still requires approval');
        await page.locator('[data-approval-approve]').click();
        await reports.first().waitFor();
        assert.equal(readFileSync(output, 'utf8'), original);
        await input.fill('READ helm-demo.txt');
        await send.click();
        await reports.nth(1).getByText(original, { exact: false }).first().waitFor();
        if (!sandboxAvailable()) {
          await input.fill('SHELL echo unexpected > denied.txt');
          await send.click();
          await reports.nth(2).getByText(/命令未执行/).waitFor();
          assert.ok(!existsSync(join(workspace, 'denied.txt')));
          assert.equal(await page.locator('[data-approval-bar]').count(), 0);
        }
        await page.locator('[data-nav-settings]').click();
      }
      await page.locator('[data-settings-tab="general"]').click();
      const general = page.locator('[data-settings-general]');
      await general.getByText(demo ? '无需密钥' : '未配置密钥', { exact: true }).waitFor();
      assert.doesNotMatch(await general.innerText(), /密钥就绪/u);
      assert.match(await general.innerText(), sandboxAvailable() ? /已检测到 macOS 命令沙箱/u : /无法运行 Shell 命令/u);
      if (!demo) {
        // Project the other host state in the browser only. No key is stored,
        // no permission is granted, and the actual launcher is never replaced.
        await page.locator('[data-back-to-chat]').click();
        const reflected = !sandboxAvailable();
        await page.route(origin + '/api/info', route => route.fulfill({
          json: { ...app.service.info(), configured: true, sandboxAvailable: reflected },
        }));
        await page.route(origin + '/api/settings', route => route.fulfill({
          json: { ...app.service.settings(), hasApiKey: true, credentialSource: 'environment' },
        }));
        await page.reload();
        await page.locator('[data-session-item="' + sessionId + '"] button').first().click();
        await page.getByText('输入任务即可开始', { exact: true }).waitFor();
        await page.locator('[data-permission-mode-switcher]').click();
        const mode = page.locator('[data-permission-option="sandbox-auto"]');
        await mode.waitFor();
        assert.equal(await mode.isEnabled(), reflected);
        await page.keyboard.press('Escape');
        await page.locator('[data-nav-settings]').click();
        await page.locator('[data-settings-tab="general"]').click();
        await general.getByText('已配置密钥', { exact: true }).waitFor();
        assert.doesNotMatch(await general.innerText(), /密钥就绪/u);
        assert.equal(app.service.settings().hasApiKey, false);
      }
      return sessionId;
    } finally { await page.close(); }
  } finally { await app.close(); }
}

try {
  mkdirSync(workspace);
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    await visit(browser, false);
    const sessionId = await visit(browser, true);
    await visit(browser, true, sessionId);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ status: 'passed', chrome: browser.version(), sandbox: sandboxAvailable(),
      emptyKey: true, simulatedBoundKeyAndOtherHost: true, approvedWrite: true, readBack: true,
      reopened: true, browserExternal: 0, realModelCalls: 0 }));
  } finally { await browser.close(); }
} finally {
  assert.equal(dirname(temp), base);
  assert.equal(realpathSync(temp), temp);
  rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
