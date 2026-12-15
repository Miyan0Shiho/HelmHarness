import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PermissionManager, isDestructiveShellCommand, isSafeReadOnlyShellCommand } from '../src/permissions/index.ts';
import { GoalStore } from '../src/goals/index.ts';
import { QuestionManager, createQuestionTools } from '../src/questions/index.ts';
import { runJavaScript } from '../src/code-mode/javascript.ts';

test('4-tier PermissionManager enforces plan, ask, auto-edit, sandbox-auto, rules, and shell classifiers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hh-perm-'));
  try {
    const pm = new PermissionManager(dir);
    assert.equal(pm.getPolicy('s1').mode, 'ask');
    assert.equal(pm.evaluate({ sessionId: 's1', toolName: 'edit', input: { path: 'a.ts' }, definitionRequiresApproval: true }).kind, 'ask');

    // Plan mode blocks writes & mutating shell, allows reads & read-only shell
    pm.setMode('s1', 'plan');
    assert.equal(pm.evaluate({ sessionId: 's1', toolName: 'read_file', input: { path: 'a.ts' }, definitionRequiresApproval: false }).kind, 'allow');
    assert.equal(pm.evaluate({ sessionId: 's1', toolName: 'shell', input: { command: 'git status' }, definitionRequiresApproval: true }).kind, 'allow');
    assert.equal(pm.evaluate({ sessionId: 's1', toolName: 'edit', input: { path: 'a.ts' }, definitionRequiresApproval: true }).kind, 'deny');
    assert.equal(pm.evaluate({ sessionId: 's1', toolName: 'shell', input: { command: 'rm a.ts' }, definitionRequiresApproval: true }).kind, 'deny');

    // Auto-edit mode allows workspace edits and safe read-only shell, asks on mutating shell
    pm.setMode('s1', 'auto-edit');
    assert.equal(pm.evaluate({ sessionId: 's1', toolName: 'write_file', input: { path: 'a.ts' }, definitionRequiresApproval: true }).kind, 'allow');
    assert.equal(pm.evaluate({ sessionId: 's1', toolName: 'edit', input: { path: 'a.ts' }, definitionRequiresApproval: true }).kind, 'allow');
    assert.equal(pm.evaluate({ sessionId: 's1', toolName: 'shell', input: { command: 'git diff' }, definitionRequiresApproval: true }).kind, 'allow');
    assert.equal(pm.evaluate({ sessionId: 's1', toolName: 'shell', input: { command: 'pnpm test' }, definitionRequiresApproval: true }).kind, 'ask');

    // Session allow rule allows matching shell commands
    pm.addRule('s1', { effect: 'allow', tool: 'shell', pattern: 'pnpm test*', scope: 'session' });
    assert.equal(pm.evaluate({ sessionId: 's1', toolName: 'shell', input: { command: 'pnpm test --filter runtime' }, definitionRequiresApproval: true }).kind, 'allow');

    // Sandbox-auto mode allows normal shell/web/browser, still guards destructive shell & desktop
    pm.setMode('s1', 'sandbox-auto');
    assert.equal(pm.evaluate({ sessionId: 's1', toolName: 'shell', input: { command: 'npm run build' }, definitionRequiresApproval: true }).kind, 'allow');
    assert.equal(pm.evaluate({ sessionId: 's1', toolName: 'shell', input: { command: 'rm -rf /tmp/foo' }, definitionRequiresApproval: true }).kind, 'ask');
    assert.equal(pm.evaluate({ sessionId: 's1', toolName: 'desktop_click', input: { x: 10, y: 10 }, definitionRequiresApproval: true }).kind, 'ask');

    // Safe classifier & destructive guard sanity
    assert.equal(isSafeReadOnlyShellCommand('git log -n 5'), true);
    assert.equal(isSafeReadOnlyShellCommand('git status && rm -rf .'), false);
    assert.equal(isDestructiveShellCommand('git push origin main --force'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GoalStore cancel action transitions to terminal cancelled and frees the session goal slot', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hh-goal-cancel-'));
  const store = GoalStore.open({ dataDir: dir });
  try {
    const g1 = store.create({ sessionId: 's1', objective: 'First goal', sourceRequest: 'Do first' });
    // Cannot create second while open
    assert.throws(() => store.create({ sessionId: 's1', objective: 'Second goal', sourceRequest: 'Do second' }));
    // Cancel frees the slot immediately without requiring fake completion evidence
    const cancelled = store.update({
      sessionId: 's1',
      goalId: g1.goalId,
      expectedRevision: g1.revision,
      action: { kind: 'cancel', reason: 'User abandoned' },
    });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(store.getOpen('s1'), null);
    const g2 = store.create({ sessionId: 's1', objective: 'Second goal', sourceRequest: 'Do second' });
    assert.equal(g2.status, 'active');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('QuestionManager emits asked/resolved events with zero race and ask_user supports 0-option free text', async () => {
  const manager = new QuestionManager();
  const seen: string[] = [];
  manager.subscribe(ev => {
    seen.push(`${ev.kind}:${manager.listPending(ev.prompt.sessionId).length}`);
  });
  const tools = createQuestionTools(manager, { sessionId: 's1' });
  const prepared = await tools.prepare(
    { id: 'c1', name: 'ask_user', argumentsJson: '{}' },
    { questions: [{ id: 'domain', question: 'What domain should we deploy to?' }] },
  );
  const runPromise = tools.execute(prepared, {
    runId: 'r1',
    sessionId: 's1',
    toolCallId: 'c1',
    signal: new AbortController().signal,
  });
  const pending = manager.listPending('s1');
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.questions[0]?.options.length, 0);
  assert.equal(pending[0]?.questions[0]?.allowCustom, true);
  manager.resolve(pending[0]!.questionId, {
    action: 'answer',
    answers: [{ id: 'domain', selected: [], customText: 'app.example.com' }],
  });
  const res = await runPromise;
  assert.equal(res.isError, false);
  assert.ok(res.content.includes('app.example.com'));
  assert.deepEqual(seen, ['asked:1', 'resolved:0']);
});

test('Code Mode console.log handles undefined/Error/NaN/circular values without crashing', async () => {
  const res = await runJavaScript({
    code: `
      const obj = { a: 1, b: undefined, n: NaN };
      obj.self = obj;
      console.log(undefined, null, obj, new Error('sample'));
      return { ok: true };
    `,
    timeoutMs: 5_000,
    context: {
      runId: 'r1',
      sessionId: 's1',
      toolCallId: 't1',
      signal: new AbortController().signal,
      invokeTool: async () => ({ content: '', isError: false }),
    },
  });
  assert.equal(res.isError, false, res.content);
  assert.ok(res.content.includes('undefined'));
  assert.ok(res.content.includes('[Circular]'));
});
