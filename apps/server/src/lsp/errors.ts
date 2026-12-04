export class LspTimeoutError extends Error {
  readonly serverId: string;
  readonly root: string;
  readonly timeoutMs: number;

  constructor(serverId: string, root: string, timeoutMs: number, phase: string) {
    super(
      'Language server ' + serverId + ' at ' + root + ' did not answer ' + phase +
      ' within ' + timeoutMs + ' ms.',
    );
    this.name = 'LspTimeoutError';
    this.serverId = serverId;
    this.root = root;
    this.timeoutMs = timeoutMs;
  }
}

export function abortError(message = 'Language server request cancelled.'): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
