import { z } from 'zod';

/**
 * Four-tier session permission modes:
 * - plan:         Read-only planning; mutating tools are denied without side effects.
 * - ask:          Default interactive mode; mutating/risky tools prompt unless matched by allow rules.
 * - auto-edit:    Workspace file writes/edits auto-approve; shell & external actions still prompt unless allowed.
 * - sandbox-auto: Sandboxed workspace edits & shell commands auto-approve; only high-risk/out-of-sandbox/desktop prompt.
 */
export const PermissionModeSchema = z.enum(['plan', 'ask', 'auto-edit', 'sandbox-auto']);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

export const PermissionRuleEffectSchema = z.enum(['allow', 'deny']);
export type PermissionRuleEffect = z.infer<typeof PermissionRuleEffectSchema>;

export const PermissionRuleScopeSchema = z.enum(['session', 'persistent']);
export type PermissionRuleScope = z.infer<typeof PermissionRuleScopeSchema>;

export const PermissionRuleSchema = z.object({
  id: z.string().min(1).max(128),
  effect: PermissionRuleEffectSchema,
  /** Tool name or glob (e.g. 'shell', 'edit', 'mcp__github__*'). */
  tool: z.string().min(1).max(128),
  /** Optional command prefix or path glob pattern (e.g. 'pnpm test*', 'src/**'). */
  pattern: z.string().min(1).max(512).optional(),
  scope: PermissionRuleScopeSchema,
  createdAt: z.number().int().nonnegative(),
  note: z.string().max(240).optional(),
}).strict();
export type PermissionRule = z.infer<typeof PermissionRuleSchema>;

export const SessionPermissionPolicySchema = z.object({
  mode: PermissionModeSchema,
  sessionRules: z.array(PermissionRuleSchema),
  persistentRules: z.array(PermissionRuleSchema),
}).strict();
export type SessionPermissionPolicy = z.infer<typeof SessionPermissionPolicySchema>;

export const ApprovalResolutionActionSchema = z.enum([
  'approve',
  'approve_session',
  'approve_rule',
  'deny',
]);
export type ApprovalResolutionAction = z.infer<typeof ApprovalResolutionActionSchema>;

export const ApprovalResolutionBodySchema = z.object({
  decision: ApprovalResolutionActionSchema,
  reason: z.string().trim().min(1).max(1000).optional(),
  /** Optional rule pattern when decision is 'approve_session' or 'approve_rule'. */
  rulePattern: z.string().trim().min(1).max(512).optional(),
}).strict();
export type ApprovalResolutionBody = z.infer<typeof ApprovalResolutionBodySchema>;

export const UpdateSessionPermissionBodySchema = z.object({
  mode: PermissionModeSchema.optional(),
  addRule: z.object({
    effect: PermissionRuleEffectSchema,
    tool: z.string().min(1).max(128),
    pattern: z.string().min(1).max(512).optional(),
    scope: PermissionRuleScopeSchema,
    note: z.string().max(240).optional(),
  }).strict().optional(),
  removeRuleId: z.string().min(1).max(128).optional(),
}).strict();
export type UpdateSessionPermissionBody = z.infer<typeof UpdateSessionPermissionBodySchema>;
