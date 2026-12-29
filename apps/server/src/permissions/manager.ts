import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  PermissionModeSchema,
  PermissionRuleSchema,
  UpdateSessionPermissionBodySchema,
  classifyToolName,
  needsGoalConsent,
  permissionTarget,
  type PermissionMode,
  type PermissionRule,
  type SessionPermissionPolicy,
  type UpdateSessionPermissionBody,
} from '@helmharness/contracts';
import { observe, type DiagnosticPort, type JsonValue, type PermissionGateOutcome, type PermissionGatePort } from '@helmharness/runtime';
import { z } from 'zod';
import { writeAtomicFile } from '../atomic-file.ts';
import { isSafeReadOnlyShellCommand, matchesRule } from './scope.ts';

export { isSafeReadOnlyShellCommand, suggestRulePattern } from './scope.ts';

const StoredPermissionsSchema = z.object({
  version: z.literal(1),
  defaultMode: PermissionModeSchema.default('ask'),
  sessionModes: z.record(z.string(), PermissionModeSchema).default({}),
  persistentRules: z.array(PermissionRuleSchema).default([]),
}).strict();
type StoredPermissions = z.infer<typeof StoredPermissionsSchema>;

const WORKSPACE_EDIT_TOOLS = new Set([
  'write_file',
  'edit',
  'apply_patch',
  'delete_file',
  'move_file',
  'doc_generate',
  'doc_edit',
  'latex_compile',
  'artifact_publish',
]);

const SANDBOX_AUTO_TOOLS = new Set([
  ...WORKSPACE_EDIT_TOOLS,
  'shell',
  'task_start',
  'task_input',
  'task_stop',
  'task_resize',
  'web_search',
  'web_fetch',
  'run_code',
  'memory_note',
]);

const DESTRUCTIVE_SHELL_PATTERN = /(?:^|\s)(?:sudo|rm\s+-[a-z]*r[a-z]*f|rm\s+-[a-z]*f[a-z]*r|mkfs|dd\s+if=|chmod\s+-R\s+777|git\s+push\s+.*--force|git\s+reset\s+--hard\s+HEAD~|curl\s+[^|]*\|\s*(?:sh|bash|zsh))/i;

export function isDestructiveShellCommand(command: string): boolean {
  return DESTRUCTIVE_SHELL_PATTERN.test(command.trim());
}

/**
 * Manages 4-tier session permission modes (`plan` | `ask` | `auto-edit` | `sandbox-auto`)
 * plus session-scoped and persistent allow/deny rules.
 */
export class PermissionManager {
  readonly #path: string;
  readonly #sandboxAvailable: boolean;
  readonly #sessionRules = new Map<string, PermissionRule[]>();
  #state: StoredPermissions;

  constructor(dataDir: string, options: { readonly sandboxAvailable?: boolean } = {}) {
    this.#sandboxAvailable = options.sandboxAvailable ?? true;
    this.#path = join(dataDir, 'permissions-v1.json');
    this.#state = { version: 1, defaultMode: 'ask', sessionModes: {}, persistentRules: [] };
    try {
      this.#state = StoredPermissionsSchema.parse(JSON.parse(readFileSync(this.#path, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      // A default policy would silently drop previously configured denials.
      throw new Error('Cannot load permissions-v1.json. Check access or restore the saved policy before starting.');
    }
  }

