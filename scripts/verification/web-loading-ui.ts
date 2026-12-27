/** Measure the production modules actually requested by an isolated Chrome page. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { createApplication } from '../../apps/server/src/application.ts';
import type { Provider } from '../../packages/runtime/dist/index.js';

const root = realpathSync(tmpdir());
const temp = mkdtempSync(join(root, 'helm-web-assets-'));
const workspace = join(temp, 'workspace');
const outputs = [
  '**已加载**\n\n|项目|结果|\n|---|---|\n|开头|通过|\n'
    + Array.from({ length: 60 }, (_, index) => `|内容|第 ${index} 行|`).join('\n') + '\n\n`note.txt`',
  '~~~math\nz^2\n~~~',
  '行内 $x^2$\n\n$$\ny^2\n$$',
  '~~~typescript\nconst answer: number = 42;\n~~~',
];
let calls = 0;
const provider: Provider = {
  id: 'controlled-assets',
  async *stream() {
    const content = outputs[calls++];
    assert.ok(content, 'unexpected model turn');
    yield { type: 'content', delta: content };
    yield { type: 'turn', usage: null, message: {
      role: 'assistant', content, reasoning: '', toolCalls: [], finishReason: 'stop',
    } };
  },
};

try {
  mkdirSync(workspace);
  mkdirSync(join(temp, '.git'));
  const app = await createApplication({
    dataDir: join(temp, 'data'), workspace, webRoot: resolve(import.meta.dirname, '../../apps/web'),
    demo: true, environment: {}, instructions: {}, worktreeRoot: join(temp, 'worktrees'),
    providerFactory: () => provider,
  });
  try {
    const origin = await app.listen(0);
    await app.service.createSession({ title: '资源测量', cwd: workspace });
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(15_000);
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
      page.on('response', response => {
        if (response.status() >= 400) errors.push(response.status() + ' ' + response.url());
      });
      await page.route('**/*', route => {
        if (new URL(route.request().url()).origin === origin) return route.continue();
        errors.push('external request');
        return route.abort();
      });
      const seen = new Set<string>();
      const measure = async () => {
        const assets = await page.evaluate(() => performance.getEntriesByType('resource')
          .map(raw => raw as PerformanceResourceTiming)
          .filter(entry => /\/assets\/.*\.(js|css)$/.test(entry.name))
          .map(entry => ({ name: new URL(entry.name).pathname.slice(8), bytes: entry.decodedBodySize })));
        const added = assets.filter(asset => !seen.has(asset.name));
        for (const asset of added) seen.add(asset.name);
        return {
          modules: added.map(asset => asset.name),
          js: added.filter(asset => asset.name.endsWith('.js')).reduce((sum, asset) => sum + asset.bytes, 0),
          css: added.filter(asset => asset.name.endsWith('.css')).reduce((sum, asset) => sum + asset.bytes, 0),
        };
      };
      const prompt = page.locator('[data-composer-input][contenteditable="true"]');
      const send = async (name: string) => {
        const turn = calls;
        await prompt.fill(name);
        await page.locator('[data-composer-send]').click();
        await page.locator('[data-final-report]').nth(turn).waitFor();
      };
      await page.goto(origin, { waitUntil: 'networkidle' });
      await prompt.waitFor();
      const initial = await measure();
      assert.ok(initial.js > 0 && initial.css > 0, 'requires a production build and nonempty asset timings');

      // Emit a tall answer as plain text before the first dynamic renderer
      // resolves. Formatting its rows later must keep the last one in view.
      const viewport = page.locator('[data-message-list]');
      const distance = () => viewport.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
      const paint = () => page.evaluate(() => new Promise<void>(done =>
        requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      await page.route(origin + '/assets/*.js', async route => {
        await gate;
        return route.continue();
      }, { times: 1 });
      const pending = page.waitForRequest(origin + '/assets/*.js');
      try {
        await send('表格');
        await pending;
        await page.locator('[data-composer-mode="prompt"]').waitFor();
        await paint();
        assert.ok(await viewport.evaluate(el => el.scrollHeight > el.clientHeight * 1.5));
        assert.ok(await distance() < 48, 'the last plain-text row should be visible');
      } finally { release(); }
      await page.locator('[data-final-report] table').getByText('通过').waitFor();
      await page.locator('[data-final-report] [data-file-ref="note.txt"]').waitFor();
      await page.locator('[data-composer-mode="prompt"]').waitFor();
      await paint();
      const formattedDistance = await distance();
      assert.ok(formattedDistance < 48, 'rich content pushed the bottom away by ' + formattedDistance + 'px');
      const markdown = await measure();
      assert.ok(markdown.js > 0, 'empty conversations must not load the Markdown renderer');
      await viewport.evaluate(el => { el.scrollTop = 0; });
      const bottom = page.getByRole('button', { name: '回到底部' });
      await bottom.waitFor();
      await send('公式围栏');
      const formula = page.locator('[data-final-report] .katex');
      await formula.first().waitFor();
      assert.match(await formula.first().evaluate(element => getComputedStyle(element).fontFamily), /KaTeX_Main/);
      await page.locator('[data-composer-mode="prompt"]').waitFor();
      await paint();
      assert.equal(await viewport.evaluate(el => el.scrollTop), 0, 'reading history should suspend automatic scrolling');
      await bottom.click();
      await page.waitForFunction(() => {
        const el = document.querySelector('[data-message-list]');
        return el && el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      });
      const math = await measure();
      assert.ok(math.js > 0 && math.css > 0, 'ordinary Markdown must not load KaTeX or its stylesheet');
      await send('行内和块级公式');
      await formula.nth(2).waitFor();
      assert.equal(await page.locator('[data-final-report] .katex-display').count(), 2);
      await page.locator('[data-composer-mode="prompt"]').waitFor();
      assert.deepEqual((await measure()).modules, [], 'math assets must be reused');
      await send('代码');
      await page.locator('[data-final-report] .hh-shiki').getByText('answer', { exact: false }).first().waitFor();
      await page.locator('[data-composer-mode="prompt"]').waitFor();
      const code = await measure();
      await page.locator('[data-workbench-toggle]').click();
      await page.locator('[data-workspace-tab]').waitFor();
      const workbench = await measure();
      await page.locator('[data-nav-settings]').click();
      await page.locator('[data-settings-tab="model"]').waitFor();
      const settings = await measure();
      assert.equal(calls, outputs.length);
      assert.ok(code.js > 0 && workbench.js > 0 && settings.js > 0, 'panels and highlighting load on demand');
      assert.deepEqual(errors, []);

      // A transient failure in the typesetting chunk should leave both the
      // answer text and unrelated rich content accessible after reopening.
      const offline = await browser.newPage();
      offline.setDefaultTimeout(15_000);
      offline.on('pageerror', error => errors.push(error.message));
      let interrupted = 0;
      await offline.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) {
          errors.push('external request');
          return route.abort();
        }
        if (math.modules.includes(url.pathname.slice(8)) && url.pathname.endsWith('.js')) {
          interrupted++;
          return route.abort();
        }
        return route.continue();
      });
      await offline.goto(origin);
      await offline.locator('[data-final-report] table').getByText('通过').waitFor();
      const raw = offline.locator('[data-final-report] [data-markdown-unavailable]');
      await raw.nth(1).waitFor();
      assert.match(await raw.nth(0).innerText(), /~~~math/);
      assert.match(await raw.nth(1).innerText(), /行内 \$x\^2\$/);
      await offline.locator('[data-composer-input][contenteditable="true"]').waitFor();
      assert.ok(interrupted > 0);
      assert.equal(calls, outputs.length);
      assert.deepEqual(errors, []);
      console.log(JSON.stringify({
        initial, markdown, math, code, workbench, settings,
        formattedDistance, fallbackAnswers: await raw.count(), realModelCalls: 0,
      }));
    } finally { await browser.close(); }
  } finally { await app.close(); }
} finally {
  if (dirname(temp) === root && realpathSync(temp) === temp) {
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
