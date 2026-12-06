import type { FastifyInstance, FastifyReply } from 'fastify';
import { z, ZodError } from 'zod';
import type { McpServerCreateInput, McpServerUpdateInput } from '../../../web/shared/mcp-contract.ts';
import { asManagementError, McpManagementError } from './errors.ts';
import type { McpManagement } from './manager.ts';

/** Public manager surface the HTTP adapter needs; a host may wrap it with an admission fence. */
export type McpManagementApi = Pick<McpManagement,
  | 'serversView' | 'sessionView' | 'createServer' | 'updateServer' | 'removeServer'
  | 'setTrust' | 'connect' | 'disconnect'>;

const Id = z.string().min(1).max(64);
const EnvRecord = z.record(z.string().min(1).max(256), z.string().max(32_768));
const Timeout = z.number().int().min(100).max(600_000);

const StdioWrite = z.object({
  type: z.literal('stdio'),
  command: z.string().min(1).max(4_096),
  args: z.array(z.string().max(32_768)).max(256).optional(),
  cwd: z.string().max(4_096).nullable().optional(),
  env: EnvRecord.optional(),
  clearEnv: z.array(z.string().min(1).max(256)).max(256).optional(),
}).strict();

const HttpWrite = z.object({
  type: z.literal('http'),
  url: z.string().min(1).max(4_096),
  headers: EnvRecord.optional(),
  clearHeaders: z.array(z.string().min(1).max(256)).max(256).optional(),
}).strict();

const Write = z.object({
  label: z.string().max(100).nullable().optional(),
  transport: z.discriminatedUnion('type', [StdioWrite, HttpWrite]),
  requestTimeoutMs: Timeout.optional(),
  toolTimeoutMs: Timeout.optional(),
  reconnect: z.boolean().optional(),
}).strict();

const Create = Write.extend({ id: z.string().min(1).max(32) });
const Update = Write.extend({ expectedRevision: z.number().int().positive().optional() });
const Trust = z.object({
  trusted: z.boolean(),
  expectedFingerprint: z.string().min(1).max(256),
}).strict();

const SessionParams = z.object({ id: Id });
const ServerParams = z.object({ id: Id });
const SessionServerParams = z.object({ id: Id, serverId: Id });

function invalidInput(error: ZodError): McpManagementError {
  return new McpManagementError('MCP_INPUT_INVALID', 'Request fields are invalid.');
}

async function replyWith<T>(reply: FastifyReply, work: () => Promise<T> | T): Promise<T | FastifyReply> {
  try {
    return await work();
  } catch (error) {
    const mapped = error instanceof ZodError ? invalidInput(error) : asManagementError(error, 'MCP_INTERNAL');
    return reply.code(mapped.status).send({ error: mapped.toWire() });
  }
}

/**
 * REST adapter for the MCP management module. Main calls this once after
 * creating the manager; it deliberately does not add origin policy, session
 * locking or global error handlers (the application already owns those).
 */
export function registerMcpManagementRoutes(
  app: FastifyInstance,
  options: { readonly manager: McpManagementApi },
): void {
  const manager = options.manager;

  app.get('/api/mcp/servers', async (_request, reply) =>
    replyWith(reply, () => manager.serversView()));

  app.post('/api/mcp/servers', async (request, reply) =>
    replyWith(reply, async () => {
      const input = Create.parse(request.body ?? {}) as McpServerCreateInput;
      const view = await manager.createServer(input);
      return reply.code(201).send(view);
    }));

  app.put('/api/mcp/servers/:id', async (request, reply) =>
    replyWith(reply, async () => {
      const { id } = ServerParams.parse(request.params);
      const input = Update.parse(request.body ?? {}) as McpServerUpdateInput;
      return manager.updateServer(id, input);
    }));

  app.delete('/api/mcp/servers/:id', async (request, reply) =>
    replyWith(reply, async () => {
      const { id } = ServerParams.parse(request.params);
      return manager.removeServer(id);
    }));

  app.post('/api/mcp/servers/:id/trust', async (request, reply) =>
    replyWith(reply, async () => {
      const { id } = ServerParams.parse(request.params);
      const input = Trust.parse(request.body ?? {});
      return manager.setTrust(id, input.trusted, input.expectedFingerprint);
    }));

  app.get('/api/sessions/:id/mcp', async (request, reply) =>
    replyWith(reply, () => {
      const { id } = SessionParams.parse(request.params);
      return manager.sessionView(id);
    }));

  app.post('/api/sessions/:id/mcp/connect', async (request, reply) =>
    replyWith(reply, () => {
      const { id } = SessionParams.parse(request.params);
      return manager.connect(id);
    }));

  app.post('/api/sessions/:id/mcp/:serverId/connect', async (request, reply) =>
    replyWith(reply, () => {
      const { id, serverId } = SessionServerParams.parse(request.params);
      return manager.connect(id, serverId);
    }));

  app.post('/api/sessions/:id/mcp/:serverId/disconnect', async (request, reply) =>
    replyWith(reply, () => {
      const { id, serverId } = SessionServerParams.parse(request.params);
      return manager.disconnect(id, serverId);
    }));
}

/** Paths registered by the adapter; useful for composition docs and tests. */
export const MCP_MANAGEMENT_ROUTES = [
  'GET /api/mcp/servers',
  'POST /api/mcp/servers',
  'PUT /api/mcp/servers/:id',
  'DELETE /api/mcp/servers/:id',
  'POST /api/mcp/servers/:id/trust',
  'GET /api/sessions/:id/mcp',
  'POST /api/sessions/:id/mcp/connect',
  'POST /api/sessions/:id/mcp/:serverId/connect',
  'POST /api/sessions/:id/mcp/:serverId/disconnect',
] as const;
