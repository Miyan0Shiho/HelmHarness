import type { McpError, McpErrorCode } from '../../../web/shared/mcp-contract.ts';
import { McpConfigError, McpConnectionError, McpTrustError } from '../mcp/index.ts';

/** Stable HTTP status for every management error code. */
export const MCP_ERROR_STATUS: Readonly<Record<McpErrorCode, number>> = {
  MCP_INPUT_INVALID: 400,
  MCP_SESSION_NOT_FOUND: 404,
  MCP_SERVER_NOT_FOUND: 404,
  MCP_SESSION_BUSY: 409,
  MCP_TRUST_REQUIRED: 409,
  MCP_CONFIG_CHANGED: 409,
  MCP_NOT_CONNECTED: 409,
  MCP_CONNECT_FAILED: 502,
  MCP_DISCONNECT_FAILED: 500,
  MCP_CLOSED: 503,
  MCP_STORE_FAILED: 500,
  MCP_INTERNAL: 500,
};

/**
 * Management failures are plain values: a stable code, a safe message and an
 * optional retry hint. Messages never carry env/header values.
 */
export class McpManagementError extends Error {
  readonly code: McpErrorCode;
  readonly status: number;
  readonly retryable: boolean;

  constructor(code: McpErrorCode, message: string, options: { retryable?: boolean } = {}) {
    super(message);
    this.name = 'McpManagementError';
    this.code = code;
    this.status = MCP_ERROR_STATUS[code];
    this.retryable = options.retryable ?? false;
  }

  toWire(): McpError {
    return {
      code: this.code,
      message: this.message,
      ...(this.retryable ? { retryable: true } : {}),
    };
  }
}

/** Map canonical MCP errors into the management surface without leaking secrets. */
export function asManagementError(error: unknown, fallback: McpErrorCode): McpManagementError {
  if (error instanceof McpManagementError) return error;
  if (error instanceof McpTrustError) {
    return new McpManagementError('MCP_TRUST_REQUIRED', error.message);
  }
  if (error instanceof McpConfigError) {
    return new McpManagementError('MCP_INPUT_INVALID', error.message);
  }
  if (error instanceof McpConnectionError) {
    return new McpManagementError(fallback, error.message, { retryable: fallback === 'MCP_CONNECT_FAILED' });
  }
  const message = error instanceof Error ? error.message : String(error);
  return new McpManagementError(fallback, message, { retryable: fallback === 'MCP_CONNECT_FAILED' });
}
