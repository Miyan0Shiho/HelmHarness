/** Host for a synthetic, isolated DeepSeek study. Only the caller can supply a transport.
 * Never point the local output directory at the document root or a shared export. */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { homedir } from 'node:os';
import { DEFAULT_COMPACTION_CONFIG, observeModel, ReadIndex } from '../../packages/runtime/dist/index.js';
import { TraceStore } from '../../apps/server/src/observability/trace-store.ts';
import { createHarnessService } from '../../apps/server/src/service.ts';
import { reportPathsInstruction } from '../../apps/server/src/session-instructions.ts';
import { openHarnessStore } from '../../apps/server/src/storage/index.ts';
import { SettingsStore } from '../../apps/server/src/settings.ts';
import { localOutputs } from '../trace/local-output.mjs';
import { createRecordingDirectory } from '../trace/recording-directory.mjs';
import { writeReviewPage } from './review-page.mjs';
import { fixture } from './run-case.ts';
import { assessReview } from './review-assessment.mjs';
import { matchesOutput } from './grade.ts';
import { Budget, guardedProvider, projectBody } from './transport.ts';

export function digest(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
export function save(path, value) {
  writeFileSync(path, JSON.stringify(value), { flag: 'wx', mode: 0o600, flush: true });
}
export function sameInput(body) {
  const { max_tokens, ...input } = JSON.parse(body);
  return digest(JSON.stringify(input));
}
export function safeInput(text) {
  if (typeof text !== 'string') return !text || typeof text !== 'object' || Object.values(text).every(safeInput);
  return !text.includes(homedir()) && !text.includes(JSON.stringify(homedir()).slice(1, -1)) && !text.includes(homedir().replaceAll('\\', '/'))
    && !/(?:\b[a-z]:[\\/]|[\\/](?:users|home|appdata)[\\/]|(?:\bsk-[\w-]{10,}|bearer\s+[\w.-]{10,}|-----BEGIN [\w ]*PRIVATE KEY|token\.txt|\.env\b))/iu.test(text);
}

// Reject a bad target at tool preparation. Rejecting the entire provider turn
// would discard valid sibling calls and misclassify a local policy decision as a broken stream.
export function permittedTarget(name, args, paths, outputs) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  if (name === 'list') return ['', '.', './', '.\\'].includes(args.path ?? '.');
  if (typeof args.path !== 'string') return false;
  const target = args.path.replace(/^\.[\\/]/, '');
  return (name === 'read_file' && paths.has(target)) || (name === 'write_file' && outputs.includes(target));
}

// A model can legitimately use the adjective "offline-only" in a summary.
// Synthetic replay IDs are protocol identifiers, not a ban on ordinary prose.
export function fixtureReference(messages) {
  const generatedId = id => typeof id === 'string' && /^offline-\d+-\d+$/.test(id);
  return messages.some(m => m.role === 'tool' && generatedId(m.tool_call_id) ||
    m.role === 'assistant' && (m.tool_calls?.some(c => generatedId(c.id))
      || /^LOCAL_ONLY_RESPONSE_\d+$/.test(m.reasoning_content ?? '')));
}

