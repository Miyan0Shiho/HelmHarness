/** Chrome, authenticated HTTP, files and SQLite with a scripted model and injected transport faults. */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { chromium } from 'playwright';
import type { Provider } from '../../packages/runtime/dist/index.js';
import { createApplication } from '../../apps/server/src/application.ts';

const base = realpathSync(tmpdir());
const temp = mkdtempSync(join(base, 'helm-evidence-ui-'));
const workspace = join(temp, 'files');
const path = 'record.tsv';
const original = '<em>第 4 版</em>\r\nJ83\t公开原件\t4\r\n'
  + 'NX99\tPier\t06:00\t4\tGT17\r\nHarbour\tSP52\t07:40\t4\tTopaz92\r\n';
const delivery = 'J83 version 4\nGT17 第4版\nSP52 第4版';
const digest = (body: string) => createHash('sha256').update(body).digest('hex');
const hold = Promise.withResolvers<void>();
let calls = 0;
const provider: Provider = {
  id: 'source-consent-fixture',
  async *stream(request) {
    calls++;
    const last = request.messages.at(-1);
    if (calls === 2) assert.ok(last?.role === 'tool' && !last.isError && last.content.includes('J83'));
    if (calls === 3) await hold.promise;
    const tool = calls === 1;
    const content = tool ? '' : '交接J83的录音采用第 1 版。';
    yield { type: 'turn', usage: null, message: {
      role: 'assistant', content, reasoning: '', finishReason: tool ? 'tool_calls' : 'stop',
      toolCalls: tool ? [
        { id: 'draft', name: 'write_file', argumentsJson: JSON.stringify({ path: 'delivery.txt', content: delivery }) },
        { id: 'record-read', name: 'read_file', argumentsJson: JSON.stringify({ path }) },
      ] : [],
    } };
  },
};

