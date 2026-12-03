/** Local release acceptance: real application/SQLite/tools, controlled provider only. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type Page } from 'playwright';
import type { Provider, ProviderRequest } from '../packages/runtime/src/index.ts';
import { createApplication } from '../apps/server/src/application.ts';
import { createDemoProvider } from '../apps/server/src/demo-provider.ts';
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
const streamCursors: number[] = [];
const providerRequests: ProviderRequest[] = [];
let holdSummary = false;
let releaseSummary: (() => void) | undefined;
const demoProvider = createDemoProvider();
const controlledProvider: Provider = {
  id: demoProvider.id,
  async *stream(request, options) {
    providerRequests.push(request);
    if (holdSummary && /compact, factual summary/.test(request.instructions)) {
      await new Promise<void>((accept, reject) => {
        const finish = () => {
          options.signal.removeEventListener('abort', abort);
          releaseSummary = undefined;
          accept();
        };
        const abort = () => {
          options.signal.removeEventListener('abort', abort);
          releaseSummary = undefined;
          reject(options.signal.reason);
        };
        releaseSummary = finish;
        options.signal.addEventListener('abort', abort, { once: true });
        if (options.signal.aborted) abort();
      });
    }
    yield* demoProvider.stream(request, options);
  },
};
const create = (demo: boolean) => createApplication({
  dataDir, workspace, webRoot: join(root, 'apps/web'), demo, environment: {},
  ...(demo ? { providerFactory: () => controlledProvider } : {}),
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
let activePage = page;
console.log('release: page ready');
page.on('pageerror', error => errors.push(error.message));
page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
page.on('request', request => {
  const url = new URL(request.url());
  if (/\/api\/sessions\/[^/]+\/stream$/.test(url.pathname)) streamCursors.push(Number(url.searchParams.get('after')));
});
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
  const approvedContent = 'Approved through the native DSH card.\n' + Array.from({ length: 35 }, (_, index) =>
    `第${index + 1}行：批准前核对完整文件内容，长文本需要独立滚动，并保持批准和拒绝按钮可达。`).join('\n');
  await send('WRITE approved.txt\n' + approvedContent);
  await until(async () => (await view()).approvals.length === 1, 'first approval');
  console.log('release: durable approval pending');
  await page.locator('[data-approval-key]').waitFor({ state: 'visible' });
  assert.equal(existsSync(join(workspace, 'approved.txt')), false);
  assert.match(await page.locator('[data-approval-key]').innerText(), /approved\.txt/);
  assert.match(await page.locator('[data-approval-key]').innerText(), /Approved through the native DSH card\./);
  const detail = page.locator('[data-helm-approval-detail]');
  await detail.waitFor({ state: 'visible' });
  assert.ok((await detail.innerText()).includes(approvedContent));
  await page.screenshot({ path: join(directory, 'approval-pending.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  const sidebarToggle = page.locator('[data-sidebar-toggle]:visible');
  if (await sidebarToggle.count() > 0) await sidebarToggle.first().click();
  await detail.scrollIntoViewIfNeeded();
  await page.locator('[data-approval-key]').getByRole('button', { name: '允许一次', exact: true }).click({ trial: true });
  await page.screenshot({ path: join(directory, 'approval-pending-390.png') });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.locator('[data-approval-key]').getByRole('button', { name: '允许一次', exact: true }).waitFor({ state: 'visible' });
  checks.longApprovalAt390 = true;
  await page.setViewportSize({ width: 1280, height: 900 });
  const sidebarOpener = page.locator('[data-sidebar-opener]:visible');
  if (await sidebarOpener.count() > 0) await sidebarOpener.first().click();
  await page.reload();
  await page.locator('[data-approval-key]').waitFor({ state: 'visible' });
  await detail.waitFor({ state: 'visible' });
  assert.equal(existsSync(join(workspace, 'approved.txt')), false);
  await clickNativeDecision('allow');
  await until(async () => (await view()).activity.kind === 'idle', 'approved run complete');
  assert.equal(readFileSync(join(workspace, 'approved.txt'), 'utf8'), approvedContent);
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

  async function sendCompleted(text: string): Promise<void> {
    await send(text);
    await until(async () => {
      const current = await view();
      return current.messages.some(message => message.role === 'user' && message.content === text)
        && current.activity.kind === 'idle';
    }, 'new message persisted and completed');
  }
  const historyText = '请保留工作区、工具结果与审批决定，并在摘要后继续当前任务。'.repeat(28);
  await sendCompleted('历史准备一：' + historyText);
  await sendCompleted('历史准备二：' + historyText);
  holdSummary = true;
  const beforeCompaction = await view();
  await page.getByRole('button', { name: '压缩', exact: true }).click();
  await until(() => releaseSummary !== undefined, 'summary provider entered');
  await page.getByRole('button', { name: '压缩中…', exact: true }).waitFor({ state: 'visible' });
  assert.equal(await page.getByText('压缩已完成', { exact: true }).count(), 0);
  assert.equal((await view()).activity.kind, 'compaction');
  await page.screenshot({ path: join(directory, 'compaction-running.png') });
  assert.ok(releaseSummary); releaseSummary();
  await until(async () => (await view()).checkpoint !== null && (await view()).activity.kind === 'idle', 'durable checkpoint');
  await page.getByText('压缩已完成', { exact: true }).waitFor({ state: 'visible' });
  const compacted = await view();
  assert.deepEqual(compacted.messages, beforeCompaction.messages);
  assert.ok(compacted.checkpoint);
  assert.ok(compacted.checkpoint.estimatedTokensAfter < compacted.checkpoint.estimatedTokensBefore);
  checks.compactionCompleted = true;
  await sendCompleted('摘要后继续：确认仍然保留当前目标。');
  const continuationRequest = providerRequests.at(-1);
  assert.ok(continuationRequest?.messages.some(message => message.role === 'system'
    && message.content.includes(compacted.checkpoint?.summary ?? 'missing')));
  checks.continuationUsesCheckpoint = true;
  await sendCompleted('停止压缩准备：' + historyText);
  const beforeStop = await view();
  await page.getByRole('button', { name: '压缩', exact: true }).click();
  await until(() => releaseSummary !== undefined, 'second summary entered');
  await page.getByRole('button', { name: '压缩中…', exact: true }).waitFor({ state: 'visible' });
  await stop();
  await page.getByText('已停止压缩，原历史已保留', { exact: true }).waitFor({ state: 'visible' });
  const stopped = await view();
  assert.equal(stopped.activity.kind, 'idle');
  assert.deepEqual(stopped.checkpoint, beforeStop.checkpoint);
  assert.deepEqual(stopped.messages, beforeStop.messages);
  checks.compactionStoppedPreservesHistory = true;
  await page.screenshot({ path: join(directory, 'compaction-stopped.png') });
  const previousStreams = streamCursors.length;
  await page.reload();
  await page.getByRole('button', { name: '压缩', exact: true }).waitFor({ state: 'visible' });
  await until(() => streamCursors.length > previousStreams, 'cursor stream reopened');
  assert.ok((streamCursors.at(-1) ?? 0) >= stopped.lastSeq);
  assert.equal(await page.getByText(/^(压缩已完成|已停止压缩，原历史已保留)$/).count(), 0);
  checks.noHistoricalCompactionNotice = true;
  evidence.compaction = { checkpoint: compacted.checkpoint, messagesBefore: beforeCompaction.messages.length,
    messagesAfter: compacted.messages.length, stoppedCheckpoint: stopped.checkpoint?.checkpointId,
    lastSeq: stopped.lastSeq, streamCursors };
  await page.screenshot({ path: join(directory, 'native-chat.png') });

  await openSettings(page);
  await page.getByLabel(/^API key/).fill('v010-fixture-not-a-real-provider-key');
  await page.locator('[data-helm-setting-output]').fill('512');
  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  await until(() => application.service.settings().hasApiKey, 'saved fixture key');
  await until(async () => (await page.getByLabel(/^API key/).inputValue()) === '', 'cleared key input after save');
  assert.equal((await page.locator('body').innerText()).includes('v010-fixture-not-a-real-provider-key'), false);
  assert.equal(application.service.settings().provider.maxOutputTokens, 512);
  await page.screenshot({ path: join(directory, 'native-settings.png') });
  await page.locator('[data-helm-setting-origin]').fill('https://v010-fixture.invalid/v1');
  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  await until(() => !application.service.settings().hasApiKey, 'origin-bound key cleared');
  await until(async () => /密钥已清除|重新.*(密钥|API key)/.test(await page.locator('[data-helm-settings]').innerText()), 'origin key reset notice');
  checks.originChangeExplained = true;
  await page.getByLabel(/^API key/).fill('v010-fixture-replacement-key');
  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  await until(() => application.service.settings().hasApiKey, 'replacement fixture key saved');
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
  activePage = cleanPage;
  cleanPage.setDefaultTimeout(15_000);
  await cleanPage.setViewportSize({ width: 390, height: 844 });
  cleanPage.on('pageerror', error => errors.push(error.message));
  cleanPage.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  await cleanPage.goto(address);
  const configure = cleanPage.locator('[data-helm-narrow-settings]').getByRole('button');
  await configure.waitFor({ state: 'visible' });
  await cleanPage.screenshot({ path: join(directory, 'unconfigured-390.png') });
  checks.unconfiguredAt390 = true;
  await configure.click();
  await cleanPage.locator('[data-helm-settings]').waitFor({ state: 'visible' });
  assert.equal(await cleanPage.getByLabel(/^API key/).inputValue(), '');
  checks.settingsSurviveRestart = true;
  assert.deepEqual(errors, []); assert.deepEqual(consoleErrors, []); assert.deepEqual([...externalRequests], []);
  evidence.status = 'passed'; evidence.javascriptErrors = errors; evidence.externalRequests = [...externalRequests];
} catch (error) {
  evidence.status = 'failed'; evidence.failure = error instanceof Error ? error.message : 'Release verification failed.';
  console.error(evidence.failure);
  process.exitCode = 1;
  if (!activePage.isClosed()) await activePage.screenshot({ path: join(directory, 'failure.png'), timeout: 5_000 }).catch(() => {});
  if (!activePage.isClosed()) writeFileSync(join(directory, 'failure-tree.yml'), await activePage.locator('body').ariaSnapshot({ timeout: 5_000 }).catch(() => 'Snapshot unavailable.'));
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
