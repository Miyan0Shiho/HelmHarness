import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventStreams, SlowEventConsumerError } from '../src/event-stream.ts';

function event(seq: number, sessionId = 'session-a') {
  return { seq, event: { sessionId, text: `event-${seq}` } };
}
type Event = ReturnType<typeof event>;

test('replays paged history and deduplicates live appends made while loading', async () => {
  const hub = new EventStreams<Event>();
  const signal = new AbortController();
  const history = [event(1), event(2)];
  let appended = false;
  const stream = hub.follow({ sessionId: 'session-a', after: 0, signal: signal.signal, load: async after => {
    if (!appended) {
      appended = true;
      history.push(event(3));
      hub.publish(event(3));
    }
    return history.filter(record => record.seq > after).slice(0, 2);
  } });
  for (const seq of [1, 2, 3]) assert.equal((await stream.next()).value?.seq, seq);
  const next = stream.next();
  hub.publish(event(4));
  assert.equal((await next).value?.seq, 4);
  signal.abort();
  assert.equal((await stream.next()).done, true);
});

test('a reconnect resumes from its persisted cursor and sees no duplicate prefix', async () => {
  const hub = new EventStreams<Event>();
  const signal = new AbortController();
  const history = [event(1), event(2), event(3), event(4)];
  const stream = hub.follow({ sessionId: 'session-a', after: 2, signal: signal.signal,
    load: async after => history.filter(record => record.seq > after) });
  assert.equal((await stream.next()).value?.seq, 3);
  assert.equal((await stream.next()).value?.seq, 4);
  signal.abort();
  assert.equal((await stream.next()).done, true);
});

test('events for another session cannot appear in the live stream', async () => {
  const hub = new EventStreams<Event>();
  const signal = new AbortController();
  const stream = hub.follow({ sessionId: 'session-a', after: 0, signal: signal.signal, load: async () => [] });
  const next = stream.next();
  hub.publish(event(1, 'session-b'));
  hub.publish(event(1));
  assert.equal((await next).value?.event.sessionId, 'session-a');
  signal.abort();
  assert.equal((await stream.next()).done, true);
});

test('a slow consumer fails without blocking durable publication and can reconnect', async () => {
  const hub = new EventStreams<Event>({ bufferBytes: 150 });
  const signal = new AbortController();
  const history: Event[] = [event(1)];
  const stream = hub.follow({ sessionId: 'session-a', after: 0, signal: signal.signal,
    load: async after => history.filter(record => record.seq > after) });
  assert.equal((await stream.next()).value?.seq, 1);
  for (let seq = 2; seq <= 10; seq++) {
    const record = event(seq);
    history.push(record);
    assert.doesNotThrow(() => hub.publish(record));
  }
  await assert.rejects(async () => {
    for (let remaining = 1; remaining < 12; remaining++) await stream.next();
  }, SlowEventConsumerError);
  const reconnect = hub.follow({ sessionId: 'session-a', after: 1, signal: signal.signal,
    load: async after => history.filter(record => record.seq > after) });
  for (let seq = 2; seq <= 10; seq++) assert.equal((await reconnect.next()).value?.seq, seq);
  signal.abort();
  assert.equal((await reconnect.next()).done, true);
});

test('aborting a waiting stream resolves it and does not disturb another subscriber', async () => {
  const hub = new EventStreams<Event>();
  const first = new AbortController();
  const second = new AbortController();
  const a = hub.follow({ sessionId: 'session-a', after: 0, signal: first.signal, load: async () => [] });
  const b = hub.follow({ sessionId: 'session-a', after: 0, signal: second.signal, load: async () => [] });
  const waitingA = a.next();
  const waitingB = b.next();
  first.abort();
  assert.equal((await waitingA).done, true);
  hub.publish(event(1));
  assert.equal((await waitingB).value?.seq, 1);
  second.abort();
  assert.equal((await b.next()).done, true);
});

test('finishing an old stream cannot remove a reconnect created after its abort', async () => {
  const hub = new EventStreams<Event>();
  const first = new AbortController();
  const a = hub.follow({ sessionId: 'session-a', after: 0, signal: first.signal,
    load: async after => after === 0 ? [event(1)] : [] });
  assert.equal((await a.next()).value?.seq, 1);
  first.abort();

  const second = new AbortController();
  const b = hub.follow({ sessionId: 'session-a', after: 1, signal: second.signal, load: async () => [] });
  const waiting = b.next();
  assert.equal((await a.next()).done, true);
  hub.publish(event(2));
  const closeIfStalled = setImmediate(() => second.abort());
  try { assert.equal((await waiting).value?.seq, 2); }
  finally {
    clearImmediate(closeIfStalled);
    second.abort();
    await b.next();
  }
});
