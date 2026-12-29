import { z } from 'zod';
import type {
  ApprovalDecision,
  CompactionCheckpoint,
  CompactionSkipReason,
  CompactionTrigger,
  ContextBudgetSnapshot,
  FinishReason,
  HistoryMessage,
  JsonObject,
  JsonValue,
  RunStatus,
  RuntimeEvent,
  SerializedError,
  TokenUsage,
  ToolCall,
  ToolContentBlock,
} from '@helmharness/runtime';
import {
  RuntimeError,
  TOOL_CONTENT_LIMITS,
  base64DecodedBytes,
  UserMessageOriginSchema,
} from '@helmharness/runtime';

const finiteNumber = z.number().refine(Number.isFinite, 'Expected a finite JSON number.');
const timestamp = z.number().int().nonnegative();
const nonNegativeInteger = z.number().int().nonnegative();

/** Recursive JSON contract shared by provider input, tool input and stored projections. */
export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([z.string(), finiteNumber, z.boolean(), z.null(), z.array(JsonValueSchema), JsonObjectSchema]),
);
export const JsonObjectSchema: z.ZodType<JsonObject> = z.record(z.string(), JsonValueSchema);

export const RunStatusSchema: z.ZodType<RunStatus> = z.enum([
  'running',
  'awaiting_approval',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
]);
export const FinishReasonSchema: z.ZodType<FinishReason> = z.enum([
  'stop',
  'tool_calls',
  'length',
  'content_filter',
  'unknown',
]);
export const CompactionSkipReasonSchema: z.ZodType<CompactionSkipReason> = z.enum([
  'no_history',
  'not_enough_history',
  'no_closed_boundary',
  'history_incomplete',
  'empty_summary',
  'no_shrink',
  'hook_blocked',
]);
export const ApprovalDecisionSchema: z.ZodType<ApprovalDecision> = z.enum(['approved', 'denied', 'cancelled']);

export const SerializedErrorSchema: z.ZodType<SerializedError> = z.object({
  code: z.string().min(1),
  message: z.string(),
  status: z.number().int().nullable(),
  details: JsonObjectSchema.nullable(),
}).strict();

export const TokenUsageSchema: z.ZodType<TokenUsage> = z.object({
  promptTokens: nonNegativeInteger,
  completionTokens: nonNegativeInteger,
  totalTokens: nonNegativeInteger,
  cachedPromptTokens: nonNegativeInteger.optional(),
  cacheMissPromptTokens: nonNegativeInteger.optional(),
  reasoningTokens: nonNegativeInteger.optional(),
}).strict();

const ContextBudgetSnapshotSchema: z.ZodType<ContextBudgetSnapshot> = z.object({
  projectionTokens: nonNegativeInteger,
  instructionTokens: nonNegativeInteger,
  baseSystemTokens: nonNegativeInteger,
  additionalInstructionTokens: nonNegativeInteger,
  toolTokens: nonNegativeInteger,
  inputTokens: nonNegativeInteger,
  availableInputTokens: nonNegativeInteger,
  contextWindowTokens: nonNegativeInteger,
  reservedOutputTokens: nonNegativeInteger,
  safetyMarginTokens: nonNegativeInteger,
}).strict();

const CompactionTriggerSchema: z.ZodType<CompactionTrigger> = z.enum(['manual', 'auto_budget']);

const ToolCallSchema: z.ZodType<ToolCall> = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  argumentsJson: z.string(),
}).strict();

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/u;

/**
 * Rich optional tool content. Absent fields on older rows remain valid; the
 * text fallback is still required, so a store written by v0.1 restores as-is.
 */
