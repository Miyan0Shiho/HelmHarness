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

1. Call `GoalStore.open({ dataDir, legacyRunJournal: store })` after the
   application owns the data directory and has recovered its main store.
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

The Web client sends `action: "resume"`, `goalId` and the displayed goal's
`expectedRevision` to `POST /api/sessions/:id/goal/control`. A missing or
stale revision on an unfinished goal returns `409 GOAL_REVISION_CONFLICT`.
Refresh with `GET /api/sessions/:id/goal` and review the objective, progress
and any blocker before deciding again. Do not automatically retry with a
new revision. Pause, stop and cancel take the goal ID alone. The driver
checks ownership before caching state, including the first request after a
restart. A different session receives `GOAL_NOT_FOUND`. Completed and
cancelled goals reject resume, pause, stop and cancel with
`GOAL_TRANSITION_INVALID`. Stale goal controls cannot interrupt a completed
goal's final answer while it is still streaming.
Every explicit pause or stop advances the revision, even on a paused goal.
This invalidates pending `update_goal` resume approvals and stale resume
buttons without cancelling an unrelated user turn.
If SQLite refuses a pause, stop or cancellation, the driver disarms locally
and requests cancellation of its own pending run. The API returns
`500 GOAL_STORE_FAILURE` and the driver reports `failed`. Check the run and
the persisted goal before retrying the control. A failed write cannot
invalidate a pending approval, so reject stale proposals.

For a blocked goal with no remaining rounds, both a direct resume and an
approved `update_goal` resume keep the blocker and revision intact. The
production controller reports `budget-exhausted` and remains disarmed.
Custom `onResumed` hooks must also leave blocked goals disarmed. Increase
the budget and review the new revision before resuming.

Before calling `submit`, the driver commits a round debit and its request ID
together in `goals.sqlite`. The reservation increments the goal revision.
A failed debit prevents submission. The prompt carries no writable revision.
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
- The host must only return `SESSION_BUSY` or `COMPACTION_BUSY` for a
  rejection before admission. A matching busy rejection returns the reserved
  round, advances the revision and backs off. A late response cannot release
  another reservation.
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

### Recovery and upgrades

Only one driver owns the goal store under the application instance lock.
Each successful terminal response clears its pending request ID without
changing the visible goal revision. An explicit pause, block, cancellation or
completion also closes the reservation while retaining the debit. If submission
fails ambiguously or the driver restarts with an unresolved reservation, it
keeps the round and blocks the goal. Check the request, tool effects and usage
before resuming. The next round uses a new number. A reservation alone cannot
prove that the provider received a request or charged for it.

If SQLite cannot persist the blocker either, the reservation remains. The
driver reconciles it on startup or when next armed, before it permits further
work. The user may need to raise an exhausted budget and then resume.

Schema v3 adds a nullable pending request ID. During an upgrade from v1 or
v2, the service checks for runs the old driver admitted before its debit
was saved. It matches the owning session, exact goal request format and
the first `message.user` event for that run. The event must have the same
request ID and trusted `继续目标` automation origin. A copied prompt, a
user-supplied request ID or a forked message alone cannot trigger a debit.

The old driver chose round n after n−1 debits. Distinct admissions at the
same ordinal under different epochs each count. Migration raises the ledger
only to the supported lower bound, never raises the configured budget, and
can therefore show more rounds used than allowed. Corrected unfinished goals
are blocked for review. Completed and cancelled goals keep their outcomes.
The repair and schema version commit together. Later v3 opens skip this
journal check. Missing origin data or a standalone store without a journal
cannot establish past admissions. Unchanged counts do not prove that no
requests were sent, and admissions do not establish provider charges.

Before upgrading, stop the service and back up the data directory. To run
an older version, restore that consistent backup first.

## Tests

Run with Node 26 and one test worker:

```sh
node --test --test-concurrency=1 apps/server/tests/goals-*.test.ts
```
