import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import type { Provider, ProviderEvent } from '../../packages/runtime/src/index.ts';
import { createApplication } from '../../apps/server/src/application.ts';
import { createDshBackend } from '../../apps/server/src/dsh/index.ts';

const webRoot = resolve(process.argv[2] ?? 'apps/web');
const out = resolve('output/execution-workflows', 'ui-' + new Date().toISOString().replaceAll(':', '-'));
mkdirSync(out, { recursive: true });
const temp = mkdtempSync(join(tmpdir(), 'helm-workflow-ui-'));
const workspace = join(temp, 'repo'); mkdirSync(workspace);
const git = (...args: string[]) => execFileSync('git', args, { cwd: workspace, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
git('init', '-q'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
writeFileSync(join(workspace, 'sample.txt'), 'committed'); git('add', '.'); git('commit', '-qm', 'baseline');
writeFileSync(join(workspace, 'sample.txt'), 'changed for review');
let release = () => {};
const gate = new Promise<void>(resolve => { release = resolve; });
let requests = 0;
const provider: Provider = { id: 'controlled-workflow-ui', async *stream(request, { signal }): AsyncIterable<ProviderEvent> {
  requests++;
  const last = request.messages.at(-1);
  if (last?.role === 'user' && last.content === 'hold for correction') {
    yield { type: 'content', delta: '正在执行原计划。' };
    await Promise.race([gate, new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }))]);
  }
  const toolCalls = last?.role === 'user' && last.content === 'JS proof' ? [{ id: 'ui-js-' + requests, name: 'run_code', argumentsJson: JSON.stringify({ code: "const r = await tools.read_file({path:'sample.txt'}); return r.content;" }) }] : [];
  yield { type: 'turn', usage: null, message: { role: 'assistant', content: toolCalls.length ? '' : last?.content.includes('Review the following') ? '审查完成：此受控验证不作实际代码质量判断。' : '已按当前要求完成。', reasoning: '', toolCalls, finishReason: toolCalls.length ? 'tool_calls' : 'stop' } };
} };
const app = await createApplication({ dataDir: join(out, 'data'), worktreeRoot: join(out, 'worktrees'), workspace, webRoot, demo: true, environment: {},
  providerFactory: () => provider, backendFactory: service => createDshBackend(service, { approvalTransport: 'waterfall' }) });
