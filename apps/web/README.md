# HelmHarness × DeepSeek Harness frontend

Real DeepSeek Harness Web client (`@deepseek-ai/dsh-client-web` 0.2.3-alpha.2)
compiled by this package, served by a local controlled fake backend.

```
apps/web
├─ src/main.ts          real AppWebEntry shell entry (same as upstream apps/web)
├─ server/boot-graph.ts composes window.__DSH_BOOT__ from published packages
├─ server/fake-host.ts  boot injection, /plugins, /api RPC, /api/remote.mux streams
├─ server/host.ts       CLI starter
├─ scripts/check-isolation.ts
└─ tests/e2e.ts         real Chrome acceptance + artifacts
```

## Run

Use Node 26.14.0 (the repository baseline) and pnpm 11.7.0.

```bash
export PATH=/Users/liuminxuan/.npm/_npx/467e8368f001f19b/node_modules/node/bin:$PATH
pnpm install
pnpm build
pnpm typecheck       # tsc --noEmit
pnpm verify          # typecheck + static isolation + Playwright acceptance
```

Manual start on port 4319:

```bash
pnpm start
# prints: HELM_FAKE_HOST_READY {"url":"http://127.0.0.1:4319","port":4319,"pid":...,"log":null}
# stop with Ctrl-C / SIGTERM; the process closes the HTTP+WS server and its temp workspace.
```

Choose a port and JSONL evidence log with `HELM_FAKE_PORT` and
`HELM_FAKE_LOG`. Bind address is always `127.0.0.1`.

## What runs

- `pnpm build`: Vite build of the real client-web shell into `dist/`.
- `pnpm start`: fake Host on `127.0.0.1`; serves the shell, the
  published plugin bundles under `/plugins`, unary RPC at
  `POST /api/<method>`, and logical streams at `/api/remote.mux`.
- `pnpm test:e2e`: starts a child Host on an ephemeral port, drives
  installed Google Chrome through Playwright, asserts the rendered conversation
  and the HTTP/WS wire log, and writes screenshots, a trace, and
  `evidence.json` into `test-results/frontend-compat/`.

No provider API is called. No upstream Host, agent loop, or LLM package is
imported; `pnpm check:isolation` fails the build if one appears.
