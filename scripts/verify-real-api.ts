/** Explicit opt-in verification. Never included in pnpm check or demo startup. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { createDeepSeekProvider } from '../packages/runtime/dist/index.js';
import { createHarnessService } from '../apps/server/src/service.ts';
import { SettingsStore } from '../apps/server/src/settings.ts';
import { openHarnessStore } from '../apps/server/src/storage/index.ts';

const MAX_REQUESTS = 4;
const MAX_BODY_BYTES = 16_000;
const MAX_OUTPUT_TOKENS = 512;
const root = resolve(import.meta.dirname, '..');
const officialOrigin = 'https://api.deepseek.com';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function verify(): Promise<void> {
  try { process.loadEnvFile(join(root, '.env')); }
  catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw new Error('Cannot load project environment.'); }
  const parent = join(root, 'output', 'real-api'); mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(join(parent, 'verification-'));
  const workspace = join(directory, 'workspace'); mkdirSync(workspace);
  const dataDir = join(directory, 'data');
  const settings = new SettingsStore({ dataDir, environment: {
    ...process.env, HELMHARNESS_MODEL: 'deepseek-flash', HELMHARNESS_REASONING_EFFORT: 'low',
    HELMHARNESS_CONTEXT_WINDOW: '1048576', HELMHARNESS_MAX_OUTPUT_TOKENS: String(MAX_OUTPUT_TOKENS),
  } });
  const credentials = settings.credentials();
  assert.equal(new URL(credentials.provider.baseUrl).origin, officialOrigin, 'Verification permits the existing official origin only.');
  const originalFetch = globalThis.fetch;
  const calls: Array<{ bodyBytes: number; status?: number }> = [];
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? new URL(input.url) : new URL(input);
    assert.equal(url.origin, officialOrigin);
    assert.ok(url.pathname.endsWith('/chat/completions'));
    assert.ok(calls.length < MAX_REQUESTS, 'Real API request budget exhausted.');
    assert.equal(typeof init?.body, 'string', 'Request body must be inspectable before transmission.');
    if (typeof init?.body !== 'string') throw new Error('Unexpected request format.');
    const bodyBytes = Buffer.byteLength(init.body);
    assert.ok(bodyBytes <= MAX_BODY_BYTES, 'Real API input budget exhausted.');
    const body: unknown = JSON.parse(init.body);
    assert.ok(record(body));
    assert.equal(body.model, 'deepseek-flash'); assert.equal(body.reasoning_effort, 'low');
    assert.equal(body.max_tokens, MAX_OUTPUT_TOKENS); assert.equal(body.stream, true);
    const call: { bodyBytes: number; status?: number } = { bodyBytes }; calls.push(call);
    const response = await originalFetch(input, { ...init, redirect: 'error' }); call.status = response.status;
    return response;
  };
  const database = await openHarnessStore({ dataDir });
  const service = createHarnessService({
    store: database.store, settings, dataDir, defaultWorkspace: workspace,
    runtimeConfig: { maxSteps: 3, compaction: { minPrefixTokens: 1, minRecentMessages: 0, targetRecentTokens: 0 } },
    providerFactory: () => createDeepSeekProvider({
      apiKey: credentials.apiKey, baseURL: credentials.provider.baseUrl, reasoningEffort: 'low',
      maxOutputTokens: MAX_OUTPUT_TOKENS, maxRetries: 0, timeoutMs: 30_000,
    }),
  });
  const evidence: Record<string, unknown> = {
    startedAt: new Date().toISOString(), commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
    origin: officialOrigin, model: 'deepseek-flash', outboundEffort: 'low',
    limits: { requests: MAX_REQUESTS, bodyBytesPerRequest: MAX_BODY_BYTES, outputTokensPerRequest: MAX_OUTPUT_TOKENS, retries: 0 },
    scope: 'Real service, Runtime, SQLite, read_file, summary and continuation; browser checked separately with controlled provider.',
    calls,
  };
  try {
    const canary = 'BLUE-WHALE-' + randomUUID();
    writeFileSync(join(workspace, 'verification.txt'), 'CANARY=' + canary + '\n', { mode: 0o600 });
    const { sessionId } = await service.createSession({ title: '真实 API 验收' });
    async function waitIdle(): Promise<Awaited<ReturnType<typeof service.getSession>>> {
      for (let attempt = 0; attempt < 1_200; attempt += 1) {
        const view = await service.getSession({ sessionId });
        if (view.activity.kind === 'idle') return view;
        await delay(100);
      }
      throw new Error('Verification operation timed out.');
    }
    await service.submit({ sessionId, requestId: randomUUID(), text:
      '必须调用 read_file 读取当前工作区的 verification.txt，记住其中 CANARY 值。读完只回答“已读取”，不要复述值，也不要写文件或调用其他工具。\n' +
      '任务背景：随后要压缩上下文并继续，摘要必须保存文件路径、CANARY精确值及尚未完成的续行要求。请保持这些约束。\n'.repeat(12),
    });
    const before = await waitIdle();
    assert.ok(before.messages.some(message => message.role === 'tool' && !message.isError && message.content.includes(canary)), 'Model must actually read the test file.');
    assert.ok(before.messages.at(-1)?.role === 'assistant', 'Real tool turn must complete.');
    await service.compact({ sessionId, requestId: randomUUID() });
    const compacted = await waitIdle();
    assert.ok(compacted.checkpoint !== null, 'Real summary must shrink the selected context.');
    assert.equal(compacted.checkpoint.cutIndex, before.messages.length);
    assert.ok(compacted.checkpoint.summary.includes(canary), 'Real summary must preserve the canary.');
    assert.equal(compacted.messages.length, before.messages.length, 'Compaction must preserve durable history.');
    await service.submit({ sessionId, requestId: randomUUID(), text: '不要再调用工具。之前文件中的 CANARY 值是什么？只回答精确值。' });
    const continued = await waitIdle();
    const last = continued.messages.at(-1);
    assert.ok(last?.role === 'assistant' && last.content.includes(canary), 'Continuation must recover the value from the summary.');
    assert.equal(continued.messages.filter(message => message.role === 'tool').length, 1, 'Continuation must not reread the file.');
    evidence.status = 'passed'; evidence.persistedMessages = continued.messages.length;
    evidence.checkpoint = compacted.checkpoint; evidence.verified = ['real tool result', 'summary covers all prior messages', 'history retained', 'continuation without another tool'];
  } catch (error) {
    evidence.status = 'failed'; evidence.failure = error instanceof Error ? error.message : 'Verification failed.';
    process.exitCode = 1;
  } finally {
    try { await service.close(); } finally { database.close(); globalThis.fetch = originalFetch; }
    evidence.finishedAt = new Date().toISOString();
    const path = join(directory, 'evidence.json');
    writeFileSync(path, (JSON.stringify(evidence, null, 2) + '\n').replaceAll(credentials.apiKey, '[redacted]'), { mode: 0o600 });
    console.log(JSON.stringify({ status: evidence.status, requests: calls.length, evidence: path }));
  }
}

if (process.env.HELMHARNESS_ALLOW_REAL_API !== '1') {
  console.error('Real API verification is opt-in. Set HELMHARNESS_ALLOW_REAL_API=1 only after approval.');
  process.exitCode = 1;
} else {
  await verify().catch(() => { console.error('Real API verification could not initialize. No credentials are printed.'); process.exitCode = 1; });
}
