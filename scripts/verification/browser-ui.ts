/** Offline Chrome panel with scripted SSE frames and delayed browser-action HTTP responses. */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { isBrowserAction, type BrowserAction, type BrowserView } from '../../packages/contracts/src/browser-contract.ts';
import { createApplication } from '../../apps/server/src/application.ts';

const base = realpathSync(tmpdir());
const temp = mkdtempSync(join(base, 'helm-browser-ui-'));
const workspace = join(temp, 'workspace');
const errors: string[] = [];
const checks: string[] = [];
let modelCalls = 0;

try {
  mkdirSync(workspace);
  mkdirSync(join(temp, '.git'));
  const app = await createApplication({
    dataDir: join(temp, 'data'), workspace, webRoot: resolve(import.meta.dirname, '../../apps/web'),
    demo: true, environment: {}, instructions: {}, worktreeRoot: join(temp, 'worktrees'),
    providerFactory: () => ({
      id: 'controlled-browser',
      async *stream() { modelCalls++; throw new Error('no model turns expected'); },
    }),
  });
  try {
    const origin = await app.listen(0);
    const { sessionId } = await app.service.createSession({ cwd: workspace, title: '面板验证' });
    const root = origin + '/api/sessions/' + sessionId + '/browser';
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(10_000);
      page.on('pageerror', e => errors.push(e.message));
      await page.route('**/*', route => {
        if (new URL(route.request().url()).origin === origin) return route.continue();
        errors.push('external request');
        return route.abort();
      });
      // Intercept only the controlled-browser stream. Session and global
      // EventSources still reach the real local service.
      await page.addInitScript(stream => {
        const Original = window.EventSource;
        window.EventSource = new Proxy(Original, {
          construct(target, args) {
            if (new URL(String(args[0]), location.href).href !== stream) return Reflect.construct(target, args);
            const source = Object.assign(new EventTarget(), { closed: false });
            Object.assign(window, { panelStream: source });
            return Object.assign(source, { close() { source.closed = true; } });
          },
        });
      }, root + '/stream');
      const actions: BrowserAction[] = [];
      const holdSelect = Promise.withResolvers<void>();
      const holdOldReply = Promise.withResolvers<void>();
      const oldActionStarted = Promise.withResolvers<void>();
      const holdGet = Promise.withResolvers<void>();
      const startGet = Promise.withResolvers<void>();
      let viewport = { width: 640, height: 480 };
      function state(pageId: string, revision: number): BrowserView {
        const tabs = ['A', 'B'].map(id => ({ id, url: 'about:blank#' + id, title: id, active: id === pageId }));
        return {
          sessionId, status: 'ready', control: 'human', revision, pageId,
          title: pageId, url: 'about:blank#' + pageId, tabs, viewport, error: null, updatedAt: revision * 10,
        };
      }
      const emit = async (type: string, data: unknown, retired = false) => page.evaluate(({ type, data, retired }) => {
        const stream = Reflect.get(window, retired ? 'retiredStream' : 'panelStream') as EventTarget;
        stream.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
      }, { type, data, retired });
      const disconnect = async () => {
        await page.evaluate(() => {
          const source = Reflect.get(window, 'panelStream') as EventTarget & { closed: boolean };
          Object.assign(window, { retiredStream: source });
          source.dispatchEvent(new Event('error'));
          if (!source.closed) throw new Error('Failed browser stream is still active');
        });
        await tab.getByText('等待服务确认浏览器状态…').waitFor();
        assert.ok(await tab.getByRole('button', { name: '启动浏览器' }).isDisabled());
        assert.equal(await tab.getByTitle('关闭浏览器').count(), 0);
        assert.equal(await sink.count(), 0);
        assert.equal(await img.count(), 0);
      };
      const reconnected = () => page.waitForFunction(() =>
        Reflect.get(window, 'panelStream') !== Reflect.get(window, 'retiredStream'));
      let clock = 1000;
      const frame = async (view: BrowserView, retired = false) => {
        const data = await page.evaluate(({ width, height }) => {
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          return canvas.toDataURL('image/png').split(',')[1];
        }, view.viewport);
        await emit('frame', {
          pageId: view.pageId, revision: view.revision, ...view.viewport, capturedAt: ++clock, mimeType: 'image/png', data,
        }, retired);
      };
      let active = state('A', 2);
      const seenSelect = Promise.withResolvers<void>();
      const seenResize = Promise.withResolvers<void>();
      const afterWarning = Promise.withResolvers<void>();
      const show = async (view: BrowserView) => {
        await emit('state', view);
        await frame(view);
      };
      await page.route(root, async route => {
        startGet.resolve();
        await holdGet.promise;
        await route.fulfill({ json: state('B', 999) });
      });
      await page.route(root + '/actions', async route => {
        const action: unknown = route.request().postDataJSON();
        if (!isBrowserAction(action)) { errors.push('invalid action'); return route.abort(); }
        actions.push(action);
        if (action.kind === 'type' && action.text === 'hold-response') {
          const reply = state('A', active.revision + 100);
          oldActionStarted.resolve();
          await holdOldReply.promise;
          return route.fulfill({ json: { accepted: true, requestId: action.requestId, view: reply } });
        }
        if (action.kind === 'select-tab') {
          seenSelect.resolve();
          await holdSelect.promise;
        }
        if (action.kind === 'resize') {
          viewport = { width: action.width, height: action.height };
        } else if (('revision' in action && action.revision !== active.revision)
          || ('pageId' in action && action.pageId !== active.pageId)) {
          errors.push('stale action ' + action.kind);
        }
        const next = state(action.kind === 'select-tab' ? action.tabId : active.pageId!, active.revision + 1);
        active = next;
        await show(next);
        await route.fulfill({ json: { accepted: true, requestId: action.requestId, view: next } });
        if (action.kind === 'resize') {
          if (next.pageId === 'B') afterWarning.resolve();
          else seenResize.resolve();
        }
      });

      const paint = async () => page.evaluate(async () => {
        await fetch('/api/info');
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      });
      const ready = async (id: string) => {
        await page.waitForFunction(id => {
          const img = document.querySelector<HTMLImageElement>('[data-browser-tab] img');
          return img?.alt === id && img.complete && img.naturalWidth > 0;
        }, id);
        await paint();
      };
      const tab = page.locator('[data-browser-tab]');
      const img = tab.locator('img');
      const sink = tab.getByLabel('浏览器键盘输入桥接');
      const paste = (value: string) => sink.evaluate((el, value) => {
        const clipboardData = new DataTransfer();
        clipboardData.setData('text/plain', value);
        el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
      }, value);
      const waitFor = async (pending: Promise<void>, name: string) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            pending,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error('Timed out: ' + name)), 10_000);
            }),
          ]);
        } finally { clearTimeout(timer); }
      };
      await page.goto(origin);
      await page.locator('[data-workbench-toggle]').click();
      await page.locator('[data-workbench-tab="browser"]').click();
      await waitFor(startGet.promise, 'initial browser view');
      await page.waitForFunction(() => Reflect.has(window, 'panelStream'));
      await show(active);
      await ready('A');
      const lateGet = page.waitForResponse(root);
      holdGet.resolve();
      await lateGet;
      await waitFor(seenResize.promise, 'initial panel resize');
      await ready('A');
      assert.equal(await tab.locator('[data-browser-url]').inputValue(), active.url);
      checks.push('late-initial-view');
      const inputActions = () => actions.filter(a => ['click', 'type', 'key', 'scroll'].includes(a.kind));
      // A switch is pending while the old frame can still receive UI input.
      await tab.getByRole('button', { name: 'B', exact: true }).click();
      await waitFor(seenSelect.promise, 'switch to B');
      try {
        await img.click();
        await paste('must-not-follow');
        await page.keyboard.type('x');
        assert.ok(await img.evaluate(el => {
          const rect = el.getBoundingClientRect();
          return !el.dispatchEvent(new WheelEvent('wheel', {
            clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2,
            deltaY: 100, bubbles: true, cancelable: true,
          }));
        }), 'the old frame must receive the wheel event before the tab changes');
      } finally { holdSelect.resolve(); }
      await ready('B');
      await tab.getByRole('alert').filter({ hasText: /操作未发送/ }).waitFor();
      // The alert changes panel height and triggers another viewport revision.
      // Wait for its actual frame before starting independent typing checks.
      await waitFor(afterWarning.promise, 'viewport after stale-input notice');
      await ready('B');
      assert.deepEqual(inputActions(), []);
      checks.push('queued-input-stays-on-A');

      // The active tab changes before the new frame is ready. Old frames,
      // mismatched viewport dimensions, and lower revisions remain invisible.
      const old = active;
      active = state('A', active.revision + 1);
      await emit('state', active);
      await img.waitFor({ state: 'detached' });
      await paste('no-frame');
      await frame(old);
      await frame({ ...active, revision: active.revision - 1 });
      await frame({ ...active, viewport: { ...viewport, width: viewport.width + 1 } });
      await emit('state', { ...active, sessionId: 'other', revision: 999 });
      await paint();
      assert.equal(await img.count(), 0);
      assert.deepEqual(inputActions(), []);
      await frame(active);
      await ready('A');
      checks.push('stale-and-missing-frame');

      const waitAction = (kind: string, text?: string) => page.waitForResponse(response => {
        if (response.url() !== root + '/actions') return false;
        const action = response.request().postDataJSON();
        return action.kind === kind && (!text || action.text === text);
      }).catch(error => {
        console.error({ waitingFor: kind, expectedText: text, actions, errors });
        throw error;
      });
      const click = waitAction('click');
      await img.click();
      await click;
      await ready('A');
      const typed = waitAction('type', 'c');
      await page.keyboard.type('abc');
      await typed;
      await ready('A');
      const pasted = waitAction('type', '中文粘贴');
      await paste('中文粘贴');
      await pasted;
      await ready('A');
      const scrolled = waitAction('scroll');
      await img.hover();
      await page.mouse.wheel(0, 144);
      await scrolled;
      await ready('A');
      assert.deepEqual(inputActions().map(a => a.kind === 'type' ? a.text : a.kind),
        ['click', 'a', 'b', 'c', '中文粘贴', 'scroll']);
      assert.ok(inputActions().every(a => 'pageId' in a && a.pageId === 'A'));
      checks.push('ordered-click-typing-paste-scroll');

      const compose = (type: string, data = '') => sink.evaluate((el, payload) => {
        el.dispatchEvent(new CompositionEvent(payload.type, { bubbles: true, data: payload.data }));
      }, { type, data });
      const chinese = waitAction('type', '输入法');
      await compose('compositionstart');
      await compose('compositionend', '输入法');
      await chinese;
      await ready('A');
      assert.equal(inputActions().length, 7);

      await compose('compositionstart');
      active = state('B', active.revision + 1);
      await show(active);
      await ready('B');
      await compose('compositionend', '不可跨页');
      await paint();
      assert.equal(inputActions().length, 7);
      checks.push('composition-bound-at-start');

      // A transient interruption can resume at the identical page and revision.
      // The old HTTP request, queued paste and in-progress IME must stay retired.
      const oldReply = waitAction('type', 'hold-response');
      await paste('hold-response');
      await waitFor(oldActionStarted.promise, 'old request');
      try {
        await paste('queued-before-disconnect');
        await compose('compositionstart');
        const oldBridge = await sink.elementHandle();
        await disconnect();
        await reconnected();
        await emit('state', active);
        await frame(active, true);
        await paint();
        assert.equal(await img.count(), 0);
        await frame(active);
        await ready('B');
        await oldBridge.evaluate(el => {
          (el as HTMLTextAreaElement).value = '迟到的输入';
          el.dispatchEvent(new InputEvent('input', { bubbles: true }));
        });
        await oldBridge.dispose();
        await compose('compositionend', '断流前的输入');
        const resumed = waitAction('type', 'fresh-input');
        await paste('fresh-input');
        await resumed;
        await ready('B');
      } finally { holdOldReply.resolve(); }
      await oldReply;
      await paint();
      assert.equal(await img.getAttribute('alt'), 'B');
      assert.deepEqual(inputActions().slice(7).map(a => a.kind === 'type' ? a.text : a.kind),
        ['hold-response', 'fresh-input']);
      checks.push('same-revision-reconnect-retires-input-and-late-http');

      // After a service restart the first valid state starts again at zero.
      await disconnect();
      await reconnected();
      await emit('state', { ...active, sessionId: 'wrong' });
      await emit('state', { ...active, status: 'invalid' });
      await frame(active);
      await paint();
      assert.equal(await img.count(), 0);
      assert.ok(await tab.getByRole('button', { name: '启动浏览器' }).isDisabled());
      await emit('state', { ...active, pageId: null, title: '', url: '', tabs: [],
        status: 'stopped', control: 'agent', revision: 0 });
      await emit('state', active, true);
      await emit('error', null, true);
      await paint();
      const startButton = tab.getByRole('button', { name: '启动浏览器' });
      assert.ok(await startButton.isEnabled());
      active = state('A', 0);
      const started = waitAction('start');
      await startButton.click();
      await started;
      await ready('A');
      assert.equal(actions.filter(a => a.kind === 'start').length, 1);
      checks.push('restart-accepts-zero-revision-without-old-events');

      // A restart can also fall between an early REST response and the
      // first stream, with no error event available to retire the GET.
      const earlyGet = page.waitForResponse(root);
      await page.reload();
      await (await earlyGet).finished();
      await paint();
      assert.equal(await tab.getByTitle('关闭浏览器').count(), 0);
      assert.ok(await startButton.isDisabled());
      await emit('state', { ...active, pageId: null, title: '', url: '', tabs: [],
        status: 'stopped', control: 'agent', revision: 0 });
      await paint();
      assert.ok(await startButton.isEnabled());
      checks.push('early-rest-view-cannot-establish-stream-identity');
      assert.deepEqual(errors, []);
      assert.equal(modelCalls, 0);
      console.log(JSON.stringify({ status: 'passed', chrome: browser.version(), checks, modelCalls }));
    } finally { await browser.close(); }
  } finally { await app.close(); }
} finally {
  assert.equal(dirname(temp), base);
  rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
