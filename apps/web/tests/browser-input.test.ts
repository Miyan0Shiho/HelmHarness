import assert from 'node:assert/strict';
import test from 'node:test';
import type { BrowserView } from '@helmharness/contracts';
import {
  acceptsBrowserView, acknowledgedGesture, mayDispatch, sameBrowserTarget,
} from '../src/lib/browser-input.ts';

const base: BrowserView = {
  sessionId: 'session', status: 'ready', control: 'human', revision: 9, pageId: 'A',
  url: 'about:blank', title: 'fixture', tabs: [], viewport: { width: 640, height: 480 },
  error: null, updatedAt: 90,
};
const next = { ...base, revision: 10, updatedAt: 100 };

test('initial GET and delayed HTTP responses cannot replace newer SSE state', () => {
  assert.ok(acceptsBrowserView('session', null, base));
  assert.ok(acceptsBrowserView('session', base, next));
  assert.ok(!acceptsBrowserView('session', next, base));
  assert.ok(!acceptsBrowserView('session', next, { ...next, updatedAt: 99 }));
  assert.ok(!acceptsBrowserView('session', null, { ...base, sessionId: 'other' }));
});

test('a new stream can establish a lower baseline while disconnected controls stay inert', () => {
  const rebooted = { ...base, revision: 0, status: 'stopped' as const, pageId: null };
  const chain = acknowledgedGesture(null, 'typing', base, next);
  assert.ok(!acceptsBrowserView('session', next, rebooted));
  assert.ok(acceptsBrowserView('session', null, rebooted));
  assert.ok(!mayDispatch(null, null, undefined, null));
  assert.ok(!mayDispatch(next, null, 'typing', chain));
  assert.ok(!mayDispatch(null, rebooted, undefined, null));
  assert.ok(!mayDispatch(next, rebooted, undefined, null));
});

test('only matching, acknowledged, contiguous input can continue on a newer frame', () => {
  for (const gesture of ['typing', 'scroll'] as const) {
    const chain = acknowledgedGesture(null, gesture, base, next);
    const end = { ...next, revision: 11, updatedAt: 110 };
    const confirmed = acknowledgedGesture(chain, gesture, next, end);
    assert.ok(mayDispatch(base, base, undefined, null));
    assert.ok(mayDispatch(base, next, gesture, chain));
    assert.ok(mayDispatch(base, end, gesture, confirmed));
    assert.ok(mayDispatch(next, end, gesture, confirmed));
    assert.ok(!mayDispatch(base, end, undefined, confirmed));
    assert.ok(!mayDispatch(base, end, gesture, chain));
    assert.ok(!mayDispatch(base, end, gesture, null));
    assert.ok(!mayDispatch(base, next, gesture === 'typing' ? 'scroll' : 'typing', chain));
    assert.equal(acknowledgedGesture(null, gesture, base, end), null);
    assert.equal(acknowledgedGesture(confirmed, undefined, base, next), null);
  }
});

test('changing page, session, URL, viewport or owner breaks the input chain', () => {
  for (const change of [
    { sessionId: 'other' }, { pageId: 'B' }, { url: 'about:blank#other' },
    { control: 'agent' as const }, { status: 'stopped' as const }, { viewport: { width: 641, height: 480 } },
  ]) {
    const changed = { ...next, ...change };
    assert.ok(!sameBrowserTarget(changed, next));
    assert.equal(acknowledgedGesture(null, 'typing', base, changed), null);
    assert.ok(!mayDispatch(base, changed, 'typing', acknowledgedGesture(null, 'typing', base, next)));
  }
});
