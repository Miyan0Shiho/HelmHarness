import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { chromium } from 'playwright';
import type { Provider } from '@helmharness/runtime';
import { createApplication } from '../../apps/server/src/application.ts';
import { sandboxAvailable } from '../../apps/server/src/execution/index.ts';

const projectRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const webRoot = join(projectRoot, 'apps', 'web');
const stamp = new Date().toISOString().replaceAll(':', '-');
const outDir = join(projectRoot, 'output', 'v0.5.0', `ui-${stamp}`);
mkdirSync(outDir, { recursive: true });

function makeTinyPng(): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      c ^= buf[i]!;
      for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const tag = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
    return Buffer.concat([len, tag, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(8, 0);
  ihdr.writeUInt32BE(8, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((8 * 3 + 1) * 8, 120);
  for (let y = 0; y < 8; y += 1) raw[y * (8 * 3 + 1)] = 0;
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

function makeControlledProvider(): Provider {
  return {
    id: 'v050-controlled',
    async *stream(request) {
      const realMessages = request.messages.filter(m => m.role !== 'system');
      const last = realMessages.at(-1);
      const userMsgs = realMessages.filter(m => m.role === 'user');
      const latestUser = userMsgs.at(-1);
      const latestText = typeof latestUser?.content === 'string' ? latestUser.content : '';
      const hasImageBlock = Boolean(latestUser?.contentBlocks?.some(b => b.type === 'image'));

      if (last?.role === 'tool') {
        const reply = `工具执行完毕：${last.content.slice(0, 80)}`;
        yield { type: 'reasoning', delta: '工具已执行，汇总结果。' };
        yield { type: 'content', delta: reply };
        yield {
          type: 'turn',
          message: { role: 'assistant', content: reply, reasoning: '工具已执行，汇总结果。', toolCalls: [], finishReason: 'stop' },
          usage: { promptTokens: 480, completionTokens: 64, totalTokens: 544, cachedPromptTokens: 240, reasoningTokens: 24 },
        };
        return;
      }

      if (latestText.includes('WRITE_FIRST')) {
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: '准备写入 first.txt',
            reasoning: '请求 write_file 授权。',
            toolCalls: [{ id: 'call_w1', name: 'write_file', argumentsJson: JSON.stringify({ path: 'first.txt', content: 'first-content\n' }) }],
            finishReason: 'tool_calls',
          },
          usage: { promptTokens: 300, completionTokens: 40, totalTokens: 340 },
        };
        return;
      }

      if (latestText.includes('WRITE_SECOND')) {
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: '准备写入 second.txt',
            reasoning: '本会话已放行 write_file，直接执行。',
            toolCalls: [{ id: 'call_w2', name: 'write_file', argumentsJson: JSON.stringify({ path: 'second.txt', content: 'second-content\n' }) }],
            finishReason: 'tool_calls',
          },
          usage: { promptTokens: 320, completionTokens: 40, totalTokens: 360 },
        };
        return;
      }

      if (latestText === 'WRITE_README') {
        yield {
          type: 'turn',
          message: {
            role: 'assistant', content: '准备更新 README.md', reasoning: '使用已确认的写入工具。',
            toolCalls: [{ id: 'call_w3', name: 'write_file', argumentsJson: JSON.stringify({
              path: 'README.md', content: 'mutated-by-write-file\n',
            }) }],
            finishReason: 'tool_calls',
          },
          usage: { promptTokens: 340, completionTokens: 40, totalTokens: 380 },
        };
        return;
      }

      if (latestText.includes('SHELL_MUTATE')) {
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: '准备执行 shell 修改 README.md',
            reasoning: '测试 Shadow-Git 捕获 shell 文件修改。',
            toolCalls: [{ id: 'call_sh1', name: 'shell', argumentsJson: JSON.stringify({ command: "printf 'mutated-by-shell\\n' > README.md" }) }],
            finishReason: 'tool_calls',
          },
          usage: { promptTokens: 340, completionTokens: 40, totalTokens: 380 },
        };
        return;
      }

      if (hasImageBlock) {
        const reply = '已收到你上传的多模态图片附件！';
        yield { type: 'content', delta: reply };
        yield {
          type: 'turn',
          message: { role: 'assistant', content: reply, reasoning: '', toolCalls: [], finishReason: 'stop' },
          usage: { promptTokens: 1320, completionTokens: 30, totalTokens: 1350, cachedPromptTokens: 200 },
        };
        return;
      }

      const reply = `回复（v0.5.0）：${latestText}`;
      yield { type: 'content', delta: reply };
      yield {
        type: 'turn',
        message: { role: 'assistant', content: reply, reasoning: '', toolCalls: [], finishReason: 'stop' },
        usage: { promptTokens: 240, completionTokens: 32, totalTokens: 272, cachedPromptTokens: 120 },
      };
    },
  };
}