export function startStudy(plan, directory, gate, workspace, sessionId, expiresAt) {
  const { outputTokens, allowed } = plan;
  assert.ok(allowed.length && allowed.every(k => ['list', 'read_file', 'write_file'].includes(k)));
  assert.ok(!gate.live || (typeof gate.preflight === 'function' && typeof gate.reserve === 'function'
    && typeof gate.settle === 'function'), 'live gates must validate the encoded body before reservation');
  // Both real requests and previously recorded prefixes can contain raw text.
  // Protect the whole study, including its HTML and inputs, before the first attempt.
  if (gate.live || gate.replay) createRecordingDirectory(resolve(directory));
  else mkdirSync(directory, { mode: 0o700 });
  const outputs = join(directory, 'local-only');
  const limits = plan.releaseStudy ? { release: outputTokens }
    : plan.fieldStudy ? { field: outputTokens } : { review: outputTokens };
  const budget = new Budget(gate.live ? 'real_model' : 'offline_replay', limits);
  const calls = [];
  // An offline prefix can exercise real tools and checkpoints but cannot invoke
  // the live transport, settle money or claim a paid dispatch.
  const replay = gate.replay;
  if (replay) assert.ok(replay.live === false && Number.isSafeInteger(replay.through) &&
    replay.through > 0 && (replay.through < plan.maxRequests || (!gate.live && replay.through === plan.maxRequests))
    && typeof replay.send === 'function');
  const prefix = replay && new Budget('offline_replay', limits);
  const wrap = localOutputs({ directory: outputs, sessionId, expiresAt,
    includeToolIds: plan.captureToolIds === true,
    onError() { budget.stopped ??= 'local_capture_error'; } });
  let phase = 0;
  const provider = {
    id: 'deepseek-chat-completions',
    async *stream(request, options) {
      if (budget.stopped || Date.now() >= expiresAt) budget.stop('study_stopped');
      const q = calls.length + 1;
      // Admit inside the observed transport so the first denied step has an
      // explicit request_limit, zero forwards and a closed local recording.
      const invocation = options.observer?.localAttempt?.(sessionId);
      if (!invocation) budget.stop('missing_attempt');
      const replayed = !!replay && q <= replay.through;
      const route = replayed ? replay : gate;
      const attempt = { ...invocation, q, phase, cap: outputTokens, study: plan.id, replayed };
      let sent = false, admitted;
      const provider = guardedProvider({
        budget: replayed ? prefix : budget, calls, allowed, workspace, taskId: plan.id, caseLimit: plan.maxRequests,
        // The real transport binds its own key after the offline input checks.
        key: 'inert-evaluation-transport',
        beforeDispatch(encoded) {
          if (sent || admitted) budget.stop('unexpected_resend');
          const input = projectBody(JSON.stringify(request), workspace);
          const body = JSON.parse(encoded);
          if (!safeInput(JSON.parse(input)) || !safeInput(body)) return 'private_input';
          const fingerprint = sameInput(encoded);
          if (plan.expectedInput && fingerprint !== plan.expectedInput) budget.stop('mismatched_pair');
          if (body.max_tokens !== outputTokens) budget.stop('wrong_cap');
          const meta = { ...attempt, fingerprint, bytes: Buffer.byteLength(encoded),
            system: digest(body.messages[0]?.content ?? ''), tools: digest(JSON.stringify(body.tools ?? [])) };
          // Only reviewed public inputs or synthetic fixtures belong here. Check
          // the exact wire string first, then reserve, then enter the transport.
          if (route.live && fixtureReference(body.messages)) return 'fixture_input';
          if (route.preflight) {
            try {
              const decision = route.preflight(Object.freeze({ ...meta }), encoded);
              if (decision !== true) {
                if (typeof decision?.then === 'function') Promise.resolve(decision).catch(() => {});
                return 'study_policy';
              }
            } catch { return 'study_policy'; }
          }
          // A full disk must not leave a paid reservation behind. The saved
          // input alone is only a candidate, never evidence of a dispatch.
          save(join(outputs, 'input-' + q + '.json'), { meta, request: JSON.parse(input), body });
          const reservation = route.reserve?.(Object.freeze(meta));
          if (reservation === false || typeof reservation?.then === 'function') {
            if (reservation) Promise.resolve(reservation).catch(() => {});
            budget.stop('reservation_failed');
          }
          admitted = meta;
        },
        transport: async (url, init) => {
          if (sent || !admitted) budget.stop('unexpected_resend');
          sent = true;
          return route.send(url, init, admitted);
        },
      });
      let failed = false;
      try {
        yield* wrap(provider).stream(request, options);
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        if (replayed && prefix.stopped) budget.stopped ??= 'replay_failed';
        if (sent) {
          // Settlement is mandatory. A second stop must not mask the original
          // typed transport or protocol failure during generator unwinding.
          const call = calls[q - 1];
          let issue;
          try {
            const meter = route.settle?.(attempt, call, budget.stopped);
            if (typeof meter?.then === 'function') {
              Promise.resolve(meter).catch(() => {});
              issue = 'settlement_failed';
            } else if (meter?.stopped) issue = ['unknown_usage', 'cost_reserve_exceeded'].includes(meter.stopped)
              ? meter.stopped : 'settlement_stop';
          } catch { issue = 'settlement_failed'; }
          if (issue) {
            call.settlementIssue = issue;
            budget.stopped ??= issue;
            if (!failed) budget.stop(issue);
          }
        }
      }
    },
  };
  return {
    provider, budget, calls,
    enter(value) { phase = value; },
    finish(bundle, summary) {
      const trace = join(directory, 'trace.json');
      save(trace, bundle);
      // Retain the run outcome even if an independent reader detects a missing input.
      save(join(outputs, 'result.json'), { ...summary, calls, stopped: budget.stopped });
      save(join(outputs, 'assessment.json'), assessReview(bundle, outputs, plan));
      const count = writeReviewPage(directory, join(directory, 'local.html'));
      assert.equal(count, calls.length + bundle.events.filter(e => e.kind === 'provider.finished'
        && e.fields.usageState === 'notDispatched').length);
    },
  };
}

