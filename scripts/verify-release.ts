/** Local release acceptance: real application/SQLite/tools, controlled provider only. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type Page } from 'playwright';
import { createApplication } from '../apps/server/src/application.ts';
import { createDshBackend } from '../apps/server/src/dsh/index.ts';

const root = resolve(import.meta.dirname, '..');
const output = join(root, 'output', 'v0.1.0');
mkdirSync(output, { recursive: true });
const directory = mkdtempSync(join(output, 'verification-'));
const workspace = join(directory, 'workspace');
const secondWorkspace = join(directory, 'workspace-two');
mkdirSync(workspace); mkdirSync(secondWorkspace);
const dataDir = join(directory, 'data');
const checks: Record<string, boolean> = {};
const errors: string[] = [];
const consoleErrors: string[] = [];
const externalRequests = new Set<string>();
const create = (demo: boolean) => createApplication({
  dataDir, workspace, webRoot: join(root, 'apps/web'), demo, environment: {},
  backendFactory: service => createDshBackend(service, { approvalTransport: 'waterfall' }),
});
let application = await create(true);
let address = await application.listen(0);
console.log('release: application listening');
const browser = await chromium.launch({ channel: 'chrome', headless: true });
console.log('release: browser launched');
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
await context.route('**/*', async route => {
  const url = new URL(route.request().url());
  if (url.origin !== new URL(address).origin) {
    externalRequests.add(url.origin); await route.abort(); return;
  }
  await route.continue();
});
const page = await context.newPage();
console.log('release: page ready');
page.on('pageerror', error => errors.push(error.message));
page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
page.setDefaultTimeout(15_000);

async function until(test: () => boolean | Promise<boolean>, name: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await test()) return;
    await delay(50);
  }
  throw new Error('Timed out: ' + name);
}

async function send(text: string): Promise<void> {
  const editor = page.locator('[contenteditable="true"][role="textbox"]').first();
  await editor.waitFor({ state: 'visible' });
  await editor.fill(text); await editor.press('Enter');
}

async function openSession(title: string): Promise<void> {
  const record = (await application.service.listSessions()).find(item => item.title === title);
  assert.ok(record, 'Known test session exists: ' + title);
  const row = page.locator('[data-row-key="session:' + record.sessionId + '"]');
  if (!await row.isVisible()) await page.getByRole('treeitem', { name: new RegExp('^' + basename(record.cwd) + '(?:\\s|$)') }).click();
  await row.click();
  await until(async () => (await row.getAttribute('aria-selected')) === 'true', 'active native session: ' + title);
}

async function createNativeSession(cwd: string, title: string) {
  const before = new Set((await application.service.listSessions()).map(item => item.sessionId));
  await page.getByRole('button', { name: '新建会话…', exact: true }).click();
  await page.locator('[data-helm-new-cwd]').fill(cwd);
  await page.locator('[data-helm-new-title]').fill(title);
  await page.getByRole('button', { name: '创建会话', exact: true }).click();
  await page.getByRole('button', { name: '创建会话', exact: true }).waitFor({ state: 'hidden' });
  const created = (await application.service.listSessions()).find(item => !before.has(item.sessionId) && item.cwd === cwd);
  assert.ok(created, 'A session was created through the native UI.');
  return created;
}

async function clickNativeDecision(decision: 'allow' | 'reject'): Promise<void> {
  const card = page.locator('[data-approval-key]');
  await card.waitFor({ state: 'visible' });
  await card.getByRole('button', { name: decision === 'allow' ? '允许一次' : '拒绝', exact: true }).click();
}

async function stop(): Promise<void> {
  await page.getByRole('button', { name: '停止', exact: true }).click();
}

async function openSettings(target: Page): Promise<void> {
  await target.getByRole('button', { name: '设置', exact: true }).click();
  await target.getByRole('button', { name: 'HelmHarness 模型', exact: true }).click();
}

const evidence: Record<string, unknown> = {
  startedAt: new Date().toISOString(),
  commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
  scope: 'Native DSH approval/settings with real service, Runtime, SQLite and local tools; controlled demo provider, zero real model requests.',
  directory, checks,
};

