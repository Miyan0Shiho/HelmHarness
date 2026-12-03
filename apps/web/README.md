# HelmHarness × DeepSeek Harness frontend

Real DeepSeek Harness Web client (`@deepseek-ai/dsh-client-web` 0.2.3-alpha.2)
compiled by this package, served by a local controlled fake backend.

```
apps/web
├─ src/main.ts              real AppWebEntry shell entry
├─ src/brand/client.js      local client plugin filling sidebar.brand.mark/name
├─ server/contracts.ts      JSON types + Zod RPC/mux/manifest/payload schemas
├─ server/backend.ts        FrontendBackend wire boundary + BackendFailure
├─ server/boot-graph.ts     window.__DSH_BOOT__ from published packages + brand row
├─ server/frontend.ts       generic boot/static/RPC/mux transport + admission
├─ server/fixture-backend.ts scripted Session/model fixture (test only)
├─ server/fake-host.ts      http.Server + generic transport + fixture backend
├─ server/host.ts           CLI starter
├─ scripts/check-isolation.ts
├─ scripts/isolation-negative.ts
└─ tests/e2e.ts             real Chrome acceptance + artifacts
```

## Run

Use Node 26.14.0 (the repository baseline) and pnpm 11.7.0.

```bash
export PATH=/Users/liuminxuan/.npm/_npx/467e8368f001f19b/node_modules/node/bin:$PATH
pnpm install
pnpm build
pnpm verify          # tsc + isolation + negative control + Playwright
```

Manual start on port 4319:

```bash
pnpm start
# prints: HELM_FAKE_HOST_READY {"url":"http://127.0.0.1:4319","port":4319,"pid":...,"log":null}
# stop with Ctrl-C / SIGTERM; the process closes the HTTP+WS server and its temp workspace.
```

Choose a port and JSONL evidence log with `HELM_FAKE_PORT` and
`HELM_FAKE_LOG`. Bind address is always `127.0.0.1`.

## Transport exports

`server/frontend.ts` exports `createWebFrontend(options)`:

- `options.distDir`, `options.packageRoot`, `options.backend`
- `options.allowRequest?: (info: FrontendRequestInfo) => boolean`
- `options.onEvent?: (event: FrontendEvent) => void` (optional evidence hook)
- returns `{ graph, packages, handleHttp(req,res), attach(server), close() }`

`attach(server)` adds the `/api/remote.mux` upgrade listener and returns a
detach function. `handleHttp` writes the response itself; a Fastify wildcard
hijack must pass the frontend-relative `req.url` before any body is consumed.
`close()` closes the WebSocket server and detaches; the caller owns the HTTP
server lifecycle.

The backend contract is exactly:

```ts
interface FrontendBackend {
  call(method: string, payload: unknown, options: { signal: AbortSignal }): Promise<JsonValue>
  openStream(method: string, payload: unknown, options: {
    emit: (value: JsonValue) => void
    end: (error?: StreamError) => void
    signal: AbortSignal
  }): () => void
}
```

`server/fixture-backend.ts` parses every payload with a named Zod schema and
returns `JsonValue`-shaped data. It is a test fixture, not a production runtime.

## What runs

- `pnpm build`: Vite build of the real client-web shell into `dist/`.
- `pnpm start`: fake Host on `127.0.0.1`; serves the shell, the
  published plugin bundles under `/plugins`, unary RPC at
  `POST /api/<method>`, and logical streams at `/api/remote.mux`.
- `pnpm test:e2e`: starts a child Host on an ephemeral port, drives
  installed Google Chrome through Playwright, asserts conversation, branding,
  cross-site admission, and the HTTP/WS wire log; writes screenshots, a trace,
  and `evidence.json` into `test-results/frontend-compat/`.

No provider API is called. No upstream Host, agent loop, or LLM package is
imported; `pnpm check:isolation` and its negative control fail if one appears.
