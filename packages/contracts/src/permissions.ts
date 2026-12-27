import { z } from 'zod';
import { classifyToolName } from './tools.ts';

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

export type ApprovalRuleScope =
  | { kind: 'tool' }
  | { kind: 'command' | 'pattern'; pattern: string }
  | { kind: 'unsupported' };

/** Shared by the preview and host policy. No shell expansion or command execution. */
export function permissionTarget(toolName: string, input: unknown): string {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return '';
  const record = input as Record<string, unknown>;
  if (toolName === 'shell' || toolName === 'task_start') {
    return typeof record.command === 'string' ? record.command.trim() : '';
  }
  for (const key of ['path', 'filePath', 'outputPath', 'texPath', 'url', 'query']) {
    const value = record[key];
    if (typeof value === 'string') return value;
  }
  return '';
}

/** Prefix rules apply only to simple commands. Ambiguous forms need individual review. */
export function isSimplePermissionCommand(command: string): boolean {
  return command.length > 0 && !/[<>|;&`$()\\\r\n\0]/u.test(command);
}

const multiVerbPrograms = new Set(['git', 'pnpm', 'npm', 'cargo', 'python3', 'python', 'go']);

/** A model proposal to start, redirect or re-arm autonomous work needs fresh consent. */
export function needsGoalConsent(toolName: string, input: unknown): boolean {
  if (toolName === 'create_goal') return true;
  if (toolName !== 'update_goal' || !input || typeof input !== 'object') return false;
  const action = Reflect.get(input, 'action');
  return action === 'resume' || action === 'edit';
}

export function getApprovalRuleScope(toolName: string, input: unknown): ApprovalRuleScope {
  if (needsGoalConsent(toolName, input)) return { kind: 'unsupported' };
  if (!toolName || toolName.length > 128 || /[*?]/u.test(toolName)) return { kind: 'unsupported' };
  const target = permissionTarget(toolName, input);
  if (toolName === 'shell' || toolName === 'task_start') {
    if (!isSimplePermissionCommand(target)) return { kind: 'unsupported' };
    const [program, action] = target.split(/[ \t]+/u, 2);
    if (!program || !/^[a-zA-Z0-9_.+-]+$/u.test(program)) return { kind: 'unsupported' };
    let pattern = program;
    if (multiVerbPrograms.has(program)) {
      if (!action || !/^[a-zA-Z0-9_.][a-zA-Z0-9_.:/-]*$/u.test(action)) return { kind: 'unsupported' };
      pattern += ' ' + action;
    }
    return pattern.length <= 512 ? { kind: 'command', pattern } : { kind: 'unsupported' };
  }
  const { category } = classifyToolName(toolName);
  if (category === 'write' || category === 'web' || !target) return { kind: 'tool' };
  if (target.length > 512 || /[*?]/u.test(target) || target.trim() !== target) return { kind: 'unsupported' };
  return { kind: 'pattern', pattern: target };
}
