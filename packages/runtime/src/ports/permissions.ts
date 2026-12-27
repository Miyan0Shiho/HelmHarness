import type { JsonValue } from '../domain/json.js';

export type PermissionGateOutcome =
  | { readonly kind: 'allow' }
  | { readonly kind: 'ask'; readonly userOnly?: boolean }
  | { readonly kind: 'deny'; readonly reason: string };

export interface PermissionGateInput {
  readonly sessionId: string;
  readonly runId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: JsonValue;
  readonly definitionRequiresApproval: boolean;
}

/**
 * Runtime permission gate boundary. Policy storage, rule matching, and
 * session modes stay in the host adapter layer; the Runtime simply consults
 * this port before prompting or executing tools.
 */
export interface PermissionGatePort {
  evaluate(input: PermissionGateInput): Promise<PermissionGateOutcome> | PermissionGateOutcome;
  /** For mutable policies, read the current decision synchronously before
   * accepting an approval and dispatching the prepared tool. */
  recheck?(input: PermissionGateInput): PermissionGateOutcome;
}
