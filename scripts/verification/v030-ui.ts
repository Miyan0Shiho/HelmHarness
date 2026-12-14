import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import type { Provider, ProviderEvent } from '../../packages/runtime/src/index.ts';
import { createApplication } from '../../apps/server/src/application.ts';
import { createDshBackend } from '../../apps/server/src/dsh/index.ts';

const webRoot = resolve(process.argv[2] ?? 'apps/web');
const out = resolve('output/v0.3.0', 'ui-' + new Date().toISOString().replaceAll(':', '-'));
mkdirSync(out, { recursive: true });
const temp = mkdtempSync(join(tmpdir(), 'helm-v030-ui-'));
const workspace = join(temp, 'repo');
mkdirSync(workspace, { recursive: true });

// Init git repo with an uncommitted user edit for M4 UI verification
const git = (...args: string[]) => execFileSync('git', args, {
  cwd: workspace,
  env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
});
git('init', '-q');
git('config', 'user.name', 'Fixture');
git('config', 'user.email', 'fixture@example.invalid');
writeFileSync(join(workspace, 'notes.md'), 'committed-note\n', 'utf8');
git('add', '.');
git('commit', '-qm', 'init');
writeFileSync(join(workspace, 'notes.md'), 'user-uncommitted-note\n', 'utf8');

// Seed an untrusted project hooks file so M2 UI displays SHA-256 & trust controls
mkdirSync(join(workspace, '.helmharness'), { recursive: true });
writeFileSync(join(workspace, '.helmharness', 'hooks.json'), JSON.stringify({
  version: 1,
  hooks: [{ id: 'ui-proj-hook', event: 'UserPromptSubmit', command: 'echo ok', mode: 'sync', timeoutMs: 3000, enabled: true }],
}, null, 2), 'utf8');

