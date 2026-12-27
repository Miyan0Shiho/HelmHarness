import assert from 'node:assert/strict';
import test from 'node:test';
import { QuestionError, QuestionManager, createQuestionTools } from '../src/questions/index.ts';

test('ask_user supports simultaneous multi-question prompt and structured answers', async () => {
  const manager = new QuestionManager();
  const tools = createQuestionTools(manager, { sessionId: 's1' });
  const abort = new AbortController();

  const input = {
    title: '确认技术方案',
    questions: [
      {
        id: 'storage',
        header: '存储方案',
        question: '数据持久化采用哪种方式？',
        multiSelect: false,
        options: [
          { label: 'SQLite 本地存储', description: '零外部依赖', recommended: true },
          { label: 'PostgreSQL', description: '适合多机部署' },
        ],
      },
      {
        id: 'checks',
        header: '验证范围',
        question: '本次需要同步执行哪些验证？',
        multiSelect: true,
        options: [
          { label: '单元测试' },
          { label: '真实浏览器 E2E' },
          { label: '性能基准' },
        ],
      },
    ],
  };

  assert.equal(tools.list()[0]!.requiresApproval, false);

  const call = {
    id: 'call_ask_1',
    name: 'ask_user',
    argumentsJson: JSON.stringify(input),
  };
  const prepared = await tools.prepare(call, input);

  const execPromise = tools.execute(prepared, {
    runId: 'run_1',
    sessionId: 's1',
    toolCallId: 'call_ask_1',
    signal: abort.signal,
  });

  const pending = manager.listPending('s1');
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.questions.length, 2);
  assert.equal(pending[0]!.title, '确认技术方案');

  manager.resolve(pending[0]!.questionId, {
    action: 'answer',
    answers: [
      { id: 'storage', selected: ['SQLite 本地存储'] },
      { id: 'checks', selected: ['单元测试', '真实浏览器 E2E'], customText: '再补跑暗色模式截图' },
    ],
  });

  const result = await execPromise;
  assert.equal(result.isError, false);
  const parsed = JSON.parse(result.content) as {
    status: string;
    answers: { id: string; selected: string[]; customText?: string }[];
  };
  assert.equal(parsed.status, 'answered');
  assert.equal(parsed.answers.length, 2);
  assert.deepEqual(parsed.answers[0]!.selected, ['SQLite 本地存储']);
  assert.deepEqual(parsed.answers[1]!.selected, ['单元测试', '真实浏览器 E2E']);
  assert.equal(parsed.answers[1]!.customText, '再补跑暗色模式截图');
  assert.equal(manager.listPending('s1').length, 0);
});

test('ask_user handles dismiss and abort cleanly', async () => {
  const manager = new QuestionManager();
  const tools = createQuestionTools(manager, { sessionId: 's2' });
  const abort1 = new AbortController();

  const input1 = {
    questions: [{ question: '选择语言', options: [{ label: 'TS' }, { label: 'Python' }] }],
  };
  const call1 = { id: 'call_ask_dismiss', name: 'ask_user', argumentsJson: JSON.stringify(input1) };
  const p1 = tools.execute(await tools.prepare(call1, input1), {
    runId: 'run_2',
    sessionId: 's2',
    toolCallId: 'call_ask_dismiss',
    signal: abort1.signal,
  });

  const [pending1] = manager.listPending('s2');
  assert.ok(pending1);
  manager.resolve(pending1.questionId, { action: 'dismiss', note: '按默认继续' });
  const res1 = await p1;
  assert.equal(JSON.parse(res1.content).status, 'dismissed');

  assert.throws(
    () => manager.resolve(pending1.questionId, { action: 'dismiss' }),
    (err: unknown) => err instanceof QuestionError && err.status === 409,
  );

  const abort2 = new AbortController();
  const input2 = {
    questions: [{ question: '选择风格', options: [{ label: 'A' }, { label: 'B' }] }],
  };
  const call2 = { id: 'call_ask_abort', name: 'ask_user', argumentsJson: JSON.stringify(input2) };
  const p2 = tools.execute(await tools.prepare(call2, input2), {
    runId: 'run_3',
    sessionId: 's2',
    toolCallId: 'call_ask_abort',
    signal: abort2.signal,
  });
  assert.equal(manager.listPending('s2').length, 1);
  abort2.abort(new Error('user_cancelled'));
  await assert.rejects(p2);
  assert.equal(manager.listPending('s2').length, 0);
});

test('an unmatched or empty answer cannot settle a question, partial answers remain supported', async () => {
  const manager = new QuestionManager();
  const events: string[] = [];
  manager.subscribe(event => events.push(event.kind === 'resolved' ? event.action + '/' + event.filled : event.kind));
  const abort = new AbortController();
  const result = manager.ask({
    sessionId: 's', runId: 'r', toolCallId: 't', signal: abort.signal,
    questions: [
      { id: 'q', question: 'Side?', options: [{ label: 'A' }, { label: 'B' }], multiSelect: false, allowCustom: false },
      { id: 'v', question: 'Reason?', options: [], multiSelect: false, allowCustom: true },
    ],
  });
  const id = manager.listPending('s')[0]!.questionId;
  const first = { id: 'q', selected: ['A'] };
  for (const answers of [
    [{ id: 'absent', selected: ['A'] }], [first, first], [{ id: 'q', selected: ['C'] }],
    [{ id: 'q', selected: ['A', 'B'] }], [{ id: 'q', selected: [], customText: 'Other' }],
    [{ id: 'v', selected: [], customText: '   ' }],
  ]) {
    assert.throws(() => manager.resolve(id, { action: 'answer', answers }),
      (e: unknown) => e instanceof QuestionError && e.code === 'QUESTION_INVALID_RESPONSE' && e.status === 400);
    assert.equal(manager.listPending('s')[0]?.questionId, id);
  }
  const partial = { action: 'answer' as const, answers: [first, { id: 'v', selected: [] }] };
  manager.resolve(id, partial);
  assert.deepEqual(await result, partial);
  assert.deepEqual(events, ['asked', ...Array(6).fill('rejected'), 'answer/1']);
  assert.equal(manager.listPending('s').length, 0);
});
