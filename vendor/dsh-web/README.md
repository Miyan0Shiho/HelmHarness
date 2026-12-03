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

- `@deepseek-ai/dsh-client-web` — the boot kernel (`AppWebEntry`, static
  module table, Loader composition, renderer handoff) compiled by this
  repository's Vite entry.
- The 29 published client plugin rows in `apps/web/server/boot-graph.ts` —
  the original required-entry closure of the upstream client (chat, layout,
  session, sidebar, conversation, renderer, settings, connection, Session
  controller, and their dependencies) plus the native approval composer
  (`ui-approval`) and the native settings container
  (`ui-settings-general`). Each is served as its published `lib/client.js`
  or `lib/client.browser.js` bundle.
- `@deepseek-ai/dsh-client-ui-theme` brand font/CSS and the platform module
  table (React, Cordis, zod, stores, primitives, dockkit, slots).

[package-set.json](package-set.json) lists every installed first-party package
and version, plus the local plugins. Integrity hashes are in
`apps/web/pnpm-lock.yaml`.

## Local addition (not upstream)

`apps/web/src/brand/client.js` is a small client plugin written for this
spike. It uses the upstream-supported slots
`sidebar.brand.mark` and `sidebar.brand.name` (the same extension point as
upstream `ui-brand-official`) to render the HelmHarness name and a simple
helm mark. It does not patch or modify any file under `node_modules`, and
does not redraw the chat interface.

`apps/web/src/production/client.tsx` is the HelmHarness native-controls
plugin. It does not own a floating panel: it registers a `settings.section`
page and the unconfigured-key `settings.notice` in the published settings
shell, shadows `conversation.approval.detail` to show the complete correlated
tool input read from the chat call, and contributes compact / new-session (cwd)
/ stop actions to the native session header. Settings use the frozen REST
contract and are write-only for the key; navigation uses
`ctx.uiWorkspace.openSession`. Its bundle is built by
`apps/web/scripts/build-plugins.ts` with esbuild (MIT) and is gitignored.

The native approval card itself comes from `@deepseek-ai/dsh-client-ui-approval`
(MIT), which consumes the Host `approval/request` Remote Event waterfall. The
controlled test host emits that waterfall frame; the production HelmHarness
backend must serve the same endpoint with re-delivery for reconnects.

## What is not reused

No upstream Host process, HTTP server, WebSocket gateway, agent loop, model
provider client, tool executor, Session persistence, or Node plugin loader is
imported by the browser or by `apps/web/server/*`. The local backend is
split into a generic transport (`server/frontend.ts`), a test-only DSH wire
fixture (`server/fixture-backend.ts`), and a test-only REST fixture
(`server/production-rest-fixture.ts`). See
`docs/work/frontend-compat.md`, `docs/work/product-web.md`, and
`apps/web/test-results/frontend-compat/isolation.json`.

## Why prebuilt packages instead of vendored source

Copying the frontend source into this repository would fork an actively moving
client and require rebuilding dozens of packages for every upstream change.
The published `0.2.3-alpha.2` artifacts are the same client bundles the upstream
Host serves, are MIT-licensed, and are pinned by version and integrity in the
apps/web lockfile. The locally authored browser code is the shell entry, the
brand slot plugin, and the native-controls plugin above.

## 字体资产的单独许可

ui-theme的brand-font.css实际带入Montserrat三个woff2文件，字体许可与npm包的MIT元数据不同。保留包内原文 [Montserrat-OFL.txt](../../apps/web/public/third-party/Montserrat-OFL.txt)，Copyright 2024 The Montserrat.Git Project Authors，SIL OFL 1.1；该文件由Vite public复制进构建，随字体提供。复制文本已与alpha.2包内lib/styles/Montserrat-OFL.txt做SHA256一致性核对。npm licenses的包级统计不能替代对内嵌字体等资产的许可核对。