export const ToolContentBlockSchema: z.ZodType<ToolContentBlock> = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('text'),
    text: z.string().max(TOOL_CONTENT_LIMITS.maxTextBlockChars),
  }).strict(),
  z.object({
    type: z.literal('image'),
    mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
    data: z.string().min(1).max(Math.ceil(TOOL_CONTENT_LIMITS.maxImageBytes * 4 / 3) + 4)
      .refine(value => BASE64_PATTERN.test(value) && value.length % 4 === 0, 'Expected standard base64.')
      .refine(value => base64DecodedBytes(value) <= TOOL_CONTENT_LIMITS.maxImageBytes, 'Image exceeds the byte limit.'),
    name: z.string().max(TOOL_CONTENT_LIMITS.maxLabelChars).optional(),
    alt: z.string().max(TOOL_CONTENT_LIMITS.maxLabelChars).optional(),
  }).strict(),
  z.object({
    type: z.literal('resource'),
    uri: z.string().min(1).max(TOOL_CONTENT_LIMITS.maxUriChars),
    mimeType: z.string().min(1).max(TOOL_CONTENT_LIMITS.maxMimeTypeChars).optional(),
    text: z.string().max(TOOL_CONTENT_LIMITS.maxResourceTextChars).optional(),
    name: z.string().max(TOOL_CONTENT_LIMITS.maxLabelChars).optional(),
  }).strict(),
]);

const UserMessageSchema = z.object({
  role: z.literal('user'),
  content: z.string(),
  origin: UserMessageOriginSchema.optional(),
  contentBlocks: z.array(ToolContentBlockSchema).max(TOOL_CONTENT_LIMITS.maxBlocks).optional(),
}).strict();

const AssistantMessageSchema = z.object({
  role: z.literal('assistant'),
  content: z.string(),
  reasoning: z.string(),
  toolCalls: z.array(ToolCallSchema),
  finishReason: FinishReasonSchema,
}).strict();

const ToolMessageSchema = z.object({
  role: z.literal('tool'),
  toolCallId: z.string().min(1),
  // No upper bound here: older databases may contain larger text results
  // written before rich-result limits existed, and they must still restore.
  content: z.string(),
  isError: z.boolean(),
  contentBlocks: z.array(ToolContentBlockSchema).max(TOOL_CONTENT_LIMITS.maxBlocks).optional(),
  structuredContent: JsonValueSchema.optional(),
}).strict();

export const HistoryMessageSchema = z.discriminatedUnion('role', [
  UserMessageSchema,
  AssistantMessageSchema,
  ToolMessageSchema,
]);

export const CompactionCheckpointSchema: z.ZodType<CompactionCheckpoint> = z.object({
  checkpointId: z.string().min(1),
  sessionId: z.string().min(1),
  summary: z.string(),
  cutIndex: nonNegativeInteger,
  coveredMessages: nonNegativeInteger,
  createdAt: timestamp,
  estimatedTokensBefore: nonNegativeInteger,
  estimatedTokensAfter: nonNegativeInteger,
}).strict();

const eventBase = {
  id: z.string().min(1),
  at: timestamp,
  sessionId: z.string().min(1),
  runId: z.string().min(1).nullable(),
};

const RunStatusEventSchema = z.object({
  ...eventBase,
  type: z.literal('run.status'),
  status: RunStatusSchema,
  reason: z.string().nullable(),
  error: SerializedErrorSchema.nullable(),
  finishReason: FinishReasonSchema.nullable(),
}).strict();

const UserMessageEventSchema = z.object({
  ...eventBase,
  type: z.literal('message.user'),
  requestId: z.string().min(1).optional(),
  message: UserMessageSchema,
}).strict();

const AssistantDeltaEventSchema = z.object({
  ...eventBase,
  type: z.literal('assistant.delta'),
  channel: z.enum(['content', 'reasoning']),
  text: z.string(),
}).strict();

const AssistantMessageEventSchema = z.object({
  ...eventBase,
  type: z.literal('message.assistant'),
  model: z.string().min(1).optional(),
  providerId: z.string().min(1).optional(),
  step: nonNegativeInteger.optional(),
  latencyMs: nonNegativeInteger.optional(),
  budget: ContextBudgetSnapshotSchema.optional(),
  message: AssistantMessageSchema,
  usage: TokenUsageSchema.nullable(),
}).strict();

const ToolStartedEventSchema = z.object({
  ...eventBase,
  type: z.literal('tool.started'),
  toolCallId: z.string().min(1),
  toolName: z.string().min(1),
  input: JsonValueSchema,
  approvalId: z.string().min(1).nullable(),
}).strict();