const url = await app.listen(0);
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors: string[] = [];
page.on('pageerror', error => errors.push(error.message));
page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
const checks: Record<string, boolean> = {};
const post = async (path: string, data: unknown) => {
  const result = await fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
  assert(result.ok, path + ': ' + await result.clone().text()); return result.json();
};
async function idle(id: string) {
  await page.waitForFunction(async id => (await (await fetch('/api/sessions/' + id)).json()).activity.kind === 'idle', id);
}
async function openSession(id: string) {
  await page.locator('[data-row-key="session:' + id + '"]').waitFor({ timeout: 20_000 });
  await page.locator('[data-row-key="session:' + id + '"]').click();
  await page.locator('[data-helm-workflows]').waitFor();
}
async function openPanel() { await page.locator('[data-helm-workflows]').click(); await page.locator('[data-helm-workflow-panel]').waitFor(); }
async function screenshot(name: string) { await page.screenshot({ path: join(out, name + '.png'), fullPage: true }); }
try {
  const session = await app.service.createSession({ title: '执行与开发验收' });
  await app.service.submit({ sessionId: session.sessionId, requestId: 'initial', text: '准备开始' });
  await page.goto(url, { waitUntil: 'load' }); await openSession(session.sessionId); await idle(session.sessionId);
  await openPanel();
  await page.getByText('命令执行：工作区可写 · 网络关闭', { exact: true }).waitFor();
  await screenshot('workflow-wide'); checks.realShellAndPolicy = true;
  await page.getByRole('button', { name: '关闭', exact: true }).last().click();
  await app.service.submit({ sessionId: session.sessionId, requestId: 'hold', text: 'hold for correction' });
  await openPanel(); await page.locator('[data-helm-correction]').waitFor();
  await page.locator('[data-helm-correction]').fill('停止原来的方向，只解释当前结果。');
  await page.locator('[data-helm-steer]').click(); await page.getByRole('status').filter({ hasText: '已接收' }).waitFor();
  await screenshot('steering-accepted'); release(); await idle(session.sessionId);
  const messages = (await app.service.getSession({ sessionId: session.sessionId })).messages;
  assert(messages.some(message => message.role === 'user' && message.content === '停止原来的方向，只解释当前结果。'));
  checks.steerSameRun = true;
  await page.getByRole('button', { name: '关闭', exact: true }).last().click();
  await app.service.submit({ sessionId: session.sessionId, requestId: 'js', text: 'JS proof' }); await idle(session.sessionId);
  await page.getByText(/已完成，用时/).last().click();
  console.log('TOOLS_VIEW ' + await page.locator('body').innerText());
  await page.getByText('run_code', { exact: true }).first().waitFor({ timeout: 5000 });
  await page.getByText('read_file', { exact: true }).first().waitFor();
  checks.childCallsVisible = true;
  await openPanel();
  await page.locator('[data-helm-fork]').click();
  await page.locator('[data-helm-workflow-panel]').waitFor({ state: 'detached' });
  const forks = (await app.service.listSessions()).filter(record => record.sessionId !== session.sessionId);
  assert(forks.length === 1 && forks[0]?.cwd !== workspace);
  assert.equal(readFileSync(join(forks[0]!.cwd, 'sample.txt'), 'utf8'), 'committed');
  assert.equal(readFileSync(join(workspace, 'sample.txt'), 'utf8'), 'changed for review'); checks.forkWorktree = true;
  await openSession(session.sessionId); await openPanel();
  await page.locator('[data-helm-review]').click(); await page.locator('[data-helm-workflow-panel]').waitFor({ state: 'detached' });
  const reviews = [];
  for (const record of await app.service.listSessions()) if ((await app.service.getWorkflow({ sessionId: record.sessionId })).profile.kind === 'review') reviews.push(record);
  assert.equal(reviews.length, 1);
  await idle(reviews[0]!.sessionId); await openPanel(); await page.getByText('只读代码审查', { exact: true }).first().waitFor();
  assert.equal(await page.locator('[data-helm-review]').count(), 0);
  await screenshot('review-readonly'); checks.reviewModeVisible = true;
  await page.getByRole('button', { name: '关闭', exact: true }).last().click();
  await page.setViewportSize({ width: 390, height: 844 });
  await openPanel(); await screenshot('workflow-narrow');
  const panel = page.locator('[data-helm-workflow-panel]');
  assert(await panel.evaluate(element => element.scrollWidth <= element.clientWidth + 1));
  checks.narrowReadable = true;
  await page.reload();
  // A narrow shell may initially hide the rail; the selected session is restored by the native UI.
  await page.locator('[data-helm-workflows]').waitFor({ timeout: 20_000 });
  await openPanel(); await page.getByText('只读代码审查', { exact: true }).first().waitFor();
  checks.reloadKeepsReview = true;
  assert.deepEqual(errors, []);
  writeFileSync(join(out, 'evidence.json'), JSON.stringify({ checks, errors, requests, url, workspace, webRoot, sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), dirty: true }, null, 2));
  console.log(JSON.stringify({ status: 'passed', out, checks, url }));
  if (process.env.HELMHARNESS_KEEP_VERIFICATION === '1') {
    console.log('WORKFLOW_PREVIEW_READY ' + url);
    await new Promise<void>(resolve => process.once('SIGTERM', resolve));
  }
} catch (error) { await screenshot('failure'); writeFileSync(join(out, 'failure.txt'), String(error)); throw error; }
finally { release(); await browser.close(); await app.close(); }
