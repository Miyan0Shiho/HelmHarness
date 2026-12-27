import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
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

function temporaryVault() {
  const values = new Map<string, string>();
  const vault = {
    backend: 'macos-keychain' as const,
    get: (account: string) => values.get(account) ?? null,
    set(account: string, key: string) { values.set(account, key); return true; },
    delete: (account: string) => values.delete(account),
  };
  return { values, vault };
}

test('Keychain rotation and clearing publish only after a durable settings replacement', () => {
  const dataDir = directory();
  const { values, vault } = temporaryVault();
  const settings = new SettingsStore({ dataDir, vault, environment: {} });
  settings.update({ apiKey: 'fixture-initial' });
  const file = join(dataDir, 'settings-v1.json');
  assert.equal(readFileSync(file, 'utf8').includes('fixture-initial'), false);
  const first = [...values.keys()][0];
  assert.ok(first);
  renameSync(file, file + '.saved');
  mkdirSync(file);
  for (const input of [
    { provider: { baseUrl: 'https://second.example/' }, apiKey: 'fixture-new' },
    { apiKey: null }, { provider: { baseUrl: 'https://third.example/' } },
  ]) {
    assert.throws(() => settings.update(input));
    assert.equal(settings.credentials().apiKey, 'fixture-initial');
    assert.deepEqual([...values], [[first, 'fixture-initial']]);
  }
  rmdirSync(file);
  renameSync(file + '.saved', file);
  const reopened = new SettingsStore({ dataDir, vault, environment: {} });
  assert.equal(reopened.credentials().apiKey, 'fixture-initial');
  const view = reopened.update({ apiKey: 'fixture-next' });
  assert.equal(view.secretStorage, 'macos-keychain');
  assert.equal(values.has(first), false);
  assert.deepEqual([...values.values()], ['fixture-next']);
  reopened.update({ apiKey: null });
  assert.equal(values.size, 0);
});

test('an unavailable configured keychain never silently switches to a disk credential', () => {
  const dataDir = directory();
  const { values, vault } = temporaryVault();
  const settings = new SettingsStore({ dataDir, vault, environment: original });
  settings.update({ provider: { model: 'fixture-test' } });
  const read = () => readFileSync(join(dataDir, 'settings-v1.json'), 'utf8');
  const before = read();
  vault.set = () => false;
  assert.throws(() => settings.update({ apiKey: 'fixture-bind-failed' }), /Keychain/);
  assert.equal(read(), before);
  assert.equal(settings.credentials().apiKey, 'fixture-key-first');
  assert.equal(values.size, 0);
});

test('a file credential is labelled accurately after enabling the Keychain backend', () => {
  const dataDir = directory();
  new SettingsStore({ dataDir, environment: { HELMHARNESS_SECRET_STORE: 'file' } }).update({ apiKey: 'fixture-on-disk' });
  const { vault } = temporaryVault();
  const settings = new SettingsStore({ dataDir, vault, environment: {} });
  assert.equal(settings.view().secretStorage, 'file-fallback');
  settings.update({ apiKey: 'fixture-migrated' });
  assert.equal(settings.view().secretStorage, 'macos-keychain');
  assert.ok(!readFileSync(join(dataDir, 'settings-v1.json'), 'utf8').includes('fixture-'));
});

test('a failed Keychain readback restores the previous settings and retires the new account', () => {
  const dataDir = directory();
  const { values, vault } = temporaryVault();
  const settings = new SettingsStore({ dataDir, vault, environment: original });
  vault.get = () => null;
  assert.throws(() => settings.update({ apiKey: 'fixture-unconfirmed' }), /Keychain/);
  assert.equal(settings.credentials().apiKey, 'fixture-key-first');
  assert.equal(values.size, 0);
});

test('an unavailable retirement is reported without reviving a cleared key and retried on save', () => {
  const dataDir = directory();
  const { values, vault } = temporaryVault();
  const settings = new SettingsStore({ dataDir, vault, environment: {} });
  settings.update({ apiKey: 'fixture-stale' });
  const remove = vault.delete;
  vault.delete = () => false;
  const cleared = settings.update({ apiKey: null });
  assert.equal(cleared.credentialCleanupPending, true);
  assert.equal(cleared.hasApiKey, false);
  assert.throws(() => settings.credentials(), ModelNotConfiguredError);
  assert.equal(new SettingsStore({ dataDir, vault, environment: {} }).view().hasApiKey, false);
  vault.delete = remove;
  assert.equal(settings.update({}).credentialCleanupPending, undefined);
  assert.equal(values.size, 0);
});

test('connection probes apply origin binding before reading the vault and never persist one-shot overrides', () => {
  const dataDir = directory();
  const { vault } = temporaryVault();
  const settings = new SettingsStore({ dataDir, vault, environment: original });
  settings.update({ apiKey: 'fixture-saved' });
  const get = vault.get;
  let reads = 0;
  vault.get = account => { reads++; return get(account); };
  for (const baseUrl of ['https://different.example', 'http://first.example', 'https://first.example:8443',
    'file:///demo', 'http://first.example/?param=x', 'https://first.example/proxy#suffix']) {
    assert.ok(settings.probeTarget({ baseUrl }).error);
  }
  assert.equal(reads, 0);
  const independent = settings.probeTarget({ baseUrl: 'https://second.example/proxy/', apiKey: 'fixture-session' });
  assert.equal(independent.url?.href, 'https://second.example/proxy/v1/models');
  assert.equal(independent.apiKey, 'fixture-session');
  assert.equal(reads, 0);
  const current = settings.probeTarget({ baseUrl: 'https://FIRST.EXAMPLE:443/v1/' });
  assert.equal(current.url?.href, 'https://first.example/v1/models');
  assert.equal(current.apiKey, 'fixture-saved');
  assert.equal(reads, 1);
});

test('a stale client cannot overwrite an origin or key changed in another tab or before restart', () => {
  const dataDir = directory();
  const { vault, values } = temporaryVault();
  const settings = new SettingsStore({ dataDir, vault, environment: original });
  const expectedRevision = settings.view().revision;
  const saved = settings.update({ expectedRevision, apiKey: 'fixture-active' });
  assert.notEqual(saved.revision, expectedRevision);
  assert.throws(() => settings.update({ expectedRevision, apiKey: null }), { code: 'SETTINGS_CHANGED' });
  const restarted = new SettingsStore({ dataDir, vault, environment: original });
  assert.throws(() => restarted.update({ expectedRevision: saved.revision, apiKey: 'fixture-conflict' }), { code: 'SETTINGS_CHANGED' });
  assert.deepEqual([...values.values()], ['fixture-active']);
  assert.equal(restarted.credentials().apiKey, 'fixture-active');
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
