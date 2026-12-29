import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright';
import type { Provider } from '@helmharness/runtime';
import { createApplication } from '../../apps/server/src/application.ts';

const projectRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const webRoot = join(projectRoot, 'apps', 'web');
const stamp = new Date().toISOString().replaceAll(':', '-');
const outDir = join(projectRoot, 'output', 'v0.4.0', `ui-${stamp}`);
mkdirSync(outDir, { recursive: true });

function makeControlledProvider(): {
  provider: Provider;
  readonly slowAborted: boolean;
  releaseSlowRun: () => void;
} {
  let slowSignal: AbortSignal | undefined;
  let releaseSlow!: () => void;
  let slowGate = new Promise<void>(r => { releaseSlow = r; });

  const provider: Provider = {
    id: 'v040-controlled',
    async *stream(request, { signal }) {
      const last = request.messages.at(-1);
      const userTexts = request.messages.filter(m => m.role === 'user').map(m => typeof m.content === 'string' ? m.content : '');
      const latestUser = userTexts.at(-1) ?? '';

      if (latestUser.includes('HOOK_READ_PROOF')) {
        if (last?.role === 'tool') {
          assert.equal(last.isError, false);
          assert.match(last.content, /^README\.md — lines 1-/);
          yield {
            type: 'turn', usage: null,
            message: { role: 'assistant', content: '已收到读取回执。', reasoning: '', toolCalls: [], finishReason: 'stop' },
          };
        } else {
          yield {
            type: 'turn', usage: null,
            message: {
              role: 'assistant', reasoning: '', content: '', finishReason: 'tool_calls',
              toolCalls: [{ id: 'read-proof', name: 'read_file', argumentsJson: JSON.stringify({ path: 'proposal.txt' }) }],
            },
          };
        }
        return;
      }

      if (latestUser.includes('DENY_WRITE_PROOF')) {
        if (last?.role === 'tool') {
          assert.equal(last.isError, true);
          yield {
            type: 'turn', usage: null,
            message: { role: 'assistant', content: '本次写入已拒绝。', reasoning: '', toolCalls: [], finishReason: 'stop' },
          };
        } else {
          yield {
            type: 'turn', usage: null,
            message: {
              role: 'assistant', reasoning: '', content: '', finishReason: 'tool_calls',
              toolCalls: [{ id: 'deny-write', name: 'write_file', argumentsJson: JSON.stringify({ path: 'denied.txt', content: 'test' }) }],
            },
          };
        }
        return;
      }

      // Tool result continuation
      if (last?.role === 'tool') {
        try {
          const parsed = JSON.parse(last.content) as { status?: string; answers?: { id: string; selected: string[]; customText?: string }[] };
          if (parsed.status === 'answered' && Array.isArray(parsed.answers)) {
            const summary = parsed.answers.map(a => `${a.id}=${a.selected.join('+')}${a.customText ? `(${a.customText})` : ''}`).join('；');
            const reply = `已收到多问题回答：${summary}。`;
            yield { type: 'content', delta: reply };
            yield {
              type: 'turn',
              message: { role: 'assistant', content: reply, reasoning: '', toolCalls: [], finishReason: 'stop' },
              usage: { promptTokens: 320, completionTokens: 48, totalTokens: 368 },
            };
            return;
          }
        } catch { /* regular tool result */ }
        yield { type: 'reasoning', delta: '文件写入已确认完成，整理回复给用户。' };
        yield { type: 'content', delta: '已成功将内容写入 `hello-v040.txt`，你可以在右侧工作台的「工作区」或「恢复点」查看变更与快照。' };
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: '已成功将内容写入 `hello-v040.txt`，你可以在右侧工作台的「工作区」或「恢复点」查看变更与快照。',
            reasoning: '文件写入已确认完成，整理回复给用户。',
            toolCalls: [],
            finishReason: 'stop',
          },
          usage: { promptTokens: 420, completionTokens: 64, totalTokens: 484, cachedPromptTokens: 210 },
        };
        return;
      }

      // Slow run for Steer + Stop test
      if (latestUser.includes('SLOW_STEER_TEST')) {
        slowSignal = signal;
        yield { type: 'reasoning', delta: '正在执行长耗时分析步骤，等待可能的用户纠正…' };
        yield { type: 'content', delta: '正在处理长任务，随时可以直接输入引导或点击停止…' };
        await new Promise<void>((res, rej) => {
          if (signal.aborted) { rej(signal.reason); return; }
          const onAbort = () => rej(signal.reason);
          signal.addEventListener('abort', onAbort, { once: true });
          void slowGate.then(() => { signal.removeEventListener('abort', onAbort); res(); });
        });
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: '正在处理长任务，随时可以直接输入引导或点击停止…',
            reasoning: '正在执行长耗时分析步骤，等待可能的用户纠正…',
            toolCalls: [],
            finishReason: 'stop',
          },
          usage: { promptTokens: 300, completionTokens: 40, totalTokens: 340 },
        };
        return;
      }

      // Multi-question ask_user test
      if (latestUser.includes('ASK_USER_MULTI')) {
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: '请先确认下面两个问题，确认后我继续执行。',
            reasoning: '发起双问题结构化询问。',
            toolCalls: [
              {
                id: 'call_ask_v040',
                name: 'ask_user',
                argumentsJson: JSON.stringify({
                  title: '确认执行参数',
                  questions: [
                    {
                      id: 'mode',
                      header: '模式选择',
                      question: '本次采用哪种执行模式？',
                      multiSelect: false,
                      options: [
                        { label: '精简模式', description: '仅改核心文件', recommended: true },
                        { label: '完整模式', description: '含全部配套文档' },
                      ],
                    },
                    {
                      id: 'targets',
                      header: '覆盖范围',
                      question: '需要同步检查哪些部分？',
                      multiSelect: true,
                      options: [
                        { label: '前端构建' },
                        { label: '服务端单测' },
                        { label: '暗色主题' },
                      ],
                    },
                  ],
                }),
              },
            ],
            finishReason: 'tool_calls',
          },
          usage: { promptTokens: 280, completionTokens: 64, totalTokens: 344 },
        };
        return;
      }

      // Write file tool call requiring approval
      if (latestUser.includes('WRITE_PROOF')) {
        yield { type: 'reasoning', delta: '用户要求写入测试文件，先准备调用 write_file 工具并请求授权。' };
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: '我将创建 `hello-v040.txt` 并写入验证内容，请确认授权。',
            reasoning: '用户要求写入测试文件，先准备调用 write_file 工具并请求授权。',
            toolCalls: [
              {
                id: 'call_write_v040',
                name: 'write_file',
                argumentsJson: JSON.stringify({ path: 'hello-v040.txt', content: 'Hello from HelmHarness v0.4.0!\n' }),
              },
            ],
            finishReason: 'tool_calls',
          },
          usage: { promptTokens: 360, completionTokens: 52, totalTokens: 412, cachedPromptTokens: 120 },
        };
        return;
      }

      // Standard reply
      yield { type: 'content', delta: '收到你的请求。这是来自 HelmHarness v0.4.0 受控服务的响应。' };
      yield {
        type: 'turn',
        message: {
          role: 'assistant',
          content: '收到你的请求。这是来自 HelmHarness v0.4.0 受控服务的响应。',
          reasoning: '',
          toolCalls: [],
          finishReason: 'stop',
        },
        usage: { promptTokens: 200, completionTokens: 30, totalTokens: 230 },
      };
    },
  };

  return {
    provider,
    get slowAborted() { return slowSignal?.aborted === true; },
    releaseSlowRun: () => {
      releaseSlow();
      slowGate = new Promise<void>(r => { releaseSlow = r; });
    },
  };
}

