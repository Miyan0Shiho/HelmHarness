# Browser module

This directory owns the controlled Chromium instance and the per-Session
application adapter. It must stay the only path from Agent tools or the panel
to the driver; callers must not hold a `BrowserDriver` and bypass control.

## Authority and boundaries

- Wire contract: `apps/web/shared/browser-contract.ts` in the panel worktree
  (source commit `bc8a481`, plus the `BrowserActionKind` alias). This branch
  vendors the exact types and guards in `wire.ts`; this mirror is transitional
  and must not become a second authority. Main will re-export the single shared
  file and delete/rewire `wire.ts` during integration, without changing shapes.
- `BrowserController` owns input ownership, revision and in-flight actions.
- `BrowserSession` owns one controller per Session and projects the contract.
- `registerBrowserRoutes` only registers Fastify routes. It does not modify
  `service.ts`, `service-contract.ts`, `http.ts` or `application.ts`.
- Profiles are fresh temporary directories. Never attach to the user's Chrome,
  personal profile, the normal 4317 instance or a native desktop TCC prompt.

## Control state machine

```
agent --takeover--> draining --drained--> human
                         \--drain timeout--> closed(quarantined)
human --release--> releasing --drained + observed--> agent
                         \--observation failure--> human
```

- Agent mutations require `agent`; panel input requires `human`.
- Both sides are rejected while `draining`/`releasing`.
- Takeover aborts Agent actions, waits for them to settle, and closes the
  browser if the drain times out. A late click never shares a live page with a
  human.
- Release aborts and drains in-flight *human* actions too, then re-observes
  before switching to `agent`.
- Panel actions carry `revision` and, where applicable, `pageId`. The
  controller re-checks both immediately before dispatch, so a queued action
  based on an old view is rejected with `stale_revision`/`stale_page`.

Human keyboard input follows Chromium's character/default-action split: Enter carries `\r`, Space carries a space, and Control/Meta/Alt chords send key identity without inserting a character. The panel carries modifiers on the actual key and does not dispatch standalone modifier keydown events. Real form submission and shortcut value checks live in `apps/web/tests/capabilities-real.ts`.

## Per-Session adapter

`BrowserSessionManager` creates one `BrowserSession` per session id. Creating
an entry costs no Chromium. The browser starts only when:

1. the panel POSTs `start`, or
2. an approved Agent browser tool executes (`requiresApproval: true`).

GET state, list and `prepare` never launch Chrome. `manager.tools(sessionId)`
returns a registry bound to whichever controller is current, so close/start
does not leave a stale controller behind. Tool mutations call back into
`#publish()`, which keeps the panel state and SSE stream current after Agent
actions.

```ts
const manager = new BrowserSessionManager({
  artifactsRoot: path.join(dataDir, 'browser-artifacts'),
  driverFactory: () => new PlaywrightDriver({ headless: true }),
  drainTimeoutMs: 5000,
});

registerBrowserRoutes(app, {
  manager,
  hasSession: async id => {
    await service.getSession({ sessionId: id });
    return true;
  },
});

// Compose manager.tools(sessionId) into the same per-Session tool registry as
// local/Skills/LSP/goals tools. The Runtime keeps approval and cancellation.
```

SSE subscribes before taking its initial snapshot; if a live state arrives
first, the older snapshot is skipped rather than emitted late. A `preClose`
hook ends every active SSE response, so `app.close()` does not wait for a
client that never cancels its reader; `onClose` then releases browser profiles.

Routes are exactly:

- `GET /api/sessions/:id/browser` -> `BrowserView`
- `POST /api/sessions/:id/browser/actions` -> `BrowserActionResponse`
- `GET /api/sessions/:id/browser/stream` -> SSE `state`/`frame`

Duplicate `requestId` values await the first settled response and are never
re-dispatched. A different action reusing an id is rejected. State is monotonic
across close/start because a recreated controller receives `initialRevision`;
a late `pageState()` from an old controller/generation cannot overwrite the
new cached view. Artifact directories use a hash suffix so `a/b` and `a_b`
never share a profile/artifact directory.

Frames are base64 JPEG/PNG bound to the current Session, controller instance,
`pageId`, `revision` and viewport. A screencast frame is emitted only when its
browser capture time is strictly after the latest observed page state and the
controller/stream that produced it is still current; an equal-millisecond
timestamp is ambiguous and is dropped. Frames from an old controller, another
page, a closed/transitioning Session, a capture at/before the last observed
state, an unknown MIME type, or a non-monotonic capture time are dropped. The
driver must use CDP `metadata.timestamp`, never the local receipt time; when
metadata is missing the screencast frame is unattributable and is dropped.

To keep the static first frame available despite that strict boundary, the
Session takes one explicit screenshot *after* each observed state change (and
when the first frame subscriber appears) and emits it for exactly that
observed revision. That frame is capture-provenance, not a receipt-time guess;
it does not make an old screencast capture acceptable. The server never renders
page HTML.

## Tools and results

The browser tools are `browser_observe`, `browser_screenshot`,
`browser_locate`, `browser_downloads`, `browser_download_read`,
`browser_navigate`, `browser_click`, `browser_fill`, `browser_press`,
`browser_wait`, `browser_scroll`, `browser_history`, `browser_tabs`,
`browser_tab_open`, `browser_tab_close`, `browser_tab_select` and
`browser_cookies`.

- `context.signal` reaches the controller and driver. A pre-cancelled call
  performs no browser action. Navigation and waits cancel promptly. Playwright
  pointer/fill actions that cannot be aborted mid-flight are awaited and
  drained; takeover/release quarantine the context on timeout instead of
  racing and leaving a late side effect.
- `browser_screenshot` returns a canonical image block in
  `ToolResult.contentBlocks` (`type: 'image', mimeType: 'image/png', data`)
  plus a plain-text fallback and a saved PNG artifact. The fallback never
  embeds base64. Main's Runtime already accepts this canonical shape; this
  branch predates it, so `rich-result.ts` carries only the narrow compat type.
- `browser_download_read` reads the exact driver-captured path, never an
  arbitrary path. It caps reads at 262144 bytes, returns text or base64,
  and reports `offset/bytes/totalBytes/truncated/nextOffset/sha256`.

## Verification

Use Node 26 and a single concurrency:

```sh
export PATH=/Users/liuminxuan/.npm/_npx/467e8368f001f19b/node_modules/node/bin:$PATH
node --test --test-concurrency=1 apps/server/tests/browser.test.ts
node scripts/experiments/browser/same-instance-experiment.ts
node scripts/experiments/browser/session-adapter-experiment.ts
```

Evidence is written under `output/browser-desktop/<timestamp>/`. The real
experiments launch a fresh Chrome profile, serve a local fixture, and check
cookies, navigation, tabs, click/type/scroll, takeover/release, frames,
downloads and profile/process cleanup.
