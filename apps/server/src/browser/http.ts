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
  const activeStreams = new Set<{ close(): void }>();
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
    let heartbeat: NodeJS.Timeout | null = null;
    let lastSent: BrowserView | undefined;
    const write = (chunk: string): void => {
      if (closed || reply.raw.writableEnded) return;
      if (reply.raw.writableLength > 4 * 1024 * 1024) return;
      reply.raw.write(chunk);
    };
    const sendState = (view: BrowserView): void => {
      if (lastSent !== undefined
        && (view.revision < lastSent.revision
          || view.updatedAt < lastSent.updatedAt
          || (view.revision === lastSent.revision && view.updatedAt === lastSent.updatedAt))) return;
      lastSent = view;
      write('event: state\ndata: ' + JSON.stringify(view) + '\n\n');
    };
    const sendFrame = (frame: unknown): void => {
      write('event: frame\ndata: ' + JSON.stringify(frame) + '\n\n');
    };
    const closeStream = (): void => {
      if (closed) return;
      closed = true;
      if (heartbeat !== null) clearInterval(heartbeat);
      unsubscribe();
      try { reply.raw.end(); } catch { /* already gone */ }
    };
    const entry = { close: closeStream };
    activeStreams.add(entry);
    const onClose = (): void => {
      activeStreams.delete(entry);
      closeStream();
    };
    reply.raw.once('close', onClose);
    heartbeat = setInterval(() => {
      if (reply.raw.writableLength > 1024 * 1024) closeStream();
      else write(': heartbeat\n\n');
    }, 15_000);
    heartbeat.unref();
    unsubscribe = options.manager.subscribe(sessionId, { state: sendState, frame: sendFrame });
    // Subscribe before taking the snapshot. If a concurrent publish reaches the
    // listener first, the older snapshot is dropped instead of overwriting it.
    const initial = await options.manager.view(sessionId);
    // If a concurrent publish already produced a newer view, sendState drops
    // this older snapshot; if the snapshot is newer, it is still delivered.
    sendState(initial);
  });

  // A held SSE connection must not keep app.close() waiting for a client that
  // never cancels its reader. End every stream in preClose, before onClose.
  app.addHook('preClose', async () => {
    for (const stream of [...activeStreams]) stream.close();
    activeStreams.clear();
  });

  if (options.closeOnServerClose !== false) {
    app.addHook('onClose', async () => { await options.manager.closeAll(); });
  }
}