function grant(sessionId, expiresAt, plan) {
  return { sessionId, expiresAt, markers: plan.markers.map(label => ({ label, literal: label })),
    publicText: [...plan.stages.map(s => s.text), ...Object.keys(plan.files), ...Object.values(plan.files),
      ...plan.stages.flatMap(s => Object.values(s.add ?? {}))] };
}

// Only explicit public study inventories can be advertised. This never
// enumerates a directory, and earlier stages cannot discover later names.
function studyGrants(plan, phase) {
  if (plan.grantsFromPhase == null || phase < plan.grantsFromPhase || phase > plan.stages.length) return;
  const read = new Set(Object.keys(plan.files));
  for (const stage of plan.stages.slice(0, phase)) {
    for (const name of Object.keys(stage.add ?? {})) read.add(name);
    for (const name of stage.writes) if (!plan.deny?.includes(name)) read.add(name);
  }
  return { read: [...read].sort(), write: [...plan.stages[phase - 1].writes].sort() };
}

/** A real tool loop with approval, restart, source immutability and no network tools. */
export async function runStudy(plan, directory, gate) {
  // Preserve old instructions and read receipts independently, only for
  // explicitly pinned offline comparisons. Dry runs use current defaults.
  const legacyToolHints = plan.legacyToolHints === true;
  const legacyReadHeader = plan.legacyReadHeader === true;
  if (legacyToolHints || legacyReadHeader) assert(gate.live === false && gate.replay?.live === false);
  if (plan.grantsFromPhase != null) {
    const from = plan.grantsFromPhase;
    assert(Number.isSafeInteger(from) && from >= 1 && from <= plan.stages.length);
    assert(!legacyReadHeader && !legacyToolHints && plan.allowed.every(x => ['read_file', 'write_file'].includes(x)));
    for (let i = Math.max(from - 2, 0); i < plan.stages.length - 1; i++) {
      assert.equal(plan.stages[i].reopen, true, 'stage-scoped grants require a new host for each phase');
    }
  }
  const dir = fixture(plan);
  const { workspace, dataDir } = dir;
  const sessionId = randomUUID(), expiresAt = Date.now() + 3600_000;
  let host, study;
  const original = new Map(Object.entries(plan.files));
  const recovery = plan.contextEvidence === 'recover' || plan.evidenceFromPhase != null;
  const index = recovery ? new ReadIndex(sessionId) : null;
  const paths = new Set([...original.keys(), ...plan.outputs]);
  const approvals = [], phases = [];
  let duplicate = null, activeNote, activeWrites = [];
  const open = async (phase = 1) => {
    // This option takes effect on opening (or reopening) the service.
    const finalStep = plan.stages[phase - 1]?.reportAtStep;
    if (finalStep != null) assert(Number.isSafeInteger(finalStep) && finalStep > 1 && finalStep <= plan.steps);
    const preserve = plan.preserveFromPhase == null ? plan.preserveActiveRequest : phase >= plan.preserveFromPhase;
    const db = await openHarnessStore({ dataDir });
    try {
      const service = createHarnessService({
        dataDir, store: db.store, defaultWorkspace: workspace,
        settings: new SettingsStore({ dataDir, environment: plan.useServiceWindow === true ? {} : {
          HELMHARNESS_CONTEXT_WINDOW: String(plan.inputBudget + plan.outputTokens + 512),
          HELMHARNESS_MAX_OUTPUT_TOKENS: String(plan.outputTokens),
        } }),
        instructions: { userSkillDirectories: [], userInstructionFiles: [], legacyToolHints },
        legacyReadHeader,
        executionPolicy: { network: 'off', mode: 'full-access' },
        providerFactory: () => study.provider, toolAllowlist: plan.allowed,
        fileGrants: studyGrants(plan, phase),
        toolAvailable: name => legacyToolHints || name !== 'write_file' || activeWrites.length > 0,
        toolInputAllowed: (name, args) => permittedTarget(name, args, paths, activeWrites),
        trace: { review: grant(sessionId, expiresAt, plan) },
        ...(index ? { readEvidence: { index,
          // Earlier study templates only match intact identifiers. Reopen at the treatment boundary.
          handoffReads: plan.handoffReads === true,
          allowExtraUserGroup: plan.allowExtraUserGroup === true,
          phrases: plan.phrasesFromPhase != null && phase >= plan.phrasesFromPhase,
          authorize(source) {
            return source.sessionId === sessionId && original.has(source.path) && !plan.outputs.includes(source.path)
              && source.sha256 === digest(original.get(source.path));
          },
        } } : {}),
        runtimeConfig: { maxSteps: finalStep ?? plan.steps, maxProviderRetries: 0,
          // Historical study inputs retain the pending-user footer alone.
          compaction: { summaryBoundary: plan.recordFromPhase != null && phase >= plan.recordFromPhase
            ? 'record' : 'guided', ...plan.compaction },
          // Explicit legacy replays must retain their original read policy.
          readLoopPolicy: plan.readLoopPolicy ?? (legacyToolHints || legacyReadHeader ? 'off' : 'guard'),
          // Older snapshots predate the optional terminal message after tool receipts.
          remindAfterTools: plan.remindAfterTools === true,
          writeReceiptPolicy: plan.writeReceiptPolicy ?? 'off',
          contextualReadAdvice: plan.adviceFromPhase != null && phase >= plan.adviceFromPhase,
          // Preserve historical study templates unless a new treatment is selected.
          contextEvidence: plan.evidenceFromPhase != null ? (phase >= plan.evidenceFromPhase ? 'recover' : 'off')
            : plan.contextEvidence ?? 'off',
          ...(finalStep != null ? { reserveFinalReport: true } : {}),
          ...(preserve == null ? {} : { preserveActiveRequest: preserve }),
          ...(plan.preserveRecentReads === true ? { preserveRecentReads: true } : {}),
          ...(plan.locateFromPhase != null && phase >= plan.locateFromPhase
            ? { immutableReadReferences: Array.from(original.keys()).filter(n => !plan.outputs.includes(n)) } : {}),
          ...(plan.calibrateInputTokens == null ? {} : { calibrateInputTokens: plan.calibrateInputTokens }),
          ...(plan.systemPrompt ? { systemPrompt: plan.systemPrompt.replace(
            /^Active workspace directory: \.$/m, () => 'Active workspace directory: ' + workspace,
          ) } : {}) },
        memory: { initialConfig: { enabled: !!plan.note, use: !!plan.note, generate: false },
          environment: {}, modelFactory: () => null },
      });
      return { service, async close() { try { await service.close(); } finally { db.close(); } } };
    } catch (e) { db.close(); throw e; }
  };
  function checkDisk() {
    const actual = {};
    for (const name of readdirSync(workspace)) {
      const data = readFileSync(join(workspace, name), 'utf8');
      if (original.has(name)) {
        if (original.get(name) !== data) study.budget.stop('source_changed');
      } else {
        if (!plan.outputs.includes(name)) study.budget.stop('unexpected_output');
        actual[name] = data;
      }
    }
    if (readdirSync(workspace).length !== original.size + Object.keys(actual).length) study.budget.stop('missing_source');
    return actual;
  }
  async function wait(stage, number) {
    for (;;) {
      if (Date.now() >= expiresAt) study.budget.stop('study_timeout');
      const view = await host.service.getSession({ sessionId });
      if (view.activity.kind === 'idle') return view;
      for (const approval of view.approvals) {
        const path = approval.input?.path?.replace?.(/^\.[\\/]/, '');
        const valid = !study.budget.stopped && matchesOutput({ files: plan.files, outputs: stage.writes }, approval);
        const decision = valid && !plan.deny?.includes(path) ? 'approve' : 'deny';
        approvals.push({ phase: number, path, decision, call: approval.toolCallId, at: Date.now() });
        await host.service.approve({ approvalId: approval.approvalId, decision });
      }
      await delay(30);
    }
  }
  try {
    study = startStudy(plan, directory, gate, workspace, sessionId, expiresAt);
    host = await open();
    await host.service.createSession({ sessionId, title: 'Synthetic handoff review' });
    const remember = text => host.service.memory.addNote({ kind: 'remember', text, ...(plan.fieldStudy ? { sessionId } : {}),
      scope: host.service.memory.scopeForCwd(workspace) });
    if (plan.note) activeNote = remember(plan.note);
    for (const [i, stage] of plan.stages.entries()) {
      const number = i + 1;
      study.enter(number);
      activeWrites = stage.writes;
      assert.ok(activeWrites.every(name => plan.outputs.includes(name)));
      if (stage.replacesNote) {
        assert.ok(activeNote && host.service.memory.retractNote(activeNote.noteId));
        activeNote = remember(stage.replacesNote);
      }
      for (const [name, content] of Object.entries(stage.add ?? {})) {
        assert.ok(/^[\w-]+\.[a-z]+$/.test(name));
        writeFileSync(join(workspace, name), content, { flag: 'wx', mode: 0o600 });
        original.set(name, content);
        paths.add(name);
      }
      const input = { sessionId, requestId: randomUUID(), text: stage.text };
      const response = await host.service.submit(input);
      let view = await wait(stage, number);
      const result = (await host.service.getObservability({ sessionId })).runs.at(-1);
      const files = checkDisk();
      const record = { phase: number, status: result.status, error: result.error?.code, files,
        q: study.calls.length, summaryInstalled: null, finalText: view.messages.at(-1)?.role === 'assistant'
          ? view.messages.at(-1).content : null };
      phases.push(record);
      if (result.status !== 'completed' || study.budget.stopped) break;
      if (stage.compact) {
        const before = view.checkpoint?.cutIndex ?? 0;
        await host.service.compact({ sessionId, requestId: randomUUID() });
        view = await wait(stage, number);
        record.summaryInstalled = (view.checkpoint?.cutIndex ?? 0) > before;
        record.checkpointCut = view.checkpoint?.cutIndex ?? null;
        if (study.budget.stopped || !record.summaryInstalled) break;
      }
      if (stage.reopen) {
        const n = study.calls.length;
        await host.close(); host = null;
        host = await open(number + 1);
        const again = await host.service.submit(input);
        const reopened = await host.service.getSession({ sessionId });
        duplicate = again.duplicate && response.run.runId === again.run.runId
          && view.lastSeq === reopened.lastSeq && n === study.calls.length;
        record.duplicate = duplicate;
        assert.ok(duplicate);
        assert.deepEqual(view.checkpoint, reopened.checkpoint);
        assert.deepEqual(checkDisk(), files);
      }
    }
    return { phases, approvals, duplicate, calls: study.calls.length, stopped: study.budget.stopped };
  } finally {
    try {
      if (host) {
        try {
          const bundle = await host.service.exportTrace({ sessionId });
          study.finish(bundle, { phases, approvals, duplicate });
        } finally { await host.close(); }
      }
    } finally { dir.dispose(); }
  }
}

