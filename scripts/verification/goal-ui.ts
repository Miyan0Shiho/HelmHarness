/** Two isolated Chrome windows, local HTTP/SSE and SQLite, a controlled provider. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import type { Provider } from '../../packages/runtime/dist/index.js';
import { createApplication } from '../../apps/server/src/application.ts';

const base = realpathSync(tmpdir());
const temp = mkdtempSync(join(base, 'helm-goal-ui-'));
const workspace = join(temp, 'workspace');
let calls = 0;
const provider: Provider = {
  id: 'controlled-stale-resume',
  async *stream() {
    calls++;
    if (calls === 1) throw new Error('Simulated loss of the provider response');
    yield { type: 'turn', usage: null, message: {
      role: 'assistant', content: '本次已完成', reasoning: '', toolCalls: [], finishReason: 'stop',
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
    const { sessionId } = await app.service.createSession({ title: '持续目标恢复验证' });
    const { goal } = await app.service.createGoal({ sessionId, objective: '核对每一轮', maxRounds: 2 });
    assert.ok(goal);
    const controlUrl = origin + '/api/sessions/' + sessionId + '/goal/control';
    const waitForAction = async (action: 'blocked' | 'budget-exhausted') => {
      const until = Date.now() + 20_000;
      while (Date.now() < until) {
        const view = await app.service.getGoal({ sessionId });
        if (view.driver?.lastAction === action && !view.driver.armed) return view;
        await delay(25);
      }
      throw new Error('Timed out waiting for ' + action);
    };
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const errors: string[] = [];
      let external = 0;
      const openGoal = async () => {
        const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        page.setDefaultTimeout(20_000);
        page.on('pageerror', error => errors.push(error.message));
        page.on('response', response => {
          if (response.status() >= 400 && !(response.url() === controlUrl && response.status() === 409)) {
            errors.push(response.status() + ' ' + response.url());
          }
        });
        await page.route('**/*', route => {
          if (new URL(route.request().url()).origin === origin) return route.continue();
          external++;
          return route.abort();
        });
        await page.goto(origin);
        await page.locator('[data-session-item="' + sessionId + '"] button').first().click();
        await page.locator('[data-header-goal]').click();
        const resume = page.getByRole('button', { name: '继续执行', exact: true });
        await resume.waitFor();
        return { page, resume };
      };
      const stale = await openGoal();
      const fresh = await openGoal();
      assert.equal(calls, 0);

      // Hold the first window's actual POST in flight. The second window can
      // now produce an entirely new blocker before that request arrives.
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      await stale.page.route(controlUrl, async route => {
        await gate;
        await route.continue();
      }, { times: 1 });
      const sent = stale.page.waitForRequest(controlUrl);
      const delayed = stale.page.waitForResponse(controlUrl);
      const blocked = await (async () => {
        try {
          await stale.resume.click();
          const request = await sent;
          assert.equal(request.postDataJSON().action, 'resume');
          const received = fresh.page.waitForResponse(controlUrl);
          await fresh.resume.click();
          assert.equal((await received).status(), 200);
          const view = await waitForAction('blocked');
          assert.equal(calls, 1);
          assert.equal(view.goal?.roundsUsed, 1);
          return view;
        } finally { release(); }
      })();

      const denied = await delayed;
      assert.equal(denied.status(), 409);
      assert.equal((await denied.json()).error.code, 'GOAL_REVISION_CONFLICT');
      assert.equal(denied.request().postDataJSON().expectedRevision, goal.revision);
      await stale.page.getByRole('alert').filter({ hasText: '本次未继续执行' }).waitFor();
      await stale.page.getByText(/^受阻原因：/u).waitFor();
      assert.deepEqual(await app.service.getGoal({ sessionId }), blocked);
      assert.equal(calls, 1);

      // Only another click after reviewing the refreshed blocker may proceed.
      const reviewed = stale.page.waitForResponse(controlUrl);
      await stale.resume.click();
      const accepted = await reviewed;
      assert.equal(accepted.status(), 200);
      assert.equal(accepted.request().postDataJSON().expectedRevision, blocked.goal?.revision);
      const finished = await waitForAction('budget-exhausted');
      assert.equal(finished.goal?.roundsUsed, 2);
      assert.equal(calls, 2);

      // A draft cap belongs to the revision the operator was editing. An SSE
      // update in that window must never silently renew an older edit.
      const cap = stale.page.getByRole('spinbutton');
      const save = stale.page.getByRole('button', { name: '调整轮次上限' });
      await stale.page.locator('[data-header-goal]').filter({ hasText: '2/2' }).waitFor();
      await cap.fill('8');
      await fresh.page.getByRole('spinbutton').fill('4');
      const other = fresh.page.waitForResponse(controlUrl);
      await fresh.page.getByRole('button', { name: '调整轮次上限' }).click();
      assert.equal((await other).status(), 200);
      await stale.page.locator('[data-header-goal]').filter({ hasText: '2/4' }).waitFor();
      await stale.page.getByText(/自动续行请求 2 次/).first().waitFor();
      assert.equal(await cap.inputValue(), '8');
      if (await save.isEnabled()) {
        const outdated = stale.page.waitForResponse(controlUrl);
        await save.click();
        await outdated;
      }
      assert.equal((await app.service.getGoal({ sessionId })).goal?.maxRounds, 4, 'stale cap overwrote the reviewed limit');
      assert.equal(await save.isEnabled(), false);
      await stale.page.getByRole('button', { name: '使用最新上限' }).click();
      assert.equal(await cap.inputValue(), '4');
      await cap.fill('3');
      const revised = stale.page.waitForResponse(controlUrl);
      await save.click();
      assert.equal((await revised).status(), 200);
      assert.equal((await app.service.getGoal({ sessionId })).goal?.maxRounds, 3);
      assert.equal(calls, 2, 'a cap change cannot by itself resume a goal');
      assert.equal(external, 0);
      assert.deepEqual(errors, []);
      console.log(JSON.stringify({ status: 'passed', chrome: browser.version(), windows: 2,
        stale: denied.status(), reviewed: accepted.status(), retainedCap: 4, revisedCap: 3, calls, external, realModelCalls: 0 }));
    } finally { await browser.close(); }
  } finally { await app.close(); }
} finally {
  if (dirname(temp) === base && realpathSync(temp) === temp) {
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
