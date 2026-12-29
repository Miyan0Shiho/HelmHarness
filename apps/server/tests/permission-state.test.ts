import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { PermissionManager } from '../src/permissions/index.ts';
import { assertPrivateFile } from './file-permissions.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'hh-permission-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, 'permissions-v1.json'), manager: new PermissionManager(dir) };
}

const deny = { effect: 'deny', tool: 'write_file', scope: 'persistent' } as const;
const allow = { effect: 'allow', tool: 'edit', scope: 'session' } as const;

test('stored sandbox-auto falls back to ask on hosts without the sandbox, preserving explicit rules and preferences', t => {
  const { file, dir, manager } = fixture(t);
  manager.setMode('abc', 'sandbox-auto');
  manager.setMode('other', 'auto-edit');
  manager.addRule('abc', deny);
  const original = readFileSync(file, 'utf8');
  const limited = new PermissionManager(dir, { sandboxAvailable: false });
  const equipped = new PermissionManager(dir, { sandboxAvailable: true });
  const action = { sessionId: 'abc', toolName: 'edit', input: {}, definitionRequiresApproval: true };
  assert.equal(limited.getPolicy('abc').mode, 'ask');
  assert.equal(limited.getPolicy('other').mode, 'auto-edit');
  assert.equal(limited.evaluate(action).kind, 'ask');
  assert.equal(limited.evaluate({ ...action, toolName: 'browser_open' }).kind, 'ask');
  assert.equal(limited.evaluate({ ...action, toolName: 'write_file' }).kind, 'deny');
  assert.equal(equipped.getPolicy('abc').mode, 'sandbox-auto');
  assert.equal(equipped.evaluate(action).kind, 'allow');
  assert.equal(equipped.evaluate({ ...action, toolName: 'write_file' }).kind, 'deny');
  assert.equal(readFileSync(file, 'utf8'), original);
});

test('failed publication cannot grant a lasting permission in memory or leave a policy export', t => {
  const { dir, file, manager } = fixture(t);
  const before = manager.getPolicy('abc');
  mkdirSync(file); // force replacement failure even for the directory owner
  assert.throws(() => manager.addRule('abc', { ...allow, scope: 'persistent' }));
  assert.deepEqual(manager.getPolicy('abc'), before);
  assert.deepEqual(readdirSync(dir), ['permissions-v1.json']);
  assert.throws(() => manager.setMode('abc', 'sandbox-auto'));
  assert.deepEqual(manager.getPolicy('abc'), before);
  assert.deepEqual(readdirSync(dir), ['permissions-v1.json']);
});

test('failed session deletion retains its mode and transient deny rules', t => {
  const { file, manager } = fixture(t);
  manager.setMode('abc', 'plan');
  const before = manager.addRule('abc', { ...deny, scope: 'session' });
  rmSync(file);
  mkdirSync(file);
  assert.throws(() => manager.deleteSession('abc'));
  assert.deepEqual(manager.getPolicy('abc'), before);
});

test('mode, persistent rule deletion and transient rule creation form one update', t => {
  const { file, dir, manager } = fixture(t);
  const before = manager.addRule('abc', deny);
  const changes = { mode: 'auto-edit', addRule: allow, removeRuleId: before.persistentRules[0]!.id } as const;
  rmSync(file);
  mkdirSync(file);
  assert.throws(() => manager.update('abc', changes));
  assert.deepEqual(manager.getPolicy('abc'), before);
  rmSync(file, { recursive: true });
  const result = manager.update('abc', changes);
  assert.equal(result.mode, 'auto-edit');
  assert.equal(result.sessionRules[0]?.tool, allow.tool);
  assert.equal(result.persistentRules.length, 0);
  assert.deepEqual(new PermissionManager(dir).getPolicy('abc'), { ...result, sessionRules: [] });
  assertPrivateFile(file);
});

test('invalid updates fail before changing policy even via direct adapters', t => {
  const { file, manager } = fixture(t);
  const before = manager.addRule('abc', deny);
  const original = readFileSync(file, 'utf8');
  assert.throws(() => manager.update('abc', { mode: 'sandbox-auto', addRule: { ...allow, tool: '' } }));
  assert.throws(() => manager.addRule('abc', { ...deny, pattern: 'p'.repeat(513) }));
  assert.deepEqual(manager.getPolicy('abc'), before);
  assert.equal(readFileSync(file, 'utf8'), original);
});

test('policy snapshots never alias live persistent or session rules', t => {
  const { manager } = fixture(t);
  manager.addRule('abc', deny);
  const view = manager.addRule('abc', allow);
  view.persistentRules[0]!.effect = 'allow';
  view.sessionRules[0]!.effect = 'deny';
  assert.equal(manager.getPolicy('abc').persistentRules[0]?.effect, 'deny');
  assert.equal(manager.getPolicy('abc').sessionRules[0]?.effect, 'allow');
  assert.equal(manager.getPolicy('constructor').mode, 'ask');
});

test('invalid policy cannot silently erase deny rules, fall back or be overwritten', t => {
  const { file, dir } = fixture(t);
  for (const text of ['{"private":"never-print-this",', '{"version":2}', '{"version":1,"sessionModes":{"a":"unknown"}}']) {
    writeFileSync(file, text);
    assert.throws(() => new PermissionManager(dir), (error: Error) => {
      assert.match(error.message, /permissions-v1\.json/);
      assert.doesNotMatch(error.message, /never-print-this/);
      return true;
    });
    assert.equal(readFileSync(file, 'utf8'), text);
  }
});
