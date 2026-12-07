/**
 * Optional HTTP registration for application-wide desktop control.
 *
 * The application composition root owns the Fastify instance and the session
 * store, so it calls registerDesktopRoutes() after creating a DesktopManager.
 * These handlers only read coordinator state; they never start the native
 * helper unless an explicit control/permission operation asks for it.
 */
import { z } from 'zod';
import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  desktopErrorCode,
  type DesktopActionResponse,
  type DesktopErrorCode,
  type DesktopManagerView,
  type DesktopPermissionsResponse,
  type DesktopSessionView,
} from '../../../web/shared/desktop-contract.ts';
import type {
  DesktopManager,
  DesktopManagerState,
  DesktopSessionRecord,
  DesktopSessionSummary,
} from './coordinator.ts';
import { DesktopError } from './types.ts';

const SessionParams = z.object({ id: z.string().min(1).max(256) });
const ControlBody = z.object({
  requestId: z.string().min(1).max(200),
  action: z.enum(['take', 'release', 'release_inputs']),
  reason: z.string().min(1).max(500).optional(),
}).strict();
const RecoverBody = z.object({ requestId: z.string().min(1).max(200) }).strict();

export interface DesktopHttpOptions {
  /**
   * Resolve a real Session record without connecting the helper. Supplying it
   * lets GET and recover create the lazy handle for an existing Session.
   */
  readonly resolveSession?: (sessionId: string) => Promise<DesktopSessionRecord | null>;
}

export function registerDesktopRoutes(app: FastifyInstance, manager: DesktopManager,
  options: DesktopHttpOptions = {}): void {
  async function ensureSession(sessionId: string): Promise<DesktopSessionSummary | null> {
    const existing = manager.sessionView(sessionId);
    if (existing !== null) return existing;
    const record = await options.resolveSession?.(sessionId);
    if (record === null || record === undefined) return null;
    manager.session(record);
    return manager.sessionView(sessionId);
  }

  app.get('/api/desktop', async () => toManagerView(manager.state()));

  app.get('/api/sessions/:id/desktop', async (request, reply) => {
    const sessionId = SessionParams.parse(request.params).id;
    const session = await ensureSession(sessionId);
    if (session === null) {
      return reply.code(404).send({ error: { code: 'unknown_session', message: 'Session does not exist.' } });
    }
    return toSessionView(session);
  });

  app.post('/api/sessions/:id/desktop/control', async (request, reply) => {
    const sessionId = SessionParams.parse(request.params).id;
    const requestId = requestIdOf(request.body);
    const parsed = ControlBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(rejection(requestId, 'invalid_action', 'Desktop control body is invalid.'));
    }
    const session = await ensureSession(sessionId);
    if (session === null) {
      return reply.code(404).send(rejection(requestId, 'unknown_session', 'Session does not exist.'));
    }
    try {
      await manager.control(sessionId, parsed.data.action,
        parsed.data.reason === undefined ? undefined : parsed.data.reason);
      return accepted(parsed.data.requestId, manager.state(), sessionId);
    } catch (error) {
      return sendFailure(reply, parsed.data.requestId, error, manager.state(), sessionId);
    }
  });

  app.post('/api/sessions/:id/desktop/recover', async (request, reply) => {
    const sessionId = SessionParams.parse(request.params).id;
    const requestId = requestIdOf(request.body);
    const parsed = RecoverBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(rejection(requestId, 'invalid_action', 'Desktop recover body is invalid.'));
    }
    try {
      const existing = await ensureSession(sessionId);
      if (existing === null) {
        return reply.code(404).send(rejection(requestId, 'unknown_session', 'Session does not exist.'));
      }
      await manager.recoverSession(sessionId);
      const record = await options.resolveSession?.(sessionId);
      manager.session(record ?? { sessionId });
      return accepted(parsed.data.requestId, manager.state(), sessionId);
    } catch (error) {
      return sendFailure(reply, parsed.data.requestId, error, manager.state(), sessionId);
    }
  });

  app.post('/api/sessions/:id/desktop/permissions', async (request, reply) => {
    const sessionId = SessionParams.parse(request.params).id;
    const requestId = requestIdOf(request.body);
    const parsed = RecoverBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(rejection(requestId, 'invalid_action', 'Desktop permission probe body is invalid.'));
    }
    const session = await ensureSession(sessionId);
    if (session === null) {
      return reply.code(404).send(rejection(requestId, 'unknown_session', 'Session does not exist.'));
    }
    try {
      return { requestId: parsed.data.requestId, accepted: true,
        permissions: await manager.permissions(sessionId) } satisfies DesktopPermissionsResponse;
    } catch (error) {
      return sendFailure(reply, parsed.data.requestId, error, manager.state(), sessionId);
    }
  });
}

function toManagerView(state: DesktopManagerState): DesktopManagerView {
  return state;
}

function toSessionView(session: DesktopSessionSummary): DesktopSessionView {
  return session;
}

function accepted(requestId: string, state: DesktopManagerState, sessionId: string): DesktopActionResponse {
  const view = toManagerView(state);
  const session = view.sessions.find(item => item.sessionId === sessionId);
  if (session === undefined) {
    return rejection(requestId, 'internal', 'Desktop session disappeared during the operation.', view);
  }
  return { requestId, accepted: true, view, session };
}

function rejection(requestId: string, code: DesktopErrorCode, message: string,
  view?: DesktopManagerView, sessionId?: string): DesktopActionResponse {
  const session = sessionId === undefined ? undefined
    : view?.sessions.find(item => item.sessionId === sessionId);
  return {
    requestId,
    accepted: false,
    error: { code, message, ...(code === 'run_busy' || code === 'helper_unavailable' ? { retryable: true } : {}) },
    ...(view === undefined ? {} : { view }),
    ...(session === undefined ? {} : { session }),
  };
}

function sendFailure(reply: FastifyReply, requestId: string, error: unknown,
  state: DesktopManagerState, sessionId: string): DesktopActionResponse {
  const mapped = mapFailure(error);
  reply.code(mapped.status);
  return rejection(requestId, mapped.code, mapped.message, toManagerView(state), sessionId);
}

function mapFailure(error: unknown): { code: DesktopErrorCode; message: string; status: number } {
  if (error instanceof DesktopError) {
    const code = desktopErrorCode(error.code);
    const status = code === 'invalid_action' ? 400
      : code === 'unknown_session' ? 404
        : code === 'helper_unavailable' ? 503
          : 409;
    return { code, message: error.message, status };
  }
  return { code: 'internal', message: 'Desktop request failed.', status: 500 };
}

function requestIdOf(body: unknown): string {
  if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
    const value = (body as Record<string, unknown>)['requestId'];
    if (typeof value === 'string' && value !== '' && value.length <= 200) return value;
  }
  return 'unknown';
}
