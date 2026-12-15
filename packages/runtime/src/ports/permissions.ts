import type { JsonValue } from '../domain/json.js';

export type PermissionGateOutcome =
  | { readonly kind: 'allow' }
  | { readonly kind: 'ask' }
  | { readonly kind: 'deny'; readonly reason: string };

/**
 * Runtime permission gate boundary. Policy storage, rule matching, and
 * session modes stay in the host adapter layer; the Runtime simply consults
 * this port before prompting or executing tools.
 */
export interface PermissionGatePort {
  evaluate(input: {
    readonly sessionId: string;
    readonly runId: string;
    readonly toolCallId: string;
    readonly toolName: string;
    readonly input: JsonValue;
    readonly definitionRequiresApproval: boolean;
  }): Promise<PermissionGateOutcome> | PermissionGateOutcome;
}
