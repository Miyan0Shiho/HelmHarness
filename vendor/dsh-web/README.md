# DeepSeek Harness frontend provenance

This directory records the upstream source, license, and exact package set the
HelmHarness frontend-compat spike reuses. It is **provenance**, not a source
fork: no upstream Host, agent loop, Session store, tool executor, or LLM
execution code is copied or started here.

## Upstream

- Repository: https://github.com/deepseek-ai/deepseek-harness
- Fixed commit studied: `4b399c39a6d1479cd84ca591b4d7c88e24d38a96`
- Release used: `0.2.3-alpha.2`
- License: MIT (see [LICENSE](LICENSE)); third-party notices are copied from the
  same commit in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## What is reused

The real browser client, from the published packages pinned in
`apps/web/pnpm-lock.yaml`:

- `@deepseek-ai/dsh-client-web` — the boot kernel (`AppWebEntry`, static module
  table, Loader composition, renderer handoff) compiled by this repository's
  Vite entry.
- The 26 client plugin rows in `apps/web/server/boot-graph.ts` — the
  required-entry closure of the upstream client (chat, layout, session,
  sidebar, conversation, renderer, settings, connection, Session controller,
  and their dependencies). Each is served as its published `lib/client.js` or
  `lib/client.browser.js` bundle.
- `@deepseek-ai/dsh-client-ui-theme` brand font/CSS and the platform module
  table (React, Cordis, zod, stores, primitives, dockkit, slots).

[package-set.json](package-set.json) lists every installed first-party package
and version. Integrity hashes are in `apps/web/pnpm-lock.yaml`.

## What is not reused

No upstream Host process, HTTP server, WebSocket gateway, agent loop, model
provider client, tool executor, Session persistence, or plugin loader for Node
is imported by the browser or by `apps/web/server/*`. The local fake backend
implements only the transport surface the client uses. See
`docs/work/frontend-compat.md` and `apps/web/test-results/frontend-compat/isolation.json`.

## Why prebuilt packages instead of vendored source

Copying the frontend source into this repository would fork an actively moving
client and require rebuilding dozens of packages for every upstream change.
The published `0.2.3-alpha.2` artifacts are the same client bundles the upstream
Host serves, are MIT-licensed, and are pinned by version and integrity in the
apps/web lockfile. The only locally authored browser code is the 20-line
`apps/web/src/main.ts` shell entry, which mirrors upstream `apps/web/src/main.ts`.
