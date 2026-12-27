/** Exercise the actual compiled file with networking blocked, including hostile literal text.
 * Optional inputs are export files, never executable HTML or URLs. */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { build, page as render } from '../trace/view.mjs';
import { sha } from '../trace/format.mjs';

const sandbox = mkdtempSync(join(tmpdir(), 'hh-view-'));
const payload = '</script><img src=https://invalid.example/ onerror=alert(1)>公开文本 & "测试"';
const ref = n => 'h_' + n.toString(16).padStart(32, '0');
const text = { version: ref(7), chars: payload.length, bytes: Buffer.byteLength(payload),
  catalog: ref(1), detail: ref(2), state: 'reviewed' };
const evidence = [{ version: ref(1), tags: [], markers: [{ label: 'SELECT', chars: 3, literalId: ref(3) }] },
  { version: ref(2), contentVersion: ref(7), tags: [{ label: 'SELECT', start: 2, end: 5 }], publicText: payload }];
const events = Array.from({ length: 70 }, (_, i) => ({
  traceId: ref(4), eventId: ref(i + 10), schemaVersion: 1, traceSeq: i + 1,
  step: i, purpose: 'answer', modelCallId: ref(i + 100), runId: ref(6), kind: 'model.requested',
  fields: { messages: [{ role: 'user', content: text }] },
}));
const overview = { traceId: ref(4), gaps: [], rows: 70, through: 70, schemaVersion: 1, overall: {
  modelCalls: 70, attempts: 0, dispatches: 0, terminals: 0, pending: 0, settled: 0, totalTokens: 0, provisionalTokens: 0,
} };
const body = JSON.stringify({ overview, events, evidence });
const manifest = { format: 'helmharness-trace', schemaVersion: 1, scope: 'session',
  size: Buffer.byteLength(body), sha256: sha(body), includesRawProtocol: false, untrustedData: true, through: 70 };