const ToolFinishedEventSchema = z.object({
  ...eventBase,
  type: z.literal('tool.finished'),
  toolName: z.string().min(1),
  message: ToolMessageSchema,
}).strict();

const ApprovalRequestedEventSchema = z.object({
  ...eventBase,
  type: z.literal('approval.requested'),
  approvalId: z.string().min(1),
  toolCallId: z.string().min(1),
  toolName: z.string().min(1),
  input: JsonValueSchema,
}).strict();

const ToolSubcallStartedEventSchema = ToolStartedEventSchema.extend({
  type: z.literal('tool.subcall.started'),
  parentToolCallId: z.string().min(1),
});
const ToolSubcallFinishedEventSchema = ToolFinishedEventSchema.extend({
  type: z.literal('tool.subcall.finished'),
  parentToolCallId: z.string().min(1),
});

const ApprovalResolvedEventSchema = z.object({
  ...eventBase,
  type: z.literal('approval.resolved'),
  approvalId: z.string().min(1),
  decision: ApprovalDecisionSchema,
  reason: z.string().nullable(),
}).strict();

const CompactionStartedEventSchema = z.object({
  ...eventBase,
  type: z.literal('compaction.started'),
  compactionId: z.string().min(1),
  durableMessages: nonNegativeInteger,
  estimatedTokens: nonNegativeInteger,
  trigger: CompactionTriggerSchema.optional(),
  budget: ContextBudgetSnapshotSchema.optional(),
}).strict();

const CompactionCompletedEventSchema = z.object({
  ...eventBase,
  type: z.literal('compaction.completed'),
  compactionId: z.string().min(1),
  checkpoint: CompactionCheckpointSchema,
}).strict();

const CompactionSkippedEventSchema = z.object({
  ...eventBase,
  type: z.literal('compaction.skipped'),
  compactionId: z.string().min(1),
  reason: CompactionSkipReasonSchema,
}).strict();

const CompactionFailedEventSchema = z.object({
  ...eventBase,
  type: z.literal('compaction.failed'),
  compactionId: z.string().min(1),
  reason: z.string(),
  error: SerializedErrorSchema,
}).strict();

const CompactionCancelledEventSchema = z.object({
  ...eventBase,
  type: z.literal('compaction.cancelled'),
  compactionId: z.string().min(1),
}).strict();

const ToolProgressEventSchema = z.object({
  ...eventBase,
  type: z.literal('tool.progress'),
  toolCallId: z.string().min(1),
  toolName: z.string().min(1),
  stream: z.enum(['stdout', 'stderr', 'status']),
  text: z.string(),
}).strict();

const ToolCallDeltaEventSchema = z.object({
  ...eventBase,
  type: z.literal('tool.call.delta'),
  index: nonNegativeInteger,
  toolCallId: z.string().min(1).nullable(),
  toolName: z.string().min(1).nullable(),
  argumentsDelta: z.string(),
}).strict();

const ProviderRetryingEventSchema = z.object({
  ...eventBase,
  type: z.literal('provider.retrying'),
  attempt: nonNegativeInteger,
  maxAttempts: nonNegativeInteger,
  delayMs: nonNegativeInteger,
  reason: z.string(),
}).strict();

/** Runtime event contract. `appendEvent` validates through this before touching SQL. */
const RuntimeEventData = z.discriminatedUnion('type', [
  z.object({ ...eventBase, type: z.literal('steering.queued'), requestId: z.string().min(1), message: UserMessageSchema }).strict(),
  RunStatusEventSchema,
  UserMessageEventSchema,
  AssistantDeltaEventSchema,
  AssistantMessageEventSchema,
  ToolStartedEventSchema,
  ToolFinishedEventSchema,
  ToolProgressEventSchema,
  ToolCallDeltaEventSchema,
  ProviderRetryingEventSchema,
  ToolSubcallStartedEventSchema,
  ToolSubcallFinishedEventSchema,
  ApprovalRequestedEventSchema,
  ApprovalResolvedEventSchema,
  CompactionStartedEventSchema,
  CompactionCompletedEventSchema,
  CompactionSkippedEventSchema,
  CompactionFailedEventSchema,
  CompactionCancelledEventSchema,
]);