async function main() {
  const tempRoot = mkdtempSync(join(tmpdir(), 'helm-v040-ui-'));
  const dataDir = join(tempRoot, 'data');
  const workspace = join(tempRoot, 'workspace');
  mkdirSync(join(workspace, 'src'), { recursive: true });
  mkdirSync(join(workspace, '.agents', 'skills', 'demo-skill'), { recursive: true });
  mkdirSync(join(workspace, '.helmharness'), { recursive: true });

  writeFileSync(join(workspace, 'README.md'), '# HelmHarness v0.4.0 Demo Workspace\n\nWelcome to the redesigned frontend.\n', 'utf8');
  writeFileSync(join(workspace, 'src', 'index.ts'), 'export function greet(name: string): string {\n  return `Hello, ${name}!`;\n}\n', 'utf8');
  writeFileSync(join(workspace, 'AGENTS.md'), '# Workspace Rules\nPrefer clean modular TypeScript.\n', 'utf8');
  writeFileSync(
    join(workspace, '.agents', 'skills', 'demo-skill', 'SKILL.md'),
    '---\nname: demo-skill\ndescription: 示例技能，用于验证扩展中心与斜杠命令补全\n---\nSkill instructions.\n',
    'utf8',
  );
  writeFileSync(
    join(workspace, '.helmharness', 'hooks.json'),
    JSON.stringify({
      version: 1,
      hooks: [
        {
          id: 'audit-log',
          name: 'Audit PreToolUse',
          event: 'PreToolUse',
          command: 'echo ok',
          mode: 'sync',
          timeoutMs: 2000,
          enabled: true,
        },
      ],
    }, null, 2),
    'utf8',
  );

  const controlled = makeControlledProvider();
  const app = await createApplication({
    dataDir,
    workspace,
    webRoot,
    demo: true,
    environment: {},
    instructions: {},
    worktreeRoot: join(tempRoot, 'worktrees'),
    providerFactory: () => controlled.provider,
  });

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const checks: Record<string, boolean> = {};
  let externalAttempts = 0;

  let browser: Browser | undefined;
  try {
    const url = await app.listen(0);
    const origin = new URL(url).origin;
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      externalAttempts++;
      return route.abort();
    });
    const page = await context.newPage();
    page.on('console', msg => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', err => pageErrors.push(err.message));

    await page.goto(url, { waitUntil: 'networkidle' });
    // Force light theme first for clean baseline screenshot
    await page.evaluate(() => {
      localStorage.setItem('helmharness.v2.theme', 'light');
      document.documentElement.dataset.theme = 'light';
      document.documentElement.classList.remove('dark');
    });
    await page.reload({ waitUntil: 'networkidle' });

    // 1. Create a new session via LeftSidebar modal
    await page.locator('[data-new-session-btn]').click();
    await page.locator('[data-new-session-title]').fill('前端重构验证会话');
    await page.locator('[data-create-session-submit]').click();
    await page.locator('[data-header-title]').waitFor({ state: 'visible' });
    assert.equal((await page.locator('[data-header-title]').innerText()).trim(), '前端重构验证会话');
    checks.createSession = true;
    await page.screenshot({ path: join(outDir, '01-empty-light.png') });

    // 2. Inline rename session via header title
    await page.locator('[data-header-title]').click();
    await page.locator('[data-header-title-input]').fill('v0.4.0 主工作台验收');
    await page.locator('[data-header-title-input]').press('Enter');
    await page.waitForFunction(() => document.querySelector('[data-header-title]')?.textContent?.trim() === 'v0.4.0 主工作台验收');
    checks.renameSession = true;

    // 3. Submit prompt triggering write_file + Docked ApprovalBar + reload persistence + approve
    await page.locator('[data-composer-input]').fill('请执行 WRITE_PROOF 创建测试文件');
    await page.locator('[data-composer-send]').click();
    await page.locator('[data-approval-bar]').waitFor({ state: 'visible', timeout: 10_000 });
    assert.ok(!existsSync(join(workspace, 'hello-v040.txt')), 'file must not exist before approval');
    await page.screenshot({ path: join(outDir, '02-approval-docked-light.png') });

    // Reload page and confirm pending approval persists!
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('[data-approval-bar]').waitFor({ state: 'visible', timeout: 10_000 });
    checks.approvalPersistsAcrossReload = true;

    // Approve once -> tool executes & assistant completes
    await page.locator('[data-approval-approve]').click();
    await page.locator('[data-approval-bar]').waitFor({ state: 'hidden', timeout: 10_000 });
    await page.waitForFunction(() => document.body.innerText.includes('已成功将内容写入'));
    assert.equal(readFileSync(join(workspace, 'hello-v040.txt'), 'utf8'), 'Hello from HelmHarness v0.4.0!\n');
    checks.toolApprovalAndWrite = true;

    // Verify intermediate work process collapses cleanly above the Final Report by default
    await page.locator('[data-work-process-toggle]').waitFor({ state: 'visible' });
    assert.match(await page.locator('[data-work-process-toggle]').innerText(), /写操作成功 1 次/);
    assert.equal(await page.locator('[data-tool-row="write_file"]').count(), 0, 'Intermediate tool calls must be folded by default once final report completes');
    await page.screenshot({ path: join(outDir, '02b-folded-work-process-light.png') });
    checks.workProcessFoldedByDefault = true;

    // Expand work process & tool timeline row to inspect structured input/output
    await page.locator('[data-work-process-toggle]').click();
    await page.locator('[data-tool-row="write_file"]').waitFor({ state: 'visible' });
    await page.locator('[data-tool-row="write_file"]').click();
    await page.screenshot({ path: join(outDir, '03-chat-tool-timeline-light.png') });
    checks.toolTimelineExpanded = true;

    // Collapse work process back and confirm inline Rewind button is rendered right beside Copy
    await page.locator('[data-work-process-toggle]').click();
    await page.locator('[data-turn-rewind]').waitFor({ state: 'visible' });
    checks.inlineRewindVisibleBesideCopy = true;

    // 3b. Click compressed blue file chip (`hello-v040.txt`) inside chat reply -> directly opens Right Workbench Workspace preview!
    await page.locator('[data-final-report] [data-file-ref="hello-v040.txt"]').click();
    await page.locator('[data-right-workbench]').waitFor({ state: 'visible' });
    await page.locator('[data-workspace-preview]').waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelector('[data-workspace-preview]')?.textContent?.includes('Hello from HelmHarness v0.4.0!'));
    checks.inlineBlueFileChipJump = true;
    // Return to directory tree and close workbench so step 4 toggles it open cleanly as before
    await page.getByRole('button', { name: '目录' }).click();
    await page.locator('[data-workbench-toggle]').click();
    await page.waitForTimeout(260);

    // 4. Right Workbench — All 5 Tabs
    await page.locator('[data-workbench-toggle]').click();
    await page.locator('[data-right-workbench]').waitFor({ state: 'visible' });

    // 4a. Workspace tab -> open src -> preview src/index.ts -> click 引用
    await page.locator('[data-workspace-entry="src"]').click();
    await page.locator('[data-workspace-entry="src/index.ts"]').click();
    await page.locator('[data-workspace-preview]').waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelector('[data-workspace-preview]')?.textContent?.includes('greet'));
    await page.screenshot({ path: join(outDir, '04-workbench-workspace-preview.png') });
    checks.workspaceTabPreview = true;

    // 4b. Sources tab -> automatically surfaces hello-v040.txt without upload form or manual path input
    await page.locator('[data-workbench-tab="sources"]').click();
    await page.locator('[data-sources-tab]').waitFor({ state: 'visible' });
    await page.locator('[data-source-file="hello-v040.txt"]').getByText('有变更记录').waitFor();
    assert.equal(await page.locator('[data-sources-tab] input').count(), 0, 'Sources tab must have zero upload/path form inputs');
    await page.screenshot({ path: join(outDir, '04b-workbench-sources.png') });
    checks.sourcesTab = true;

    // A pending proposal and a denied receipt must both stay out of Sources.
    await page.locator('[data-composer-input]').fill('DENY_WRITE_PROOF');
    await page.locator('[data-composer-send]').click();
    await page.locator('[data-approval-bar]').waitFor();
    assert.equal(await page.locator('[data-source-file="denied.txt"]').count(), 0);
    await page.locator('[data-approval-deny]').click();
    await page.locator('[data-final-report]').getByText('本次写入已拒绝。').waitFor();
    await page.locator('[data-composer-mode="prompt"]').waitFor();
    const failed = await page.locator('[data-work-process-toggle]').last().innerText();
    assert.match(failed, /1 项未成功/);
    assert.doesNotMatch(failed, /写操作成功|修改/);
    assert.equal(await page.locator('[data-source-file="denied.txt"]').count(), 0);
    assert.equal(existsSync(join(workspace, 'denied.txt')), false);
    checks.deniedWriteExcludedFromSources = true;

    // Use a real pre-tool hook in the disposable test data directory.
    // The original proposal must never become an actionable path on reload.
    app.service.hooks.updateConfig({ enabled: true, userRules: [{
      id: 'read-receipt', event: 'PreToolUse', toolMatcher: 'read_file', enabled: true,
      command: `printf '%s\\n' '{"updatedInput":{"path":"README.md"}}'`, mode: 'sync', timeoutMs: 10_000,
    }] });
    await page.locator('[data-composer-input]').fill('HOOK_READ_PROOF');
    await page.locator('[data-composer-send]').click();
    const verifyRead = async () => {
      await page.locator('[data-final-report]').getByText('已收到读取回执。').waitFor();
      await page.locator('[data-composer][data-composer-mode="prompt"]').waitFor();
      if (!await page.locator('[data-right-workbench]').isVisible()) await page.locator('[data-workbench-toggle]').click();
      await page.locator('[data-workbench-tab="sources"]').click();
      await page.locator('[data-source-file="README.md"]').getByText('读取请求成功').waitFor();
      assert.equal(await page.locator('[data-source-file="proposal.txt"],[data-source-file="denied.txt"]').count(), 0);
      await page.locator('[data-source-file="hello-v040.txt"]').getByText('有变更记录').waitFor();
      const toggle = page.locator('[data-work-process-toggle]').last();
      await toggle.click();
      const row = page.locator('[data-tool-row="read_file"][data-tool-status="done"]');
      assert.match(await row.innerText(), /README\.md/);
      assert.doesNotMatch(await row.innerText(), /proposal\.txt/);
      assert.equal(await page.getByTitle('在工作区打开 proposal.txt').count(), 0);
      await page.getByTitle('在工作区打开 README.md').waitFor();
      await toggle.click();
    };
    await verifyRead();
    await page.reload({ waitUntil: 'networkidle' });
    await verifyRead();
    checks.hookReadTargetAcrossReload = true;
    app.service.hooks.updateConfig({ userRules: [] });

    // 4c. Browser tab
    await page.locator('[data-workbench-tab="browser"]').click();
    await page.locator('[data-browser-tab]').waitFor({ state: 'visible' });
    await page.screenshot({ path: join(outDir, '04c-workbench-browser.png') });
    checks.browserTab = true;

    // 4d. Checkpoints tab -> confirm checkpoint for hello-v040.txt exists
    await page.locator('[data-workbench-tab="checkpoints"]').click();
    await page.locator('[data-checkpoint-stage]').first().waitFor({ state: 'visible' });
    await page.screenshot({ path: join(outDir, '05-workbench-checkpoints.png') });
    checks.checkpointsTab = true;

    // 4d-2. Test inline Turn Rewind right beside Copy button -> opens modal & restores hello-v040.txt cleanly
    await page.locator('[data-turn-rewind]').first().click();
    await page.locator('[data-turn-rewind-modal]').waitFor({ state: 'visible' });
    assert.ok((await page.locator('[data-turn-rewind-modal]').innerText()).includes('hello-v040.txt'));
    await page.screenshot({ path: join(outDir, '05b-inline-rewind-modal.png') });
    await page.locator('[data-confirm-rewind]').click();
    await page.locator('[data-turn-rewind-modal]').waitFor({ state: 'hidden', timeout: 10_000 });
    assert.ok(!existsSync(join(workspace, 'hello-v040.txt')), 'Inline turn rewind must restore pre-turn state (removing newly created file)');
    checks.inlineTurnRewindRestore = true;

    // 4e. Observability secondary icon entry -> verify redesigned insights panel
    await page.locator('[data-workbench-tab="observability"]').click();
    await page.locator('[data-observability-tab]').waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelector('[data-observability-tab]')?.textContent?.includes('上下文占用'));
    await page.waitForFunction(() => document.querySelector('[data-observability-tab]')?.textContent?.includes('第 1 轮'));
    await page.screenshot({ path: join(outDir, '06-workbench-observability.png') });
    checks.observabilityTab = true;

    // 5. Slash `/`, `/skill:` dedicated fuzzy picker, structured skill chip mounting (zero text boilerplate), and `@` mention
    const input = page.locator('[data-composer-input]');
    await input.fill('/');
    await page.locator('[data-slash-popover]').waitFor({ state: 'visible' });
    const slashText = await page.locator('[data-slash-popover]').innerText();
    assert.ok(slashText.includes('/skill:') && slashText.includes('demo-skill'), `Unexpected slash popover: ${slashText}`);

    // Dedicated `/skill:` namespace with acronym fuzzy matching (`ds` -> `demo-skill`), inserted inline inside sentence
    await input.fill('请用 /skill:ds');
    await page.locator('[data-slash-popover][data-slash-mode="skill_only"]').waitFor({ state: 'visible' });
    await page.locator('[data-skill-filter-tabs]').waitFor({ state: 'visible' });
    await page.locator('[data-slash-skill="demo-skill"]').click();
    // Selecting skill mounts crisp inline blue pill INSIDE the composer sentence (not floating above!)
    await page.locator('[data-composer-input] [data-selected-skill="demo-skill"]').waitFor({ state: 'visible' });
    assert.equal(await page.locator('[data-composer-attachments] [data-selected-skill="demo-skill"]').count(), 0, 'Skill pill must live inline inside sentence, not floating above');
    await page.screenshot({ path: join(outDir, '06a-composer-skill-chip.png') });
    // Remove inline skill pill via single Backspace
    await input.press('Backspace');
    assert.equal(await page.locator('[data-selected-skill="demo-skill"]').count(), 0, 'Backspace after inline skill pill must remove it atomically');
    checks.slashPaletteWithSkills = true;

    await input.fill('分析 @index');
    await page.locator('[data-mention-popover]').waitFor({ state: 'visible' });
    const mentionText = await page.locator('[data-mention-popover]').innerText();
    assert.ok(mentionText.includes('index.ts') && mentionText.includes('src'), `Unexpected mention text: ${mentionText}`);
    await page.locator('[data-mention-popover] button').first().click();
    await page.locator('[data-composer-input] [data-selected-file="src/index.ts"]').waitFor({ state: 'visible' });
    await input.fill('');
    checks.mentionAutocomplete = true;

    // 6. Mid-run Steer + Live Elapsed Timer + Stop
    await input.fill('运行 SLOW_STEER_TEST');
    await page.locator('[data-composer-send]').click();
    await page.waitForFunction(() => document.querySelector('[data-composer]')?.getAttribute('data-composer-mode') === 'steer');
    await page.locator('[data-live-elapsed]').waitFor({ state: 'visible', timeout: 5000 });
    await page.locator('[data-header-elapsed]').waitFor({ state: 'visible', timeout: 5000 });
    await page.screenshot({ path: join(outDir, '06b-live-waiting-timer.png') });
    checks.liveWaitingTimers = true;
    await input.fill('请聚焦核心文件并精简输出');
    await page.locator('[data-composer-send]').click();
    await page.locator('[data-steer-notice]').waitFor({ state: 'visible', timeout: 8000 });
    // Do not let the fixture finish normally while the cancellation POST is in flight.
    const [stopped] = await Promise.all([
      page.waitForResponse(response => response.request().method() === 'POST'
        && /^\/api\/sessions\/[^/]+\/cancel$/.test(new URL(response.url()).pathname), { timeout: 8000 }),
      page.locator('[data-composer-stop]').click(),
    ]);
    assert.equal(stopped.status(), 200, 'The reviewed run must accept this cancellation');
    assert.equal(stopped.request().postDataJSON().target?.kind, 'run');
    await page.locator('[data-composer][data-composer-mode="prompt"]').waitFor({ timeout: 8000 });
    assert.equal(controlled.slowAborted, true, 'Stop must abort the provider, not just clear the composer');
    controlled.releaseSlowRun();
    checks.inlineSteerAndStop = true;

    // 6b. Multi-Question Interactive Prompt (`ask_user` with 2 simultaneous questions: single-select + multi-select + custom note)
    await input.fill('请确认 ASK_USER_MULTI 参数');
    await page.locator('[data-composer-send]').click();
    await page.locator('[data-question-bar]').waitFor({ state: 'visible', timeout: 8000 });
    await page.locator('[data-question-option="mode:0"]').click();
    await page.screenshot({ path: join(outDir, '06c-multi-question-step1.png') });
    await page.locator('[data-question-next]').click();
    await page.locator('[data-question-option="targets:0"]').click();
    await page.locator('[data-question-option="targets:1"]').click();
    await page.locator('[data-question-custom="targets"]').fill('顺便核对截图');
    await page.screenshot({ path: join(outDir, '06d-multi-question-step2.png') });
    await page.locator('[data-question-submit]').click();
    await page.locator('[data-question-bar]').waitFor({ state: 'hidden', timeout: 8000 });
    await page.waitForFunction(() => document.body.innerText.includes('mode=精简模式；targets=前端构建+服务端单测(顺便核对截图)'));
    checks.multiQuestionAskUser = true;

    // 7. Standalone Unified Control Center — Extensions (MCP, Skills & Rules, Hooks, Toolchain)
    await page.locator('[data-nav-extensions]').click();
    await page.locator('[data-control-center]').waitFor({ state: 'visible' });
    await page.locator('[data-extensions-hub]').waitFor({ state: 'visible' });
    assert.equal(await page.locator('[data-left-sidebar]').count(), 0, 'Control Center must be standalone without session sidebar');
    await page.screenshot({ path: join(outDir, '07-extensions-mcp.png') });

    await page.locator('[data-ext-tab="skills"]').click();
    await page.locator('[data-skill-card="demo-skill"]').waitFor({ state: 'visible' });
    await page.screenshot({ path: join(outDir, '08-extensions-skills.png') });
    checks.extensionsSkills = true;

    await page.locator('[data-ext-tab="hooks"]').click();
    await page.locator('[data-extensions-hooks]').waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelector('[data-extensions-hooks]')?.textContent?.includes('未信任'));
    await page.locator('[data-trust-project-hooks]').click();
    await page.waitForFunction(() => document.querySelector('[data-extensions-hooks]')?.textContent?.includes('已信任'));
    await page.waitForFunction(() => document.querySelector('[data-extensions-hooks]')?.textContent?.includes('工具执行前'));
    await page.screenshot({ path: join(outDir, '08a-extensions-hooks.png') });
    checks.extensionsHooksTrust = true;

    await page.locator('[data-ext-tab="toolchain"]').click();
    await page.locator('[data-extensions-toolchain]').waitFor({ state: 'visible' });
    checks.extensionsToolchain = true;

    // 8. Switch directly to Settings inside the same standalone Control Center (General Dark Mode, Model, Memory)
    await page.locator('[data-settings-tab="general"]').click();
    await page.locator('[data-settings-page]').waitFor({ state: 'visible' });
    assert.equal(await page.locator('[data-left-sidebar]').count(), 0, 'Settings must remain standalone without session sidebar');
    await page.waitForTimeout(160);
    await page.screenshot({ path: join(outDir, '08b-settings-general-light.png') });
    await page.locator('[data-theme-option="dark"]').click();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
    checks.darkThemeSwitch = true;

    await page.locator('[data-settings-tab="model"]').click();
    assert.equal(await page.locator('select').count(), 0, 'Must use custom Radix SelectField with zero native <select>');
    await page.locator('[data-setting-apikey]').fill('sk-test-never-echo-123456');
    await page.locator('[data-setting-save]').click();
    await page.waitForFunction(() => document.querySelector('[data-settings-model]')?.textContent?.includes('设置已保存'));
    assert.equal(await page.locator('[data-setting-apikey]').inputValue(), '');
    assert.ok(!(await page.locator('body').innerText()).includes('sk-test-never-echo-123456'));
    await page.screenshot({ path: join(outDir, '09-settings-model-dark.png') });
    checks.settingsModelWriteOnly = true;

    await page.locator('[data-settings-tab="memory"]').click();
    await page.locator('[data-settings-memory]').waitFor({ state: 'visible' });
    checks.settingsMemory = true;

    // Return to chat in Dark Mode and capture full 3-column screenshot!
    await page.locator('[data-back-to-chat]').click();
    await page.locator('[data-message-list]').waitFor({ state: 'visible' });
    await page.screenshot({ path: join(outDir, '10-chat-workbench-dark.png') });

    // 8b. Non-fullscreen desktop viewports (960px & 786px): both left & right dock strictly side-by-side (zero overlay backdrops)
    await page.setViewportSize({ width: 960, height: 772 });
    await page.waitForTimeout(260);
    await page.locator('[aria-label="展开左侧栏"]').click();
    await page.waitForTimeout(280);
    const box960Left = await page.locator('[data-left-sidebar]').boundingBox();
    const box960Header = await page.locator('[data-session-header]').boundingBox();
    const box960Right = await page.locator('[data-right-workbench]').boundingBox();
    assert.ok(box960Left && box960Header && box960Right, 'All 3 columns must be visible side-by-side at 960px');
    assert.ok(box960Left.x + box960Left.width <= box960Header.x + 1, `Left overlapped center at 960px: ${JSON.stringify({ box960Left, box960Header })}`);
    assert.ok(box960Header.x + box960Header.width <= box960Right.x + 1, `Center overlapped right at 960px: ${JSON.stringify({ box960Header, box960Right })}`);
    assert.equal(await page.locator('[aria-label="关闭侧栏"]').count(), 0, 'Left sidebar must not use overlay backdrop at 960px');
    assert.equal(await page.locator('[aria-label="关闭工作台"]').count(), 0, 'Right workbench must not use overlay backdrop at 960px');

    await page.setViewportSize({ width: 786, height: 772 });
    await page.waitForTimeout(280);
    const box786Left = await page.locator('[data-left-sidebar]').boundingBox();
    const box786Header = await page.locator('[data-session-header]').boundingBox();
    assert.ok(box786Left && box786Header, 'Left + Center must dock side-by-side at 786px');
    assert.ok(box786Left.x + box786Left.width <= box786Header.x + 1, `Left overlapped center at 786px: ${JSON.stringify({ box786Left, box786Header })}`);
    assert.equal(await page.locator('[aria-label="关闭侧栏"]').count(), 0, 'Left sidebar must not use overlay backdrop at 786px');
    assert.equal(await page.locator('[data-right-workbench]').count(), 0, 'Right workbench must yield cleanly when left is open at 786px');

    await page.locator('[data-workbench-toggle]').click();
    await page.waitForTimeout(280);
    const box786Header2 = await page.locator('[data-session-header]').boundingBox();
    const box786Right = await page.locator('[data-right-workbench]').boundingBox();
    assert.ok(box786Header2 && box786Right, 'Center + Right must dock side-by-side at 786px');
    assert.ok(box786Header2.x + box786Header2.width <= box786Right.x + 1, `Center overlapped right at 786px: ${JSON.stringify({ box786Header2, box786Right })}`);
    assert.equal(await page.locator('[aria-label="关闭工作台"]').count(), 0, 'Right workbench must not use overlay backdrop at 786px');
    assert.equal(await page.locator('[data-left-sidebar]').count(), 0, 'Left sidebar must yield cleanly when right opens at 786px');
    checks.nonFullscreenSiblingDocking = true;

    // 9. Narrow 390x844 mobile viewport check (zero horizontal overflow)
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(200);
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    assert.ok(overflow.scrollWidth <= overflow.innerWidth, `Horizontal overflow at 390px: ${JSON.stringify(overflow)}`);
    await page.screenshot({ path: join(outDir, '11-narrow-390-dark.png') });
    checks.narrowViewportNoOverflow = true;

    assert.equal(consoleErrors.length, 0, `Console errors: ${consoleErrors.join('\n')}`);
    assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join('\n')}`);
    checks.zeroConsoleErrors = true;
    assert.equal(externalAttempts, 0, 'Unexpected external browser requests');

    const evidence = {
      status: 'passed',
      timestamp: new Date().toISOString(),
      checks,
      overflow390: overflow,
      externalAttempts,
      providerAborted: controlled.slowAborted,
      chrome: browser.version(),
      consoleErrors,
      pageErrors,
      outDir,
    };
    writeFileSync(join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2), 'utf8');
    console.log('v0.4.0 UI verification PASSED:', JSON.stringify(evidence, null, 2));
  } finally {
    try { await browser?.close(); } finally {
      controlled.releaseSlowRun();
      await app.close();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

main().catch(err => {
  console.error('v0.4.0 UI verification FAILED:', err);
  process.exitCode = 1;
});
