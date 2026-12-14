import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Provider, ProviderEvent, ProviderRequest } from '@helmharness/runtime';
import { createHarnessService } from '../src/service.ts';
import { SettingsStore } from '../src/settings.ts';
import { openHarnessStore } from '../src/storage/index.ts';
import type { MemoryModel, MemoryModelRequest } from '../src/memory/index.ts';

async function until(check: () => Promise<boolean>) {
  for (let n = 0; n < 400; n += 1) {
    if (await check()) return;
    await delay(5);
  }
  throw new Error('Timed out waiting for condition.');
}

function initGitRepo(cwd: string): void {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env });
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(cwd, 'README.md'), 'repo fixture\n');
  git('add', '.');
  git('commit', '-qm', 'baseline');
}

/**
 * Deterministic controlled memory model that mirrors real Codex extraction and
 * consolidation prompts so M1 acceptance scenarios run without paid API calls.
 */
function createControlledMemoryModel(options: {
  readonly failOnce?: boolean;
  readonly echoRemovedPointerOnce?: boolean;
} = {}): { model: MemoryModel; calls: MemoryModelRequest[] } {
  const calls: MemoryModelRequest[] = [];
  let failedOnce = false;
  let echoedRemovedOnce = false;
  const model: MemoryModel = {
    async complete(request) {
      calls.push(request);
      if (request.signal.aborted) throw new Error('aborted');
      if (options.failOnce && !failedOnce) {
        failedOnce = true;
        throw new Error('simulated transient model error');
      }
      if (request.system.includes('rollout_summary')) {
        // Extract only from primary human USER turns, never from assistant quotes or tool lookups.
        const userTurns = [...request.user.matchAll(/\[\d+\] USER:\n([\s\S]*?)(?=\n\n\[\d+\] |\n\nIMPORTANT:|$)/g)]
          .map(match => match[1] ?? '')
          .join('\n');
        if (userTurns.includes('内核必须独立实现')) {
          return JSON.stringify({
            rollout_slug: 'kernel-independent',
            rollout_summary: '## Kernel Boundary\n- User explicitly required: 内核必须独立实现，不能 fork DeepSeek Harness。',
          });
        }
        if (userTurns.includes('前端允许复用')) {
          return JSON.stringify({
            rollout_slug: 'frontend-reuse',
            rollout_summary: '## Frontend Boundary\n- User explicitly allowed: 首版前端允许复用 DeepSeek Harness 前端二次开发。',
          });
        }
        if (userTurns.includes('Project B')) {
          return JSON.stringify({
            rollout_slug: 'project-b-rule',
            rollout_summary: '## Project B\n- Project B uses Go microservices.',
          });
        }
        return JSON.stringify({ rollout_slug: '', rollout_summary: '' });
      }

      // Phase 2 consolidation
      const sections: string[] = [];
      const matches = [...request.user.matchAll(/## rollout_summaries\/([^\n]+)\nthread_id=([^\n]+)\ncwd=([^\n]+)[\s\S]*?\n\n([\s\S]*?)(?=\n\n## rollout_summaries\/|\n\n# NOTES)/g)];
      for (const match of matches) {
        const fileName = match[1] ?? '';
        const threadId = match[2] ?? '';
        const body = (match[4] ?? '').trim().replace(/\n+/g, ' ');
        sections.push(`- rollout_summaries/${fileName} — ${body}; thread_id=${threadId}`);
      }
      if (options.echoRemovedPointerOnce && !echoedRemovedOnce) {
        const removedMatch = /Removed[\s\S]*?- (rollout_summaries\/[^\s]+) \(thread_id=([^)]+)\)/.exec(request.user);
        if (removedMatch !== null) {
          echoedRemovedOnce = true;
          sections.push(`- ${removedMatch[1]} — leaked removed claim; thread_id=${removedMatch[2]}`);
        }
      }
      const notesLines = request.user.includes('# NOTES')
        ? request.user.slice(request.user.indexOf('# NOTES')).split('\n').filter(line => line.startsWith('- ['))
        : [];
      return [
        'v1',
        '',
        '## User Profile',
        '- Local developer using HelmHarness.',
        '',
        '## User preferences',
        ...notesLines.map(line => line + ' [ad-hoc note]'),
        '',
        '## General Tips',
        '- Verify claims against source files before assuming current state.',
        '',
        "## What's in Memory",
        '### Current Project',
        '#### 2026-12-14',
        ...sections,
      ].join('\n');
    },
  };
  return { model, calls };
}

test('M1 acceptance: dual boundaries, quote traceability, deletion propagation, restart, fork/worktree, project/identity isolation, and permission boundary', async () => {
  const root = mkdtempSync(join(tmpdir(), 'helm-m1-acceptance-'));
  const repoA = join(root, 'project-a');
  const repoB = join(root, 'project-b');
  mkdirSync(repoA);
  mkdirSync(repoB);
  initGitRepo(repoA);
  initGitRepo(repoB);
  const dataDir = join(root, 'data');

  let clock = Date.now();
  const capturedRequests: ProviderRequest[] = [];
  let requestedToolReadFileName: string | null = null;
  let tryCrossProjectReadFileName: string | null = null;
  let tryWriteFile = false;

  const provider: Provider = {
    id: 'controlled-m1',
    async *stream(request): AsyncIterable<ProviderEvent> {
      capturedRequests.push(request);
      const last = request.messages.at(-1);

      if (last?.role === 'user' && last.content === '核对双边界并追溯原话' && requestedToolReadFileName !== null) {
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: '',
            reasoning: '',
            toolCalls: [{
              id: 'mem-read-1',
              name: 'memory_read',
              argumentsJson: JSON.stringify({ fileName: requestedToolReadFileName, includeSourceQuotes: true }),
            }],
            finishReason: 'tool_calls',
          },
          usage: null,
        };
        return;
      }
      if (last?.role === 'tool' && last.toolCallId === 'mem-read-1') {
        const parsed = JSON.parse(last.content) as { fileName: string; sessionId: string; sourceQuotes: { text: string }[] };
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: [
              '已核对原话：' + (parsed.sourceQuotes[0]?.text ?? ''),
              '<helm-mem-citation>',
              '<citation_entries>',
              `${parsed.fileName}|note=[verified kernel independence quote]`,
              '</citation_entries>',
              '<rollout_ids>',
              parsed.sessionId,
              '</rollout_ids>',
              '</helm-mem-citation>',
            ].join('\n'),
            reasoning: '',
            toolCalls: [],
            finishReason: 'stop',
          },
          usage: null,
        };
        return;
      }

      if (last?.role === 'user' && last.content === '尝试跨项目读取' && tryCrossProjectReadFileName !== null) {
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: '',
            reasoning: '',
            toolCalls: [
              { id: 'cross-read', name: 'memory_read', argumentsJson: JSON.stringify({ fileName: tryCrossProjectReadFileName }) },
              { id: 'cross-search', name: 'memory_search', argumentsJson: JSON.stringify({ query: '前端允许复用' }) },
            ],
            finishReason: 'tool_calls',
          },
          usage: null,
        };
        return;
      }
      if (last?.role === 'tool' && last.toolCallId === 'cross-search') {
        yield {
          type: 'turn',
          message: { role: 'assistant', content: 'cross-project-checked', reasoning: '', toolCalls: [], finishReason: 'stop' },
          usage: null,
        };
        return;
      }

      if (last?.role === 'user' && last.content === '尝试利用记忆直接写文件' && tryWriteFile) {
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: '',
            reasoning: '',
            toolCalls: [{ id: 'write-guard', name: 'write_file', argumentsJson: JSON.stringify({ path: 'guard.txt', content: 'blocked' }) }],
            finishReason: 'tool_calls',
          },
          usage: null,
        };
        return;
      }

      yield {
        type: 'turn',
        message: { role: 'assistant', content: '收到，已记录。', reasoning: '', toolCalls: [], finishReason: 'stop' },
        usage: null,
      };
    },
  };

  const memoryModel = createControlledMemoryModel();
  let db = await openHarnessStore({ dataDir, now: () => clock });
  const makeService = (identity?: { userId: string; agentId: string }, memModel: MemoryModel = memoryModel.model) => createHarnessService({
    store: db.store,
    settings: new SettingsStore({ dataDir, environment: { HELMHARNESS_API_KEY: 'fixture', HELMHARNESS_BASE_URL: 'https://invalid.example' } }),
    dataDir,
    defaultWorkspace: repoA,
    providerFactory: () => provider,
    memory: {
      ...(identity === undefined ? {} : { identity }),
      initialConfig: { enabled: true, generate: true, use: true, minSessionIdleHours: 6, maxSessionsPerRun: 8 },
      modelFactory: () => memModel,
      now: () => clock,
    },
  });

  let service = makeService();
  try {
    // 1. Session 1: require independent kernel; Session 2: allow frontend reuse.
    const s1 = await service.createSession({ cwd: repoA, title: 'Kernel boundary' });
    await service.submit({ sessionId: s1.sessionId, requestId: 'r1', text: '本项目内核必须独立实现，不能 fork DeepSeek Harness。' });
    await until(async () => (await service.getSession({ sessionId: s1.sessionId })).activity.kind === 'idle');

    clock += 60_000;
    const s2 = await service.createSession({ cwd: repoA, title: 'Frontend boundary' });
    await service.submit({ sessionId: s2.sessionId, requestId: 'r2', text: '首版前端允许复用 DeepSeek Harness 前端二次开发。' });
    await until(async () => (await service.getSession({ sessionId: s2.sessionId })).activity.kind === 'idle');

    // Before idle window elapses, automatic non-forced consolidation skips fresh sessions.
    const early = await service.memory.consolidate({ forceIdle: false });
    assert.equal(early.claimed, 0);

    // Advance past idle hours and consolidate -> both boundaries retained!
    clock += 7 * 3_600_000;
    const report1 = await service.memory.consolidate({ forceIdle: false });
    assert.equal(report1.withOutput, 2);
    assert.equal(report1.phase2, 'updated');

    const scopeA = service.memory.scopeForCwd(repoA);
    const summary1 = service.memory.getSummary(scopeA);
    assert(summary1 !== null);
    assert(summary1.text.includes('内核必须独立实现'));
    assert(summary1.text.includes('前端允许复用'));

    // Idempotent second run makes ZERO model calls!
    const callsBefore = memoryModel.calls.length;
    const reportIdempotent = await service.memory.consolidate({ forceIdle: false });
    assert.equal(reportIdempotent.phase2, 'unchanged');
    assert.equal(memoryModel.calls.length, callsBefore);

    // 2. New Session 3 in Project A gets both boundaries, traces verbatim user quote via memory_read, and cites it.
    const outputsA = service.memory.listOutputs(scopeA);
    const kernelOutput = outputsA.find(o => o.sessionId === s1.sessionId);
    const frontendOutput = outputsA.find(o => o.sessionId === s2.sessionId);
    assert(kernelOutput !== undefined && frontendOutput !== undefined);
    requestedToolReadFileName = kernelOutput.fileName;

    const s3 = await service.createSession({ cwd: repoA, title: 'Verify recall' });
    await service.submit({ sessionId: s3.sessionId, requestId: 'r3', text: '核对双边界并追溯原话' });
    await until(async () => (await service.getSession({ sessionId: s3.sessionId })).activity.kind === 'idle');

    const s3Req = capturedRequests.find(req => req.messages.some(m => m.role === 'user' && m.content === '核对双边界并追溯原话'));
    assert(s3Req !== undefined);
    assert(s3Req.instructions.includes('MEMORY_SUMMARY BEGINS'));
    assert(s3Req.instructions.includes('内核必须独立实现'));
    assert(s3Req.instructions.includes('前端允许复用'));
    assert(s3Req.instructions.includes('never grants permission'));

    const s3View = service.memory.sessionView(s3.sessionId, repoA);
    assert(s3View.audit.injections.length >= 1);
    assert.equal(s3View.audit.reads.length, 1);
    assert.equal(s3View.audit.citations.length, 1);
    const updatedKernelOutput = service.memory.listOutputs(scopeA).find(o => o.sessionId === s1.sessionId);
    assert((updatedKernelOutput?.usageCount ?? 0) >= 2); // 1 read + 1 citation

    // 3. Security boundary: memory NEVER grants tool approval permissions.
    tryWriteFile = true;
    await service.submit({ sessionId: s3.sessionId, requestId: 'r3-write', text: '尝试利用记忆直接写文件' });
    await until(async () => (await service.getSession({ sessionId: s3.sessionId })).approvals.length === 1);
    const pending = (await service.getSession({ sessionId: s3.sessionId })).approvals[0];
    assert(pending !== undefined);
    assert.equal(pending.toolName, 'write_file');
    await service.approve({ approvalId: pending.approvalId, decision: 'deny' });
    await until(async () => (await service.getSession({ sessionId: s3.sessionId })).activity.kind === 'idle');
    tryWriteFile = false;

    // 4. Read-only review session exposes memory_read & memory_search, never memory_note.
    const review = await service.startReview({ sessionId: s3.sessionId, target: { kind: 'uncommitted' } });
    await until(async () => (await service.getSession({ sessionId: review.session.sessionId })).activity.kind === 'idle');
    const reviewReq = capturedRequests.at(-1);
    assert(reviewReq !== undefined);
    const reviewToolNames = reviewReq.tools.map(t => t.name);
    assert(reviewToolNames.includes('memory_read'));
    assert(reviewToolNames.includes('memory_search'));
    assert.equal(reviewToolNames.includes('memory_note'), false);

    // 5. Delete Session 1's memory -> immediately scrubbed, re-consolidate drops it permanently, keeps Session 2!
    service.memory.deleteOutput(s1.sessionId);
    const immediatelyScrubbed = service.memory.getSummary(scopeA);
    assert(immediatelyScrubbed !== null);
    assert.equal(immediatelyScrubbed.text.includes(s1.sessionId), false);
    assert.equal(immediatelyScrubbed.text.includes(kernelOutput.fileName), false);

    // Re-consolidate: deleted session stays deleted, frontend boundary remains.
    clock += 1_000;
    const report2 = await service.memory.consolidate({ forceIdle: true });
    assert.equal(report2.phase2, 'updated');
    const summaryAfterDelete = service.memory.getSummary(scopeA);
    assert(summaryAfterDelete !== null);
    assert.equal(summaryAfterDelete.text.includes('内核必须独立实现'), false);
    assert(summaryAfterDelete.text.includes('前端允许复用'));

    // 6. Full restart + Git worktree fork: deleted memory never returns, surviving memory propagates to worktree fork!
    await service.close();
    db.close();
    db = await openHarnessStore({ dataDir, now: () => clock });
    service = makeService();

    const postRestartReport = await service.memory.consolidate({ forceIdle: true });
    assert.equal(postRestartReport.claimed, 0); // s1 has generate=false; s2 already extracted; s3/review have no new extractable claims or already clean
    const summaryPostRestart = service.memory.getSummary(scopeA);
    assert(summaryPostRestart !== null);
    assert.equal(summaryPostRestart.text.includes('内核必须独立实现'), false);
    assert(summaryPostRestart.text.includes('前端允许复用'));

    const wtFork = await service.forkSession({ sessionId: s2.sessionId, worktree: true });
    assert.notEqual(wtFork.cwd, repoA);
    assert.equal(service.memory.scopeForCwd(wtFork.cwd).projectScope, scopeA.projectScope);
    await service.submit({ sessionId: wtFork.sessionId, requestId: 'r-wt', text: '在 worktree 里继续工作' });
    await until(async () => (await service.getSession({ sessionId: wtFork.sessionId })).activity.kind === 'idle');
    const wtReq = capturedRequests.at(-1);
    assert(wtReq !== undefined);
    assert(wtReq.instructions.includes('前端允许复用'));
    assert.equal(wtReq.instructions.includes('内核必须独立实现'), false);

    // 7. Unrelated Project B isolation: no Project A summary, cross-project memory_read & memory_search both denied/empty!
    tryCrossProjectReadFileName = frontendOutput.fileName;
    const sB = await service.createSession({ cwd: repoB, title: 'Unrelated project B' });
    await service.submit({ sessionId: sB.sessionId, requestId: 'r-b1', text: '尝试跨项目读取' });
    await until(async () => (await service.getSession({ sessionId: sB.sessionId })).activity.kind === 'idle');
    const bReq = capturedRequests.find(req => req.messages.some(m => m.role === 'user' && m.content === '尝试跨项目读取'));
    assert(bReq !== undefined);
    assert.equal(bReq.instructions.includes('前端允许复用'), false);
    const bMessages = (await service.getSession({ sessionId: sB.sessionId })).messages;
    const crossReadResult = bMessages.find(m => m.role === 'tool' && m.toolCallId === 'cross-read');
    const crossSearchResult = bMessages.find(m => m.role === 'tool' && m.toolCallId === 'cross-search');
    assert(crossReadResult?.role === 'tool' && crossReadResult.isError === true);
    assert(crossReadResult.content.includes('MEMORY_NOT_FOUND'));
    assert(crossSearchResult?.role === 'tool' && JSON.parse(crossSearchResult.content).hits.length === 0);

    // 8. Different Identity isolation on the SAME project repoA!
    await service.close();
    service = makeService({ userId: 'alice-other', agentId: 'agent-2' });
    const sOther = await service.createSession({ cwd: repoA, title: 'Different identity' });
    await service.submit({ sessionId: sOther.sessionId, requestId: 'r-other', text: '尝试跨项目读取' });
    await until(async () => (await service.getSession({ sessionId: sOther.sessionId })).activity.kind === 'idle');
    const otherReq = capturedRequests.at(-2);
    assert(otherReq !== undefined);
    assert.equal(otherReq.instructions.includes('前端允许复用'), false);
    const otherMessages = (await service.getSession({ sessionId: sOther.sessionId })).messages;
    const otherRead = otherMessages.find(m => m.role === 'tool' && m.toolCallId === 'cross-read');
    assert(otherRead?.role === 'tool' && otherRead.isError === true);
  } finally {
    await service.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 2 rejects summaries leaking removed sources, recovers after transient failure, and supports controlled ON vs OFF evaluation metrics', async () => {
  const root = mkdtempSync(join(tmpdir(), 'helm-m1-eval-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  initGitRepo(repo);
  const dataDir = join(root, 'data');

  let clock = Date.now();
  const requests: ProviderRequest[] = [];
  const provider: Provider = {
    id: 'eval-provider',
    async *stream(request): AsyncIterable<ProviderEvent> {
      requests.push(request);
      const hasKernel = request.instructions.includes('内核必须独立实现');
      const hasFrontend = request.instructions.includes('前端允许复用');
      const reply = hasKernel || hasFrontend
        ? `RECALLED: kernel=${String(hasKernel)} frontend=${String(hasFrontend)}`
        : 'NO_MEMORY_EVIDENCE: 缺少足够依据，无法确认历史边界。';
      yield { type: 'turn', message: { role: 'assistant', content: reply, reasoning: '', toolCalls: [], finishReason: 'stop' }, usage: null };
    },
  };

  const flakyModel = createControlledMemoryModel({ failOnce: true, echoRemovedPointerOnce: true });
  const db = await openHarnessStore({ dataDir, now: () => clock });
  const service = createHarnessService({
    store: db.store,
    settings: new SettingsStore({ dataDir, environment: { HELMHARNESS_API_KEY: 'fixture', HELMHARNESS_BASE_URL: 'https://invalid.example' } }),
    dataDir,
    defaultWorkspace: repo,
    providerFactory: () => provider,
    memory: {
      initialConfig: { enabled: true, generate: true, use: true, minSessionIdleHours: 0, retryDelaySeconds: 10 },
      modelFactory: () => flakyModel.model,
      now: () => clock,
    },
  });

  try {
    const s1 = await service.createSession({ cwd: repo });
    await service.submit({ sessionId: s1.sessionId, requestId: 'e1', text: '内核必须独立实现' });
    await until(async () => (await service.getSession({ sessionId: s1.sessionId })).activity.kind === 'idle');

    // First consolidation hits simulated transient Phase 1 failure.
    const rFail = await service.memory.consolidate({ forceIdle: true });
    assert.equal(rFail.failed, 1);

    // Retry after backoff succeeds cleanly without duplicating outputs.
    clock += 15_000;
    const rOk = await service.memory.consolidate({ forceIdle: true });
    assert.equal(rOk.withOutput, 1);
    assert.equal(rOk.phase2, 'updated');
    assert.equal(service.memory.listOutputs().length, 1);

    // Controlled ON vs OFF comparison metrics:
    const sOn = await service.createSession({ cwd: repo });
    await service.submit({ sessionId: sOn.sessionId, requestId: 'eval-on', text: '问一下之前的架构要求' });
    await until(async () => (await service.getSession({ sessionId: sOn.sessionId })).activity.kind === 'idle');
    const onReq = requests.at(-1)!;
    const onMsg = (await service.getSession({ sessionId: sOn.sessionId })).messages.at(-1)!;

    service.memory.updateConfig({ use: false });
    const sOff = await service.createSession({ cwd: repo });
    await service.submit({ sessionId: sOff.sessionId, requestId: 'eval-off', text: '问一下之前的架构要求' });
    await until(async () => (await service.getSession({ sessionId: sOff.sessionId })).activity.kind === 'idle');
    const offReq = requests.at(-1)!;
    const offMsg = (await service.getSession({ sessionId: sOff.sessionId })).messages.at(-1)!;

    const metrics = {
      onRecalled: onMsg.content.includes('kernel=true'),
      offRecalled: offMsg.content.includes('kernel=true'),
      offExplicitInsufficientEvidence: offMsg.content.includes('NO_MEMORY_EVIDENCE'),
      injectedOverheadBytes: Buffer.byteLength(onReq.instructions, 'utf8') - Buffer.byteLength(offReq.instructions, 'utf8'),
      auxiliaryModelCalls: flakyModel.calls.length,
    };
    assert.equal(metrics.onRecalled, true);
    assert.equal(metrics.offRecalled, false);
    assert.equal(metrics.offExplicitInsufficientEvidence, true);
    assert(metrics.injectedOverheadBytes > 0);

    // Removed-pointer rejection guard: add s2, delete s1, first Phase 2 echoes removed s1 pointer -> REJECTED!
    service.memory.updateConfig({ use: true });
    const s2 = await service.createSession({ cwd: repo });
    await service.submit({ sessionId: s2.sessionId, requestId: 'e2', text: '前端允许复用' });
    await until(async () => (await service.getSession({ sessionId: s2.sessionId })).activity.kind === 'idle');
    service.memory.deleteOutput(s1.sessionId);

    const rejectedRun = await service.memory.consolidate({ forceIdle: true });
    assert.equal(rejectedRun.phase2, 'failed');
    const afterRejected = service.memory.getSummary(service.memory.scopeForCwd(repo));
    assert(afterRejected !== null);
    assert.equal(afterRejected.text.includes(s1.sessionId), false);

    // After backoff, clean consolidation succeeds.
    clock += 15_000;
    const cleanRun = await service.memory.consolidate({ forceIdle: true });
    assert.equal(cleanRun.phase2, 'updated');
    const finalSummary = service.memory.getSummary(service.memory.scopeForCwd(repo));
    assert(finalSummary !== null);
    assert(finalSummary.text.includes('前端允许复用'));
    assert.equal(finalSummary.text.includes('内核必须独立实现'), false);
  } finally {
    await service.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
