/** Check that a source conflict leaves both the tool and the permission rule pending. */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { createApplication } from '../../apps/server/src/application.ts';
import type { Provider } from '../../packages/runtime/dist/index.js';

const base = realpathSync(tmpdir());
const dir = mkdtempSync(join(base, 'helm-approval-review-'));
const workspace = join(dir, 'files');
const source = 'J83 第 4 版\n';
const expectedVersion = createHash('sha256').update(source).digest('hex');
const scenarios = ['ordinary', 'same', 'changed', 'revoked', 'session'] as const;
let calls = 0;
let path = '';
let file = '';
const provider: Provider = {
  id: 'approval-evidence',
  async *stream(request) {
    calls++;
    const last = request.messages.at(-1);
    const step = (calls - 1) % 3;
    if (step === 0) assert.equal(last?.role, 'user');
    if (step === 1) assert.ok(last?.role === 'tool' && !last.isError && last.content.includes('J83'));
    const tool = step === 0 ? { name: 'read_file', input: { path } }
      : step === 1 ? { name: 'write_file', input: { path: file, content: source } } : null;
    yield { type: 'turn', usage: null, message: {
      role: 'assistant', content: tool ? '' : '已处理', reasoning: '', finishReason: tool ? 'tool_calls' : 'stop',
      toolCalls: tool ? [{ name: tool.name, id: 'call-' + calls, argumentsJson: JSON.stringify(tool.input) }] : [],
    } };
  },
};