export const RuntimeEventSchema: z.ZodType<import('@helmharness/runtime').RuntimeEvent> = RuntimeEventData.transform((event): import('@helmharness/runtime').RuntimeEvent => {
  if (event.type === 'message.user') {
    const { requestId, ...rest } = event;
    return { ...rest, ...(requestId === undefined ? {} : { requestId }) };
  }
  if (event.type === 'message.assistant') {
    const { model, providerId, step, latencyMs, budget, ...rest } = event;
    return {
      ...rest,
      ...(model === undefined ? {} : { model }),
      ...(providerId === undefined ? {} : { providerId }),
      ...(step === undefined ? {} : { step }),
      ...(latencyMs === undefined ? {} : { latencyMs }),
      ...(budget === undefined ? {} : { budget }),
    };
  }
  if (event.type === 'compaction.started') {
    const { trigger, budget, ...rest } = event;
    return {
      ...rest,
      ...(trigger === undefined ? {} : { trigger }),
      ...(budget === undefined ? {} : { budget }),
    };
  }
  return event;
});

function issueSummary(error: z.ZodError): string {
  return error.issues
    .slice(0, 8)
    .map(issue => (issue.path.length === 0 ? issue.message : issue.path.join('.') + ': ' + issue.message))
    .join('; ');
}

export function invalidInput(what: string, error: z.ZodError): RuntimeError {
  return new RuntimeError('INVALID_INPUT', what + ' failed runtime validation: ' + issueSummary(error));
}

export function storedEvent(payloadJson: string): RuntimeEvent {
  let value: unknown;
  try {
    value = JSON.parse(payloadJson);
  } catch {
    throw new RuntimeError('STORE_FAILURE', 'Stored event payload is not valid JSON.');
  }
  const parsed = RuntimeEventSchema.safeParse(value);
  if (!parsed.success) throw new RuntimeError('STORE_FAILURE', 'Stored event payload failed runtime validation.');
  return parsed.data;
}

export function parseRuntimeEvent(value: unknown): import('@helmharness/runtime').RuntimeEvent {
  const parsed = RuntimeEventSchema.safeParse(value);
  if (!parsed.success) throw invalidInput('Runtime event', parsed.error);
  return parsed.data;
}

export function parseHistoryMessage(value: unknown): HistoryMessage {
  const parsed = HistoryMessageSchema.safeParse(value);
  if (!parsed.success) throw new RuntimeError('STORE_FAILURE', 'Stored message failed runtime validation.');
  return parsed.data;
}

export function parseCheckpoint(value: unknown): CompactionCheckpoint {
  const parsed = CompactionCheckpointSchema.safeParse(value);
  if (!parsed.success) throw new RuntimeError('STORE_FAILURE', 'Stored compaction checkpoint failed runtime validation.');
  return parsed.data;
}

export function parseSerializedError(value: unknown): SerializedError {
  const parsed = SerializedErrorSchema.safeParse(value);
  if (!parsed.success) throw new RuntimeError('STORE_FAILURE', 'Stored run error failed runtime validation.');
  return parsed.data;
}

export function parseJsonValue(text: string): JsonValue {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new RuntimeError('STORE_FAILURE', 'Stored JSON text is not valid JSON.');
  }
  const parsed = JsonValueSchema.safeParse(value);
  if (!parsed.success) throw new RuntimeError('STORE_FAILURE', 'Stored JSON does not match the JSON value contract.');
  return parsed.data;
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    const entries = Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    for (const [key, child] of entries) sorted[key] = sortJson(child);
    return sorted;
  }
  return value;
}

/** Stable serialization used for storage and duplicate-event comparison. */
export function canonicalJson(value: unknown): string {
  const text = JSON.stringify(sortJson(value));
  if (text === undefined) throw new RuntimeError('INVALID_INPUT', 'Value is not JSON-serializable.');
  return text;
}
