/**
 * Public entry for the production DSH wire adapter.
 *
 * createDshBackend(service) is structurally assignable to apps/web's
 * FrontendBackend. The Web host wraps DshBackendFailure into its own
 * BackendFailure so wireError() preserves code/message/details; see
 * docs/work/dsh-backend.md for the exact shim.
 */
export { createDshBackend, toWireFailure } from './backend.ts';
export { WireSession } from './session-state.ts';
export type { ProjectionChange, WireSessionHooks, LoadStoredEvents } from './session-state.ts';
export {
  DshBackendFailure,
  EVENT_PAGE_SIZE,
  WIRE_HEADER_VERSION,
  emptyDetails,
} from './wire-types.ts';
export type {
  AssistantStreamBaseline,
  AssistantStreamFrame,
  DshBackend,
  DshBackendOptions,
  DshCallOptions,
  DshStreamOptions,
  FollowSnapshot,
  JsonObject,
  ProjectionBaseline,
  WireEvent,
  WireRecord,
  WireSessionHeader,
  WireStreamError,
  WorkspaceView,
} from './wire-types.ts';
