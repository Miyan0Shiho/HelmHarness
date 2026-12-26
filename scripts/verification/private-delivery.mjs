// Exercise a private report from host decisions and SDK-shaped responses through
// to file:// navigation. All names, payloads and provider events are generated.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { offlineGate } from '../eval/review-offline.mjs';
import { reviewFrame } from '../eval/review-page.mjs';
import { corePlan } from '../eval/review-plans.mjs';
import { runStudy } from '../eval/review-session.mjs';
import { diagnose } from '../trace/diagnose.mjs';
import { readExport } from '../trace/format.mjs';
import { page, snapshot } from '../trace/view.mjs';

const root = mkdtempSync(join(tmpdir(),'hh-receipts-')), study = join(root,'study');
const path = 'report.md', secret = 'LOCAL_VERIFICATION_ONLY', content = secret + '🍃</mark><img src="never">\n';
const text = '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="simulate"></｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>';
const plan = { ...corePlan(), id:'write-check', files:{}, outputs:[path], markers:[], captureToolIds:true,
  adviceFromPhase:1, steps:8, maxRequests:10, allowed:['read_file','write_file'],
  stages:[{text:'Write and verify a report.',writes:[path]}] };
const args = { path, content };
const data = [[[['write_file',args]],[['read_file',{path}]],text]];
const tally = { locations:0, errors:0, external:0 };
let browser;
try {
  await runStudy(plan,study,offlineGate(plan,data));
  const frame = reviewFrame(study);
  const report = diagnose(frame.data, frame.through);
  assert.equal(report.actions.length,2);
  const normal = page(snapshot(readExport(join(study,'trace.json')).bundle,frame.through));
  assert(!normal.includes('function localWriteChecks(') && !normal.includes(secret) && !normal.includes('LOCAL_ONLY_RESPONSE_'));
  const terminal = report.requests[0].tries[0].end;
  const saved = frame.local[report.requests[2].tries[0].end];
  const messages = JSON.parse(saved.inputs.at(-1).body).messages;
  const index = messages.findIndex(m => m.role === 'tool' && m.content.includes(secret));
  assert(index > 0);
  const file = join(root,'private.html'), url = pathToFileURL(file).href;
  writeFileSync(file,page(frame),{flag:'wx',mode:0o600});
  browser = await chromium.launch({channel:'chrome',headless:true});
  const client = await browser.newPage({viewport:{width:360,height:880}});
  client.setDefaultTimeout(6000);
  client.on('pageerror', () => tally.errors++);
  client.on('console', msg => { if (msg.type() === 'error') tally.errors++; });
  await client.route('**/*',r => {
    const req = r.request();
    if (req.isNavigationRequest() && req.url().split('#')[0] === url) return r.continue();
    tally.external++;
    return r.abort();
  });
  const focus = client.locator('#focus'), mark = client.locator('.original-hit');
  const open = async hash => {
    await client.goto(url + '#' + hash);
    // A rejected link is normalized to its last safe request or to cursor zero.
    await client.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert(await client.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    tally.locations++;
  };
  const highlight = async (hash,value) => {
    await open(hash);
    await mark.waitFor();
    assert.equal(new URL(client.url()).hash,'#'+hash);
    assert.equal(await mark.count(),1);
    assert.equal(await mark.textContent(),value);
    assert(await mark.evaluate(el => !el.closest('details:not([open])') && el.getBoundingClientRect().top < innerHeight));
    assert(!client.url().includes(secret));
  };
  await open('w7');
  assert.match(await focus.innerText(),/完整读回一致/);
  assert.match(await focus.innerText(),/交给主答/);
  assert.match(await focus.innerText(),/正文形似工具调用/);
  await client.getByRole('button',{name:'核对本轮读过的文件'}).click();
  const read = client.locator('.run-reads');
  assert.match(await read.innerText(),/report\.md/);
  assert.match(await read.innerText(),/完整读过 1 次/);
  assert((await read.innerText()).includes('末次带回 · 消息 ' + (index+1)));
  await read.getByText(path,{exact:true}).click();
  assert.match(await read.innerText(),/交给主答/);
  assert(await client.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await highlight('q1-r-0-5','LOCAL');
  await client.reload();
  await mark.waitFor();
  assert.equal(await mark.textContent(),'LOCAL');
  const start = JSON.stringify(args).indexOf(secret);
  await highlight('q1-t1-' + start + '-' + secret.length,secret);
  await highlight('q3-m' + (index+1) + '-' + messages[index].content.indexOf(secret) + '-' + secret.length,secret);
  await highlight('q3-c-1-6',text.slice(1,7));
  assert.match(await focus.innerText(),/疑似把工具调用写成了正文/);
  await highlight('at'+terminal+'-q1-r-0-5','LOCAL');
  for (const hash of ['q1-t1-' + (start + secret.length) + '-1','q1-r-9999-1','q1-t1-1-513',
    'at' + (terminal-1) + '-q1-r-0-5','at' + (frame.through+1) + '-q1-r-0-5']) {
    await open(hash);
    assert.equal(await mark.count(),0);
    if (hash.startsWith('at')) assert.equal(await client.locator('[data-original]').count(),0);
  }
  assert.equal(await client.locator('#cursor').textContent(),'#0');
  await client.setViewportSize({width:1160,height:780});
  await highlight('q1-t1-' + (start + secret.length) + '-2','🍃');
  assert.equal(await client.locator('img[src="never"]').count(),0);
  const [download] = await Promise.all([client.waitForEvent('download'), client.locator('#report').click()]);
  const body = readFileSync(await download.path(),'utf8');
  assert.deepEqual(JSON.parse(body),JSON.parse(JSON.stringify(report)));
  assert(!body.includes(secret) && !body.includes('LOCAL_ONLY_RESPONSE_') && !body.includes('simulate'));
  assert.equal(tally.errors,0);
  assert.equal(tally.external,0);
  console.log(JSON.stringify(tally));
} finally {
  await browser?.close();
  rmSync(root,{recursive:true,force:true});
}