let step = 0;
const provider: Provider = {
  id: 'controlled-v030-ui',
  async *stream(): AsyncIterable<ProviderEvent> {
    step += 1;
    if (step === 1) {
      yield {
        type: 'turn',
        message: {
          role: 'assistant',
          content: '',
          reasoning: 'Edit notes.md and generate a previewable PDF.',
          toolCalls: [
            { id: 'v3-edit', name: 'write_file', argumentsJson: JSON.stringify({ path: 'notes.md', content: 'agent-revised-note\n' }) },
            {
              id: 'v3-pdf',
              name: 'doc_generate',
              argumentsJson: JSON.stringify({
                format: 'pdf',
                outputPath: 'deliverables/v030-report.pdf',
                title: 'v0.3.0 UI Report PDF',
                changeSummary: 'Generated during v0.3.0 real-Chrome UI verification',
                spec: { title: 'v0.3.0 Report', paragraphs: ['Verified in real Chrome UI.'] },
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        usage: { promptTokens: 420, completionTokens: 60, totalTokens: 480, cachedPromptTokens: 210, cacheMissPromptTokens: 210 },
      };
      return;
    }
    yield {
      type: 'turn',
      message: { role: 'assistant', content: 'v0.3.0 UI run completed.', reasoning: '', toolCalls: [], finishReason: 'stop' },
      usage: null,
    };
  },
};

const app = await createApplication({
  dataDir: join(out, 'data'),
  worktreeRoot: join(out, 'worktrees'),
  workspace,
  webRoot,
  demo: true,
  environment: {},
  providerFactory: () => provider,
  backendFactory: service => createDshBackend(service, { approvalTransport: 'waterfall' }),
});
const url = await app.listen(0);
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors: string[] = [];
page.on('pageerror', err => errors.push('pageerror: ' + err.message));
page.on('console', msg => { if (msg.type() === 'error') errors.push('console: ' + msg.text()); });

const checks: Record<string, boolean> = {};
async function screenshot(name: string) {
  await page.screenshot({ path: join(out, name + '.png'), fullPage: true, animations: 'disabled' });
}
async function waitIdleAndApprove(sessionId: string) {
  const approved = new Set<string>();
  for (let i = 0; i < 400; i += 1) {
    const view = await app.service.getSession({ sessionId });
    for (const req of view.approvals) {
      if (!approved.has(req.approvalId)) {
        approved.add(req.approvalId);
        await app.service.approve({ approvalId: req.approvalId, decision: 'approve' });
      }
    }
    if (view.activity.kind === 'idle') return;
    await new Promise(r => setTimeout(r, 40));
  }
  throw new Error('Timed out waiting for idle');
}

try {
  const session = await app.service.createSession({ title: 'v0.3.0 验收会话' });
  await app.service.submit({ sessionId: session.sessionId, requestId: 'v3-r1', text: 'Run v0.3.0 UI verification turn.' });
  await waitIdleAndApprove(session.sessionId);

  await page.goto(url, { waitUntil: 'load' });
  await page.locator('[data-row-key="session:' + session.sessionId + '"]').waitFor({ timeout: 20_000 });
  await page.locator('[data-row-key="session:' + session.sessionId + '"]').click();
  await page.locator('[data-helm-observability]').waitFor({ timeout: 10_000 });

  // 1. M5 Observability modal
  await page.locator('[data-helm-observability]').click();
  await page.locator('[data-helm-observability-panel]').waitFor();
  await page.locator('[data-helm-obs-summary]').getByText(/模型调用 2/).waitFor();
  await page.locator('[data-helm-obs-run]').getByText('提供方实测').waitFor();
  await page.locator('[data-helm-obs-run]').getByText('本地估算').waitFor();
  await page.locator('[data-helm-obs-memory]').getByText(/不推断模型采纳/).waitFor();
  await screenshot('m5-observability');
  checks.m5ObservabilityUi = true;
  await page.getByRole('button', { name: '关闭', exact: true }).last().click();

  // 2. M3 Files & Artifacts modal (workspace ref + rendered PDF preview PNG decode!)
  await page.locator('[data-helm-files]').click();
  await page.locator('[data-helm-files-panel]').waitFor();
  await page.locator('[data-helm-files-panel] input[placeholder*="工作区相对路径"]').fill('notes.md');
  await page.getByRole('button', { name: '引用工作区文件' }).click();
  await page.locator('[data-helm-files-list]').getByText('notes.md', { exact: true }).waitFor();
  await page.locator('[data-helm-artifacts-list]').getByText('v0.3.0 UI Report PDF').waitFor();
  await page.locator('[data-helm-artifacts-list]').getByRole('button', { name: '预览' }).click();
  const previewImg = page.locator('[data-helm-artifact-preview] img').first();
  await previewImg.waitFor();
  const decoded = await previewImg.evaluate(img => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0);
  assert.equal(decoded, true, 'Rendered PDF preview image must decode with naturalWidth > 0');
  await screenshot('m3-files-artifacts-preview');
  checks.m3FilesAndPreviewUi = true;
  await page.getByRole('button', { name: '关闭', exact: true }).last().click();

  // 3. M4 Checkpoints modal (inspect diff, restore single file -> verify uncommitted restored, then external edit conflict!)
  await page.locator('[data-helm-checkpoints]').click();
  await page.locator('[data-helm-checkpoints-panel]').waitFor();
  await page.locator('[data-helm-checkpoints-panel]').getByText('notes.md', { exact: true }).first().waitFor();
  await page.locator('[data-helm-checkpoints-panel]').getByText(/-user-uncommitted-note/).waitFor();
  await screenshot('m4-checkpoints-diff');
  await page.locator('[data-helm-checkpoints-panel]').getByRole('button', { name: '恢复此文件' }).first().click();
  await page.getByRole('status').filter({ hasText: '已恢复 1 个文件' }).waitFor();
  assert.equal(readFileSync(join(workspace, 'notes.md'), 'utf8'), 'user-uncommitted-note\n');
  // External edit triggers conflict warning on restore
  writeFileSync(join(workspace, 'notes.md'), 'external-ui-edit\n', 'utf8');
  await page.locator('[data-helm-checkpoints-panel]').getByRole('button', { name: '恢复此文件' }).first().click();
  await page.getByRole('alert').filter({ hasText: /External modifications detected/ }).waitFor();
  assert.equal(readFileSync(join(workspace, 'notes.md'), 'utf8'), 'external-ui-edit\n');
  await screenshot('m4-checkpoints-conflict');
  checks.m4CheckpointsUi = true;
  await page.getByRole('button', { name: '关闭', exact: true }).last().click();

  // 4. M1 Memory & M2 Hooks native settings pages
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '长期记忆', exact: true }).click();
  await page.getByRole('heading', { name: '长期记忆' }).waitFor({ timeout: 10_000 });
  await screenshot('m1-memory-settings');
  checks.m1MemorySettingsUi = true;

  await page.getByRole('button', { name: 'Hooks 生命周期', exact: true }).click();
  await page.locator('[data-helm-hooks-settings]').waitFor({ timeout: 10_000 });
  await page.locator('[data-helm-hooks-project]').getByText('未信任（不执行）').waitFor();
  await screenshot('m2-hooks-settings');
  checks.m2HooksSettingsUi = true;

  const unexpectedErrors = errors.filter(e => !e.includes('status of 409 (Conflict)'));
  assert.equal(unexpectedErrors.length, 0, 'Unexpected browser errors: ' + unexpectedErrors.join('; '));
  checks.zeroBrowserErrors = true;
  writeFileSync(join(out, 'evidence.json'), JSON.stringify({ checks, errors: unexpectedErrors, expectedConflictConsoleCount: errors.length - unexpectedErrors.length }, null, 2) + '\n', 'utf8');
  console.log('v0.3.0 UI verification passed:', JSON.stringify(checks));
  console.log('Evidence directory:', out);
} finally {
  await browser.close();
  await app.close();
  rmSync(temp, { recursive: true, force: true });
}
