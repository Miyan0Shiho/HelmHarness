import assert from 'node:assert/strict';
import { test } from 'node:test';
import { forgetRequest, promptRequestKey } from '../src/stores/pending-request.ts';
import { checkBeforeSteering, hasPendingPrompt, submitPrompt } from '../src/stores/prompt-request.ts';

for (const missing of ['post', 'lookup'] as const) {
  test('a reservation without a saved prompt keeps its original intent on ' + missing, async t => {
    const session = 'reserved-' + missing;
    t.after(() => forgetRequest(promptRequestKey(session)));
    const ids: string[] = [], lookups: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      if (init.method === 'POST') {
        const { requestId } = JSON.parse(String(init.body));
        ids.push(requestId);
        if (ids.length > 1) return Response.json({ run: { runId: 'fresh', requestId, sessionId: session } });
        if (missing === 'lookup') throw new Error('lost response');
      } else lookups.push(url);
      return Response.json({ error: { code: 'MESSAGE_INCOMPLETE', message: 'a reservation only' } }, { status: 409 });
    });
    const send = (text = 'same text', revision = 1) => submitPrompt(session, text, {}, revision, () => true);
    const expected = /原稿已保留.*核对.*编辑/u;
    await assert.rejects(send(), expected);
    assert.equal(hasPendingPrompt(session), true);
    await assert.rejects(send(), expected);
    await assert.rejects(checkBeforeSteering(session, 'same text', [], 1), expected);
    assert.equal(ids.length, 1);
    assert.deepEqual(lookups, Array(missing === 'post' ? 2 : 3).fill('/api/sessions/' + session + '/messages/' + ids[0]));
    await send('edited text', 2);
    assert.equal(ids.length, 2);
    assert.notEqual(ids[0], ids[1]);
    assert.equal(hasPendingPrompt(session), false);
  });
}
