import assert from 'node:assert/strict'
import test from 'node:test'
import { permissionLabel, primaryControl } from '../src/desktop/display.ts'
import { desktopPermissionsPath, isDesktopPermissionsResponse } from '../shared/desktop-contract.ts'

test('desktop actions preserve ownership transitions and unknown permission states', () => {
  assert.equal(primaryControl('agent'), 'take')
  assert.equal(primaryControl('human'), 'release')
  assert.equal(primaryControl('draining'), null)
  assert.equal(primaryControl('releasing'), null)
  assert.equal(permissionLabel(undefined), '尚未检查')
  assert.equal(permissionLabel(false), '需要开启')
  assert.equal(permissionLabel(true), '已允许')
  assert.equal(desktopPermissionsPath('session / a'), '/api/sessions/session%20%2F%20a/desktop/permissions')
})

test('permissions boundary accepts missing grants without treating them as request failures', () => {
  assert.equal(isDesktopPermissionsResponse({ requestId: 'fixture', accepted: true, permissions: {
    accessibility: false, screenRecording: false, sessionLocked: null, platform: 'darwin',
    helperPath: '/fixture/Helper.app', settings: { accessibility: 'Settings > Accessibility', screenRecording: 'Settings > Screen Recording' },
  } }), true)
  assert.equal(isDesktopPermissionsResponse({ requestId: 'fixture', accepted: true, permissions: { accessibility: true } }), false)
})
