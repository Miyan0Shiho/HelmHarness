import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import type { Provider, ProviderEvent } from '@helmharness/runtime';
import { createHttpServer } from '../src/http.ts';
import { createHarnessService } from '../src/service.ts';
import { SettingsStore } from '../src/settings.ts';
import { openHarnessStore } from '../src/storage/index.ts';
import { CheckpointManager, wrapToolsWithCheckpoints } from '../src/checkpoints/index.ts';
import { sandboxAvailable } from '../src/execution/index.ts';
import { createLocalTools } from '../src/tools/local-tools.ts';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitForIdle(
  service: ReturnType<typeof createHarnessService>,
  sessionId: string,
  timeoutMs = 8000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const approved = new Set<string>();
  while (Date.now() < deadline) {
    const view = await service.getSession({ sessionId });
    for (const req of view.approvals) {
      if (!sandboxAvailable()) assert.notEqual(req.toolName, 'shell', 'never ask to execute an unavailable command');
      if (!approved.has(req.approvalId)) {
        approved.add(req.approvalId);
        await service.approve({ approvalId: req.approvalId, decision: 'approve' });
      }
    }
    if (view.activity.kind === 'idle') return;
    await new Promise(r => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for idle session ' + sessionId);
}

test('an admitted real shell change is restored with a non-recoverable operation warning', async () => {
  const root = makeTempDir('helm-m4-shell-');
  const cwd = join(root, 'workspace');
  mkdirSync(cwd);
  const path = join(cwd, 'file.txt');
  writeFileSync(path, 'before');
  const manager = new CheckpointManager({ dataDir: join(root, 'data') });
  const local = createLocalTools({ workspace: cwd });
  const sessionId = 'shell-session';
  try {
    const tools = wrapToolsWithCheckpoints(local, manager, { sessionId, cwd });
    const input = { command: 'printf changed > file.txt; echo side-effect' };
    const prepared = await tools.prepare({ id: 'shell-call', name: 'shell', argumentsJson: JSON.stringify(input) }, input);
    const result = await tools.execute(prepared, {
      sessionId, runId: 'shell-run', toolCallId: prepared.call.id, signal: new AbortController().signal,
    });
    assert.equal(result.isError, false, result.content);
    assert.match(result.content, /side-effect/u);
    assert.equal(readFileSync(path, 'utf8'), 'changed');
    const stages = manager.listCheckpoints(sessionId, cwd);
    assert.equal(stages.length, 1);
    const stage = stages[0]!;
    assert.equal(stage.files.length, 1);
    assert.equal(stage.nonRecoverableOps.length, 1);
    assert.equal(stage.nonRecoverableOps[0]?.toolName, 'shell');
    const restored = manager.restore({ sessionId, cwd, checkpointId: stage.checkpointId, scope: 'stage' });
    assert.equal(restored.nonRecoverableWarning.length, 1);
    assert.equal(restored.nonRecoverableWarning[0]?.toolName, 'shell');
    assert.equal(readFileSync(path, 'utf8'), 'before');
  } finally { await local.close(); manager.close(); }
});

test('M4 acceptance: restores uncommitted edits across 2 rounds, records only admitted shell operations, and refuses overwrite on external concurrent edit', async () => {
  const root = makeTempDir('helm-m4-cp-');
  const workspace = join(root, 'ws');
  const dataDir = join(root, 'data');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  // Initialize git repo and commit baseline files
  execFileSync('git', ['init'], { cwd: workspace });
  execFileSync('git', ['config', 'user.email', 'test@helmharness.local'], { cwd: workspace });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workspace });
  writeFileSync(join(workspace, 'a.txt'), 'committed-a\n', 'utf8');
  writeFileSync(join(workspace, 'b.txt'), 'committed-b\n', 'utf8');
  writeFileSync(join(workspace, 'c.txt'), 'committed-c\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: workspace });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: workspace });

  // User already has UNCOMMITTED local modifications before the Agent ever runs!
  writeFileSync(join(workspace, 'a.txt'), 'user-uncommitted-a\n', 'utf8');
  writeFileSync(join(workspace, 'b.txt'), 'user-uncommitted-b\n', 'utf8');
  writeFileSync(join(workspace, 'c.txt'), 'user-uncommitted-c\n', 'utf8');

  let round = 0;
  let stepInRound = 0;
  const provider: Provider = {
    id: 'm4-cp-provider',
    async *stream(): AsyncIterable<ProviderEvent> {
      stepInRound += 1;
      if (round === 1 && stepInRound === 1) {
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: '',
            reasoning: 'Round 1: edit a.txt, edit b.txt, and run a shell echo.',
            toolCalls: [
              { id: 'r1-a', name: 'edit', argumentsJson: JSON.stringify({ path: 'a.txt', oldText: 'user-uncommitted-a', newText: 'agent-round1-a' }) },
              { id: 'r1-b', name: 'write_file', argumentsJson: JSON.stringify({ path: 'b.txt', content: 'agent-round1-b\n' }) },
              { id: 'r1-sh', name: 'shell', argumentsJson: JSON.stringify({ command: 'echo side-effect' }) },
            ],
            finishReason: 'tool_calls',
          },
          usage: null,
        };
        return;
      }
      if (round === 2 && stepInRound === 1) {
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: '',
            reasoning: 'Round 2: edit a.txt again, edit c.txt, create new.txt.',
            toolCalls: [
              { id: 'r2-a', name: 'edit', argumentsJson: JSON.stringify({ path: 'a.txt', oldText: 'agent-round1-a', newText: 'agent-round2-a' }) },
              { id: 'r2-c', name: 'edit', argumentsJson: JSON.stringify({ path: 'c.txt', oldText: 'user-uncommitted-c', newText: 'agent-round2-c' }) },
              { id: 'r2-new', name: 'write_file', argumentsJson: JSON.stringify({ path: 'new.txt', content: 'created-in-r2\n' }) },
            ],
            finishReason: 'tool_calls',
          },
          usage: null,
        };
        return;
      }
      if (round === 3 && stepInRound === 1) {
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: '',
            reasoning: 'Round 3: edit a.txt for external conflict check.',
            toolCalls: [
              { id: 'r3-a', name: 'write_file', argumentsJson: JSON.stringify({ path: 'a.txt', content: 'agent-round3-a\n' }) },
            ],
            finishReason: 'tool_calls',
          },
          usage: null,
        };
        return;
      }
      yield {
        type: 'turn',
        message: { role: 'assistant', content: `Round ${String(round)} done.`, reasoning: '', toolCalls: [], finishReason: 'stop' },
        usage: null,
      };
    },
  };

  const db = await openHarnessStore({ dataDir });
  const service = createHarnessService({
    store: db.store,
    settings: new SettingsStore({ dataDir, environment: {} }),
    dataDir,
    defaultWorkspace: workspace,
    providerFactory: () => provider,
  });
  const app = createHttpServer({ service });

  try {
    const s = await service.createSession({ cwd: workspace, title: 'M4 checkpoints' });

    // Round 1
    round = 1; stepInRound = 0;
    await service.submit({ sessionId: s.sessionId, requestId: 'cp-r1', text: 'Round 1 edits' });
    await waitForIdle(service, s.sessionId);
    const first = await service.getSession({ sessionId: s.sessionId });
    const shell = first.messages.find(message => message.role === 'tool' && message.toolCallId === 'r1-sh');
    assert.ok(shell?.role === 'tool');
    const admitted = sandboxAvailable();
    if (admitted) {
      assert.equal(shell.isError, false);
      assert.match(shell.content, /side-effect/u);
    } else {
      assert.equal(shell.isError, true);
      assert.match(shell.content, /rejected before execution: unknown tool "shell"/u);
    }

    // Round 2
    round = 2; stepInRound = 0;
    await service.submit({ sessionId: s.sessionId, requestId: 'cp-r2', text: 'Round 2 edits' });
    await waitForIdle(service, s.sessionId);

    assert.equal(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'agent-round2-a\n');
    assert.equal(readFileSync(join(workspace, 'b.txt'), 'utf8'), 'agent-round1-b\n');
    assert.equal(readFileSync(join(workspace, 'c.txt'), 'utf8'), 'agent-round2-c\n');
    assert.equal(existsSync(join(workspace, 'new.txt')), true);

    // Inspect checkpoints via REST
    const listRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/${s.sessionId}/checkpoints`,
      headers: { host: '127.0.0.1:4317' },
    });
    assert.equal(listRes.statusCode, 200);
    const stages = listRes.json().checkpoints;
    assert.equal(stages.length, 2);
    const stage1 = stages[0];
    const stage2 = stages[1];
    assert.equal(stage1.files.length, 2);
    assert.equal(stage1.nonRecoverableOps.length, admitted ? 1 : 0);
    if (admitted) assert.equal(stage1.nonRecoverableOps[0].toolName, 'shell');
    assert.equal(stage2.files.length, 3);
    assert.ok(stage1.files[0].diffPreview.includes('-user-uncommitted-a'));
    assert.ok(stage1.files[0].diffPreview.includes('+agent-round1-a'));

    // 1. Single-file restore of c.txt from Stage 2 -> restores exact user-uncommitted-c!
    const singleRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${s.sessionId}/checkpoints/${stage2.checkpointId}/restore`,
      headers: { host: '127.0.0.1:4317', 'content-type': 'application/json' },
      payload: { scope: 'file', path: 'c.txt' },
    });
    assert.equal(singleRes.statusCode, 200);
    assert.equal(readFileSync(join(workspace, 'c.txt'), 'utf8'), 'user-uncommitted-c\n');
    assert.equal(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'agent-round2-a\n', 'Other files remain untouched');

    // 2. Stage restore of Stage 2 -> deletes new.txt, restores a.txt to agent-round1-a
    const stage2Res = await app.inject({
      method: 'POST',
      url: `/api/sessions/${s.sessionId}/checkpoints/${stage2.checkpointId}/restore`,
      headers: { host: '127.0.0.1:4317', 'content-type': 'application/json' },
      payload: { scope: 'stage' },
    });
    assert.equal(stage2Res.statusCode, 200);
    assert.equal(existsSync(join(workspace, 'new.txt')), false, 'Newly created file must be removed on stage restore');
    assert.equal(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'agent-round1-a\n');

    // 3. Stage restore of Stage 1 -> restores BOTH a.txt & b.txt to user's ORIGINAL uncommitted content (NOT git HEAD!)
    const stage1Res = await app.inject({
      method: 'POST',
      url: `/api/sessions/${s.sessionId}/checkpoints/${stage1.checkpointId}/restore`,
      headers: { host: '127.0.0.1:4317', 'content-type': 'application/json' },
      payload: { scope: 'stage' },
    });
    assert.equal(stage1Res.statusCode, 200);
    const stage1Result = stage1Res.json();
    assert.equal(stage1Result.nonRecoverableWarning.length, admitted ? 1 : 0);
    if (admitted) assert.equal(stage1Result.nonRecoverableWarning[0].toolName, 'shell');
    assert.equal(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'user-uncommitted-a\n');
    assert.equal(readFileSync(join(workspace, 'b.txt'), 'utf8'), 'user-uncommitted-b\n');

    // 4. External concurrent edit protection: Round 3 edits a.txt, then user externally edits a.txt
    round = 3; stepInRound = 0;
    await service.submit({ sessionId: s.sessionId, requestId: 'cp-r3', text: 'Round 3 edit' });
    await waitForIdle(service, s.sessionId);
    assert.equal(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'agent-round3-a\n');

    // External user edit!
    writeFileSync(join(workspace, 'a.txt'), 'precious-external-user-edit\n', 'utf8');

    const stagesAfter = (await app.inject({
      method: 'GET',
      url: `/api/sessions/${s.sessionId}/checkpoints`,
      headers: { host: '127.0.0.1:4317' },
    })).json().checkpoints;
    const stage3 = stagesAfter[2];
    assert.equal(stage3.files[0].externallyModified, true, 'External modification must be flagged');

    // Attempt restore -> MUST fail with 409 CHECKPOINT_CONFLICT and NEVER overwrite user's work!
    const conflictRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${s.sessionId}/checkpoints/${stage3.checkpointId}/restore`,
      headers: { host: '127.0.0.1:4317', 'content-type': 'application/json' },
      payload: { scope: 'stage' },
    });
    assert.equal(conflictRes.statusCode, 409);
    const conflictBody = conflictRes.json();
    assert.equal(conflictBody.error.code, 'CHECKPOINT_CONFLICT');
    assert.equal(conflictBody.error.conflicts.length, 1);
    assert.equal(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'precious-external-user-edit\n', 'User external edit MUST NOT be overwritten');
  } finally {
    await app.close();
    await service.close();
    db.close();
  }
});