async function main() {
  const base = realpathSync(tmpdir());
  const tempRoot = mkdtempSync(join(base, 'helm-v050-ui-'));
  const dataDir = join(tempRoot, 'data');
  const workspace = join(tempRoot, 'workspace');
  const samplePngPath = join(tempRoot, 'sample.png');
  mkdirSync(join(workspace, 'src'), { recursive: true });
  writeFileSync(samplePngPath, makeTinyPng());
  writeFileSync(join(workspace, 'README.md'), 'original-readme-v050\n', 'utf8');
  writeFileSync(join(workspace, 'src', 'index.ts'), 'export function greet(name: string) {\n  return `Hello ${name}`;\n}\n', 'utf8');

  // Initialize git repo for Git Diff mode & worktrees
  execFileSync('git', ['init', '-b', 'main'], { cwd: workspace, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workspace, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workspace, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: workspace, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: workspace, stdio: 'ignore' });

  const app = await createApplication({
    dataDir,
    workspace,
    webRoot,
    demo: true,
    environment: {},
    instructions: {},
    worktreeRoot: join(tempRoot, 'worktrees'),
    providerFactory: () => makeControlledProvider(),
  });
  const url = await app.listen(0);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const http5xx: string[] = [];
  const conflictUrls: string[] = [];
  const checks: Record<string, boolean> = {};

  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.route('**/*', route => {
      if (new URL(route.request().url()).origin === url) return route.continue();
      pageErrors.push('Unexpected external request from controlled UI.');
      return route.abort();
    });
    page.on('console', msg => {
      if (msg.type() === 'error') {
        const text = msg.text();
        // Deliberate 409 CHECKPOINT_CONFLICT provocation logs a standard browser network status line
        if (!text.includes('409 (Conflict)')) consoleErrors.push(text);
      }
    });
    page.on('pageerror', err => pageErrors.push(err.message));
    page.on('response', res => {
      if (res.status() === 409) conflictUrls.push(res.url());
      if (res.status() >= 400) {
        void res.text().then(t => console.error(`[HTTP ${res.status()}] ${res.request().method()} ${res.url()} -> ${t.slice(0, 300)}`)).catch(() => {});
      }
      if (res.status() >= 500) http5xx.push(`${res.status()} ${res.url()}`);
    });

    await page.goto(url, { waitUntil: 'networkidle' });

    // 1. DeepSeek-only Settings: no fake presets, 4-way effort (medium), fastModel, Test Connection button
    await page.locator('[data-nav-settings]').click();
    await page.locator('[data-settings-tab="model"]').click();
    await page.locator('[data-settings-model]').waitFor();
    const modelText = await page.locator('[data-settings-model]').innerText();
    assert.ok(!modelText.includes('OpenRouter') && !modelText.includes('Ollama'), 'Fake presets must be removed');
    await page.locator('[data-deepseek-model-card="deepseek-flash"]').waitFor();
    await page.locator('[data-effort-option="medium"]').click();
    await page.locator('[data-setting-fast-model]').fill('deepseek-chat');
    await page.locator('[data-setting-save]').click();
    await page.locator('[data-settings-model]').getByText('设置已保存').waitFor();
    checks.deepSeekOnlySettings = true;

    // 2. Memory: toggle enabled + add global note + verify persistence
    await page.locator('[data-settings-tab="memory"]').click();
    await page.locator('[data-settings-memory]').waitFor();
    const memToggle = page.getByRole('switch', { name: '启用长期记忆' });
    if ((await memToggle.getAttribute('aria-checked')) !== 'true') {
      await memToggle.click();
    }
    await page.locator('[data-memory-note-input]').fill('v0.5.0 全局偏好：保持简洁中文');
    await page.locator('[data-memory-note-add]').click();
    await page.getByText('v0.5.0 全局偏好：保持简洁中文').waitFor();
    checks.memoryGlobalNote = true;

    // 3. Extensions: MCP add + trust (expectedFingerprint contract!)
    await page.locator('[data-ext-tab="mcp"]').click();
    await page.locator('[data-extensions-mcp]').waitFor();
    await page.locator('[data-mcp-add]').click();
    await page.getByPlaceholder('如 filesystem 或 docs').fill('demo-mcp');
    await page.getByPlaceholder('npx').fill('node');
    await page.getByPlaceholder('-y @modelcontextprotocol/server-filesystem .').fill('-e console.log(1)');
    await page.getByRole('button', { name: '保存' }).click();
    await page.locator('[data-mcp-server="demo-mcp"]').waitFor();
    await page.locator('[data-mcp-trust="demo-mcp"]').click();
    await page.locator('[data-mcp-server="demo-mcp"]').getByText('已信任').waitFor();
    checks.mcpTrustExpectedFingerprint = true;

    // 4. Extensions: Hooks user rule CRUD + Dry-run test
    await page.locator('[data-ext-tab="hooks"]').click();
    await page.locator('[data-extensions-hooks]').waitFor();
    await page.locator('[data-hooks-add-rule]').click();
    await page.locator('[data-hook-rule-name]').fill('v050 试运行规则');
    await page.locator('[data-hook-rule-command]').fill(`printf '{"additionalContext":"v050-hook-ok"}'`);
    await page.locator('[data-hook-save-rule]').click();
    await page.getByText('v050 试运行规则').waitFor();
    await page.locator('[data-hook-test-btn]').first().click();
    const hookResult = page.locator('[data-hook-test-result]');
    await hookResult.waitFor();
    assert.doesNotMatch(await hookResult.innerText(), /^错误：/m, 'Hook execution failed');
    await hookResult.getByText('v050-hook-ok').first().waitFor();
    checks.hooksUserCrudAndDryRun = true;

    // Return to chat & create session
    await page.locator('[data-back-to-chat]').click();
    await page.locator('[data-new-session-btn]').click();
    await page.locator('[data-new-session-title]').fill('v0.5.0 全链路验证会话');
    await page.locator('[data-create-session-submit]').click();
    await page.locator('[data-composer-input]').waitFor();

    // 5. Host capabilities and permission modes + ApprovalBar (`approve_session`)
    const admitted = sandboxAvailable();
    assert.equal(app.service.info().sandboxAvailable, admitted);
    await page.locator('[data-permission-mode-switcher]').click();
    const sandboxMode = page.locator('[data-permission-option="sandbox-auto"]');
    await sandboxMode.waitFor();
    assert.equal(await sandboxMode.isEnabled(), admitted);
    if (!admitted) assert.match(await sandboxMode.innerText(), /无法运行 Shell 命令或启动后台进程/u);
    await page.locator('[data-permission-option="auto-edit"]').click();
    await page.locator('[data-permission-mode="auto-edit"]').waitFor();
    // Switch back to ask so write_file prompts with 4-tier buttons
    await page.locator('[data-permission-mode-switcher]').click();
    await page.locator('[data-permission-option="ask"]').click();
    await page.locator('[data-permission-mode="ask"]').waitFor();

    await page.locator('[data-composer-input]').fill('WRITE_FIRST');
    await page.locator('[data-composer-send]').click();
    await page.locator('[data-approval-bar]').waitFor();
    await page.locator('[data-approval-approve-session]').waitFor();
    await page.locator('[data-approval-approve-rule]').waitFor();
    await page.locator('[data-approval-approve-session]').click();
    const scope = page.locator('[data-approval-rule-scope="tool"]');
    await scope.waitFor();
    assert.match(await scope.innerText(), /write_file/);
    assert.match(await scope.innerText(), /整个工具/);
    assert.equal(existsSync(join(workspace, 'first.txt')), false);
    await page.locator('[data-approval-rule-confirm]').click();
    const promptReady = page.locator('[data-composer-mode="prompt"]');
    await page.locator('[data-final-report]').getByText(/工具执行完毕.*first\.txt/).waitFor({ timeout: 15_000 });
    await promptReady.waitFor();
    assert.equal(readFileSync(join(workspace, 'first.txt'), 'utf8'), 'first-content\n');

    // Second write_file must auto-approve without showing ApprovalBar!
    await page.locator('[data-composer-input]').fill('WRITE_SECOND');
    await page.locator('[data-composer-send]').click();
    await page.locator('[data-final-report]').getByText(/工具执行完毕.*second\.txt/).waitFor({ timeout: 15_000 });
    await promptReady.waitFor();
    assert.equal(await page.locator('[data-approval-bar]').count(), 0, 'Session allow rule should auto-approve second write_file');
    assert.equal(readFileSync(join(workspace, 'second.txt'), 'utf8'), 'second-content\n');
    checks.hostPermissionModesAndSessionAllow = true;

    // 6. Shadow-Git Checkpoint captures `shell` file mutation + 409 Force Override Restore
    await page.locator('[data-composer-input]').fill('SHELL_MUTATE');
    await page.locator('[data-composer-send]').click();
    if (admitted) {
      await page.locator('[data-approval-bar]').waitFor();
      await page.locator('[data-approval-approve]').click();
    }
    await page.locator('[data-final-report]').nth(2).waitFor({ timeout: 15_000 });
    await promptReady.waitFor();
    const session = (await app.service.listSessions()).find(s => s.title === 'v0.5.0 全链路验证会话');
    assert.ok(session);
    const view = await app.service.getSession({ sessionId: session.sessionId });
    const shell = view.messages.find(m => m.role === 'tool' && m.toolCallId === 'call_sh1');
    assert.ok(shell?.role === 'tool');
    if (admitted) {
      assert.equal(shell.isError, false);
      assert.equal(readFileSync(join(workspace, 'README.md'), 'utf8'), 'mutated-by-shell\n');
    } else {
      assert.equal(shell.isError, true);
      assert.match(shell.content, /rejected before execution: unknown tool "shell"/u);
      assert.equal(view.approvals.length, 0);
      assert.equal(await page.locator('[data-approval-bar]').count(), 0);
      assert.equal(readFileSync(join(workspace, 'README.md'), 'utf8'), 'original-readme-v050\n');
      assert.equal(await page.locator('[data-conversation-turn]').nth(2).locator('[data-turn-rewind]').count(), 0);
      checks.protectedShellRefusedWithoutSideEffects = true;

      // Still exercise a real nonempty checkpoint and conflict. The explicit
      // write_file grant above covers this tool, and never opens a shell.
      await page.locator('[data-composer-input]').fill('WRITE_README');
      await page.locator('[data-composer-send]').click();
      await page.locator('[data-final-report]').nth(3).waitFor({ timeout: 15_000 });
      await promptReady.waitFor();
      assert.equal(readFileSync(join(workspace, 'README.md'), 'utf8'), 'mutated-by-write-file\n');
    }

    // Open Right Workbench and verify the actual mutation was checkpointed.
    if (await page.locator('[data-right-workbench]').count() === 0) {
      await page.locator('[data-workbench-toggle]').click();
      await page.locator('[data-right-workbench]').waitFor();
    }
    await page.locator('[data-workbench-tab="checkpoints"]').click();
    await page.locator('[data-checkpoints-tab]').getByText('README.md').first().waitFor({ timeout: 10_000 });
    // Externally modify README.md to provoke 409 conflict, then force-override restore!
    writeFileSync(join(workspace, 'README.md'), 'external-conflict-edit\n', 'utf8');
    await page.locator('[data-checkpoint-stage]', { hasText: 'README.md' }).getByRole('button', { name: '恢复整轮' }).click();
    const rejected = page.waitForResponse(response =>
      response.request().method() === 'POST' && response.url().endsWith('/restore'));
    await page.getByRole('button', { name: '确认恢复' }).click();
    const conflict = await rejected;
    assert.equal(conflict.status(), 409);
    assert.equal((await conflict.json()).error.code, 'CHECKPOINT_CONFLICT');
    const override = page.locator('[data-checkpoint-force-restore]');
    await override.waitFor({ timeout: 10_000 });
    assert.equal(readFileSync(join(workspace, 'README.md'), 'utf8'), 'external-conflict-edit\n');
    const restored = page.waitForResponse(response =>
      response.request().method() === 'POST' && response.url().endsWith('/restore'));
    assert.equal(await override.isEnabled(), false, 'a force retry needs its own explicit consent');
    await page.locator('[data-restore-confirm-overwrite]').check();
    await override.click();
    assert.equal((await restored).status(), 200);
    await override.waitFor({ state: 'hidden' });
    assert.equal(readFileSync(join(workspace, 'README.md'), 'utf8'), 'original-readme-v050\n');
    checks[admitted ? 'shadowGitShellCheckpointAndForceRestore' : 'writeFileCheckpointAndForceRestore'] = true;

    // 7. Workspace IDE: Full-Text Grep -> Inline Edit & Save -> Git Diff -> Tasks Tab
    await page.locator('[data-workbench-tab="workspace"]').click();
    await page.locator('[data-workspace-mode="grep"]').click();
    await page.locator('[data-workspace-grep]').fill('greet');
    await page.locator('[data-workspace-grep]').press('Enter');
    await page.locator('[data-workspace-tab]').getByText('src/index.ts').first().click();
    await page.locator('[data-workspace-preview]').waitFor();
    await page.locator('[data-workspace-preview]').getByRole('button', { name: '编辑' }).click();
    const editor = page.locator('[data-workspace-preview] textarea');
    await editor.fill('export function greet(name: string) {\n  return `Hi v0.5.0 ${name}`;\n}\n');
    await page.locator('[data-workspace-preview]').getByRole('button', { name: '保存' }).click();
    await page.getByText('已保存 src/index.ts').first().waitFor();
    assert.ok(readFileSync(join(workspace, 'src', 'index.ts'), 'utf8').includes('Hi v0.5.0'));

    // Return from file preview to workspace explorer to switch to Git Diff mode
    await page.locator('[data-workspace-preview]').getByRole('button', { name: '目录' }).click();
    await page.locator('[data-workspace-mode="git"]').click();
    await page.locator('[data-workspace-tab]').getByText('src/index.ts').first().waitFor({ timeout: 10_000 });
    checks.workspaceGrepInlineSaveAndGitDiff = true;

    await page.locator('[data-workbench-tab="tasks"]').click();
    await page.locator('[data-tasks-tab]').waitFor();
    checks.tasksTerminalTab = true;

    // 8. Multimodal Image Upload + Chip Preview + Sources Tab Thumbnail
    const fileInput = page.locator('[data-composer] input[type="file"]');
    await fileInput.setInputFiles(samplePngPath);
    await page.locator('[data-composer-attachments]').getByText('sample.png').waitFor({ timeout: 10_000 });
    await page.locator('[data-composer-input]').fill('请分析这张图片');
    await page.locator('[data-composer-send]').click();
    await page.getByText('已收到你上传的多模态图片附件').waitFor({ timeout: 10_000 });
    await page.locator('[data-workbench-tab="sources"]').click();
    await page.locator('[data-sources-tab]').getByText('sample.png').waitFor();
    checks.multimodalUploadAndPreview = true;

    // 9. Conversation DAG: Edit & Resend -> Branch Switcher `< 2/2 >` -> Switch Back
    await page.locator('[data-conversation-turn]').first().hover();
    await page.locator('[data-turn-edit]').first().click();
    await page.locator('[data-edit-resend-input]').fill('分支 B 的全新提问');
    await page.getByRole('button', { name: '保存并重发' }).click();
    await page.getByText('回复（v0.5.0）：分支 B 的全新提问').waitFor({ timeout: 10_000 });
    await page.locator('[data-branch-switcher]').waitFor({ timeout: 10_000 });
    const branchLabel = await page.locator('[data-branch-switcher]').innerText();
    assert.ok(branchLabel.includes('/2'), `Expected branch count >= 2, got: ${branchLabel}`);
    checks.conversationDagEditAndBranchSwitcher = true;

    // 10. Observability DeepSeek Cost KPI visible (ensure workbench is open on the new branch session)
    await page.waitForTimeout(250);
    if (!(await page.locator('[data-workbench-tab="observability"]').isVisible())) {
      await page.locator('[data-workbench-toggle]').click();
      await page.locator('[data-workbench-tab="observability"]').waitFor({ state: 'visible' });
    }
    await page.locator('[data-workbench-tab="observability"]').click();
    await page.locator('[data-observability-tab] [data-trace-panel]').getByText(/已计价/).waitFor();
    checks.observabilityDeepSeekCost = true;

    await page.screenshot({ path: join(outDir, 'v050-final.png'), fullPage: false });

    assert.deepEqual(conflictUrls, [conflict.url()], 'only the deliberate checkpoint conflict is expected');
    assert.equal(consoleErrors.length, 0, `Console errors: ${consoleErrors.join('; ')}`);
    assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join('; ')}`);
    assert.equal(http5xx.length, 0, `HTTP 5xx: ${http5xx.join('; ')}`);
    checks.zeroErrorsAnd5xx = true;

    const evidence = {
      status: 'passed',
      timestamp: new Date().toISOString(),
      checks,
      consoleErrors,
      pageErrors,
      http5xx,
      outDir,
    };
    writeFileSync(join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n', 'utf8');
    console.log('v0.5.0 UI verification PASSED:', JSON.stringify(evidence, null, 2));
  } catch (err) {
    try {
      const pages = browser.contexts()[0]?.pages() ?? [];
      if (pages[0]) {
        await pages[0].screenshot({ path: join(outDir, 'failure.png') });
        const bodyText = await pages[0].locator('body').innerText();
        console.error('--- FAILURE BODY TEXT ---\n' + bodyText.slice(0, 2000));
      }
      console.error('consoleErrors:', consoleErrors, 'pageErrors:', pageErrors);
    } catch { /* ignore */ }
    throw err;
  } finally {
    await browser.close();
    await app.close();
    if (dirname(tempRoot) === base && realpathSync(tempRoot) === tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

main().catch(err => {
  console.error('v0.5.0 UI verification FAILED:', err);
  process.exit(1);
});
