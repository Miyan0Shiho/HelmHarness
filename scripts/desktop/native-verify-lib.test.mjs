import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isPngSignature, isVisibleWindow, selectOwnVisibleWindow } from './native-verify-lib.mjs';

const windowRecord = (windowId, overrides = {}) => ({
  windowId: String(windowId),
  title: 'HelmHarness Desktop Fixture',
  bounds: { x: 0, y: 0, width: 520, height: 360 },
  isOnScreen: true,
  ...overrides,
});

test('hidden and zero-sized windows are never selected', () => {
  assert.equal(isVisibleWindow(windowRecord(1, { isOnScreen: false })), false);
  assert.equal(isVisibleWindow(windowRecord(1, { bounds: { x: 0, y: 0, width: 0, height: 360 } })), false);
  const hidden = windowRecord(10, { isOnScreen: false });
  const visible = windowRecord(11);
  assert.equal(selectOwnVisibleWindow([hidden, visible], { windowNumber: 10 }), null,
    'an exact but hidden window must not be silently replaced');
  assert.equal(selectOwnVisibleWindow([hidden, visible], { windowNumber: 11 })?.windowId, '11');
});

test('a known windowNumber selects the fixture window and rejects stale state', () => {
  const first = windowRecord(21, { title: 'Other title' });
  const second = windowRecord(22, { title: 'HelmHarness Desktop Fixture' });
  assert.equal(selectOwnVisibleWindow([first, second], { windowNumber: 22 })?.windowId, '22');
  assert.equal(selectOwnVisibleWindow([first], { windowNumber: 22 }), null);
});

test('without a windowNumber only a unique visible fixture title is accepted', () => {
  const hidden = windowRecord(31, { isOnScreen: false });
  const visible = windowRecord(32);
  assert.equal(selectOwnVisibleWindow([hidden, visible], null)?.windowId, '32');
  assert.equal(selectOwnVisibleWindow([visible, windowRecord(33, { title: 'Unrelated' })], null)?.windowId, '32');
  assert.equal(selectOwnVisibleWindow([visible, windowRecord(33, { title: 'Unrelated' })], { windowNumber: 0 })?.windowId, '32');
});

test('only decoded PNG bytes pass the signature check', () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  assert.equal(isPngSignature(png), true);
  assert.equal(isPngSignature(Uint8Array.from([0x89, 0x50, 0x4e, 0x47])), false);
  assert.equal(isPngSignature(new Uint8Array()), false);
});