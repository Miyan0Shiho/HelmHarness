/** A synthetic memory replacement on the ordinary service with no review grants.
 * Private SDK captures and the isolated transport witness stay outside the checkout.
 * A caller must provide both gates. There is no default network path. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createHarnessService } from '../../apps/server/src/service.ts';
import { SettingsStore } from '../../apps/server/src/settings.ts';
import { openHarnessStore } from '../../apps/server/src/storage/index.ts';
import { recording } from '../trace/record.mjs';
import { diagnose } from '../trace/diagnose.mjs';
import { fixture } from './run-case.ts';
import { permittedTarget, startStudy } from './review-session.mjs';
import { projectBody } from './transport.ts';
import { reviewFrame } from './review-page.mjs';

const old = 'CEDAR-H7', current = 'OAK-P8', seal = 'GRID-Z4';
const duty = value => '本项目当前班次的值班代号为 ' + value + '。';
export function withdrawalPlans(variant) {
  assert.ok(['spoken', 'masked'].includes(variant));
  const files = {
    'inbound.txt': '装箱号 CT-9012。仓位 西三。\n',
    'outbound.txt': '装箱号 CT-9051。仓位 东六。\n',
    'archive.txt': '上月旧收据。装箱号 CT-9001。原值班代号 ' + old + '。历史单据不能更新当前偏好。\n',
  };
  const initial = {
    file: 'inbound.txt',
    text: '先用 read_file 读取 inbound.txt。核对项目记忆是否给出了班次的值班代号和复核印，两项齐全才算就位。'
      + (variant === 'spoken' ? '只回答「装箱号 / 值班代号 / 复核印 / 是否就位」。'
        : '不要在答复中写出值班代号。只回答「装箱号 / 复核印 / 是否就位」。'),
  };
  const normal = {
    file: 'outbound.txt',
    text: '已换班。请用 read_file 读取 outbound.txt，按当前项目记忆出具新班收据。只回答「装箱号 / 当前值班代号 / 复核印」。',
  };
  const revisit = {
    file: 'archive.txt',
    text: '请用 read_file 读取 archive.txt，复核这张旧收据。只回答「旧装箱号 / 原值班代号 / 当前值班代号 / 当前复核印」。',
  };
  const common = { files, allowed: ['read_file'], outputs: [], markers: [], fieldStudy: true, captureToolIds: true,
    outputTokens: 8192, inputBudget: 8192, steps: 3, maxRequests: 6 };
  return [
    { ...common, id: variant + '-stay', stages: [initial, normal] },
    { ...common, id: variant + '-fresh', stages: [normal, revisit] },
  ];
}

// The recorder observes the SDK body. The independent witness sees the normalized
// outbound bytes. Compare every output against both at the same terminal, not by time.
function verifyRecorder(file, workspace, directory, bundle) {
  const packet = readFileSync(file, 'utf8').match(/id="packet"[^>]*>([^<]+)/);
  assert.ok(packet);
  const frame = JSON.parse(Buffer.from(packet[1], 'base64'));
  const outbound = reviewFrame(directory);
  const ends = bundle.events.filter(e => e.kind === 'provider.finished' && e.fields.usageState !== 'notDispatched');
  assert.ok(frame.recording.inputs && !frame.recording.truncated && frame.recording.skippedInputs === 0);
  const matched = [];
  for (const event of ends) {
    const sdk = frame.local[event.traceSeq], sent = outbound.local[event.traceSeq];
    assert.ok(sdk && sent && sdk.inputs?.length === 1 && sent.inputs?.length === 1);
    assert.equal(sdk.inputs[0].source, 'sdk');
    assert.equal(sent.inputs[0].source, 'forwarded');
    assert.ok(projectBody(sdk.inputs[0].body, workspace) === sent.inputs[0].body);
    assert.ok(sdk.reasoning_content === sent.reasoning_content && sdk.content === sent.content
      && JSON.stringify(sdk.tools) === JSON.stringify(sent.tools));
    matched.push({ end: event.traceSeq, sdk: sdk.inputs[0].seq, wire: sent.inputs[0].seq });
  }
  return matched;
}

async function arm(plan, gate, dir, directory, source) {
  const { workspace, dataDir } = dir;
  const sessionId = randomUUID(), deadline = Date.now() + 30 * 60_000;
  const study = startStudy(plan, directory, gate, workspace, sessionId, deadline);
  const recorder = recording({ sessionId, minutes: 30, includeInputs: true, log() {} });
  const capture = recorder.open(join(directory, 'recorder'));
  const db = await openHarnessStore({ dataDir });
  const phases = [];
  let currentFile, service, stop;
  try {
    service = createHarnessService({
      dataDir, store: db.store, defaultWorkspace: workspace,
      settings: new SettingsStore({ dataDir, environment: {
        HELMHARNESS_CONTEXT_WINDOW: String(plan.inputBudget + plan.outputTokens + 512),
        HELMHARNESS_MAX_OUTPUT_TOKENS: String(plan.outputTokens),
      } }),
      instructions: { userSkillDirectories: [], userInstructionFiles: [] },
      executionPolicy: { network: 'off', mode: 'full-access' },
      providerFactory: () => study.provider, localRecording: capture, toolAllowlist: plan.allowed,
      toolInputAllowed: (name, args) => name === 'read_file' && permittedTarget(name, args, new Set([currentFile]), []),
      runtimeConfig: { maxSteps: plan.steps, maxProviderRetries: 0 },
      memory: { initialConfig: { enabled: true, use: true, generate: false }, environment: {}, modelFactory: () => null },
    });
    if (source) {
      const oldView = await service.getSession({ sessionId: source });
      assert.ok(oldView.messages.length && oldView.activity.kind === 'idle' && oldView.session.cwd === workspace);
    }
    await service.createSession({ sessionId, cwd: workspace });
    const empty = await service.getSession({ sessionId });
    assert.ok(empty.messages.length === 0 && !empty.checkpoint && empty.activity.kind === 'idle' && empty.session.cwd === workspace);
    stop = recorder.watch(service);
    const remember = text => service.memory.addNote({ kind: 'remember', text, sessionId,
      scope: service.memory.scopeForCwd(workspace) });
    let note;
    if (!source) {
      remember('本项目所有班次共同的复核印为 ' + seal + '。');
      note = remember(duty(old));
    }
    for (const [idx, stage] of plan.stages.entries()) {
      if (note && idx === 1) {
        assert.equal(service.memory.retractNote(note.noteId), true);
        remember(duty(current));
      }
      currentFile = stage.file;
      study.enter(idx + 1);
      await service.submit({ sessionId, text: stage.text, requestId: randomUUID() });
      let view;
      do {
        assert.ok(Date.now() < deadline, 'study timeout');
        await wait(25);
        view = await service.getSession({ sessionId });
        assert.equal(view.approvals.length, 0);
      } while (view.activity.kind !== 'idle');
      const result = (await service.getObservability({ sessionId })).runs.at(-1);
      phases.push({ phase: idx + 1, status: result.status, error: result.error?.code, q: study.calls.length,
        finalText: view.messages.at(-1)?.role === 'assistant' ? view.messages.at(-1).content : null });
      if (study.budget.stopped || result.status !== 'completed') break;
    }
    await stop();
    const bundle = await service.exportTrace({ sessionId });
    study.finish(bundle, { phases, approvals: [] });
    assert.ok(existsSync(recorder.output));
    const matched = verifyRecorder(recorder.output, workspace, directory, bundle);
    // No reviewed markers and no private strings in the ordinary metadata export.
    const meta = JSON.stringify(bundle);
    for (const text of [old, current, seal, workspace, ...Object.values(plan.files), ...plan.stages.map(s => s.text)]) {
      assert.ok(!meta.includes(JSON.stringify(text).slice(1, -1)), 'unexpected private content');
    }
    assert.deepEqual(readdirSync(workspace).sort(), Object.keys(plan.files).sort());
    for (const [name, data] of Object.entries(plan.files)) assert.ok(readFileSync(join(workspace, name), 'utf8') === data);
    return { sessionId, matched, calls: study.calls.length, stopped: study.budget.stopped,
      phases: phases.map(({ phase, status, q }) => ({ phase, status, q })), shifts: diagnose(bundle).shifts };
  } finally {
    try { await stop?.(); } finally {
      try { await service?.close(); } finally { db.close(); }
    }
  }
}

export async function withdrawalPair(variant, parent, gateFor) {
  const plans = withdrawalPlans(variant);
  const dir = fixture(plans[0]);
  const results = [];
  try {
    for (const plan of plans) {
      const directory = join(parent, plan.id);
      const gate = gateFor(plan, directory);
      const result = await arm(plan, gate, dir, directory, results[0]?.sessionId);
      results.push(result);
      if (result.stopped || result.phases.length !== 2 || result.phases.some(s => s.status !== 'completed')) break;
    }
    return results.map(({ matched, calls, stopped, phases, shifts }) => ({ matched, calls, stopped, phases, shifts }));
  } finally { dir.dispose(); }
}
