/**
 * Wire contracts shared by the fake Host: JSON value types, RPC/mux envelopes,
 * package manifests, and the payload schemas the fixture backend consumes.
 * Every external JSON boundary is parsed here; no unchecked casts.
 */
import { z } from 'zod'

export type JsonPrimitive = string | number | boolean | null
export type JsonObject = { [key: string]: JsonValue }
export type JsonValue = JsonPrimitive | JsonValue[] | JsonObject

/** Recursive JSON value schema; rejects undefined, functions, symbols, and non-finite numbers. */
export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.string(),
  z.number().finite(),
  z.boolean(),
  z.null(),
  z.array(jsonValueSchema),
  z.record(z.string(), jsonValueSchema),
]))

/** RPC request envelope posted to /api/<method>. */
export const clientRequestSchema = z.object({
  type: z.literal('client-request'),
  rpcId: z.string().min(1),
  method: z.string().min(1),
  payload: z.unknown(),
}).strict()

export type ClientRequest = z.infer<typeof clientRequestSchema>

/** One failure carried inside a server response. */
export const rpcErrorSchema = z.object({
  code: z.string().min(1),
  message: z.string(),
  details: jsonValueSchema,
}).strict()

export type RpcError = z.infer<typeof rpcErrorSchema>

export const rpcResultSchema = z.union([
  z.object({ ok: z.literal(true), value: jsonValueSchema }).strict(),
  z.object({ ok: z.literal(false), error: rpcErrorSchema }).strict(),
])

export type RpcResult = z.infer<typeof rpcResultSchema>

/** Browser-to-Host logical stream frames. */
export const muxClientMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('open'),
    streamId: z.string().min(1),
    endpoint: z.string().min(1),
    payload: z.unknown(),
  }).strict(),
  z.object({
    type: z.literal('item'),
    streamId: z.string().min(1),
    value: jsonValueSchema.optional(),
  }).strict(),
  z.object({ type: z.literal('end'), streamId: z.string().min(1) }).strict(),
  z.object({ type: z.literal('cancel'), streamId: z.string().min(1) }).strict(),
])

export type MuxClientMessage = z.infer<typeof muxClientMessageSchema>

/** Error shape the transport emits when a backend stream fails. */
export const streamErrorSchema = z.object({
  code: z.string().min(1),
  message: z.string(),
}).strict()

export type StreamError = z.infer<typeof streamErrorSchema>

/** Published client package manifest fields this Host reads. */
const clientDeclarationSchema = z.object({
  platform: z.string(),
  inject: z.array(z.string()).optional(),
  external: z.array(z.string()).optional(),
  immediately: z.boolean().optional(),
}).passthrough()

export const packageManifestSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  license: z.string().optional(),
  exports: z.record(z.string(), z.unknown()).optional(),
  dsh: z.object({ client: clientDeclarationSchema.optional() }).passthrough().optional(),
}).passthrough()

export type PackageManifest = z.infer<typeof packageManifestSchema>

/** A package's exports["./client"] value: a string or an object with a default. */
export const clientExportSchema = z.union([
  z.string().min(1),
  z.object({ default: z.string().min(1) }).passthrough(),
])

/** Vite/Rollup JavaScript source map fields used by the isolation gate. */
export const sourceMapSchema = z.object({
  sources: z.array(z.string()),
}).passthrough()

/** One Session wire event stored by the fixture. */
export type SessionWireEvent = {
  seq: number
  time: number
  type: string
  data: JsonValue
  surfaceOp?: string
}

/** Durable event envelope in Session pages and follow snapshots. */
export type SessionRecord = { type: 'event'; event: SessionWireEvent }

/** Projection values the UI reads from a follow snapshot. */
export type SessionProjection = { asOfSeq: number; values: JsonObject }

/** Session list row. */
export type SessionSummary = {
  sessionId: string
  updatedAt: number
  running: boolean
  blank: boolean
  cwd: string
  projections: { kind: 'sequenced'; asOfSeq: number; values: JsonObject }
}

/** Workspace list row. */
export type WorkspaceView = {
  workspaceId: string
  path: string
  title: string
  sessionIds: string[]
  createdAt: string
  updatedAt: string
}

const sessionAddressSchema = z.object({
  kind: z.string().min(1),
  sessionId: z.string().min(1).optional(),
  childSessionId: z.string().min(1).optional(),
}).passthrough()

const requestEnvelopeSchema = z.object({ request: z.unknown() }).passthrough()

export const followPayloadSchema = requestEnvelopeSchema.extend({
  request: z.object({
    address: sessionAddressSchema,
    assistantStream: z.boolean().optional(),
  }).passthrough(),
}).passthrough()

export const createPayloadSchema = requestEnvelopeSchema.extend({
  request: z.object({
    sessionId: z.string().min(1).optional(),
    cwd: z.string().min(1).optional(),
    workspaceId: z.string().min(1).optional(),
  }).passthrough(),
}).passthrough()

export const promptPayloadSchema = requestEnvelopeSchema.extend({
  request: z.object({
    sessionId: z.string().min(1),
    requestId: z.string().min(1).optional(),
    content: z.array(z.object({
      type: z.string().min(1),
      text: z.string().optional(),
    }).passthrough()),
  }).passthrough(),
}).passthrough()

export const cancelPayloadSchema = requestEnvelopeSchema.extend({
  request: z.object({ sessionId: z.string().min(1) }).passthrough(),
}).passthrough()

export const projectionsPayloadSchema = requestEnvelopeSchema.extend({
  request: z.object({ sessionId: z.string().min(1) }).passthrough(),
}).passthrough()

export const pagePayloadSchema = requestEnvelopeSchema.extend({
  request: z.object({
    sessionId: z.string().min(1).optional(),
    address: sessionAddressSchema.optional(),
  }).passthrough(),
}).passthrough()

export const workspaceCreatePayloadSchema = requestEnvelopeSchema.extend({
  request: z.object({ path: z.string().min(1).optional() }).passthrough(),
}).passthrough()

export type FollowPayload = z.infer<typeof followPayloadSchema>
export type CreatePayload = z.infer<typeof createPayloadSchema>
export type PromptPayload = z.infer<typeof promptPayloadSchema>
export type CancelPayload = z.infer<typeof cancelPayloadSchema>
export type ProjectionsPayload = z.infer<typeof projectionsPayloadSchema>
export type PagePayload = z.infer<typeof pagePayloadSchema>
export type WorkspaceCreatePayload = z.infer<typeof workspaceCreatePayloadSchema>