try {
  mkdirSync(workspace);
  mkdirSync(join(temp, '.git'));
  const target = join(workspace, path);
  writeFileSync(target, '旧版');
  writeFileSync(join(workspace, 'other.txt'), '只供第一会话预览');
  const authToken = randomUUID();
  const app = await createApplication({
    workspace, dataDir: join(temp, 'data'), webRoot: resolve(import.meta.dirname, '../../apps/web'),
    authToken, environment: {}, providerFactory: () => provider, worktreeRoot: join(temp, 'worktrees'),
    instructions: { userInstructionFiles: [], userSkillDirectories: [] },
  });
  try {
    const origin = await app.listen(0);
    const a = await app.service.createSession({ title: '原件 A' });
    const b = await app.service.createSession({ title: '隔离 B' });
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    const release = Promise.withResolvers<void>();
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(20_000);
      await page.context().addCookies([{ name: 'hh_auth', value: authToken, url: origin, httpOnly: true }]);
      const endpoint = origin + '/api/sessions/' + a.sessionId + '/evidence';
      const posts: Record<string, string>[] = [];
      const errors: string[] = [];
      let drop = false;
      let droppedStatus = 0;
      let external = 0;
      let showWrongSession = false;
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', async route => {
        const req = route.request();
        if (new URL(req.url()).origin !== origin) {
          external++;
          return route.abort();
        }
        if (req.url().endsWith('/workspace/file?path=other.txt')) {
          const response = await route.fetch();
          await release.promise;
          return route.fulfill({ response });
        }
        if (req.url().endsWith('/evidence') && req.method() === 'POST') {
          posts.push(req.postDataJSON());
          if (req.url() !== endpoint) errors.push('unexpected mutation session');
          if (drop) {
            drop = false;
            droppedStatus = (await route.fetch({ maxRedirects: 0 })).status();
            return route.abort();
          }
        }
        if (showWrongSession && req.url() === endpoint && req.method() === 'GET') {
          return route.fulfill({ json: {
            sessionId: b.sessionId, enabled: true, reason: null, revision: 'wrong', sources: [],
          } });
        }
        return route.continue();
      });
      await page.goto(origin);
      const panel = page.locator('[data-evidence-panel]');
      const input = panel.getByLabel('公开原件的工作区相对路径');
      const item = panel.locator('[data-evidence-file="' + path + '"]');
      const refresh = panel.getByRole('button', { name: '刷新原件授权' });
      const inspect = panel.getByRole('button', { name: '核对原件' });
      const dialog = page.getByRole('dialog', { name: '核对原件与版本' });
      const grant = dialog.getByRole('button', { name: '仅授权此版本' });
      const open = async (session: typeof a) => {
        await page.locator('[data-session-item="' + session.sessionId + '"] button').first().click();
        await page.waitForFunction(title => document.title.startsWith(title), session.title);
        await page.locator('[data-composer-input]').first().waitFor();
        const toggle = page.locator('[data-workbench-toggle]');
        if ((await toggle.getAttribute('title'))?.startsWith('展开工作台')) await toggle.click();
        await page.locator('[data-workbench-tab="sources"]').click();
        const button = panel.getByRole('button', { name: /^原件授权/ });
        if (await button.getAttribute('aria-expanded') === 'false') await button.click();
        await input.waitFor();
      };

      await open(a);
      await input.fill(path);
      await inspect.click();
      await dialog.getByText('旧版', { exact: true }).waitFor();
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      assert.equal(posts.length, 0);
      await inspect.click();
      await grant.waitFor();
      writeFileSync(target, original);
      await grant.click();
      await panel.getByRole('alert').filter({ hasText: '版本或授权列表已变化' }).waitFor();
      assert.equal(posts.length, 1);
      assert.equal(posts[0]!.expectedVersion, digest('旧版'));
      assert.equal(await item.count(), 0);
      await inspect.click();
      await dialog.getByText(digest(original)).waitFor();
      assert.equal(await dialog.getByLabel('原件全文').textContent(), original);
      assert.equal(await dialog.locator('em').count(), 0);
      await grant.click();
      await item.getByText('待完整读取').waitFor();
      assert.equal(calls, 0, 'preview and grant must never contact the provider');
      assert.equal(posts.length, 2);
      assert.equal(posts[1]!.expectedVersion, digest(original));

      await input.fill('other.txt');
      const delayed = page.waitForRequest(r => r.url().endsWith('/workspace/file?path=other.txt'));
      await inspect.click();
      await delayed;
      await open(b);
      const late = page.waitForResponse(r => r.url().endsWith('/workspace/file?path=other.txt'));
      release.resolve();
      await (await late).finished();
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      assert.equal(await dialog.count(), 0);
      assert.equal(await item.count(), 0);
      assert.equal(await input.inputValue(), '');
      await open(a);
      await item.getByText('待完整读取').waitFor();
      await page.reload();
      await open(a);
      await item.getByText('待完整读取').waitFor();
      assert.equal(await input.inputValue(), '');
      await app.service.submit({ sessionId: a.sessionId, requestId: 'read', text: '写入交接稿并读取原件' });
      const deadline = Date.now() + 20_000;
      for (;;) {
        const view = await app.service.getSession({ sessionId: a.sessionId });
        if (view.approvals.length) {
          assert.equal(view.approvals.length, 1);
          await app.service.approve({ approvalId: view.approvals[0]!.approvalId, decision: 'approve' });
          break;
        }
        assert.ok(Date.now() < deadline, 'expected write approval');
        await new Promise(resolve => setTimeout(resolve, 40));
      }
      await item.getByText('已完整读取，可供检索', { exact: true }).waitFor();
      await panel.getByText(/匹配情况和上下文预算/).waitFor();
      assert.equal(calls, 2);

      await item.getByRole('button', { name: '核对交接' }).click();
      const comparison = page.getByRole('dialog', { name: '核对交接版本' });
      const compare = comparison.getByRole('button', { name: '比对版本' });
      const query = comparison.getByLabel('完整编号', { exact: false });
      const column = comparison.getByLabel('原件的版本列', { exact: false });
      const keyColumn = comparison.getByLabel('原件的编号列');
      await query.fill('J83');
      assert.ok(await keyColumn.isDisabled());
      await compare.click();
      await comparison.getByText(/无法确定唯一版本/).waitFor();
      assert.equal(await keyColumn.inputValue(), '1');
      for (const [version, identifier] of [['0', '1'], ['65', '1'], ['3', '3'], ['3', '0'], ['3', '65'], ['3', '']] as const) {
        await column.fill(version);
        await keyColumn.fill(identifier);
        await comparison.getByRole('alert').filter({ hasText: '1 至 64 的不同整数' }).waitFor();
        assert.ok(await compare.isDisabled());
      }
      await column.fill('3');
      await keyColumn.fill('1');
      await compare.click();
      await comparison.getByText(/出现了不同版本/).waitFor();
      await comparison.getByText(/未检查交接文件/).waitFor();
      await comparison.getByText('第 2 行 · 版本 4').waitFor();
      await comparison.getByText('第 1 行 · 版本 1').waitFor();
      await comparison.getByLabel('交接内容', { exact: true }).click();
      await page.getByRole('menuitemradio', { name: 'delivery.txt' }).click();
      await compare.click();
      await comparison.getByText(/版本标注相同/).waitFor();
      await comparison.getByText(/核验码和引用行均未验证。手动比对无法证明模型采信/).waitFor();
      await comparison.getByText(/仅核对工作区文件/).waitFor();
      await comparison.getByText('J83 version 4', { exact: true }).waitFor();
      await query.fill('GT17');
      await column.fill('4');
      await compare.click();
      await comparison.getByText(/无法确定唯一版本/).waitFor();
      await comparison.getByText('record.tsv · 0 行').waitFor();
      await query.fill('SP52');
      await keyColumn.fill('2');
      await compare.click();
      await comparison.getByText(/版本标注相同/).waitFor();
      await comparison.getByText('第 4 行 · 版本 4').waitFor();
      await keyColumn.fill('1');
      assert.equal(await comparison.getByText(/版本标注相同/).count(), 0);
      await keyColumn.fill('2');
      writeFileSync(target, '新版');
      await compare.click();
      await comparison.getByText(/未能取得完整内容/).waitFor();
      assert.equal(await comparison.getByText(/版本标注相同|出现了不同版本/).count(), 0);
      assert.equal(calls, 2, 'manual comparison does not contact the provider');
      await comparison.getByRole('button', { name: '关闭', exact: true }).click();
      await refresh.click();
      await item.getByText('已失效').waitFor();
      showWrongSession = true;
      await refresh.click();
      await panel.getByText('状态未知').waitFor();
      assert.equal(await item.count(), 0);
      assert.equal(await input.count(), 0);
      showWrongSession = false;
      await refresh.click();
      await item.getByText('已失效').waitFor();

      await app.service.submit({ sessionId: a.sessionId, requestId: 'wait', text: '等待' });
      await panel.getByText(/任务进行中，可撤回/).waitFor();
      drop = true;
      await item.getByRole('button', { name: '撤回 ' + path }).click();
      await panel.getByRole('alert').filter({ hasText: '撤回结果未确认' }).waitFor();
      await panel.getByText('未授权', { exact: true }).waitFor();
      hold.resolve();
      await input.waitFor();
      assert.equal(droppedStatus, 200);
      assert.equal(calls, 3);
      assert.deepEqual(posts.map(p => p.action), ['grant', 'grant', 'revoke']);
      assert.equal(posts[2]!.expectedVersion, digest(original));
      for (const post of posts) {
        assert.equal(post.path, path);
        assert.deepEqual(Object.keys(post).sort(), ['action', 'expectedRevision', 'expectedVersion', 'path']);
      }
      // A second client changes consent while this tab keeps focus. No manual
      // refresh or new session event may be needed to dismiss a stale result.
      const otherClient = async (action: 'grant' | 'revoke') => {
        const headers = { authorization: 'Bearer ' + authToken, 'content-type': 'application/json' };
        const current = await fetch(endpoint, { headers, redirect: 'error' });
        assert.equal(current.status, 200);
        const expectedRevision = (await current.json()).revision;
        const response = await fetch(endpoint, {
          method: 'POST', headers, redirect: 'error',
          body: JSON.stringify({ action, path, expectedRevision, expectedVersion: digest(original) }),
        });
        assert.equal(response.status, 200);
        await response.json();
      };
      writeFileSync(target, original);
      await otherClient('grant');
      await item.getByText('待完整读取').waitFor();
      await item.getByRole('button', { name: '核对交接' }).click();
      await query.fill('J83');
      await column.fill('3');
      assert.equal(await keyColumn.inputValue(), '1');
      await comparison.getByLabel('交接内容', { exact: true }).click();
      await page.getByRole('menuitemradio', { name: 'delivery.txt' }).click();
      await compare.click();
      await comparison.getByText(/版本标注相同/).waitFor();
      await otherClient('revoke');
      await comparison.waitFor({ state: 'detached' });
      await panel.getByText('未授权', { exact: true }).waitFor();
      assert.equal(await item.count(), 0);
      assert.equal(calls, 3);
      assert.deepEqual(errors, []);
      assert.equal(external, 0);
      console.log(JSON.stringify({
        status: 'passed', chrome: browser.version(), external, realModelCalls: 0, calls, mutations: posts.length, otherClientMutations: 2,
        checks: ['explicit-preview', 'version-drift', 'session-isolation', 'reload', 'receipt', 'stale',
          'mismatched-list', 'busy-revocation', 'lost-acknowledgement', 'reply-conflict', 'file-version', 'stale-comparison',
          'invalid-columns', 'code-is-not-identifier', 'custom-identifier-column', 'other-client-revocation'],
      }));
    } finally {
      release.resolve();
      hold.resolve();
      await browser.close();
    }
  } finally { await app.close(); }
} finally {
  if (dirname(temp) === base && realpathSync(temp) === temp) {
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
