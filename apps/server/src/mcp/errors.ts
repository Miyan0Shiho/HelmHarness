/** Errors are plain values; no environment, headers or command line is attached. */
export class McpConnectionError extends Error {
  readonly serverId: string;

  constructor(serverId: string, message: string, options?: ErrorOptions) {
    super(`MCP server "${serverId}": ${message}`, options);
    this.name = 'McpConnectionError';
    this.serverId = serverId;
  }
}

/** A credentialed request or redirect would leave the configured origin; it is never sent. */
export class McpOriginError extends McpConnectionError {
  constructor(serverId: string, message: string) {
    super(serverId, message);
    this.name = 'McpOriginError';
  }
}