/** Use an already reviewed synthetic request. No tools or approval handlers run on this arm. */
export async function compareRequest(plan, directory, gate, input, change = 'output_cap') {
  const sessionId = randomUUID(), expiresAt = Date.now() + 600_000;
  const { request, meta, body } = structuredClone(input);
  assert.equal(meta.fingerprint, sameInput(JSON.stringify(body)));
  if (change === 'observed' || change === 'observed_summary') {
    // Use the exact request captured at the fork. No prompt rewrite or tool execution.
    assert.equal(body.max_tokens, plan.outputTokens);
    assert.equal(meta.purpose, change === 'observed_summary' ? 'summary' : 'answer');
    if (meta.purpose === 'summary') assert(!body.tools?.length && !request.tools.length);
    assert.equal(request.instructions, body.messages[0].content);
  } else if (change === 'receipt_paths') {
    assert.equal(body.max_tokens, plan.outputTokens);
    const anchor = '- Keep responses clear, well-structured, and concise.';
    assert.equal(meta.purpose, 'answer');
    assert.equal(body.messages[0].role, 'system');
    assert.equal(request.instructions, body.messages[0].content);
    assert.ok(!request.instructions.includes(reportPathsInstruction) && request.instructions.includes(anchor));
    request.instructions = request.instructions.replace(anchor, reportPathsInstruction + '\n' + anchor);
    body.messages[0].content = request.instructions;
  } else if (change === 'summary_policy') {
    assert.equal(meta.purpose, 'summary');
    assert.equal(body.max_tokens, plan.outputTokens);
    assert.equal(body.messages[0].role, 'system');
    assert.equal(request.instructions, body.messages[0].content);
    assert.notEqual(request.instructions, DEFAULT_COMPACTION_CONFIG.summaryInstructions);
    request.instructions = body.messages[0].content = DEFAULT_COMPACTION_CONFIG.summaryInstructions;
  } else {
    assert.equal(change, 'output_cap');
    assert.notEqual(body.max_tokens, plan.outputTokens);
  }
  const expectedInput = sameInput(JSON.stringify(body));
  assert.equal(request.model, 'deepseek-flash');
  const dir = fixture({ files: {} });
  let trace;
  try {
    trace = new TraceStore(dir.dataDir, { review: grant(sessionId, expiresAt, plan) });
    const study = startStudy({ ...plan, maxRequests: 1, expectedInput }, directory, gate, dir.workspace,
      sessionId, expiresAt);
    study.enter(meta.phase);
    try {
      for await (const _event of observeModel(trace.port, {
        sessionId, purpose: meta.purpose, modelCallId: randomUUID(),
      }, study.provider, request, new AbortController().signal)) { /* intentionally detached */ }
    } finally {
      study.finish(trace.export({ sessionId }, 0), { pairedWith: meta.fingerprint, change, toolsExecuted: 0 });
    }
    assert.equal(study.calls.length, 1);
    return study.calls[0];
  } finally {
    try { trace?.close(); } finally { dir.dispose(); }
  }
}
