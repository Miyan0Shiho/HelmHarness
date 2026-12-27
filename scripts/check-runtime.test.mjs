import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { supportedNodeRange, supportsNode } from './check-runtime.mjs';

test('the runtime gate respects the 22.x patch floor and the test runner major range', () => {
  for (const version of ['21.9.0', '22.18.0', '22.22.1', '23.0.0', '23.11.0', '24.0.0-rc.1', '24']) {
    assert.equal(supportsNode(version), false, version);
  }
  for (const version of ['22.22.2', '22.23.0', '24.0.0', '25.0.0', '26.1.2']) {
    assert.equal(supportsNode(version), true, version);
  }
  assert.ok(supportsNode(readFileSync(new URL('../.node-version', import.meta.url), 'utf8').trim()));
});

test('workspace manifests and preinstall agree on supported Node versions', () => {
  for (const dir of ['.', 'apps/server', 'apps/web', 'packages/contracts', 'packages/runtime']) {
    const file = new URL('../' + dir + '/package.json', import.meta.url);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).engines?.node, supportedNodeRange, dir);
  }
});
