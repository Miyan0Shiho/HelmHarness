/**
 * Public boundary of the HelmHarness runtime package.
 *
 * The package owns domain types, ports, the agent loop, the DeepSeek Chat
 * Completions adapter and context compaction. It intentionally depends on no
 * web framework, database, React or DSH code.
 */

export type { JsonPrimitive, JsonValue, JsonObject } from './domain/json.js';
export { isJsonObject } from './domain/json.js';

export type { FinishReason, ToolCall, UserMessage, AssistantMessage, ToolMessage, HistoryMessage, SystemMessage, ModelMessage, TokenUsage } from './domain/messages.js';
export { EMPTY_USAGE } from './domain/messages.js';

export type { RunStatus, RunRecord, RunOutcome, ApprovalDecision, ApprovalRequest } from './domain/run.js';
export { isTerminalStatus } from './domain/run.js';

export type {
  CompactionCheckpoint,
  CompactionSkipReason,
  CompactionOutcome,
} from './domain/compaction.js';

export type {
  RuntimeEvent,
  StoredRuntimeEvent,
  RunStatusEvent,
  UserMessageEvent,
  AssistantDeltaEvent,
  AssistantMessageEvent,
  ToolStartedEvent,
  ToolFinishedEvent,
  ApprovalRequestedEvent,
  ApprovalResolvedEvent,
  CompactionStartedEvent,
  CompactionCompletedEvent,
  CompactionFailedEvent,
  CompactionCancelledEvent,
} from './domain/events.js';

export type {
  RuntimeErrorCode,
  ProviderErrorCode,
  SerializedError,
  ProviderErrorOptions,
} from './domain/errors.js';
export {
  RuntimeError,
  ProviderError,
  ToolInputError,
  isAbortError,
  serializeError,
  toRuntimeError,
} from './domain/errors.js';

export type { SessionSnapshot, ReserveRunInput, ReserveRunResult, Store } from './ports/store.js';
export type {
  ToolDefinition,
  PreparedToolCall,
  ToolExecutionContext,
  ToolResult,
  ToolRegistry,
} from './ports/tools.js';
export type { ProviderRequest, ProviderEvent, Provider } from './ports/provider.js';
export type { Clock, IdFactory } from './ports/clock.js';
export { systemClock, systemIds } from './ports/clock.js';
