/**
 * Public boundary of the HelmHarness runtime package.
 *
 * The package owns domain types, ports, the agent loop, the DeepSeek Chat
 * Completions adapter and context compaction. It intentionally depends on no
 * web framework, database, React or DSH code.
 */

export type { JsonPrimitive, JsonValue, JsonObject } from './domain/json.js';
export { isJsonObject } from './domain/json.js';

export type { FinishReason, ToolCall, UserMessageOrigin, UserMessage, AssistantMessage, ToolMessage, HistoryMessage, SystemMessage, ModelMessage, TokenUsage } from './domain/messages.js';
export { EMPTY_USAGE, UserMessageOriginSchema } from './domain/messages.js';
export { checkedTokenUsage } from './domain/token-usage.js';

export type {
  ToolContentBlock,
  ToolImageContentBlock,
  ToolImageMediaType,
  ToolResourceContentBlock,
  ToolTextContentBlock,
} from './domain/tool-content.js';
export {
  TOOL_CONTENT_LIMITS,
  TOOL_IMAGE_MEDIA_TYPES,
  base64DecodedBytes,
  isBoundedJsonValue,
  isToolImageMediaType,
  renderToolContentText,
} from './domain/tool-content.js';

export type { RunStatus, RunRecord, RunOutcome, ApprovalDecision, ApprovalRequest } from './domain/run.js';
export { isTerminalStatus } from './domain/run.js';

export type {
  CompactionCheckpoint,
  CompactionSkipReason,
  CompactionOutcome,
} from './domain/compaction.js';

export type {
  ContextBudgetSnapshot,
  CompactionTrigger,
  RuntimeEvent,
  StoredRuntimeEvent,
  RunStatusEvent,
  UserMessageEvent,
  AssistantDeltaEvent,
  AssistantMessageEvent,
  ToolStartedEvent,
  ToolFinishedEvent,
  ToolProgressEvent,
  ToolCallDeltaEvent,
  ProviderRetryingEvent,
  ToolSubcallStartedEvent,
  ToolSubcallFinishedEvent,
  ApprovalRequestedEvent,
  ApprovalResolvedEvent,
  CompactionStartedEvent,
  CompactionCompletedEvent,
  CompactionSkippedEvent,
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

export type {
  SessionSnapshot, ReserveRunInput, ReserveRunResult, ReserveCompactionInput, ReserveCompactionResult, Store,
} from './ports/store.js';
export type {
  ToolConcurrencyMode,
  ToolDefinition,
  PreparedToolCall,
  ToolProgressChunk,
  ToolExecutionContext,
  ToolResult,
  ToolRegistry,
} from './ports/tools.js';
export type { PermissionGateInput, PermissionGateOutcome, PermissionGatePort } from './ports/permissions.js';
export type { InstructionPart, InstructionSource } from './ports/instructions.js';
export type {
  HookGateDecision,
  PostToolHookDecision,
  LifecycleHookPort,
} from './ports/hooks.js';
export type {
  ProviderRequest,
  ProviderEvent,
  Provider,
  ProviderCapabilities,
} from './ports/provider.js';
export {
  DEFAULT_IMAGE_INPUT_TOKENS,
  providerAcceptsImages,
  providerImageTokensPerImage,
} from './ports/provider.js';
export type { Clock, IdFactory } from './ports/clock.js';
export { systemClock, systemIds } from './ports/clock.js';

export type { ArtifactFormat, DifferenceLocation, DraftComparison } from './context/derived-diff.js';
export { compareArtifactVersions, createArtifactDerivation, createArtifactReview } from './context/artifact-review.js';
export type {
  ArtifactDerivation, ArtifactReview, ArtifactReviewInput, ReviewDocument, ReviewFinding, ReviewInspection, ReviewVersion,
} from './context/artifact-review.js';
export { ReadIndex } from './context/read-index.js';
export type { ReadEvidence, EvidenceSource } from './context/read-index.js';
export { AgentRuntime, createRuntime, DEFAULT_RUNTIME_CONFIG } from './runtime.js';
export type {
  RuntimeConfig,
  RuntimeConfigOverrides,
  RuntimeDeps,
  RuntimeEventListener,
  SubmitInput,
  SteerInput,
  RunHandle,
  CompactInput,
  CompactionHandle,
  ApprovalResolution,
} from './runtime.js';

export {
  DEFAULT_DEEPSEEK_MAX_OUTPUT_TOKENS,
  DEFAULT_DEEPSEEK_REASONING_EFFORT,
  DEFAULT_DEEPSEEK_THINKING,
  DEEPSEEK_MAX_IMAGE_BYTES,
  DEEPSEEK_MAX_REQUEST_BYTES,
  DEEPSEEK_VISION_MODELS,
  createDeepSeekProvider,
} from './provider/deepseek.js';
export type {
  DeepSeekImageSupport,
  DeepSeekProviderConfig,
  DeepSeekReasoningEffort,
  DeepSeekThinkingMode,
} from './provider/deepseek.js';

export {
  DEFAULT_COMPACTION_CONFIG,
  buildSummaryMessages,
  findClosedBoundaries,
  planCompaction,
  renderSummaryInput,
} from './context/compaction.js';
export type {
  CompactionConfig,
  CompactionPlan,
  CompactionPlanSuccess,
  PlanCompactionOptions,
} from './context/compaction.js';

export { SUMMARY_PREAMBLE, buildModelMessages } from './context/projection.js';
export {
  estimateHistoryTokens,
  estimateMessageTokens,
  estimateMessagesTokens,
  estimateTokens,
  estimateToolDefinitionsTokens,
} from './internal/estimate.js';
export type { EstimateOptions } from './internal/estimate.js';
export { AssistantMessageSchema, FinishReasonSchema, ToolCallSchema, assertAssistantMessage } from './domain/assistant-turn.js';
export { collectHistoricalToolCallIds, validateToolCalls } from './loop/tool-validation.js';
export type { ToolValidationResult, ValidatedToolCall } from './loop/tool-validation.js';
export { normalizeToolResult } from './loop/tool-result.js';
export { observe } from './diagnostics.js';
export type {
  TraceScope, EvidenceClass, DiagnosticPort, EvidenceEncoder,
  TraceFieldsFactory, TransportObserver, ProtocolIssue,
} from './diagnostics.js';
export { observeModel } from './provider/observe.js';
export { linkJournal } from './journal-diagnostics.js';
