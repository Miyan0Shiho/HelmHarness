// Controlled SDK + local recorder + generated private reader. No live credentials.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sdkRecording } from '../trace/local-splits-sdk-fixture.mjs';
import { diagnose } from '../trace/diagnose.mjs';
import { page, snapshot } from '../trace/view.mjs';

const tally = { links: 0, pages: 0, checkpoints: 0, errors: 0, external: 0 };
const examples = [];
for (const options of [{ splitRow: 'legacy' }, { splitRow: 'lines' }, { trailingTerminators: true }]) {
  const { frame, trace, connections, shortenedOnDisk } = await sdkRecording({ ...options, writeAfter: true });
  assert.equal(connections, 0);
  assert(shortenedOnDisk);
  const report = diagnose(frame.data, frame.through);
  const normal = page(snapshot(trace, trace.manifest.through));
  assert(!normal.includes('function localSplitTrail(') && !normal.includes('function wholeReadBody(') && !normal.includes('CD202'));
  examples.push({ frame, report, ...options });
}
// Use an actual file URL for deep links, reloads and the report download.
// The SDK fixture has only generated text, no user files or API traffic.
async function verifyStops(browser, { frame, report }) {
  const directory = mkdtempSync(join(tmpdir(), 'hh-time-links-'));
  const file = join(directory, 'review.html');
  const url = pathToFileURL(file).href;
  const client = await browser.newPage({ viewport: { width: 360, height: 920 } });
  client.setDefaultTimeout(7000);
  client.on('pageerror', () => { tally.errors++; });
  client.on('console', m => { if (m.type() === 'error') tally.errors++; });
  await client.route('**/*', r => {
    const req = r.request();
    if (req.isNavigationRequest() && req.url().split('#')[0] === url) return r.continue();
    tally.external++;
    return r.abort();
  });
  const at = async n => {
    await client.waitForFunction(n => document.getElementById('cursor')?.textContent === '#' + n, n);
    assert(await client.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    tally.links++;
  };
  const click = async n => {
    await client.locator('.time-slice button[data-until="' + n + '"]').click();
    await at(n);
  };
  const goto = async hash => {
    await client.goto(url + '#' + hash);
    await client.waitForLoadState('load');
  };
  try {
    const q = report.requests[6], end = q.tries[0].end;
    const action = report.actions.find(a => a.originQ === q.q);
    const id = report.actions.indexOf(action) + 1;
    writeFileSync(file, page(frame), { flag: 'wx', mode: 0o600 });
    await goto('w6');
    const stats = client.locator('.history-totals');
    await stats.waitFor();
    assert((await client.locator('#focus').innerText()).includes('重带同一回执 5'));
    const paths = client.locator('.read-routes');
    await goto('w6-1-1');
    const route = paths.locator('.read-route').first();
    await route.locator('summary').click();
    await route.getByRole('button', { name: '对照两处正文' }).click();
    await route.getByText('两处逐字相同').waitFor();
    assert.equal(await route.locator('pre').count(), 1);
    assert(await paths.evaluate(d => d.scrollWidth <= d.clientWidth + 1));
    const lastPart = report.requests[5].tries[0].end;
    await goto('at' + (lastPart - 1) + '-w6-1-1');
    await at(lastPart - 1);
    assert((await paths.innerText()).includes('仅核对到主答 2'));
    assert.equal(await paths.locator('pre').count(), 0);
    await client.reload();
    await at(lastPart - 1);
    assert.equal(await client.getByLabel('结束请求').inputValue(), '1');
    assert.equal(new URL(client.url()).hash, '#at' + (lastPart - 1) + '-w6-1-1');
    await goto('at' + lastPart + '-w6-1-1');
    await at(lastPart);
    assert((await paths.innerText()).includes('两处都有 2'));
    await goto('at' + (frame.through + 1) + '-w6-1-1');
    await at(0);
    assert.equal(await paths.count(), 0);
    await goto('w6');
    await client.getByLabel('起始请求').fill('3');
    await client.getByLabel('结束请求').fill('3');
    await client.getByRole('button', { name: '按区间核对' }).click();
    assert((await stats.innerText()).includes('2 / 3 条'));
    const sample = client.locator('.history-sample');
    await sample.locator('summary').click();
    await sample.getByRole('button', { name: '看相同正文' }).first().click();
    await sample.locator('pre').waitFor();
    assert((await sample.locator('pre').textContent()).length > 0);
    assert(await client.locator('#focus').evaluate(d => d.scrollWidth <= d.clientWidth + 1));
    await goto('at' + report.requests[0].seq + '-w6');
    await at(report.requests[0].seq);
    assert.equal(await stats.count(), 0);
    assert.equal(await client.locator('.history-sample pre').count(), 0);
    await goto('at' + end + '-q' + q.q);
    await at(end);
    const raw = client.locator('#focus .model-output');
    assert.equal(await raw.count(), 1);
    assert.equal(await client.locator('#focus .time-slice button[data-until="' + action.seq + '"]').count(), 0);
    await click(q.wire);
    assert.equal(await raw.count(), 0);
    assert.equal(new URL(client.url()).hash, '#at' + q.wire + '-q' + q.q);
    await client.reload();
    await at(q.wire);
    assert.equal(await raw.count(), 0);
    assert.equal(await client.locator('#focus .time-slice button:disabled').count(), 1);
    await click(q.seq);
    assert.equal(await raw.count(), 0);
    assert.equal(await client.locator('#focus .time-slice button').count(), 1);
    const [download] = await Promise.all([client.waitForEvent('download'), client.locator('#report').click()]);
    const fileBody = readFileSync(await download.path(), 'utf8');
    assert.deepEqual(JSON.parse(fileBody), JSON.parse(JSON.stringify(diagnose(frame.data, q.seq))));
    assert(!fileBody.includes('CD202'));
    await client.locator('#full').click();
    await at(frame.through);
    assert.equal(await raw.count(), 1);

    await goto('a' + id);
    await click(action.observedAt);
    await click(action.changes[0].seq);
    await click(action.seq);
    assert.equal(await client.locator('#focus .time-slice button').count(), 1);
    await goto('at' + action.seq);
    await client.waitForSelector('#focus .time-slice button:has-text("前一条")');
    const prev = frame.data.events.findLast(r => r.traceSeq < action.seq);
    await click(prev.traceSeq);
    await client.locator('#next').click();
    await at(action.seq);

    await goto('at' + (frame.through + 1));
    await at(0);
    assert.equal(await raw.count(), 0);
    assert((await client.locator('#boundary').innerText()).includes('没有这个事件'));
    await goto('atnot-a-sequence');
    await at(0);
    // Exercise the gap after this scope's last row. A direct cutoff
    // must not restore final overview totals beyond the requested event.
    const last = frame.data.events.at(-1).traceSeq;
    const sparse = structuredClone(frame);
    sparse.through = sparse.data.manifest.through = last + 50;
    sparse.data.overview.through = sparse.through;
    writeFileSync(file, page(sparse));
    await client.reload();
    await goto('at' + last);
    await at(last);
    assert((await client.locator('#headline').innerText()).includes('逐步复盘'));
    await goto('at' + (last + 1));
    await at(0);
  } finally {
    await client.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  for (const { frame, report, splitRow, trailingTerminators } of examples) {
    const client = await browser.newPage();
    client.setDefaultTimeout(8000);
    client.on('pageerror', () => { tally.errors++; });
    client.on('console', m => { if (m.type() === 'error') tally.errors++; });
    await client.route('**/*', r => { tally.external++; return r.abort(); });
    await client.setContent(page(frame));
    const inspect = async () => {
      await client.locator('#follow').evaluate(e => { e.open = true; });
      await client.locator('#scan-materials').click();
    };
    await inspect();
    tally.pages++;
    if (trailingTerminators) {
      const material = await client.locator('#focus').innerText();
      assert(material.includes('表格行数 · 2 次已核实的读取'));
      assert(material.includes('分卷引用 · 2 处不一致'));
      assert.equal(await client.locator('.csv-group').count(), 1);
      assert((await client.locator('.csv-group').innerText()).includes('有 3 个物理数据行'));
      await client.close();
      continue;
    }
    const cuts = client.locator('.summary-split');
    if (splitRow === 'lines') {
      assert.equal(await cuts.count(), 0);
      await client.close();
      continue;
    }
    const check = async n => {
      const value = frame.data.events.filter(e => e.traceSeq <= n).length;
      await client.locator('#slider').evaluate((el, count) => {
        el.value = count;
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }, String(value));
      assert.equal(await client.locator('.trail-hit').count(), 0);
      await inspect();
    };
    const write = report.actions.find(a => a.originQ === 7);
    const summary = report.summaries.at(-1);
    const show = async expected => {
      await cuts.getByRole('button', { name: '核对切口后的返回与写入' }).click();
      const hits = client.locator('.trail-hit');
      assert.equal(await hits.count(), expected);
      assert.equal(await hits.locator('mark').count(), 0);
      for (const match of await hits.all()) {
        await match.locator('summary').click();
        await match.locator('mark').waitFor({ state: 'attached' });
        assert.equal(await match.locator('mark').textContent(), '12');
      }
      const text = await client.locator('.split-trail').innerText();
      assert.equal(text.includes('变更'), expected === 2);
      if (expected === 2) {
        for (const value of ['SDK 派发', '第 1 列', '#' + write.observedAt, '#' + write.changes[0].seq]) {
          assert(text.includes(value));
        }
      }
      tally.checkpoints++;
    };
    await show(2);
    for (const width of [360, 720, 1440]) {
      await client.setViewportSize({ width, height: 890 });
      assert(await client.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    }
    for (const [event, expected] of [[summary.terminal, 1], [write.observedAt - 1, 1], [write.observedAt, 2]]) {
      await check(event);
      await show(expected);
    }
    await check(report.requests[5].tries[0].end - 1);
    assert.equal(await cuts.count(), 0);
    await client.close();
  }
  await verifyStops(browser, examples[0]);
  assert.equal(tally.errors + tally.external, 0);
  console.log(JSON.stringify(tally));
} finally {
  await browser.close();
}
