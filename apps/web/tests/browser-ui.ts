/**
 * Pure browser-panel mapping checks. No browser or fixture needed.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  canHumanAct,
  fitViewport,
  mapPointerToViewport,
  normalizeAddress,
  tabLabel,
} from '../src/browser/browser-ui.ts'

test('normalizeAddress accepts hosts, local hosts and http(s), rejects other schemes', () => {
  assert.equal(normalizeAddress('example.com'), 'https://example.com/')
  assert.equal(normalizeAddress('localhost:3000'), 'http://localhost:3000/')
  assert.equal(normalizeAddress('127.0.0.1:8080/a'), 'http://127.0.0.1:8080/a')
  assert.equal(normalizeAddress('http://example.com/x'), 'http://example.com/x')
  assert.equal(normalizeAddress('javascript://alert(1)'), undefined)
  assert.equal(normalizeAddress('file:///etc/passwd'), undefined)
  assert.equal(normalizeAddress('https://'), undefined)
  assert.equal(normalizeAddress('   '), undefined)
})

test('mapPointerToViewport maps and clamps into the page viewport', () => {
  const image = { left: 100, top: 50, width: 512, height: 350 }
  assert.deepEqual(mapPointerToViewport({ clientX: 356, clientY: 225 }, image, { width: 1024, height: 700 }), { x: 512, y: 350 })
  assert.deepEqual(mapPointerToViewport({ clientX: 100, clientY: 50 }, image, { width: 1024, height: 700 }), { x: 0, y: 0 })
  assert.equal(mapPointerToViewport({ clientX: 99, clientY: 50 }, image, { width: 1024, height: 700 }), undefined)
  assert.equal(mapPointerToViewport({ clientX: 356, clientY: 225 }, { ...image, width: 0 }, { width: 1024, height: 700 }), undefined)
  // At 100%, local panning changes the image origin, not its viewport scale.
  assert.deepEqual(mapPointerToViewport({ clientX: 64, clientY: 220 }, { left: -160, top: 120, width: 1024, height: 700 },
    { width: 1024, height: 700 }), { x: 224, y: 100 })
})

test('fitViewport preserves aspect ratio inside the content box', () => {
  const fit = fitViewport({ width: 1024, height: 700 }, 623, 739)
  assert.equal(fit.width, 623)
  assert.ok(fit.height <= 426 && fit.height >= 424)
  assert.ok(fit.scale > 0.6 && fit.scale < 0.61)
  assert.deepEqual(fitViewport({ width: 0, height: 700 }, 623, 739), { width: 0, height: 0, scale: 1 })
})

test('tabLabel falls back to the address host and canHumanAct requires human + fresh view', () => {
  assert.equal(tabLabel('  ', 'http://127.0.0.1:8080/x'), '127.0.0.1:8080')
  assert.equal(tabLabel('标题', 'http://x'), '标题')
  assert.equal(tabLabel('', 'not a url'), 'not a url')
  assert.equal(tabLabel('', ''), '新标签页')
  const view = {
    sessionId: 's', status: 'ready' as const, control: 'human' as const, revision: 1, pageId: 'p',
    url: 'http://x/', title: 'x', tabs: [], viewport: { width: 10, height: 10 }, error: null, updatedAt: 1,
  }
  assert.equal(canHumanAct(view, true, false), true)
  assert.equal(canHumanAct(view, false, false), false)
  assert.equal(canHumanAct({ ...view, control: 'agent' as const }, true, false), false)
})
