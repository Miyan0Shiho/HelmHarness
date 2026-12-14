import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_MEMORY_IDENTITY,
  GLOBAL_PROJECT_SCOPE,
  MemoryStore,
  parseMemoryCitations,
  redactSecrets,
  renderRollout,
  resolveProjectScope,
  type MemoryScope,
} from '../src/memory/index.ts';

function gitEnv() {
  return { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
}

test('resolveProjectScope merges git worktrees into the main repository scope and isolates unrelated dirs', () => {
  const root = mkdtempSync(join(tmpdir(), 'helm-memory-scope-'));
  try {
    const repo = join(root, 'repo-a');
    const nested = join(repo, 'packages', 'sub');
    const worktree = join(root, 'repo-a-wt');
    const otherRepo = join(root, 'repo-b');
    const plainDir = join(root, 'plain');
    mkdirSync(nested, { recursive: true });
    mkdirSync(otherRepo, { recursive: true });
    mkdirSync(plainDir, { recursive: true });

    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv() });
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'user.email', 'test@example.invalid');
    writeFileSync(join(repo, 'README.md'), 'hello');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'init');
    git(repo, 'worktree', 'add', '-b', 'wt-branch', worktree, 'HEAD');

    git(otherRepo, 'init', '-q');
    git(otherRepo, 'config', 'user.name', 'Test');
    git(otherRepo, 'config', 'user.email', 'test@example.invalid');
    writeFileSync(join(otherRepo, 'README.md'), 'other');
    git(otherRepo, 'add', '.');
    git(otherRepo, 'commit', '-qm', 'init');

    const mainScope = resolveProjectScope(repo);
    assert.equal(resolveProjectScope(nested), mainScope);
    assert.equal(resolveProjectScope(worktree), mainScope);
    assert.notEqual(resolveProjectScope(otherRepo), mainScope);
    assert.notEqual(resolveProjectScope(plainDir), mainScope);
    assert(mainScope.startsWith('git:'));
    assert(resolveProjectScope(plainDir).startsWith('dir:'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('MemoryStore enforces claim leases, owner-token fencing, retry backoff, scoped FTS5/CJK search, and deletion scrubbing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'helm-memory-store-'));
  let now = 1_700_000_000_000;
  const store = MemoryStore.open({ dataDir: root, now: () => now });
  try {
    const scopeA: MemoryScope = { ...DEFAULT_MEMORY_IDENTITY, projectScope: 'git:/proj-a' };
    const scopeB: MemoryScope = { ...DEFAULT_MEMORY_IDENTITY, projectScope: 'git:/proj-b' };
    const otherUserScopeA: MemoryScope = { userId: 'bob', agentId: 'default', projectScope: 'git:/proj-a' };

    const sessionA = { sessionId: 'sess-a1', cwd: '/proj-a', title: 'A1', updatedAt: now - 10_000, projectScope: 'git:/proj-a' };
    const sessionB = { sessionId: 'sess-b1', cwd: '/proj-b', title: 'B1', updatedAt: now - 5_000, projectScope: 'git:/proj-b' };

    // Claim respects live lease and cannot be stolen before expiry.
    const claims1 = store.claimStage1([sessionA], 2, 60);
    assert.equal(claims1.length, 1);
    assert.equal(store.claimStage1([sessionA], 2, 60).length, 0);

    // Advance past lease expiry -> second worker can reclaim, stale owner write is fenced out.
    now += 61_000;
    const claims2 = store.claimStage1([sessionA], 2, 60);
    assert.equal(claims2.length, 1);
    const staleClaim = claims1[0];
    const activeClaim = claims2[0];
    assert(staleClaim !== undefined && activeClaim !== undefined);
    assert.equal(store.finishStage1WithOutput(staleClaim, { slug: 'stale', summary: 'stale text' }), false);
    assert.equal(
      store.finishStage1WithOutput(activeClaim, { slug: 'kernel-boundary', summary: '用户要求内核必须独立实现，采用 TypeScript Runtime。' }),
      true,
    );

    // Failed job respects retry backoff.
    const claimB = store.claimStage1([sessionB], 2, 60)[0];
    assert(claimB !== undefined);
    assert.equal(store.failStage1(claimB, 'transient timeout', 300), true);
    assert.equal(store.claimStage1([sessionB], 2, 60).length, 0);
    now += 301_000;
    const retryB = store.claimStage1([sessionB], 2, 60)[0];
    assert(retryB !== undefined);
    assert.equal(
      store.finishStage1WithOutput(retryB, { slug: 'project-b', summary: 'Project B uses Rust backend exclusively.' }),
      true,
    );

    // Notes: project-scoped and global.
    const globalNote = store.addNote({
      kind: 'remember',
      text: '回复保持简洁中文',
      sessionId: null,
      scope: { ...DEFAULT_MEMORY_IDENTITY, projectScope: GLOBAL_PROJECT_SCOPE },
    });
    assert.equal(store.activeNotesForScope(scopeA).some(n => n.noteId === globalNote.noteId), true);
    assert.equal(store.activeNotesForScope(otherUserScopeA).length, 0);

    // Hybrid FTS5 + CJK search strictly enforces project & identity isolation.
    const cjkHitsA = store.search(scopeA, '内核必须独立实现');
    assert.equal(cjkHitsA.length, 1);
    assert.equal(cjkHitsA[0]?.sessionId, 'sess-a1');
    const ftsHitsA = store.search(scopeA, 'TypeScript');
    assert.equal(ftsHitsA.length, 1);
    assert.equal(store.search(scopeB, 'TypeScript').length, 0);
    assert.equal(store.search(otherUserScopeA, 'TypeScript').length, 0);
    assert.equal(store.outputBySessionId('sess-a1', scopeB), null);
    assert.equal(store.outputBySessionId('sess-a1', otherUserScopeA), null);

    // Save a summary referencing sess-a1, then delete sess-a1 -> pointer immediately scrubbed and generate flag off.
    const outputA = store.outputBySessionId('sess-a1', scopeA);
    assert(outputA !== null);
    const phase2Owner = store.claimPhase2(scopeA, 60);
    assert(phase2Owner !== null);
    assert.equal(store.finishPhase2Success(scopeA, phase2Owner, {
      text: [
        'v1', '', '## User Profile', '', '## User preferences', '', '## General Tips', '', "## What's in Memory",
        '### proj-a',
        `- rollout_summaries/${outputA.fileName} — 独立内核要求; thread_id=sess-a1`,
        '  - detail: keep independent',
        '- rollout_summaries/other.md — other task; thread_id=sess-other',
      ].join('\n') + '\n',
      signature: 'sig-1',
      items: [],
    }), true);

    const deleted = store.deleteOutput('sess-a1');
    assert(deleted !== null);
    assert.equal(store.sessionFlags('sess-a1').generate, false);
    const scrubbed = store.summary(scopeA);
    assert(scrubbed !== null);
    assert.equal(scrubbed.text.includes('sess-a1'), false);
    assert.equal(scrubbed.text.includes('keep independent'), false);
    assert.equal(scrubbed.text.includes('sess-other'), true);
    assert(scrubbed.inputSignature.startsWith('stale:'));

    // Orphan cleanup removes memory whose source session no longer exists.
    const orphans = await store.removeOrphansByCheck(async id => id !== 'sess-b1');
    assert.equal(orphans.length, 1);
    assert.equal(orphans[0]?.sessionId, 'sess-b1');
    assert.equal(store.outputBySessionId('sess-b1'), null);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('renderRollout labels provenance, excludes reasoning, and redacts secrets; citation parser ignores code fences', () => {
  const rollout = renderRollout([
    { role: 'user', content: '请记住 sk-1234567890abcdefghijklmnop 不要保存' },
    { role: 'user', content: '继续目标', origin: { kind: 'automation', label: 'goal-driver' } },
    {
      role: 'assistant',
      content: '好的，我检查一下文件。\n<helm-mem-citation><citation_entries>rollout_summaries/old.md|note=[old]</citation_entries></helm-mem-citation>',
      reasoning: 'PRIVATE_REASONING_SHOULD_NOT_APPEAR',
      toolCalls: [
        { id: 'tc1', name: 'read_file', argumentsJson: '{"path":"README.md"}' },
        { id: 'tc2', name: 'memory_read', argumentsJson: '{"fileName":"old.md"}' },
      ],
      finishReason: 'tool_calls',
    },
    { role: 'tool', toolCallId: 'tc1', content: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123456', isError: false },
    { role: 'tool', toolCallId: 'tc2', content: 'DELETED_MEMORY_MUST_NOT_LAUNDER', isError: false },
  ], 50_000);

  assert.equal(rollout.userMessages, 1);
  assert(rollout.text.includes('[1] USER:'));
  assert(rollout.text.includes('[2] USER-ROLE [automation: goal-driver]:'));
  assert(rollout.text.includes('[4] TOOL RESULT (read_file, untrusted output):'));
  assert(rollout.text.includes('[omitted: historical memory lookup; not primary evidence]'));
  assert.equal(rollout.text.includes('DELETED_MEMORY_MUST_NOT_LAUNDER'), false);
  assert.equal(rollout.text.includes('<helm-mem-citation>'), false);
  assert.equal(rollout.text.includes('PRIVATE_REASONING_SHOULD_NOT_APPEAR'), false);
  assert.equal(rollout.text.includes('sk-1234567890'), false);
  assert.equal(rollout.text.includes('eyJhbGciOiJIUzI1NiJ9'), false);
  assert.equal(redactSecrets('token=supersecretvalue123').includes('supersecretvalue123'), false);

  const parsed = parseMemoryCitations([
    'Here is an example in code fence that must be ignored:',
    '```xml',
    '<helm-mem-citation><citation_entries>rollout_summaries/fake.md|note=[ignored]</citation_entries><rollout_ids>fake-id</rollout_ids></helm-mem-citation>',
    '```',
    'Actual answer.',
    '<helm-mem-citation>',
    '<citation_entries>',
    'rollout_summaries/2026-12-14-sess1-kernel.md:1-12|note=[kernel independence]',
    'rollout_summaries/2026-12-14-sess2-ui.md|note=[frontend reuse]',
    '</citation_entries>',
    '<rollout_ids>',
    'sess-1',
    'sess-2',
    '</rollout_ids>',
    '</helm-mem-citation>',
  ].join('\n'));
  assert(parsed !== null);
  assert.equal(parsed.entries.length, 2);
  assert.equal(parsed.entries[0]?.fileName, '2026-12-14-sess1-kernel.md');
  assert.equal(parsed.entries[0]?.lineStart, 1);
  assert.equal(parsed.entries[0]?.lineEnd, 12);
  assert.equal(parsed.entries[1]?.fileName, '2026-12-14-sess2-ui.md');
  assert.equal(parsed.entries[1]?.lineStart, null);
  assert.deepEqual(parsed.rolloutIds, ['sess-1', 'sess-2']);
});