  #publish(next: StoredPermissions): void {
    if (next === this.#state) return;
    mkdirSync(dirname(this.#path), { recursive: true, mode: 0o700 });
    writeAtomicFile(this.#path, JSON.stringify(next, null, 2) + '\n');
    this.#state = next;
  }

  getPolicy(sessionId: string): SessionPermissionPolicy {
    const { sessionModes, defaultMode, persistentRules } = this.#state;
    const saved = Object.hasOwn(sessionModes, sessionId) ? sessionModes[sessionId]! : defaultMode;
    return {
      // Keep saved preferences and explicit rules intact when moving between
      // hosts. A missing sandbox must not auto-approve browser or file changes.
      mode: saved === 'sandbox-auto' && !this.#sandboxAvailable ? 'ask' : saved,
      sessionRules: (this.#sessionRules.get(sessionId) ?? []).map(rule => ({ ...rule })),
      persistentRules: persistentRules.map(rule => ({ ...rule })),
    };
  }

  update(sessionId: string, changes: UpdateSessionPermissionBody): SessionPermissionPolicy {
    const { mode, addRule, removeRuleId } = UpdateSessionPermissionBodySchema.parse(changes);
    let state = this.#state;
    let sessionRules = this.#sessionRules.get(sessionId) ?? [];
    if (mode !== undefined) {
      state = { ...state, sessionModes: { ...state.sessionModes, [sessionId]: mode } };
    }
    if (addRule !== undefined) {
      const rule: PermissionRule = {
        ...addRule, id: 'perm_' + randomUUID(), createdAt: Date.now(),
      };
      if (rule.scope === 'session') {
        sessionRules = [...sessionRules, rule];
      } else {
        state = { ...state, persistentRules: [...state.persistentRules, rule] };
      }
    }
    if (removeRuleId !== undefined) {
      sessionRules = sessionRules.filter(rule => rule.id !== removeRuleId);
      const remaining = state.persistentRules.filter(rule => rule.id !== removeRuleId);
      if (remaining.length !== state.persistentRules.length) state = { ...state, persistentRules: remaining };
    }
    // Never publish any part of an update until all required writes succeed.
    this.#publish(state);
    if (sessionRules.length) this.#sessionRules.set(sessionId, sessionRules);
    else this.#sessionRules.delete(sessionId);
    return this.getPolicy(sessionId);
  }

  setMode(sessionId: string, mode: PermissionMode): SessionPermissionPolicy {
    return this.update(sessionId, { mode });
  }

  addRule(sessionId: string, addRule: NonNullable<UpdateSessionPermissionBody['addRule']>): SessionPermissionPolicy {
    return this.update(sessionId, { addRule });
  }

  removeRule(sessionId: string, ruleId: string): SessionPermissionPolicy {
    return this.update(sessionId, { removeRuleId: ruleId });
  }

  deleteSession(sessionId: string): void {
    if (Object.hasOwn(this.#state.sessionModes, sessionId)) {
      const sessionModes = { ...this.#state.sessionModes };
      delete sessionModes[sessionId];
      this.#publish({ ...this.#state, sessionModes });
    }
    this.#sessionRules.delete(sessionId);
  }

  evaluate(input: {
    readonly sessionId: string;
    readonly toolName: string;
    readonly input: JsonValue;
    readonly definitionRequiresApproval: boolean;
  }, audit?: { readonly port: DiagnosticPort; readonly runId: string; readonly toolCallId: string }): PermissionGateOutcome {
    const policy = this.getPolicy(input.sessionId);
    const decide = (outcome: PermissionGateOutcome, source: string, rule?: PermissionRule) => {
      if (audit) observe(audit.port, { sessionId: input.sessionId, runId: audit.runId }, 'tool.decision', e => ({
        stage: 'policy', call: e.ref(audit.toolCallId), tool: e.tool(input.toolName),
        outcome: outcome.kind, source, mode: policy.mode, version: e.ref(JSON.stringify(policy)),
        requiresApproval: input.definitionRequiresApproval,
        rule: rule ? e.ref(rule.id) : null, ruleScope: rule?.scope ?? null,
      }));
      return outcome;
    };
    const allRules = [...policy.sessionRules, ...policy.persistentRules];

    // 1. Explicit deny rules always take highest priority.
    for (const rule of allRules) {
      if (rule.effect === 'deny' && matchesRule(rule, input.toolName, input.input)) {
        return decide({ kind: 'deny', reason: rule.note ?? `Blocked by deny rule for ${rule.tool}` }, 'rule', rule);
      }
    }

    const meta = classifyToolName(input.toolName);
    const isShell = input.toolName === 'shell' || input.toolName === 'task_start';
    const shellCmd = isShell ? permissionTarget(input.toolName, input.input) : '';
    const safeReadOnlyShell = input.toolName === 'shell' && isSafeReadOnlyShellCommand(shellCmd);

    // 2. Plan mode: strictly read-only (blocks all mutating tools without prompting).
    if (policy.mode === 'plan') {
      if (safeReadOnlyShell || (meta.readOnly && !input.definitionRequiresApproval)) {
        return decide({ kind: 'allow' }, 'plan_read');
      }
      if (meta.readOnly) return decide({ kind: 'ask' }, 'plan_read');
      return decide({
        kind: 'deny',
        reason: `当前会话处于「只读规划」模式，已阻止变更操作 ${input.toolName}。请切换到「逐项确认」或「自动编辑」后再执行写入。`,
      }, 'plan_block');
    }

    // A model's description of a user request cannot authorize additional rounds.
    if (needsGoalConsent(input.toolName, input.input)) {
      return decide({ kind: 'ask', userOnly: true }, 'mode');
    }

    // 3. Explicit allow rules (session or persistent).
    for (const rule of allRules) {
      if (rule.effect === 'allow' && matchesRule(rule, input.toolName, input.input)) {
        return decide({ kind: 'allow' }, 'rule', rule);
      }
    }

    // 4. Tools that inherently don't require approval.
    if (!input.definitionRequiresApproval) {
      return decide({ kind: 'allow' }, 'definition');
    }

    // 5. Auto-Edit mode: auto-approve workspace edits & strictly read-only shell commands.
    if (policy.mode === 'auto-edit') {
      if (WORKSPACE_EDIT_TOOLS.has(input.toolName) || safeReadOnlyShell) {
        return decide({ kind: 'allow' }, 'mode');
      }
      return decide({ kind: 'ask' }, 'mode');
    }

    // 6. Sandbox-Auto mode: auto-approve sandboxed edits, shell, web & browser
    //    (still guard clearly destructive shell commands & physical desktop control).
    if (policy.mode === 'sandbox-auto') {
      if (isShell && isDestructiveShellCommand(shellCmd)) {
        return decide({ kind: 'ask' }, 'mode');
      }
      if (SANDBOX_AUTO_TOOLS.has(input.toolName) || input.toolName.startsWith('browser_')) {
        return decide({ kind: 'allow' }, 'mode');
      }
      return decide({ kind: 'ask' }, 'mode');
    }

    // 7. Default Ask mode.
    return decide({ kind: 'ask' }, 'mode');
  }

  createRuntimeGate(sessionId: string, diagnostics?: DiagnosticPort): PermissionGatePort {
    return {
      evaluate: ctx => this.evaluate({
        sessionId,
        toolName: ctx.toolName,
        input: ctx.input,
        definitionRequiresApproval: ctx.definitionRequiresApproval,
      }, diagnostics ? { port: diagnostics, runId: ctx.runId, toolCallId: ctx.toolCallId } : undefined),
      recheck: ctx => this.evaluate({
        sessionId, toolName: ctx.toolName, input: ctx.input,
        definitionRequiresApproval: ctx.definitionRequiresApproval,
      }),
    };
  }
}
