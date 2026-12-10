# MCP management

Per-Session MCP configuration, trust, connection and catalog lifecycle. The
canonical stdio/HTTP client, resource tools, prompts and rich-result mapping
already live in `../mcp`; this module adds the user-facing settings store and
lifecycle owner rather than replacing them.

## Boundaries

- `McpConfigStore` persists `mcp-servers-v1.json` with mode `0600` (directory
  `0700`) through an atomic temp-file + rename write. Loading re-tightens the
  mode. Construction never starts a process or opens a network connection.
- `McpManagement.toolsForSession()` returns a stable `ToolRegistry` wrapping
  `createMcpModelToolRegistry(McpToolRegistry)`. The wrapper is inert; only an
  explicit `connect()` starts a server.
- A newly accepted run publishes a complete staged catalog with synchronous
  `publishReadyTurn()` at its tool-list boundary; it performs no network wait.
  `beginTurn()` is the explicit discovery/refresh entry. `sessionView()`,
  `serversView()` and `prepare()` do not discover or publish catalogs; already
  prepared calls retain their original provider binding.
- Every mutating management operation requires `isSessionIdle(sessionId)` to be
  true for every attached Session. Main must pass this adapter; otherwise a
  config/trust/connect/disconnect could replace an in-flight run schema or a
  prepared binding. A rejected operation is `MCP_SESSION_BUSY` (409).
- Trust is bound to `mcpConfigFingerprint`: sha256 over transport (including
  env/header values) and execution limits. A substantive change turns a trusted
  server into `stale`; `connect()` refuses it with `MCP_TRUST_REQUIRED`.
- Public views expose env/header names only. Updates keep omitted values; only
  `clearEnv` / `clearHeaders` remove one. There is no masked placeholder.

## Current service composition

```ts
// service.ts (inside the session/resource composition, once per service):
const mcpStore = new McpConfigStore({ dataDir });
const mcp = new McpManagement({
  store: mcpStore,
  // must be true only when the Session has no active run/compaction/pending prepare
  isSessionIdle: (sessionId) => /* activeRun === null && compaction === null */,
  sessionExists: async (sessionId) => (await store.getSession(sessionId)) !== null,
});
const mcpTools = mcp.toolsForSession(sessionId);
// include mcpTools in the session's composite tools; resources survive
// provider settings changes because this manager is owned beside them.

// Before an admitted (non-duplicate, non-busy) run, inside the session lock:
// publish only an already staged, complete catalog. This is synchronous:
// no network, no process, no wait. It returns false and keeps the previous
// catalog when nothing complete is staged or discovery is still in flight.
mcp.publishReadyTurn(sessionId);
```

```ts
// http.ts, after creating the Fastify app:
// The adapter accepts the Pick<McpManagement, ...> public API, so main may
// pass a wrapper that applies its admission fence.
registerMcpManagementRoutes(app, { manager: mcp });
```

On application close call `mcp.close()` (it releases every connection). On
Session close call `mcp.closeSession(sessionId)`. The canonical per-tool
`requiresApproval: true` is untouched, so every real MCP call still goes through
the Runtime approval path.

`beginTurn()` remains the explicit refresh/status-discovery entry point; it
performs a fresh discovery. A run boundary must use `publishReadyTurn()`, which
never discovers. Background notifications and reconnects stage snapshots only;
UI/status reads never publish them.

## REST

See `apps/web/shared/mcp-contract.ts` for the exact shapes. `MCP_MANAGEMENT_ROUTES`
lists the paths; `MCP_CONTRACT_VERSION` is `mcp-settings/v1`.
