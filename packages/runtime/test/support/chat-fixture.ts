import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FixtureScript {
  readonly status?: number;
  readonly errorBody?: unknown;
  readonly chunks?: readonly unknown[];
  /** Raw SSE payload lines (without the "data: " prefix), for malformed-stream tests. */
  readonly rawSse?: readonly string[];
  readonly delayMs?: number;
  readonly omitDone?: boolean;
}

export interface FixtureRequestRecord {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: Record<string, unknown>;
}

export interface ChatFixture {
  readonly baseURL: string;
  readonly requests: FixtureRequestRecord[];
  enqueue(script: FixtureScript): void;
  close(): Promise<void>;
}

/**
 * Loopback Chat Completions fixture. It never contacts a real provider and
 * never reads credentials from the process environment.
 */
export async function startChatFixture(): Promise<ChatFixture> {
  const requests: FixtureRequestRecord[] = [];
  const scripts: FixtureScript[] = [];
  const server: Server = createServer((request, response) => {
    void handle(request, response);
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const bodyText = await readBody(request);
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(bodyText);
      if (isRecord(parsed)) body = parsed;
    } catch {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'invalid JSON body' } }));
      return;
    }

    requests.push({
      method: request.method ?? '',
      url: request.url ?? '',
      headers: request.headers,
      body,
    });

    const script = scripts.shift();
    if (script === undefined) {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'no fixture script queued' } }));
      return;
    }

    if (script.status !== undefined && script.status >= 400) {
      response.writeHead(script.status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(script.errorBody ?? { error: { message: 'fixture error' } }));
      return;
    }

    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    response.flushHeaders();

    const delay = script.delayMs ?? 0;
    try {
      for (const line of script.rawSse ?? []) {
        response.write(`data: ${line}\n\n`);
        if (delay > 0) await sleep(delay);
      }
      for (const chunk of script.chunks ?? []) {
        response.write(`data: ${JSON.stringify(chunk)}\n\n`);
        if (delay > 0) await sleep(delay);
      }
      if (script.omitDone !== true) response.write('data: [DONE]\n\n');
      response.end();
    } catch {
      // Client aborted mid-stream; nothing left to do for a fixture.
      response.destroy();
    }
  }

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;

  return {
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    requests,
    enqueue(script: FixtureScript): void {
      scripts.push(script);
    },
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      });
    },
  };
}

export function contentChunk(content: string): Record<string, unknown> {
  return chunk({ content });
}

export function reasoningChunk(reasoning: string): Record<string, unknown> {
  return chunk({ reasoning_content: reasoning });
}

export function finishChunk(reason: string): Record<string, unknown> {
  return {
    id: 'chatcmpl-fixture',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'fixture',
    choices: [{ index: 0, delta: {}, finish_reason: reason }],
  };
}

export function toolDeltaChunk(
  index: number,
  part: { readonly id?: string; readonly name?: string; readonly arguments?: string },
): Record<string, unknown> {
  return {
    id: 'chatcmpl-fixture',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'fixture',
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              index,
              ...(part.id === undefined ? {} : { id: part.id }),
              type: 'function',
              function: {
                ...(part.name === undefined ? {} : { name: part.name }),
                ...(part.arguments === undefined ? {} : { arguments: part.arguments }),
              },
            },
          ],
        },
        finish_reason: null,
      },
    ],
  };
}

export function usageChunk(prompt: number, completion: number): Record<string, unknown> {
  return {
    id: 'chatcmpl-fixture',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'fixture',
    choices: [],
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
    },
  };
}

function chunk(delta: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'chatcmpl-fixture',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'fixture',
    choices: [{ index: 0, delta, finish_reason: null }],
  };
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const part of request) {
    chunks.push(typeof part === 'string' ? Buffer.from(part) : part);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
