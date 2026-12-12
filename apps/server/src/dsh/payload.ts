/**
 * External payload parsing for the DSH wire adapter.
 *
 * The gateway wraps every Remote invocation as { args: { request: ... } } (a
 * few internal endpoints such as $events/result pass their value directly as
 * args). Payloads are untrusted JSON: unwrapPayload() only unwraps the
 * transport envelope, then a named Zod schema validates the business shape.
 */
import { z } from 'zod';
import { DshBackendFailure, type JsonObject } from './wire-types.ts';

const Id = z.string().min(1).max(512);
const NonEmpty = z.string().min(1);

export const sessionAddressSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('session'), sessionId: Id }).passthrough(),
  z.object({
    kind: z.literal('subagent'),
    parentSessionId: Id,
    childSessionId: Id,
    mode: z.enum(['one-shot', 'continuable', 'unknown']).optional(),
  }).passthrough(),
]);

const requestEnvelope = <T extends z.ZodType>(inner: T) =>
  z.object({ request: inner }).passthrough();

const turnWindowSchema = z.object({
  minMessages: z.number().int().positive(),
  minTurns: z.number().int().positive(),
}).strict();

export const emptyRequestSchema = z.object({}).passthrough();

export const listRequestSchema = z.object({}).passthrough();

export const createRequestSchema = requestEnvelope(z.object({
  sessionId: Id.optional(),
  cwd: NonEmpty.optional(),
  workspaceId: Id.optional(),
  agentPreset: Id.optional(),
}).passthrough()).passthrough();

const promptPartSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }).passthrough(),
  z.object({ type: z.literal('image') }).passthrough(),
  z.object({ type: z.literal('file') }).passthrough(),
]);

export const promptRequestSchema = requestEnvelope(z.object({
  sessionId: Id,
  requestId: Id,
  runId: Id.optional(),
  mode: z.enum(['queue', 'steer']).optional(),
  content: z.array(promptPartSchema),
  clientTimeZone: z.string().optional(),
}).passthrough()).passthrough();

export const cancelRequestSchema = requestEnvelope(z.object({
  sessionId: Id,
}).passthrough()).passthrough();

export const followRequestSchema = requestEnvelope(z.object({
  address: sessionAddressSchema,
  assistantStream: z.literal(true).optional(),
  activate: z.boolean().optional(),
  maxMessages: z.number().int().positive().optional(),
  turnWindow: turnWindowSchema.optional(),
}).passthrough()).passthrough();

export const pageRequestSchema = requestEnvelope(z.object({
  address: sessionAddressSchema.optional(),
  sessionId: Id.optional(),
  throughSeq: z.number().int().min(0).optional(),
  beforeSeq: z.number().int().min(0).optional(),
  maxMessages: z.number().int().positive().optional(),
  turnWindow: turnWindowSchema.optional(),
}).passthrough().refine(
  value => value.address !== undefined || value.sessionId !== undefined,
  { message: 'request must carry address or sessionId' },
)).passthrough();

export const stateRequestSchema = requestEnvelope(z.object({
  sessionId: Id,
}).passthrough()).passthrough();

export const waitRequestSchema = requestEnvelope(z.object({
  sessionId: Id,
  timeoutMs: z.number().int().min(0).max(120_000).optional(),
  afterSeq: z.number().int().min(0).optional(),
  maxMessages: z.number().int().positive().optional(),
}).passthrough()).passthrough();

export const projectionsRequestSchema = requestEnvelope(z.object({
  sessionId: Id,
}).passthrough()).passthrough();

export const workspaceCreateRequestSchema = requestEnvelope(z.object({
  path: NonEmpty,
}).passthrough()).passthrough();

export const approveRequestSchema = requestEnvelope(z.object({
  approvalId: Id,
  decision: z.enum(['approve', 'deny']),
}).passthrough()).passthrough();

const sessionReadActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('unread') }),
  z.object({ type: z.enum(['read', 'acknowledge']), throughTurn: z.number().int().nonnegative() }),
]);
export const sessionReadMarkSchema = z.union([
  z.object({ sessionId: Id, action: sessionReadActionSchema }),
  z.tuple([Id, sessionReadActionSchema]).transform(([sessionId, action]) => ({ sessionId, action })),
]);

const remoteEventOutcomeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('next') }).passthrough(),
  z.object({ kind: z.literal('result'), value: z.unknown().optional() }).passthrough(),
  z.object({
    kind: z.literal('rejected'),
    error: z.object({
      name: z.string(),
      message: z.string(),
      code: z.string().optional(),
      details: z.unknown().optional(),
    }).passthrough(),
  }).passthrough(),
]);

export const eventResultSchema = z.object({
  clientId: Id,
  eventId: Id,
  outcome: remoteEventOutcomeSchema,
}).passthrough();

export type PromptPart = z.infer<typeof promptPartSchema>;
export type RemoteEventOutcome = z.infer<typeof remoteEventOutcomeSchema>;
export type CreateRequest = z.infer<typeof createRequestSchema>;
export type PromptRequest = z.infer<typeof promptRequestSchema>;
export type FollowRequest = z.infer<typeof followRequestSchema>;
export type PageRequest = z.infer<typeof pageRequestSchema>;
export type WaitRequest = z.infer<typeof waitRequestSchema>;
export type EventResult = z.infer<typeof eventResultSchema>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Strip only the transport envelope. Both the live gateway form
 * { args: { request: ... } } and a directly supplied request accepted by the
 * fixture are supported; an args array with exactly one member is accepted
 * because earlier harness probes observed that shape.
 */
export function unwrapPayload(payload: unknown): unknown {
  if (!isRecord(payload)) return payload;
  if (!Object.hasOwn(payload, 'args')) return payload;
  const args = payload['args'];
  if (Array.isArray(args)) return args.length === 1 ? args[0] : args;
  return args;
}

/** Parse one unwrapped payload or fail with a gateway/bad-request failure. */
export function parsePayload<T>(schema: z.ZodType<T>, payload: unknown, method: string): T {
  const parsed = schema.safeParse(unwrapPayload(payload));
  if (!parsed.success) {
    const issues: JsonObject[] = parsed.error.issues.slice(0, 8).map(issue => ({
      path: issue.path.map(segment => String(segment)).join('.'),
      message: issue.message,
    }));
    throw new DshBackendFailure(
      'gateway/bad-request',
      'invalid payload for ' + method,
      { issues },
    );
  }
  return parsed.data;
}

/** Resolve a Session id carried either by an address or a direct field. */
export function addressSessionId(
  request: {
    readonly address?: {
      readonly kind: string;
      readonly sessionId?: string | undefined;
      readonly childSessionId?: string | undefined;
    } | undefined;
    readonly sessionId?: string | undefined;
  },
): string {
  const id = request.sessionId ?? request.address?.sessionId ?? request.address?.childSessionId;
  if (id === undefined) {
    throw new DshBackendFailure('gateway/bad-request', 'payload carries no Session id', {});
  }
  return id;
}