const sample = join(sandbox, 'sample.json');
const blocked = [], errors = [];
const browser = await chromium.launch({ channel: 'chrome', headless: true });
let count = 0;
try {
  writeFileSync(sample, JSON.stringify({ manifest, overview, events, evidence }));
  const page = await browser.newPage({ viewport: { width: 1340, height: 960 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0, 140)); });
  page.on('dialog', async dialog => { errors.push('unexpected dialog'); await dialog.dismiss(); });
  await page.route('**/*', route => {
    if (route.request().url().startsWith(pathToFileURL(sandbox).href + '/') && route.request().isNavigationRequest())
      return route.continue();
    blocked.push(route.request().resourceType());
    return route.abort();
  });
  async function visit(source, end, hash) {
    const dir = join(sandbox, 'test-' + ++count);
    build(source, dir, end);
    const report = JSON.parse(readFileSync(join(dir, 'report.json')));
    await page.goto(pathToFileURL(join(dir, 'index.html')).href + (hash ?? ''));
    assert.equal(await page.locator('#cursor').textContent(), '#' + report.through);
    assert.equal(await page.locator('#tabs button').count(), 6);
    return report;
  }
  const focus = page.locator('#focus');
  await visit(sample, undefined, '#s70');
  assert.match(await focus.innerText(), /#70/);
  await focus.locator('.expand summary').first().click();
  assert.equal(await focus.locator('.excerpt').first().innerText(), payload);
  assert.equal(await page.locator('img').count(), 0);
  await page.locator('#list .pager').first().click();
  assert.equal(await page.locator('#list .num').first().innerText(), '#1');
  await page.locator('#walk').click();
  assert.equal(await page.locator('#cursor').innerText(), '#1');
  await page.locator('#nextq').click();
  assert.match(await focus.innerText(), /Q2/);
  await page.locator('.memo summary').click();
  await page.locator('#note').fill('判断 <b>Q2</b>。');
  await page.locator('#remember').click();
  assert.equal(await page.locator('#notes b').count(), 0);
  await page.locator('#prev').click();
  assert.equal(await page.locator('#notes').innerText(), '');
  await page.locator('#next').click();
  await page.locator('#tabs button').nth(2).click();
  await page.locator('#find').fill('SELECT');
  assert.equal(await page.locator('#list .item').count(), 1);
  const wait = page.waitForEvent('download');
  await page.locator('#save').click();
  const downloaded = await wait;
  const notes = JSON.parse(readFileSync(await downloaded.path()));
  assert.deepEqual(notes.notes, [{ through: 2, selected: { tab: 'q', key: '2' }, note: '判断 <b>Q2</b>。' }]);
  await page.locator('#scope').click();
  await page.locator('#close').click();
  await page.locator('#full').click();
  await page.locator('#where').fill('q69');
  await page.locator('#where').press('Enter');
  assert.match(await focus.innerText(), /Q69/);
  await visit(sample, 1, '#s70');
  assert.match(await focus.innerText(), /#1/);
  assert.ok(!/Q70/.test(await page.locator('body').innerText()));
  assert.ok(await page.locator('#nextq').isDisabled());
  await visit(sample, 0);
  assert.equal(await page.locator('#list .item').count(), 0);
  const reader = join(sandbox, 'reader.html');
  writeFileSync(reader, render(null));
  await page.goto(pathToFileURL(reader).href);
  count++;
  assert.ok(await page.locator('#chooser').isVisible());
  const pick = page.locator('#choose');
  await pick.setInputFiles({ name: 'bad.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ manifest, overview, events: events.slice(1), evidence })) });
  await page.waitForSelector('#load-status.load-error');
  assert.match(await page.locator('#load-status').textContent(), /校验不符/);
  assert.ok(await page.locator('#reader').isHidden());
  await pick.setInputFiles(sample);
  await page.waitForSelector('#reader:visible');
  assert.equal(await page.locator('#cursor').innerText(), '#1');
  assert.ok(!/Q70/.test(await page.locator('body').innerText()));
  assert.equal(await page.locator('img').count(), 0);
  const prefixFile = page.waitForEvent('download');
  await page.locator('#report').click();
  const prefix = JSON.parse(readFileSync(await (await prefixFile).path()));
  assert.equal(prefix.partial, true);
  assert.equal(prefix.requests.length, 1);
  await Promise.all([page.waitForEvent('load'), page.locator('#new-file').click()]);
  assert.ok(await page.locator('#chooser').isVisible());
  await page.locator('#from-start').uncheck();
  await pick.setInputFiles(join(sandbox, 'test-1', 'events.jsonl'));
  await page.waitForSelector('#reader:visible');
  assert.equal(await page.locator('#cursor').innerText(), '#70');
  const fullFile = page.waitForEvent('download');
  await page.locator('#report').click();
  const full = JSON.parse(readFileSync(await (await fullFile).path()));
  assert.deepEqual(full, JSON.parse(readFileSync(join(sandbox, 'test-1', 'report.json'))));
  assert.equal(await page.locator('img').count(), 0);
  // Local material follows the revealed end event. It must not survive moving
  // the cursor backwards or show up in the ordinary report download.
  assert.equal(await page.locator('#follow').count(), 0);
  const secret = 'LOCAL-SOURCE-' + payload;
  const entry = { ...events[0], attemptId: ref(85), dispatchId: ref(86) };
  const rows = [events[0],
    { ...entry, traceSeq: 2, kind: 'provider.attempted', fields: { attemptIndex: 0 } },
    { ...entry, traceSeq: 3, kind: 'transport.dispatched', fields: { route: 'custom', messages: [] } },
    { ...entry, traceSeq: 4, kind: 'provider.finished', fields: { validTerminal: true, finish: 'stop', usageState: 'missing',
      contentChars: 5, opaqueChars: secret.length, slots: [] } }];
  const privateFile = join(sandbox, 'private.html');
  writeFileSync(privateFile, render({
    through: 4, restricted: false, data: { manifest: { scope: 'session', through: 4 }, events: rows, overview: { ...overview,
      rows: 4, through: 4, overall: { ...overview.overall, modelCalls: 1, attempts: 1, dispatches: 1, terminals: 1 } }, evidence },
    local: { 4: { state: 'ended', reasoning_content: secret, content: 'other', tools: [],
      inputs: [{ seq: 3, source: 'sdk', body: JSON.stringify({ messages: [
        { role: 'tool', content: secret, tool_call_id: 'sample' },
      ] }) }] } },
  }));
  await page.goto(pathToFileURL(privateFile).href);
  count++;
  assert.deepEqual(errors, []);
  assert.equal(await page.locator('.model-output').count(), 1, await focus.innerText());
  assert.equal(await page.locator('.model-output details[open] pre').first().textContent(), secret);
  await page.locator('#follow > summary').click();
  await page.locator('#literal').fill('LOCAL-SOURCE-');
  await page.locator('#literal').press('Enter');
  assert.match(await page.locator('#local-count').innerText(), /命中 1 次/);
  assert.match(await page.locator('#local-rows').innerText(), /正文 · 未命中/);
  await page.locator('.match-row summary').click();
  assert.equal(await page.locator('.match-row mark').count(), 2);
  assert.match(await page.locator('.match-row').innerText(), /工具回执/);
  assert.equal(await page.locator('img').count(), 0);
  const savedFile = page.waitForEvent('download');
  await page.locator('#report').click();
  assert.ok(!readFileSync(await (await savedFile).path(), 'utf8').includes('LOCAL-SOURCE'));
  await page.locator('#prev').click();
  assert.match(await page.locator('#local-count').innerText(), /命中 0 次/);
  assert.equal(await page.locator('body').evaluate(b => b.querySelector('#reader').textContent.includes('LOCAL-SOURCE')), false);
  await page.locator('#next').click();
  assert.match(await page.locator('#local-count').innerText(), /命中 1 次/);
  await page.locator('.match-row button').click();
  assert.equal(await page.locator('.model-output').count(), 1);
  await page.setViewportSize({ width: 390, height: 912 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  await page.locator('#locate button[type="reset"]').click();
  assert.equal(await page.locator('.match-row').count(), 0);
  await page.setViewportSize({ width: 1340, height: 960 });
  for (const input of process.argv.slice(2)) {
    const report = await visit(input);
    const lists = [report.requests, report.actions, report.markers, report.anomalies];
    for (const [i, items] of lists.entries()) {
      await page.locator('#tabs button').nth(i).click();
      if (!items.length) continue;
      await page.locator('#list .item').first().click();
      await page.locator('#list .item').last().click();
      assert.ok(await focus.locator('h2').isVisible());
    }
    for (const summary of report.summaries) for (const q of summary.requests) {
      await page.locator('#where').fill('Q' + q);
      await page.locator('#where').press('Enter');
      assert.match(await focus.innerText(), /压缩与证据区间/);
    }
    await page.locator('#overview').click();
    for (let i = 0; i < 4; i++) {
      await page.locator('#list .item').nth(i).click();
      assert.ok(await focus.locator('h2').isVisible());
    }
    for (const width of [390, 1320]) {
      await page.setViewportSize({ width, height: 912 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    }
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(blocked, []);
  console.log(JSON.stringify({ pages: count, externalRequests: blocked.length, errors: errors.length }));
} finally {
  await browser.close();
  rmSync(sandbox, { recursive: true, force: true });
}
