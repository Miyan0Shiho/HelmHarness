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
  const file = join(root,'private.html');
  let url = pathToFileURL(file).href;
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
  // A repeated attachment can be the only remaining copy of one
  // physical line, while its neighbour is still in the user's message.
  const revised = 'part-97 approved', first = 'part-97 on hold';
  const verify = { ...corePlan(), id:'read-copies', contextEvidence:'recover', captureToolIds:true,
    inputBudget:3400, steps:8, maxRequests:14, files:{ 'base.txt': first + '\n' },
    stages:[{text:'Check the original.',writes:[],compact:true,reopen:true},
      {text:'Compare 🍃 ' + revised + ' with the original.',writes:[],add:{
        'change.txt':'Revision\n' + revised + '\n', 'bulk.txt':'item '.repeat(3000),
        'closer.txt':'One more item.\n', 'finish.txt':'Last item.\n',
      }}] };
  const task = join(root,'copy-check');
  const lookup = path => ['read_file',{path}];
  const completed = await runStudy(verify, task, offlineGate(verify, [
    [[lookup('base.txt')], 'checked'],
    [[lookup('change.txt')], [lookup('bulk.txt')], [lookup('closer.txt')], [lookup('finish.txt')], 'done'],
  ]));
  assert.equal(completed.stopped,null);
  const shared = reviewFrame(task);
  const last = diagnose(shared.data).requests.at(-1), end = last.tries[0].end;
  const history = JSON.parse(shared.local[end].inputs[0].body).messages;
  const pos = history.findIndex(m => m.role === 'user' && m.content.includes(revised));
  assert(pos >= 0);
  const normalCopy = page(snapshot(readExport(join(task,'trace.json')).bundle,shared.through));
  assert(!normalCopy.includes(revised) && !normalCopy.includes(first) && !normalCopy.includes('function checkCopies('));
  const copy = join(root,'copies.html');
  writeFileSync(copy,page(shared),{flag:'wx',mode:0o600});
  url = pathToFileURL(copy).href;
  await open('w6');
  const useReplays = focus.getByRole('checkbox',{name:'计入回放'});
  await useReplays.check();
  await focus.getByRole('button',{name:'核对附注复用'}).click();
  const summary = focus.locator('.source-reuse');
  assert.match(await summary.innerText(),/重复附注中的 2 行原文已核对 2 行，其中 1 行/);
  await useReplays.uncheck();
  assert.equal(await summary.count(),0);
  await open('at'+(end-1)+'-q'+last.q);
  assert.equal(await focus.getByText('其余正文未见同文',{exact:true}).count(),0);
  await open('at'+end+'-q'+last.q);
  assert.match(await focus.innerText(), /索引 \d+ 份，本次可用 \d+ 份/);
  assert.match(await focus.innerText(), /形成 [1-9]\d* 个匹配组/);
  await focus.getByText(/^原行与检索来源 · 已核对/).first().click();
  assert.equal(await focus.getByText('其余正文未见同文',{exact:true}).count(),1);
  await focus.getByRole('button',{name:'同文在消息 '+(pos+1),exact:true}).click();
  const pin = 'at'+end+'-q'+last.q+'-m'+(pos+1)+'-'+history[pos].content.indexOf(revised)+'-'+revised.length;
  assert.equal(new URL(client.url()).hash,'#'+pin);
  assert.equal(await mark.textContent(),revised);
  await client.setViewportSize({width:360,height:850});
  await highlight(pin,revised);
  // Only the aggregate is displayed in a non-private trace. A damaged count
  // must not be presented as a successful validation.
  const standard = snapshot(readExport(join(task,'trace.json')).bundle, shared.through);
  const change = standard.data.events.find(row => row.traceSeq === last.inputs.find(m => m.kind === 'supplemented_read').budget);
  assert(change?.fields?.readEvidence?.scan);
  const normalFile = join(root,'normal.html');
  writeFileSync(normalFile,normalCopy,{flag:'wx',mode:0o600});
  url = pathToFileURL(normalFile).href;
  await open('q'+last.q);
  assert.match(await focus.innerText(),/形成 [1-9]\d* 个匹配组/);
  assert(!((await focus.innerText()).includes(revised)));
  const altered = join(root,'inconsistent.html');
  change.fields.readEvidence.scan.denied++;
  writeFileSync(altered,page(standard),{flag:'wx',mode:0o600});
  url = pathToFileURL(altered).href;
  await open('q'+last.q);
  assert.match(await focus.innerText(),/来源计数不一致/);
  assert.equal(tally.errors,0);
  assert.equal(tally.external,0);
  console.log(JSON.stringify(tally));
} finally {
  await browser?.close();
  rmSync(root,{recursive:true,force:true});
}
