import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { BrowserAction, BrowserActionResponse, BrowserError, BrowserView } from './wire.ts';
import { isBrowserAction } from './wire.ts';
import type { BrowserSessionManager } from './session.ts';

export interface BrowserHttpOptions {
  readonly manager: BrowserSessionManager;
  /** The host service decides whether the Session id exists. */
  readonly hasSession: (sessionId: string) => Promise<boolean>;
  readonly closeOnServerClose?: boolean;
}

function sessionIdOf(request: FastifyRequest): string | null {
  const params: unknown = request.params;
  if (typeof params !== 'object' || params === null) return null;
  const id: unknown = (params as { id?: unknown }).id;
  return typeof id === 'string' && id.length > 0 && id.length <= 256 ? id : null;
}

function errorResponse(error: BrowserError): { error: BrowserError } {
  return { error };
}

function actionError(code: BrowserError['code'], message: string, retryable = false): BrowserError {
  return { code, message, retryable };
}

function statusFor(response: BrowserActionResponse): number {
  if (response.accepted) return 200;
  switch (response.error.code) {
    case 'invalid_action':
      return 400;
    case 'unknown_session':
      return 404;
    case 'failed':
    case 'internal':
      return 503;
    default:
      return 409;
  }
}

async function readBody(request: FastifyRequest): Promise<unknown> {
  const body: unknown = request.body;
  return body;
}

/**
 * Register the authoritative browser panel routes. The host calls this after
 * its own Session routes; this module never mutates service-contract.ts,
 * http.ts, service.ts or application.ts.
 *
 * GET state and prepare/list never launch Chromium. POST start (or an approved
 * Agent browser tool through the same manager) is the only launch trigger.
 */
export function registerBrowserRoutes(app: FastifyInstance, options: BrowserHttpOptions): void {
  const exists = async (sessionId: string): Promise<boolean> => {
    try {
      return await options.hasSession(sessionId);
    } catch {
      return false;
    }
  };

  app.get('/api/sessions/:id/browser', async (request: FastifyRequest, reply: FastifyReply) => {
    const sessionId = sessionIdOf(request);
    if (sessionId === null || !(await exists(sessionId))) {
      return reply.code(404).send(errorResponse(actionError('unknown_session', 'Session does not exist.')));
    }
    return await options.manager.view(sessionId);
  });

  app.post('/api/sessions/:id/browser/actions', async (request: FastifyRequest, reply: FastifyReply) => {
    const sessionId = sessionIdOf(request);
    if (sessionId === null || !(await exists(sessionId))) {
      return reply.code(404).send(errorResponse(actionError('unknown_session', 'Session does not exist.')));
    }
    const body = await readBody(request);
    if (!isBrowserAction(body)) {
      const requestId = typeof body === 'object' && body !== null && typeof (body as { requestId?: unknown }).requestId === 'string'
        ? String((body as { requestId: string }).requestId)
        : '';
      const view: BrowserView | undefined = await options.manager.view(sessionId);
      return reply.code(400).send({
        requestId,
        accepted: false,
        error: actionError('invalid_action', 'Action does not match the browser contract.'),
        view,
      } satisfies BrowserActionResponse);
    }
    const action: BrowserAction = body;
    const response = await options.manager.dispatch(sessionId, action);
    return reply.code(statusFor(response)).send(response);
  });

  app.get('/api/sessions/:id/browser/stream', async (request: FastifyRequest, reply: FastifyReply) => {
    const sessionId = sessionIdOf(request);
    if (sessionId === null || !(await exists(sessionId))) {
      return reply.code(404).send(errorResponse(actionError('unknown_session', 'Session does not exist.')));
    }
    const initial = await options.manager.view(sessionId);
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    reply.raw.flushHeaders();
    let closed = false;
    let unsubscribe: () => void = () => {};
    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      reply.raw.end();
    };
    const write = (chunk: string): void => {
      if (closed || reply.raw.writableEnded) return;
      if (reply.raw.writableLength > 4 * 1024 * 1024) return;
      reply.raw.write(chunk);
    };
    const sendState = (view: BrowserView): void => {
      write('event: state\ndata: ' + JSON.stringify(view) + '\n\n');
    };
    const sendFrame = (frame: unknown): void => {
      write('event: frame\ndata: ' + JSON.stringify(frame) + '\n\n');
    };
    const heartbeat = setInterval(() => {
      if (reply.raw.writableLength > 1024 * 1024) cleanup();
      else write(': heartbeat\n\n');
    }, 15_000);
    heartbeat.unref();
    reply.raw.once('close', cleanup);
    unsubscribe = options.manager.subscribe(sessionId, { state: sendState, frame: sendFrame });
    sendState(initial);
  });

  if (options.closeOnServerClose !== false) {
    app.addHook('onClose', async () => { await options.manager.closeAll(); });
  }
}