try {
  assert.equal(application.service.info().demo, true);
  await page.goto(address);
  console.log('release: native shell loaded');
  const first = await createNativeSession(workspace, '原生审批验收');
  console.log('release: session created through UI');
  const view = () => application.service.getSession({ sessionId: first.sessionId });
  await send('WRITE approved.txt\nApproved through the native DSH card.');
  await until(async () => (await view()).approvals.length === 1, 'first approval');
  console.log('release: durable approval pending');
  await page.locator('[data-approval-key]').waitFor({ state: 'visible' });
  assert.equal(existsSync(join(workspace, 'approved.txt')), false);
  assert.match(await page.locator('[data-approval-key]').innerText(), /approved\.txt/);
  assert.match(await page.locator('[data-approval-key]').innerText(), /Approved through the native DSH card\./);
  await page.screenshot({ path: join(directory, 'approval-pending.png') });
  await page.reload();
  await page.locator('[data-approval-key]').waitFor({ state: 'visible' });
  assert.equal(existsSync(join(workspace, 'approved.txt')), false);
  await clickNativeDecision('allow');
  await until(async () => (await view()).activity.kind === 'idle', 'approved run complete');
  assert.equal(readFileSync(join(workspace, 'approved.txt'), 'utf8'), 'Approved through the native DSH card.');
  checks.nativeApprovalAndReload = true;
  console.log('release: native approval and reload passed');

  await send('WRITE rejected.txt\nMust never be written.');
  await until(async () => (await view()).approvals.length === 1, 'second pending approval');
  await createNativeSession(secondWorkspace, '第二工作目录');
  await send('WRITE second.txt\nSecond session only.');
  await until(async () => (await page.locator('[data-approval-key]').innerText()).includes('second.txt'), 'second session approval identity');
  await clickNativeDecision('allow');
  await until(() => existsSync(join(secondWorkspace, 'second.txt')), 'second session write');
  assert.equal(existsSync(join(workspace, 'rejected.txt')), false);
  assert.equal((await view()).approvals.length, 1);
  await openSession('原生审批验收');
  await clickNativeDecision('reject');
  await until(async () => (await view()).activity.kind === 'idle', 'rejected run complete');
  assert.equal(existsSync(join(workspace, 'rejected.txt')), false);
  checks.rejectionAndSessionIdentity = true;

  await send('WRITE cancelled.txt\nMust remain absent.');
  await page.locator('[data-approval-key]').waitFor({ state: 'visible' });
  await stop();
  await until(async () => (await view()).activity.kind === 'idle', 'cancel pending approval');
  assert.equal(existsSync(join(workspace, 'cancelled.txt')), false);
  checks.cancelPendingApproval = true;

  await send('SLOW 请验证停止后仍保留已经生成的内容。');
  await page.getByText(/正在生成…/).first().waitFor({ state: 'visible' });
  await stop();
  await until(async () => (await view()).activity.kind === 'idle', 'cancel streaming');
  await page.reload();
  await page.getByText(/正在生成…/).first().waitFor({ state: 'visible' });
  checks.cancelledTextSurvivesReload = true;

  await page.getByRole('button', { name: '压缩', exact: true }).click();
  await until(async () => (await application.service.events({ sessionId: first.sessionId })).some(record =>
    record.event.type === 'compaction.completed' || record.event.type === 'compaction.skipped'), 'compaction result');
  checks.compactionControl = true;
  await page.screenshot({ path: join(directory, 'native-chat.png') });

  await openSettings(page);
  await page.getByLabel(/^API key/).fill('v010-fixture-not-a-real-provider-key');
  await page.getByLabel('Max output tokens', { exact: true }).fill('512');
  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  await until(() => application.service.settings().hasApiKey, 'saved fixture key');
  await until(async () => (await page.getByLabel(/^API key/).inputValue()) === '', 'cleared key input after save');
  assert.equal((await page.locator('body').innerText()).includes('v010-fixture-not-a-real-provider-key'), false);
  assert.equal(application.service.settings().provider.maxOutputTokens, 512);
  await page.screenshot({ path: join(directory, 'native-settings.png') });
  await page.getByRole('button', { name: '清除密钥', exact: true }).click();
  await until(() => !application.service.settings().hasApiKey, 'cleared fixture key');
  checks.settingsSaveAndClear = true;
  await page.setViewportSize({ width: 390, height: 844 });
  const width = await page.evaluate(() => ({ viewport: innerWidth, content: document.documentElement.scrollWidth }));
  assert.ok(width.content <= width.viewport);
  await page.getByRole('button', { name: '保存设置', exact: true }).waitFor({ state: 'visible' });
  await page.screenshot({ path: join(directory, 'native-settings-390.png') });
  checks.narrowLayout = true;
  assert.equal(await page.getByRole('button', { name: 'Harness 控制', exact: true }).count(), 0);
  checks.noDuplicateOverlay = true;

  await page.close(); await application.close();
  application = await create(false); address = await application.listen(0);
  assert.equal(application.service.info().configured, false);
  assert.equal(application.service.settings().provider.maxOutputTokens, 512);
  const cleanPage = await context.newPage();
  await cleanPage.goto(address); await openSettings(cleanPage);
  assert.equal(await cleanPage.getByLabel(/^API key/).inputValue(), '');
  checks.settingsSurviveRestart = true;
  assert.deepEqual(errors, []); assert.deepEqual([...externalRequests], []);
  evidence.status = 'passed'; evidence.javascriptErrors = errors; evidence.externalRequests = [...externalRequests];
} catch (error) {
  evidence.status = 'failed'; evidence.failure = error instanceof Error ? error.message : 'Release verification failed.';
  console.error(evidence.failure);
  process.exitCode = 1;
  if (!page.isClosed()) await page.screenshot({ path: join(directory, 'failure.png'), timeout: 5_000 }).catch(() => {});
  if (!page.isClosed()) writeFileSync(join(directory, 'failure-tree.yml'), await page.locator('body').ariaSnapshot({ timeout: 5_000 }).catch(() => 'Snapshot unavailable.'));
  writeFileSync(join(directory, 'evidence.json'), JSON.stringify({ ...evidence, consoleErrors, javascriptErrors: errors }, null, 2) + '\n');
} finally {
  console.log('release: closing owned test resources');
  try { await context.tracing.stop({ path: join(directory, 'trace.zip') }); }
  finally { try { await browser.close(); } finally { await application.close(); } }
  evidence.finishedAt = new Date().toISOString();
  evidence.consoleErrors = consoleErrors;
  evidence.javascriptErrors = errors;
  writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n');
  console.log(JSON.stringify({ status: evidence.status, checks, evidence: join(directory, 'evidence.json') }));
}
