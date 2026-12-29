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
    } : prompt === 'show-shell' || prompt === 'compound-shell' ? {
      id: 'preview-' + calls, name: 'shell',
      argumentsJson: JSON.stringify({
        command: prompt === 'show-shell' ? 'git status --short' : 'git status && git diff',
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
  const draftPath = join(workspace, 'draft.txt');
  writeFileSync(draftPath, '\uFEFFversion one\r\n');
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
      const approveSession = page.locator('[data-approval-approve-session]');
      const approveRule = page.locator('[data-approval-approve-rule]');
      const grantDialog = page.getByRole('dialog');
      const confirmRule = page.locator('[data-approval-rule-confirm]');
      const cancelRule = page.locator('[data-approval-rule-cancel]');
      await approveRule.click();
      await grantDialog.waitFor();
      assert.match(await grantDialog.innerText(), /所有会话和工作区/);
      assert.match(await grantDialog.innerText(), /整个工具/);
      assert.match(await grantDialog.innerText(), /write_file/);
      await confirmRule.press('Control+Enter');
      await paint();
      assert.equal(unexpectedApprovals, 0, 'a preview or modified Enter must not grant any permission');
      assert.equal((await app.service.getPermissions({ sessionId: a.sessionId })).persistentRules.length, 0);
      await cancelRule.click();
      await grantDialog.waitFor({ state: 'detached' });
      checks.push('persistent-approval-requires-explicit-confirmation');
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
        await approveSession.click();
        await grantDialog.waitFor();
        await app.service.cancel({ sessionId: a.sessionId });
        await idle.waitFor();
        await grantDialog.waitFor({ state: 'detached' });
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

      // Inspect both rule shapes without executing a command. Where the host
      // does not offer shell, substitute only the browser's preview of a
      // pending fixture write. Neither a command nor a grant reaches the server.
      const liveShell = app.service.info().sandboxAvailable;
      for (const prompt of ['show-shell', 'compound-shell']) {
        if (liveShell) {
          await submit(prompt);
        } else {
          await submit('pending');
          await approval.waitFor();
          await select(b);
          await page.route(origin + '/api/sessions/' + a.sessionId, async route => {
            const response = await route.fetch();
            const view = await response.json();
            assert.equal(view.approvals.length, 1);
            assert.equal(view.approvals[0].toolName, 'write_file');
            view.approvals[0].toolName = 'shell';
            view.approvals[0].input = { command: prompt === 'show-shell' ? 'git status --short' : 'git status && git diff' };
            await route.fulfill({ response, json: view });
          }, { times: 1 });
          await select(a);
        }
        await approval.waitFor();
        if (prompt === 'show-shell') {
          await approveSession.click();
          await grantDialog.waitFor();
          assert.equal(await grantDialog.locator('[data-approval-rule-scope="command"] pre').innerText(), 'git status');
          assert.match(await grantDialog.innerText(), /后续参数可以不同/);
          await cancelRule.click();
        } else {
          await page.locator('[data-approval-once-only]').waitFor();
          assert.equal(await approveSession.count(), 0);
          assert.equal(await approveRule.count(), 0);
        }
        await stop.click();
        await idle.waitFor();
      }
      assert.equal((await app.service.getPermissions({ sessionId: a.sessionId })).sessionRules.length, 0);
      assert.ok(!existsSync(join(workspace, 'blocked.txt')));
      checks.push(liveShell ? 'shell-scope-and-composite-command' : 'shell-scope-and-composite-command-ui-fixture');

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

      const workbench = page.locator('[data-right-workbench]');
      const preview = page.locator('[data-workspace-preview]');
      const entry = page.locator('[data-workspace-entry="draft.txt"]');
      const editor = preview.locator('textarea');
      const save = preview.getByRole('button', { name: '保存', exact: true });
      const beginEdit = async () => {
        await preview.getByRole('button', { name: /编辑/ }).click();
        await editor.waitFor();
      };
      const openWorkspace = async () => {
        if (!(await workbench.isVisible())) await page.locator('[data-workbench-toggle]').click();
        await workbench.waitFor();
        await page.locator('[data-workbench-tab="workspace"]').click();
      };
      await openWorkspace();
      await entry.click();
      await beginEdit();
      const unsaved = '本地草稿\n保留内容\n';
      await editor.fill(unsaved);

      // A completed turn refreshes workbench data. It must not dismiss an editor.
      await app.service.submit({ sessionId: a.sessionId, requestId: 'revision', text: 'revision' });
      await page.getByText('完成 revision', { exact: true }).first().waitFor();
      await idle.waitFor();
      await paint();
      assert.equal(await editor.count(), 1, 'a background session refresh discarded an edit');
      assert.equal(await editor.inputValue(), unsaved);
      checks.push('editor-survives-workbench-refresh');

      const requestsBeforeOpening: string[] = [];
      const recordRequest = (request: import('playwright').Request) => {
        if (request.url().includes('/sessions/' + b.sessionId + '/workspace/')) requestsBeforeOpening.push(request.url());
      };
      page.on('request', recordRequest);
      await select(b);
      await workbench.waitFor({ state: 'detached' });
      await paint();
      page.off('request', recordRequest);
      assert.deepEqual(requestsBeforeOpening, [], 'a closing panel opened files in the next session');
      await openWorkspace();
      await paint();
      assert.equal(await preview.count(), 0, 'another workspace inherited the selected file');
      await entry.click();
      await beginEdit();
      assert.equal(await editor.inputValue(), 'another session\n');
      await editor.fill('B 的保存内容\n');
      const fileUrl = (id: string) => origin + '/api/sessions/' + id + '/workspace/file';
      const heldSave = deferred();
      const accepted = deferred();
      await page.route(fileUrl(b.sessionId), async route => {
        const response = await route.fetch();
        accepted.resolve();
        await heldSave.promise;
        await route.fulfill({ response });
      }, { times: 1 });
      const completion = page.waitForResponse(fileUrl(b.sessionId));
      try {
        await save.click();
        await accepted.promise;
        await select(a);
        await editor.waitFor();
      } finally { heldSave.resolve(); }
      assert.equal((await completion).status(), 200);
      await paint();
      assert.equal(await editor.inputValue(), unsaved);
      assert.equal(readFileSync(join(other, 'draft.txt'), 'utf8'), 'B 的保存内容\n');
      assert.equal(readFileSync(draftPath, 'utf8'), '\uFEFFversion one\r\n');
      checks.push('editor-session-isolation-and-late-save');

      // Preserve the old version across navigation. A conflicting save must
      // leave both the editor and the external writer's bytes untouched.
      writeFileSync(draftPath, '\uFEFFversion two\r\n');
      const conflict = page.waitForResponse(fileUrl(a.sessionId));
      await save.click();
      assert.equal((await conflict).status(), 409);
      await preview.getByRole('alert').getByText(/文件已更改或删除/).waitFor();
      assert.equal(await editor.inputValue(), unsaved);
      assert.equal(readFileSync(draftPath, 'utf8'), '\uFEFFversion two\r\n');
      assert.equal(await preview.getByRole('button', { name: '复制草稿' }).isVisible(), true);
      page.once('dialog', dialog => { void dialog.accept(); });
      await preview.getByRole('button', { name: '放弃草稿并重载' }).click();
      await beginEdit();
      assert.equal(await editor.inputValue(), 'version two\n');
      await editor.fill('确认后保存\n保留换行\n');
      const success = page.waitForResponse(fileUrl(a.sessionId));
      await save.click();
      assert.equal((await success).status(), 200);
      await editor.waitFor({ state: 'detached' });
      assert.equal(readFileSync(draftPath, 'utf8'), '\uFEFF确认后保存\r\n保留换行\r\n');
      checks.push('editor-conflict-retry-crlf-bom');

      await preview.getByRole('button', { name: '目录' }).click();
      await page.route(fileUrl(a.sessionId) + '?path=approved.txt', route => route.fulfill({
        status: 404, json: { error: { code: 'TEST_MISSING', message: '临时不可读' } },
      }), { times: 1 });
      await page.locator('[data-workspace-entry="approved.txt"]').click();
      await preview.getByRole('alert').waitFor();
      assert.equal(await preview.getByRole('button', { name: '编辑' }).count(), 0);
      assert.ok(!(await preview.textContent())?.includes('确认后保存'));
      await preview.getByRole('button', { name: '重试' }).click();
      await beginEdit();
      assert.equal(await editor.inputValue(), 'explicit approval only\n');
      await preview.getByRole('button', { name: '取消编辑' }).click();
      checks.push('failed-preview-isolation-and-retry');

      // Confirm an actual session-wide grant in the isolated second workspace.
      await select(b);
      await submit('write');
      await approveSession.click();
      await grantDialog.waitFor();
      assert.match(await grantDialog.innerText(), /只在本会话生效/);
      assert.match(await grantDialog.innerText(), /整个工具/);
      assert.ok(!existsSync(join(other, 'approved.txt')));
      await confirmRule.click();
      await idle.waitFor();
      assert.equal(readFileSync(join(other, 'approved.txt'), 'utf8'), 'explicit approval only\n');
      const granted = await app.service.getPermissions({ sessionId: b.sessionId });
      assert.equal(granted.sessionRules.length, 1);
      assert.equal(granted.sessionRules[0]?.tool, 'write_file');
      assert.equal(granted.sessionRules[0]?.pattern, undefined);
      assert.equal((await app.service.getPermissions({ sessionId: a.sessionId })).sessionRules.length, 0);
      checks.push('explicit-session-grant');

      const revoke = async (id: string, persistent: boolean) => {
        await page.locator('[data-permission-mode-switcher]').click();
        await page.locator('[data-permission-rules-open]').click();
        const row = page.locator('[data-permission-rule="' + id + '"]');
        await row.waitFor();
        assert.match(await row.innerText(), persistent ? /所有会话/ : /仅本会话/);
        assert.match(await row.innerText(), /write_file/);
        await row.locator('[data-permission-rule-revoke]').click();
        await row.locator('[data-permission-rule-confirm]').click();
        await page.locator('[data-permission-rules-empty]').waitFor();
        await page.locator('[data-permission-rules-close]').click();
      };
      await revoke(granted.sessionRules[0]!.id, false);
      assert.equal((await app.service.getPermissions({ sessionId: b.sessionId })).sessionRules.length, 0);
      await submit('pending');
      await approveRule.click();
      await grantDialog.waitFor();
      assert.ok(!existsSync(join(other, 'blocked.txt')), 'revocation must restore approval for subsequent writes');
      await confirmRule.click();
      await idle.waitFor();
      assert.equal(readFileSync(join(other, 'blocked.txt'), 'utf8'), 'explicit approval only\n');
      const persistent = (await app.service.getPermissions({ sessionId: a.sessionId })).persistentRules;
      assert.equal(persistent.length, 1);
      await select(a);
      await revoke(persistent[0]!.id, true);
      assert.equal((await app.service.getPermissions({ sessionId: b.sessionId })).persistentRules.length, 0);
      await submit('pending');
      await approval.waitFor();
      await stop.click();
      await idle.waitFor();
      assert.ok(!existsSync(join(workspace, 'blocked.txt')));
      checks.push('revoke-session-and-persistent-rules');

      // B contains two separately authorized write runs. Reopen it from a
      // journal snapshot to exercise the same links after live state is gone.
      await select(b);
      await page.reload();
      await page.waitForFunction(title => document.title.startsWith(title), b.title!);
      const inlineRestore = page.locator('[data-turn-rewind]');
      await inlineRestore.nth(1).waitFor();
      assert.equal(await inlineRestore.count(), 2);
      const checkpointUrl = origin + '/api/sessions/' + b.sessionId + '/checkpoints/';
      const firstId = await inlineRestore.first().getAttribute('data-turn-rewind');
      const secondId = await inlineRestore.last().getAttribute('data-turn-rewind');
      assert.ok(firstId && secondId && firstId !== secondId);
      const firstRestore = checkpointUrl + firstId + '/restore';
      const secondRestore = checkpointUrl + secondId + '/restore';
      const firstPath = join(other, 'approved.txt');
      const laterPath = join(other, 'blocked.txt');
      const paths = page.locator('[data-restore-path]');
      const cancelRestore = async () => {
        await grantDialog.getByRole('button', { name: '取消', exact: true }).click();
        await grantDialog.waitFor({ state: 'detached' });
      };
      const verifyPaths = async (...expected: string[]) => {
        await page.locator('[data-restore-preview]').waitFor();
        assert.deepEqual(await paths.allTextContents(), expected);
      };
      const rewindButton = page.locator('[data-confirm-rewind]');
      const alsoConversation = page.locator('[data-restore-conversation]');
      const restoreError = page.locator('[data-restore-error]');
      if (!(await workbench.isVisible())) await page.locator('[data-workbench-toggle]').click();
      await page.locator('[data-workbench-tab="checkpoints"]').click();
      const firstStage = page.locator('[data-checkpoint-stage="' + firstId + '"]');
      await firstStage.getByRole('button', { name: /恢复整轮/ }).click();
      await verifyPaths('approved.txt', 'blocked.txt');
      await cancelRestore();
      const oneFile = firstStage.getByRole('button', { name: '恢复', exact: true });
      await oneFile.click();
      await verifyPaths('approved.txt');
      await cancelRestore();
      checks.push('durable-restore-scope-and-single-file');

      await inlineRestore.first().click();
      await verifyPaths('approved.txt', 'blocked.txt');
      await alsoConversation.check();
      await app.service.submit({ sessionId: b.sessionId, requestId: 'review-stale', text: 'review-stale' });
      await restoreError.waitFor();
      assert.equal(await rewindButton.count(), 0, 'an advanced cursor must invalidate the displayed restore');
      await cancelRestore();
      await idle.waitFor();
      assert.ok(existsSync(firstPath) && existsSync(laterPath));
      checks.push('restore-invalidated-during-review');

      // Delay the request itself after the explicit click. No amount of UI
      // guarding can catch this race without service-side cursor validation.
      await inlineRestore.first().click();
      await verifyPaths('approved.txt', 'blocked.txt');
      await alsoConversation.check();
      const before = await app.service.getSession({ sessionId: b.sessionId });
      const blocked = deferred();
      await page.route(firstRestore, async route => {
        await blocked.promise;
        await route.continue();
      }, { times: 1 });
      const sentRestore = page.waitForRequest(firstRestore);
      const delayedRestore = page.waitForResponse(firstRestore);
      try {
        await rewindButton.click();
        const payload = (await sentRestore).postDataJSON();
        assert.equal(payload.expectedLastSeq, before.lastSeq);
        assert.equal(payload.messageCount, 0);
        assert.equal(payload.rewindConversation, true);
        assert.deepEqual(payload.expectedFiles.map((item: { relPath: string }) => item.relPath), ['approved.txt', 'blocked.txt']);
        assert.equal(await rewindButton.isEnabled(), false);
        assert.equal(await alsoConversation.isEnabled(), false);
        await page.keyboard.press('Escape');
        await page.keyboard.press('Control+Comma');
        assert.equal(await grantDialog.isVisible(), true, 'in-flight restore must retain its owner');
        await app.service.submit({ sessionId: b.sessionId, requestId: 'race', text: 'race' });
        await page.getByText('完成 race', { exact: true }).first().waitFor();
        await idle.waitFor();
      } finally { blocked.resolve(); }
      const refused = await delayedRestore;
      assert.equal(refused.status(), 409);
      assert.equal((await refused.json()).error.code, 'CHECKPOINT_HISTORY_CHANGED');
      await cancelRestore();
      assert.equal((await app.service.listSessions()).length, 2);
      assert.ok(existsSync(firstPath) && existsSync(laterPath));
      checks.push('restore-stale-in-flight-rejected');

      writeFileSync(firstPath, 'external draft one\n');
      await oneFile.click();
      await verifyPaths('approved.txt');
      const detected = page.waitForResponse(firstRestore);
      await grantDialog.getByRole('button', { name: '确认恢复' }).click();
      assert.equal((await detected).status(), 409);
      const override = page.locator('[data-checkpoint-force-restore]');
      await override.waitFor();
      assert.equal(await override.isEnabled(), false);
      await page.locator('[data-restore-confirm-overwrite]').check();
      writeFileSync(firstPath, 'external draft two\n');
      const changedAgain = page.waitForResponse(firstRestore);
      await override.click();
      const staleFile = await changedAgain;
      assert.equal(staleFile.status(), 409);
      assert.equal((await staleFile.json()).error.code, 'CHECKPOINT_FILES_CHANGED');
      await restoreError.waitFor();
      assert.equal(await override.count(), 0);
      assert.equal(readFileSync(firstPath, 'utf8'), 'external draft two\n');
      await cancelRestore();
      checks.push('stale-force-preserves-new-external-edit');

      // Pick the second write. The first file must stay intact even with
      // external changes, and the branch must stop before the second prompt.
      const source = await app.service.getSession({ sessionId: b.sessionId });
      const cut = source.messages.findIndex(m => m.role === 'user' && m.content === 'pending');
      assert.ok(cut > 0);
      await inlineRestore.last().click();
      await verifyPaths('blocked.txt');
      await alsoConversation.check();
      const forked = page.waitForResponse(secondRestore);
      await rewindButton.click();
      const restored = await forked;
      assert.equal(restored.status(), 200);
      assert.equal(restored.request().postDataJSON().messageCount, cut);
      const receipt = await restored.json();
      assert.deepEqual(receipt.restored, ['blocked.txt']);
      const branch = await app.service.getSession({ sessionId: receipt.rewoundSession.sessionId });
      assert.deepEqual(branch.messages, source.messages.slice(0, cut));
      assert.deepEqual((await app.service.getSession({ sessionId: b.sessionId })).messages, source.messages);
      assert.equal(readFileSync(firstPath, 'utf8'), 'external draft two\n');
      assert.equal(existsSync(laterPath), false);
      await page.locator('[data-branch-switcher]').waitFor();
      await grantDialog.waitFor({ state: 'detached' });
      assert.equal(await inlineRestore.count(), 0, 'the new branch must not inherit source restore links');
      checks.push('restore-real-branch-boundary');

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
