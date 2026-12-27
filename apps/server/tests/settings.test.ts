import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { ModelNotConfiguredError, SettingsStore } from '../src/settings.ts';
import { assertPrivateFile } from './file-permissions.ts';

const directories: string[] = [];
function directory() {
  const path = mkdtempSync(join(tmpdir(), 'helmharness-settings-'));
  directories.push(path);
  return path;
}
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }); });
const original = {
  HELMHARNESS_BASE_URL: 'https://first.example/v1',
  HELMHARNESS_API_KEY: 'fixture-key-first',
};

test('public settings never expose the credential and use only project-bound environment variables', () => {
  const settings = new SettingsStore({ dataDir: directory(), environment: original });
  assert.equal(settings.credentials().apiKey, 'fixture-key-first');
  assert.equal(settings.view().credentialSource, 'environment');
  assert.equal(JSON.stringify(settings.view()).includes('fixture-key'), false);
  const unbound = new SettingsStore({ dataDir: directory(), environment: { OPENAI_API_KEY: 'fixture-unbound' } });
  assert.equal(unbound.view().hasApiKey, false);
  assert.throws(() => unbound.credentials(), ModelNotConfiguredError);
});

test('switching origin without a new key remains unconfigured across restart', () => {
  const dataDir = directory();
  const settings = new SettingsStore({ dataDir, environment: original });
  settings.update({ provider: { baseUrl: 'https://second.example/v1' } });
  assert.equal(settings.view().hasApiKey, false);
  assert.throws(() => settings.credentials(), ModelNotConfiguredError);
  const reopened = new SettingsStore({ dataDir, environment: original });
  assert.equal(reopened.view().provider.baseUrl, 'https://second.example/v1');
  assert.equal(reopened.view().hasApiKey, false);
  assert.throws(() => reopened.credentials(), ModelNotConfiguredError);
});

test('same-origin environment fallback is bound when persisted, including after restart', () => {
  const dataDir = directory();
  new SettingsStore({ dataDir, environment: original }).update({ provider: { model: 'fixture-model' } });
  const same = new SettingsStore({ dataDir, environment: original });
  assert.equal(same.credentials().apiKey, 'fixture-key-first');
  const different = new SettingsStore({ dataDir, environment: {
    HELMHARNESS_BASE_URL: 'https://unrelated.example', HELMHARNESS_API_KEY: 'fixture-unrelated',
  } });
  assert.equal(different.view().hasApiKey, false);
  assert.throws(() => different.credentials(), ModelNotConfiguredError);
});

test('a saved key stays with its provider and does not inherit an unrelated environment key', () => {
  const dataDir = directory();
  const settings = new SettingsStore({ dataDir, environment: original });
  settings.update({ provider: { baseUrl: 'https://second.example/v1' }, apiKey: 'fixture-key-second' });
  const reopened = new SettingsStore({ dataDir, environment: original });
  assert.equal(reopened.credentials().apiKey, 'fixture-key-second');
  assert.equal(reopened.view().credentialSource, 'saved');
  assert.equal(JSON.stringify(reopened.view()).includes('fixture-key'), false);
  assertPrivateFile(join(dataDir, 'settings-v1.json'));
});

test('clearing a credential is explicit and persists even when an environment key exists', () => {
  const dataDir = directory();
  const settings = new SettingsStore({ dataDir, environment: original });
  settings.update({ apiKey: null });
  assert.equal(settings.view().hasApiKey, false);
  assert.equal(new SettingsStore({ dataDir, environment: original }).view().hasApiKey, false);
});

test('invalid updates leave the saved provider and credential unchanged', () => {
  const dataDir = directory();
  const settings = new SettingsStore({ dataDir, environment: original });
  settings.update({ apiKey: 'fixture-saved' });
  const before = readFileSync(join(dataDir, 'settings-v1.json'), 'utf8');
  for (const input of [
    { provider: { baseUrl: 'https://user:password@example.com' } },
    { provider: { baseUrl: 'file:///tmp/fixture' } },
    { provider: { maxOutputTokens: 2_000_000 } },
    { provider: { contextWindow: 1000, maxOutputTokens: 600 } },
    { provider: { contextWindow: 1000, maxOutputTokens: 488 } },
    { apiKey: '' },
  ]) assert.throws(() => settings.update(input));
  assert.equal(readFileSync(join(dataDir, 'settings-v1.json'), 'utf8'), before);
  assert.equal(settings.credentials().apiKey, 'fixture-saved');
});

test('tampering with the saved provider cannot redirect an existing credential', () => {
  const dataDir = directory();
  new SettingsStore({ dataDir, environment: original }).update({ apiKey: 'fixture-saved' });
  writeFileSync(join(dataDir, 'settings-v1.json'), JSON.stringify({
    version: 1,
    provider: { baseUrl: 'https://other.example', model: 'fixture', reasoningEffort: 'low', contextWindow: 1000, maxOutputTokens: 100 },
    credential: { kind: 'saved', origin: 'https://first.example', apiKey: 'fixture-saved' },
  }));
  assert.throws(() => new SettingsStore({ dataDir, environment: original }));
});

test('invalid saved JSON cannot echo credential text through its error message', () => {
  const dataDir = directory();
  writeFileSync(join(dataDir, 'settings-v1.json'), '{"apiKey":"fixture-do-not-echo", invalid');
  assert.throws(() => new SettingsStore({ dataDir, environment: original }), error =>
    error instanceof Error && !error.message.includes('fixture-do-not-echo'));
});
