import { z } from 'zod';

export const HOOK_EVENTS = [
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PreCompact',
  'PostCompact',
  'Stop',
  'Notification',
] as const;

export type HookEventName = (typeof HOOK_EVENTS)[number];

export const HookEventSchema = z.enum(HOOK_EVENTS);

export const HookModeSchema = z.enum(['sync', 'async']);
export type HookMode = z.infer<typeof HookModeSchema>;

export const HookRuleSchema = z.object({
  id: z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9._:-]+$/u),
  name: z.string().trim().min(1).max(200).optional(),
  event: HookEventSchema,
  /** Optional matcher for tool events: '*', exact tool name, comma list, glob '*', or '/regex/'. */
  toolMatcher: z.string().trim().min(1).max(300).optional(),
  /** Shell command executed in session cwd with scrubbed env and JSON stdin. */
  command: z.string().trim().min(1).max(4096),
  mode: HookModeSchema.default('sync'),
  timeoutMs: z.number().int().min(100).max(60_000).default(10_000),
  enabled: z.boolean().default(true),
}).strict();

export type HookRule = z.infer<typeof HookRuleSchema>;

export const TrustedProjectEntrySchema = z.object({
  projectRoot: z.string().min(1).max(4096),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  trustedAt: z.number().int().nonnegative(),
}).strict();

export type TrustedProjectEntry = z.infer<typeof TrustedProjectEntrySchema>;

export const HooksConfigSchema = z.object({
  version: z.literal(1).default(1),
  enabled: z.boolean().default(true),
  userRules: z.array(HookRuleSchema).max(200).default([]),
  trustedProjects: z.record(z.string(), TrustedProjectEntrySchema).default({}),
}).strict();

export type HooksConfig = z.infer<typeof HooksConfigSchema>;

export const ProjectHooksFileSchema = z.object({
  version: z.literal(1).optional(),
  hooks: z.array(HookRuleSchema).max(200),
}).strict();

export type HookOutcome =
  | 'allowed'
  | 'blocked'
  | 'modified'
  | 'error'
  | 'timeout'
  | 'cancelled'
  | 'untrusted_skipped';

export interface HookExecutionRecord {
  readonly executionId: string;
  readonly hookId: string;
  readonly event: HookEventName;
  readonly source: 'user' | 'project';
  readonly mode: HookMode;
  readonly sessionId: string;
  readonly runId: string | null;
  readonly toolName: string | null;
  readonly toolCallId: string | null;
  readonly startedAt: number;
  readonly durationMs: number;
  readonly outcome: HookOutcome;
  readonly blocked: boolean;
  readonly reason: string | null;
  readonly addedContextChars: number;
  readonly stdoutPreview: string;
  readonly stderrPreview: string;
  readonly errorMessage: string | null;
}

export interface DiscoveredProjectHooks {
  readonly projectRoot: string;
  readonly configPath: string;
  readonly exists: boolean;
  readonly valid: boolean;
  readonly parseError: string | null;
  readonly fingerprint: string | null;
  readonly trusted: boolean;
  readonly rules: readonly HookRule[];
}

export interface HooksStatusView {
  readonly config: HooksConfig;
  readonly project: DiscoveredProjectHooks | null;
  readonly recentLogs: readonly HookExecutionRecord[];
}
