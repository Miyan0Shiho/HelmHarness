// Controlled SDK + local recorder + generated private reader. No live credentials.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { sdkRecording } from '../trace/local-splits-sdk-fixture.mjs';
import { diagnose } from '../trace/diagnose.mjs';
import { page, snapshot } from '../trace/view.mjs';

const tally = { pages: 0, checkpoints: 0, errors: 0, external: 0 };
const examples = [];
for (const splitRow of ['legacy', 'lines']) {
  const { frame, trace, connections, shortenedOnDisk } = await sdkRecording({ splitRow, writeAfter: true });
  assert.equal(connections, 0);
  assert(shortenedOnDisk);
  const report = diagnose(frame.data, frame.through);
  const normal = page(snapshot(trace, trace.manifest.through));
  assert(!normal.includes('function localSplitTrail(') && !normal.includes('CD202'));
  examples.push({ frame, report, splitRow });
}
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  for (const { frame, report, splitRow } of examples) {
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
  assert.equal(tally.errors + tally.external, 0);
  console.log(JSON.stringify(tally));
} finally {
  await browser.close();
}
