/** Local UI regression with an injected stream. No paid transport, third-party content or user data. */
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { createApplication } from '../../apps/server/src/application.ts';
import { createDeepSeekProvider } from '../../packages/runtime/dist/index.js';
import { fixture } from '../eval/run-case.ts';

const root = resolve(process.argv[2] ?? 'output/v06/ui');
mkdirSync(root, { recursive: true });
const dir = fixture({ id: 'audit', files: {}, prompt: 'fixture', replay: [], answer: '' });
const sentinel = 'PRIVATE-SYNTHETIC-4c2';
let requests = 0;
function mockStream() {
  const last = ++requests === 3;
  const delta = last ? { tool_calls: [{ index: 0, id: 'id', type: 'function',
    function: { name: 'write_file', arguments: '{"text":"' + sentinel } }] } : { content: '已核对公开清单。' };
  const frames = [
    { choices: [{ index: 0, delta, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: last ? 'length' : 'stop' }] },
    { choices: [], usage: { prompt_tokens: 100, completion_tokens: 23, total_tokens: 123, prompt_cache_hit_tokens: 10 } },
  ];
  return new Response([...frames.map(x => 'data: ' + JSON.stringify(x)), 'data: [DONE]', ''].join('\n\n'),
    { headers: { 'content-type': 'text/event-stream' } });
}
const host = await createApplication({
  dataDir: dir.dataDir, workspace: dir.workspace, webRoot: resolve('apps/web'), demo: true, environment: {},
  authToken: randomUUID(), instructions: { userInstructionFiles: [], userSkillDirectories: [] },
  providerFactory: () => createDeepSeekProvider({ apiKey: sentinel, baseURL: 'https://api.deepseek.com',
    fetch: async () => mockStream(), maxRetries: 0 }),
});
try {
  const url = await host.listen(0);
  const { sessionId } = await host.service.createSession({ title: '交接记录复核' });
  let target = '';
  for (const text of ['确认第一版文件', '检查后续修订', '补齐交付说明']) {
    const { run } = await host.service.submit({ sessionId, requestId: randomUUID(), text });
    const deadline = Date.now() + 10000;
    while ((await host.service.getSession({ sessionId })).activity.kind !== 'idle') {
      assert.ok(Date.now() < deadline);
      await delay(12);
    }
    target = run.runId;
  }
  assert.equal(requests, 3);
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1420, height: 900 }, acceptDownloads: true });
  const blocked: string[] = [], errors: string[] = [];
  await context.route('**/*', route => {
    const parsed = new URL(route.request().url());
    if (parsed.origin === new URL(url).origin) return route.continue();
    blocked.push(parsed.protocol);
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8500);
  page.on('pageerror', error => errors.push(error.name));
  page.on('response', response => { if (response.status() >= 500) errors.push(String(response.status())); });
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    const tab = page.locator('[data-workbench-tab="observability"]');
    await page.locator('[data-session-item="' + sessionId + '"]').waitFor();
    if (!await tab.isVisible()) await page.locator('[data-workbench-toggle]').click();
    await tab.click();
    const panel = page.locator('[data-trace-panel]');
    await panel.getByText(/123 Token 待核销/).waitFor();
    assert.match(await panel.innerText(), /246/);
    const record = panel.locator('details.hh-trace-recording');
    await record.locator('summary').click();
    assert.deepEqual(await record.locator('code').allTextContents(), [
      'pnpm trace:record --session ' + sessionId + ' --minutes 60',
      '--include-inputs',
    ]);
    await record.getByText(/可能包含录制开始前的历史内容/).waitFor();
    await record.getByText(/文件需自行保管/).waitFor();
    await record.screenshot({ path: join(root, 'single-session.png') });
    await record.locator('summary').click();
    await panel.getByRole('button', { name: '展开时间线' }).click();
    const first = panel.locator('[data-cursor]').first();
    const initial = await first.getAttribute('data-cursor');
    await panel.getByRole('button', { name: '下一页' }).click();
    await panel.locator('[data-cursor="' + initial + '"]').waitFor({ state: 'detached' });
    assert.notEqual(await first.getAttribute('data-cursor'), initial);
    await panel.getByRole('button', { name: '上一页' }).click();
    await panel.locator('[data-cursor="' + initial + '"]').waitFor();
    await panel.getByLabel('选择运行').selectOption(target);
    await panel.getByLabel('筛选事件').selectOption('model');
    await panel.getByLabel('步骤编号').fill('1');
    await panel.getByText(/工具参数残缺/).waitFor();
    await panel.getByText(/HTTP 200/).waitFor();
    await panel.scrollIntoViewIfNeeded();
    await panel.screenshot({ path: join(root, 'panel.png') });
    await panel.getByText(/工具参数残缺/).click();
    await panel.locator('pre').filter({ hasText: 'incomplete_arguments' }).waitFor();
    assert.ok(!(await panel.innerText()).includes(sentinel));
    const downloaded = page.waitForEvent('download');
    await panel.getByRole('button', { name: '导出本轮 JSON' }).click();
    const file = await downloaded;
    const raw = readFileSync((await file.path())!, 'utf8');
    const { manifest, ...body } = JSON.parse(raw);
    assert.equal(manifest.scope, 'run');
    assert.equal(body.overview.runId, target);
    assert.equal(body.overview.overall.provisionalTokens, 123);
    assert.equal(body.overview.overall.modelCalls, 1);
    assert.equal(body.overview.overall.dispatches, 1);
    assert.equal(body.overview.dropped, 0);
    assert.ok(!(await panel.innerText()).includes('写入缺失'));
    assert.ok(body.events.some((row: { kind: string }) => row.kind === 'journal.link'));
    assert.equal(manifest.sha256, createHash('sha256').update(JSON.stringify(body)).digest('hex'));
    assert.ok(!raw.includes(sentinel));
    const archived = page.waitForEvent('download');
    await panel.getByRole('button', { name: '本轮分卷' }).click();
    const volume = await archived;
    assert.ok(volume.suggestedFilename().endsWith('.jsonl.gz'));
    const text = gunzipSync(readFileSync((await volume.path())!)).toString('utf8');
    assert.ok(!text.includes(sentinel));
    const [header, part, tail] = text.trimEnd().split('\n').map(line => JSON.parse(line));
    assert.equal(header.overview.rows, body.events.length);
    assert.equal(part.manifest.range.after, 0);
    assert.equal(part.manifest.range.next, null);
    assert.deepEqual(part.events, body.events);
    assert.equal(tail.parts, 1);
    await record.locator('summary').click();
    for (const width of [1024, 1180, 1520]) {
      await page.setViewportSize({ width, height: 840 });
      assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    }
    // Show identical content versions on one page, as seen with older v1
    // dictionaries. Only the explicitly reviewed occurrence may show text.
    await panel.getByRole('button', { name: '收起时间线' }).click();
    const id = (n: number) => 'h_' + n.toString().padStart(32, '0');
    const descriptors = [
      { version: id(1), state: 'not_captured' },
      { version: id(1), state: 'positions', catalog: id(2) },
      { version: id(1), state: 'reviewed', catalog: id(2) },
      { version: id(4), state: 'reviewed', detail: id(3) },
      { version: id(1), state: 'truncated', detail: id(3) },
      { version: id(1), state: 'redacted', catalog: id(2) },
    ];
    const proof = { tags: [{ label: 'MATCH', start: 0, end: 5 }], publicText: 'MATCH approved',
      expiresAt: Date.now() + 60_000, clipped: false };
    await page.route(u => u.origin === new URL(url).origin && u.pathname.endsWith('/trace/events'), r => r.fulfill({
      json: { schemaVersion: 1, through: descriptors.length, traceId: id(5), next: null, gaps: [],
        events: descriptors.map((content, i) => ({ ...body.events[0], traceSeq: i + 1, kind: 'model.requested',
          fields: { messages: [{ role: 'user', content }] } })),
        evidence: [{ ...proof, version: id(1) }, { version: id(2), tags: [],
          markers: [{ label: 'MATCH', chars: 5, literalId: id(6) }] },
        { ...proof, version: id(3), contentVersion: id(1), clipped: true }] },
    }));
    await panel.getByRole('button', { name: '展开时间线' }).click();
    for (const [i, [labels, excerpts, catalogs]] of [[0,0,0], [1,0,1], [1,1,1], [0,0,0], [1,1,0], [0,0,1]].entries()) {
      const row = panel.locator('[data-cursor="' + (i + 1) + '"]');
      await row.getByRole('button').click();
      await row.locator('pre[tabindex]').waitFor();
      assert.equal(await row.locator('.hh-trace-tags').count(), labels);
      assert.equal(await row.getByText(proof.publicText, { exact: true }).count(), excerpts);
      assert.equal(await row.locator('summary').count(), catalogs);
    }
    assert.equal(requests, 3);
    assert.deepEqual(blocked, []);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ source: 'offline', grants: descriptors.length, requests, downloaded: body.events.length, blocked, errors }));
  } catch (error) {
    await page.screenshot({ path: join(root, 'failure.png') });
    throw error;
  } finally { await browser.close(); }
} finally { await host.close(); dir.dispose(); }
