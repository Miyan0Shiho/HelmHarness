// Run after pnpm build with: node apps/web/tests/memory-session-ui.mjs
// Every request is fulfilled from the local production bundle or the synthetic fixture below.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const origin = 'http://memory.localhost';
const sourceA = { sessionId: 'old-A', title: '原会话', cwd: '/work/first', updatedAt: 2 };
const sourceB = { sessionId: 'old-B', title: '另一个会话', cwd: '/work/second/' + 'nested-directory/'.repeat(6), updatedAt: 1 };
const sessions = [sourceA, sourceB];
const config = { enabled: true, use: true, generate: true };
const notes = [{ noteId: 'one', text: '待撤回笔记', kind: 'remember', projectScope: 'global' }];
const outputs = [{ sessionId: sourceA.sessionId, slug: '测试记录', usageCount: 0, summary: '旧记录' }];
const status = () => ({ config, counts: { outputs: outputs.length, notes: notes.length } });
const flags = { use: true, generate: true };
const errors = [];
const creations = [];
const release = Promise.withResolvers();
let noteDeletes = 0;
let outputDeletes = 0;
let clears = 0;
let freshReads = 0;

async function respond(route) {
  const request = route.request();
  const { origin: host, pathname } = new URL(request.url());
  const method = request.method();
  const json = (value, status = 200) => route.fulfill({ json: value, status });
  if (host !== origin) {
    errors.push('unexpected host ' + host);
    return route.abort();
  }
  if (pathname === '/' || /^\/assets\/[\w.-]+$/.test(pathname)) {
    return route.fulfill({ path: fileURLToPath(new URL('../dist' + (pathname === '/' ? '/index.html' : pathname), import.meta.url)) });
  }
  if (method === 'GET') {
    if (pathname === '/api/info') return json({ demo: true, configured: true });
    if (pathname === '/api/settings') return json({ provider: { baseUrl: origin, model: 'offline' } });
    if (pathname === '/api/settings/models') return json({ models: [] });
    if (pathname === '/api/sessions') return json(sessions);
    if (pathname === '/api/memory/status') return json(status());
    if (pathname === '/api/memory/notes') return json({ notes });
    if (pathname === '/api/memory/outputs') return json({ outputs });
    if (pathname === '/api/memory/scopes') return json({ scopes: [] });
    if (pathname.endsWith('/stream')) return route.fulfill({ status: 204 });
    const session = sessions.find(s => pathname === '/api/sessions/' + s.sessionId);
    if (session?.sessionId === 'new-session' && ++freshReads === 1) {
      return json({ error: { message: '新会话已不可用' } }, 404);
    }
    if (session) return json({
      session: session.sessionId === 'new-session' && freshReads === 2 ? { ...session, cwd: sourceA.cwd } : session,
      lastSeq: 0, activity: { kind: 'idle' }, approvals: [], checkpoint: null,
      messages: session === sourceA ? [{ role: 'user', content: '只在旧会话显示' }]
        : freshReads === 3 ? [{ role: 'user', content: '另一窗口已使用' }] : [],
    });
    if (!pathname.endsWith('/memory')) return json({}, 404);
  }
  if (pathname.endsWith('/memory') && pathname.startsWith('/api/sessions/') && ['GET', 'PUT'].includes(method)) {
    const sessionId = pathname.split('/')[3];
    if (method === 'PUT') Object.assign(flags, request.postDataJSON());
    return json({ sessionId, flags, scope: { projectScope: sessionId } });
  }
  if (method === 'PUT' && pathname === '/api/memory/config') {
    Object.assign(config, request.postDataJSON());
    return json(status());
  }
  if (method === 'DELETE' && pathname === '/api/memory/notes/one') {
    if (++noteDeletes === 1) return json({ retracted: false });
    if (noteDeletes === 2) return json({ error: { message: '笔记请求失败' } }, 503);
    notes.pop();
    return json({ retracted: true });
  }
  if (method === 'DELETE' && pathname === '/api/memory/outputs/old-A') {
    if (++outputDeletes === 1) return json({ deleted: false });
    outputs.pop();
    return json({ deleted: true });
  }
  if (method === 'DELETE' && pathname === '/api/memory') {
    if (++clears === 1) return json({ ok: false });
    if (clears === 2) return json({ error: { message: '清空请求失败' } }, 503);
    return json({ ok: true });
  }
  if (method === 'POST' && pathname === '/api/sessions') {
    creations.push(request.postDataJSON());
    if (creations.length === 1) return json({ error: { message: '创建请求失败' } }, 503);
    await release.promise;
    const created = { sessionId: 'new-session', title: '新会话', cwd: sourceB.cwd, updatedAt: 10 };
    sessions.push(created);
    return json(created);
  }
  errors.push(method + ' ' + pathname);
  return route.abort();
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', respond);
  await page.goto(origin);
  await page.getByText('只在旧会话显示', { exact: true }).waitFor();
  await page.locator('[data-nav-settings]').click();
  await page.locator('[data-settings-tab="memory"]').click();
  const button = name => page.getByRole('button', { name, exact: true });
  const notice = page.getByRole('complementary', { name: '长期记忆与会话历史' });
  const dialog = page.getByRole('dialog');
  const active = () => page.evaluate(() => localStorage.getItem('helmharness.v2.activeSessionId'));
  const limits = /只影响长期记忆.*原对话、工具回执和历史推理.*发给模型.*导出的副本不会删除/;
  async function checkNotice(message) {
    await notice.getByText(message).waitFor();
    assert.match(await notice.innerText(), limits);
    assert.equal(await active(), sourceA.sessionId);
  }
  const retract = button('撤回笔记');
  await button('同目录新会话').click();
  await button('取消').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(creations, []);
  await retract.click();
  await checkNotice('本次未撤回笔记');
  assert.doesNotMatch(await page.locator('body').innerText(), /已删除笔记|已撤回笔记/);
  await retract.click();
  await checkNotice('笔记请求失败');
  await retract.click();
  await checkNotice('已撤回笔记');
  await retract.waitFor({ state: 'hidden' });
  await button('删除记忆条目').click();
  await checkNotice('本次未删除记忆条目');
  await button('删除记忆条目').click();
  await checkNotice('已删除记忆条目');
  await page.getByRole('switch', { name: '本会话使用记忆' }).click();
  await checkNotice('所选会话已停用记忆引用');
  await page.getByRole('switch', { name: '启用长期记忆' }).click();
  await checkNotice('已停用长期记忆');
  await page.setViewportSize({ width: 375, height: 740 });
  for (const message of ['未确认清空', '清空请求失败', '已清空全部长期记忆']) {
    await button('清空全部').click();
    assert.match(await dialog.innerText(), limits);
    await button('确认清空').click();
    await checkNotice(message);
  }
  assert.ok(await notice.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return rect.top >= 0 && rect.bottom <= innerHeight && el.scrollWidth <= el.clientWidth;
  }));
  assert.deepEqual(creations, []);

  await button('同目录新会话').click();
  assert.match(await dialog.innerText(), /不复制原对话、工具回执或历史推理/);
  assert.match(await dialog.innerText(), /工作区规则.*有效记忆.*文件内容.*独立记忆/);
  assert.match(await dialog.innerText(), /原会话单独关闭的记忆开关不会沿用/);
  await dialog.getByText(sourceA.cwd).waitFor();
  await dialog.locator('#memory-source-session').click();
  await page.getByRole('menuitemradio', { name: /另一个会话/ }).click();
  await dialog.getByText(sourceB.cwd, { exact: true }).waitFor();
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
  await button('创建新会话').click();
  await dialog.getByText('创建请求失败').waitFor();
  assert.equal(await active(), sourceA.sessionId);
  await button('创建新会话').click();
  await button('创建中…').waitFor();
  assert.ok(await button('创建中…').isDisabled());
  assert.ok(await dialog.locator('#memory-source-session').isDisabled());
  await page.keyboard.press('Escape');
  assert.ok(await dialog.isVisible());
  release.resolve();
  await dialog.getByText('已创建新会话').waitFor();
  assert.deepEqual(creations, [{ cwd: sourceB.cwd }, { cwd: sourceB.cwd }]);
  assert.equal(await active(), sourceA.sessionId);
  assert.equal(freshReads, 0);
  for (const message of ['新会话已不可用', '会话已变化', '会话已变化']) {
    const opened = page.waitForResponse(response => response.url() === origin + '/api/sessions/new-session');
    await button('打开新会话').click();
    await opened;
    await dialog.getByText(message).waitFor();
    assert.equal(await active(), sourceA.sessionId);
    assert.equal(creations.length, 2);
  }
  await button('打开新会话').click();
  await page.locator('[data-composer-input][contenteditable="true"]').waitFor();
  assert.equal(await active(), 'new-session');
  assert.doesNotMatch(await page.locator('body').innerText(), /只在旧会话显示/);
  assert.equal(creations.length, 2);
  assert.deepEqual(errors, []);
  console.log('Memory UI passed: withdrawal, clear, disabling, narrow layout, failure, busy state, explicit session switch.');
} finally {
  release.resolve();
  await browser.close();
}
