import { messageOf } from './errors.ts';
import { LspClient } from './client.ts';
import type { LspServerDefinition, LspServerStatus, LspServerState } from './types.ts';

interface Entry {
  client: LspClient | null;
  starting: Promise<LspClient> | null;
  starts: number;
  error: string | null;
}

export interface LspManagerOptions {
  readonly environment: NodeJS.ProcessEnv;
  readonly requestTimeoutMs: number;
  readonly initializeTimeoutMs: number;
  readonly shutdownTimeoutMs: number;
  readonly maxRestarts: number;
}

function keyFor(server: LspServerDefinition, root: string): string {
  return server.id + '\u0000' + root;
}

/**
 * Lazy (server, project root) pool. A crashed server is replaced on the next
 * request up to maxRestarts; close() is idempotent and releases every child.
 */
export class LspManager {
  readonly #options: LspManagerOptions;
  readonly #entries = new Map<string, Entry>();
  #closed = false;

  constructor(options: LspManagerOptions) {
    this.#options = options;
  }

  get closed(): boolean { return this.#closed; }

  async get(server: LspServerDefinition, root: string): Promise<LspClient> {
    if (this.#closed) throw new Error('LSP tool registry is closed.');
    const key = keyFor(server, root);
    let entry = this.#entries.get(key);
    if (entry === undefined) {
      entry = { client: null, starting: null, starts: 0, error: null };
      this.#entries.set(key, entry);
    }
    if (entry.starting !== null) return entry.starting;
    if (entry.client?.usable === true) return entry.client;
    if (entry.client !== null && entry.client.state !== 'exited' && entry.client.state !== 'failed') {
      return entry.client;
    }
    if (entry.starts > this.#options.maxRestarts) {
      throw new Error(
        'Language server ' + server.id + ' at ' + root + ' exceeded ' +
        this.#options.maxRestarts + ' restart(s).' +
        (entry.error === null ? '' : ' Last failure: ' + entry.error),
      );
    }
    entry.starts += 1;
    const starting = this.#start(server, root, entry);
    entry.starting = starting;
    try {
      return await starting;
    } finally {
      if (entry.starting === starting) entry.starting = null;
    }
  }

  async #start(server: LspServerDefinition, root: string, entry: Entry): Promise<LspClient> {
    const client = new LspClient({
      server, root,
      environment: this.#options.environment,
      requestTimeoutMs: this.#options.requestTimeoutMs,
      initializeTimeoutMs: this.#options.initializeTimeoutMs,
      shutdownTimeoutMs: this.#options.shutdownTimeoutMs,
    });
    entry.error = null;
    try {
      await client.start();
    } catch (error) {
      entry.error = client.failure ?? messageOf(error);
      entry.client = client;
      throw new Error(entry.error);
    }
    entry.client = client;
    return client;
  }

  statuses(): readonly LspServerStatus[] {
    const statuses: LspServerStatus[] = [];
    for (const [key, entry] of this.#entries) {
      const separator = key.indexOf('\u0000');
      const client = entry.client;
      const state: LspServerState = this.#closed
        ? 'closed'
        : client === null ? 'connecting' : client.state;
      statuses.push({
        serverId: separator === -1 ? key : key.slice(0, separator),
        version: client?.server.version ?? null,
        compilerVersion: client?.server.compilerVersion ?? null,
        root: separator === -1 ? '' : key.slice(separator + 1),
        state,
        pid: this.#closed ? null : client?.pid ?? null,
        restarts: Math.max(0, entry.starts - 1),
        error: entry.error,
      });
    }
    return statuses;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const entries = [...this.#entries.values()];
    await Promise.all(entries.map(async entry => {
      const client = entry.client;
      if (client !== null) {
        try { await client.close(); } catch { /* keep closing others */ }
      }
    }));
  }
}