try {
  mkdirSync(workspace);
  mkdirSync(join(dir, '.git'));
  const authToken = randomUUID();
  const app = await createApplication({
    workspace, dataDir: join(dir, 'data'), webRoot: resolve(import.meta.dirname, '../../apps/web'),
    worktreeRoot: join(dir, 'worktrees'), environment: {}, providerFactory: () => provider, authToken,
    instructions: { userInstructionFiles: [], userSkillDirectories: [] },
  });
  try {
    const origin = await app.listen(0);
    const sessions = [];
    for (const scenario of scenarios) sessions.push(await app.service.createSession({ title: '复核 ' + scenario }));
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1400, height: 940 } });
      page.setDefaultTimeout(25_000);
      await page.context().addCookies([{ name: 'hh_auth', value: authToken, url: origin, httpOnly: true }]);
      let external = 0;
      const submissions: { decision: string; evidenceReview?: string }[] = [];
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', route => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.origin !== origin) { external++; return route.abort(); }
        if (url.pathname.startsWith('/api/approvals/') && req.method() === 'POST') submissions.push(req.postDataJSON());
        return route.continue();
      });
      await page.goto(origin);
      const pending = page.locator('[data-approval-bar]');
      const approve = page.locator('[data-approval-approve]');
      const dialog = page.getByRole('dialog', { name: '请重新核对原件' });
      const confirm = dialog.locator('[data-approval-review-confirm]');
      for (const [index, mode] of scenarios.entries()) {
        const { sessionId, title } = sessions[index]!;
        const start = submissions.length;
        const callsBefore = calls;
        path = mode + '.tsv';
        file = mode + '-note.txt';
        const target = join(workspace, file);
        writeFileSync(join(workspace, path), source);
        const consent = async (action: 'grant' | 'revoke') => {
          const view = await app.service.getEvidence({ sessionId });
          await app.service.updateEvidence({
            sessionId, change: { action, path, expectedVersion, expectedRevision: view.revision },
          });
        };
        if (mode !== 'ordinary') await consent('grant');
        await page.locator('[data-session-item="' + sessionId + '"] button').first().click();
        await page.waitForFunction(t => document.title.startsWith(t), title);
        await page.locator('[data-composer-input]').first().waitFor();
        await app.service.submit({ sessionId, requestId: 'review-' + mode, text: '请核对原件并写入交接稿' });
        await pending.waitFor();
        if (mode !== 'ordinary') {
          assert.equal((await app.service.getEvidence({ sessionId })).sources[0]?.status, 'ready');
        }
        const conflict = mode === 'changed' || mode === 'session' || mode === 'revoked';
        if (mode === 'revoked') await consent('revoke');
        else if (conflict) writeFileSync(join(workspace, path), 'J83 第 9 版\n');
        if (mode === 'revoked' || mode === 'session') {
          await page.locator(mode === 'revoked' ? '[data-approval-approve-rule]' : '[data-approval-approve-session]').click();
          await page.locator('[data-approval-rule-confirm]').click();
        } else if (mode === 'changed') await approve.press('Control+Enter');
        else await approve.click();
        if (conflict) {
          await dialog.waitFor();
          assert.equal(submissions.length, start + 1);
          assert.equal(submissions[start]!.evidenceReview, 'check');
          assert.equal(existsSync(target), false);
          assert.equal((await app.service.getSession({ sessionId })).approvals.length, 1);
          assert.equal(calls - callsBefore, 2);
          assert.equal((await app.service.getPermissions({ sessionId })).persistentRules.length, 0);
          await confirm.press('Control+Enter');
          await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
          assert.equal(submissions.length, start + 1, 'a repeated shortcut must not grant approval');
          if (mode === 'revoked') {
            await page.setViewportSize({ width: 390, height: 844 });
            assert.match(await confirm.innerText(), /跨会话规则/);
            assert.ok(await dialog.evaluate(e => e.scrollWidth <= e.clientWidth + 1));
            await dialog.getByRole('button', { name: '返回核对' }).click();
            await page.setViewportSize({ width: 1400, height: 940 });
            await page.locator('[data-approval-deny]').click();
          } else {
            if (mode === 'session') assert.match(await confirm.innerText(), /本会话规则/);
            if (mode === 'changed') {
              // Another edit while the first warning is visible must invalidate
              // its confirmation, leave the tool pending and explain the retry.
              writeFileSync(join(workspace, path), 'J83 第 11 版\n');
              await confirm.click();
              await dialog.getByText(/上次确认已失效/).waitFor();
              assert.equal(submissions.length, start + 2);
              assert.match(submissions.at(-1)!.evidenceReview!, /^[a-f0-9-]{36}$/);
              assert.equal(existsSync(target), false);
              assert.equal((await app.service.getSession({ sessionId })).approvals.length, 1);
              assert.equal(calls - callsBefore, 2);
            }
            await confirm.click();
          }
        }
        await pending.waitFor({ state: 'detached' });
        await page.locator('[data-composer-mode="prompt"]').waitFor();
        assert.equal(calls - callsBefore, 3);
        assert.equal(submissions.length, start + (mode === 'changed' ? 3 : conflict ? 2 : 1));
        if (mode === 'changed') assert.notEqual(submissions.at(-1)?.evidenceReview, submissions.at(-2)?.evidenceReview);
        assert.equal(submissions[start]!.evidenceReview, 'check');
        if (mode === 'revoked') {
          assert.equal(submissions.at(-1)?.decision, 'deny');
          assert.equal(submissions.at(-1)?.evidenceReview, undefined);
          assert.equal(existsSync(target), false);
        } else {
          assert.equal(readFileSync(target, 'utf8'), source);
          if (conflict) {
            assert.equal(submissions.at(-1)?.decision, submissions[start]!.decision);
            assert.match(submissions.at(-1)!.evidenceReview!, /^[a-f0-9-]{36}$/);
          }
        }
        const permissions = await app.service.getPermissions({ sessionId });
        assert.equal(permissions.persistentRules.length, 0);
        assert.equal(permissions.sessionRules.length, mode === 'session' ? 1 : 0);
      }
      assert.deepEqual(errors, []);
      assert.equal(external, 0);
      console.log(JSON.stringify({ status: 'passed', chrome: browser.version(), scenarios, calls, external, realModelCalls: 0 }));
    } finally { await browser.close(); }
  } finally { await app.close(); }
} finally {
  if (dirname(dir) === base && realpathSync(dir) === dir) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
