# Persistent goals

Independent server module for durable, multi-round goals. It owns no HTTP route
and does not modify the Runtime; the composition root wires it into the
existing service.

## Components

| File | Responsibility |
| --- | --- |
| `types.ts` | Goal record, statuses, revision CAS inputs and errors. |
| `store.ts` | `dataDir/goals.sqlite`, one unfinished goal per session, progress, blockers, evidence and round budget. |
| `tools.ts` | `create_goal`, `get_goal`, `update_goal` and optional continuation control hooks. |
| `driver.ts` | Process-local armed state, autonomous round loop and pause/stop semantics over `GoalHostPort`. |
| `service-host.ts` | `GoalHostPort` adapter over the public `HarnessService`. |

The goal database is opened inside the main application's existing data
directory and instance ownership. It never takes a second application lock.

## Host contract

```ts
interface GoalHostPort {
  submit(input: { sessionId; requestId; text }): Promise<{
    runId; sessionId; requestId; duplicate; done: Promise<GoalRunOutcome>;
  }>;
  waitOrEvents(input: { sessionId; timeoutMs; signal }): Promise<
    { kind: 'idle' | 'timeout' | 'aborted' } |
    { kind: 'events'; events } |
    { kind: 'run-finished'; sessionId; runId; status }
  >;
  inspectIdle(sessionId): Promise<{ idle; activeRunId; compactionId }>;
  cancel(input: { sessionId; runId }): Promise<void>;
}
```

`cancel` receives the exact continuation runId: a delayed goal cancellation
must never stop a newer user run.

`ServiceGoalHost` adds trusted `origin: { kind: 'automation', label: '继续目标' }`
when submitting a continuation. SQLite stores it beside the complete prompt in
the existing message/event payload; DSH shows the label while Provider requests
and compaction use the original text. An untitled session uses the label as its
automatic title; an existing title is preserved. User prompts and historical
rows without an origin retain their exact text, regardless of their content or
requestId.

## Wiring

1. Open `GoalStore({ dataDir })` after the application owns the data directory.
2. Create `createServiceGoalHost(service)`.
3. Create one `GoalDriver({ store, host })`.
4. Build tools with `createDriverGoalControl(driver)` so the reported
   `armed` state is real: create_goal arms the driver and update_goal
   action=resume resumes+arms it. Or pass explicit `onCreated`/`onResumed`
   hooks with the same semantics.
5. Compose them with the other registries using
   `createCompositeTools([...])` from `tools/composite.ts`.
6. UI pause/stop must call `driver.pause` / `driver.stop` so the in-flight
   continuation is cancelled immediately.

Without control hooks the store still works, but every create/resume result
reports `continuation.armed = false`; no autonomous round is implied.

## Lifecycle

An accepted continuation consumes a round and increments the goal revision.
The prompt is constructed before submission, so it carries no writable revision.
Read the current goal with `get_goal` before `update_goal`. On a conflict,
check the latest objective and progress before updating. Do not repeat work
solely because its progress record was rejected. A completed run may leave the
goal active with no rounds remaining.

- Statuses include `active`, `paused`, `blocked`, `cancelled` and `complete`. Every write
  requires the current revision and the session that owns the goal.
- A session can have one unfinished goal. Paused and blocked goals still hold
  the slot: resume and complete them before creating another.
- `create_goal` requires the user's explicit `userRequest`; it must not be
  used for an ordinary task.
- `complete` requires a result summary and at least one verification evidence
  entry. The driver never marks a goal complete.
- `armed` is process-local. Every process starts disarmed; `arm`/`resume`
  activates continuation again. Pause/stop increment an epoch before
  cancelling, so a late terminal event cannot restart a round.
- A busy rejection before admission backs off without consuming a round.
  A trusted adapter may mark a failed round `retryableBeforeDispatch: true`
  only when it knows there was no provider dispatch or other effect. Such
  retries use bounded backoff and each admitted round consumes budget.
- The production service disables Runtime retries for each continuation via
  `disableProviderRetries: true`. Its default SDK also has retries disabled.
  A failed continuation blocks the active goal until explicit resume, even
  if no response headers arrived or the stream only supplied provisional
  usage. Check the failed run and usage first. The block does not imply a
  charge or a refund. A cancellation or interruption also disarms the driver.
  A custom provider's internal retry behavior remains its own responsibility.
- Budget exhaustion disarms and reports `budget-exhausted` while leaving the
  goal `active`; it is not completion.

## Tests

Run with Node 26 and one test worker:

```sh
node --test --test-concurrency=1 apps/server/tests/goals-*.test.ts
```
