import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  PermissionModeSchema,
  PermissionRuleSchema,
  classifyToolName,
  type PermissionMode,
  type PermissionRule,
  type SessionPermissionPolicy,
} from '@helmharness/contracts';
import { observe, type DiagnosticPort, type JsonValue, type PermissionGateOutcome, type PermissionGatePort } from '@helmharness/runtime';
import { z } from 'zod';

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
  'create_goal',
  'update_goal',
]);

/** Shell commands that are strictly read-only when containing no redirects, subshells, or chaining. */
const SAFE_READONLY_SHELL_PREFIXES = [
  'ls', 'pwd', 'cat', 'head', 'tail', 'wc', 'stat', 'file', 'which', 'whoami', 'uname', 'date', 'env',
  'echo', 'printf', 'grep', 'rg', 'fd', 'find', 'tree', 'du', 'df',
  'git status', 'git diff', 'git log', 'git branch', 'git show', 'git rev-parse', 'git remote -v', 'git tag',
  'node -v', 'node --version', 'pnpm -v', 'pnpm --version', 'npm -v', 'python3 --version', 'python --version',
  'tsc --version', 'cargo --version', 'go version', 'rustc --version',
];

/** Shell metacharacters or destructive patterns that must never auto-approve as read-only or blind sandbox-auto. */
const SHELL_CHAIN_OR_REDIRECT = /[><|;&`\n\r]|\$\(|\$\{/;
const DESTRUCTIVE_SHELL_PATTERN = /(?:^|\s)(?:sudo|rm\s+-[a-z]*r[a-z]*f|rm\s+-[a-z]*f[a-z]*r|mkfs|dd\s+if=|chmod\s+-R\s+777|git\s+push\s+.*--force|git\s+reset\s+--hard\s+HEAD~|curl\s+[^|]*\|\s*(?:sh|bash|zsh))/i;

export function isSafeReadOnlyShellCommand(command: string): boolean {
  const trimmed = command.trim();
  if (trimmed.length === 0 || SHELL_CHAIN_OR_REDIRECT.test(trimmed)) return false;
  if (/\bfind\b.*\s(?:-exec|-execdir|-delete|-ok)\b/.test(trimmed)) return false;
  return SAFE_READONLY_SHELL_PREFIXES.some(prefix =>
    trimmed === prefix || trimmed.startsWith(`${prefix} `),
  );
}

export function isDestructiveShellCommand(command: string): boolean {
  return DESTRUCTIVE_SHELL_PATTERN.test(command.trim());
}

function globMatch(pattern: string, value: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '__DOUBLE_STAR__')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '.')
    .replace(/__DOUBLE_STAR__/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(value);
}

function extractTargetForRule(toolName: string, input: JsonValue): string {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return '';
  const rec = input as Record<string, unknown>;
  if (toolName === 'shell' || toolName === 'task_start') {
    return typeof rec.command === 'string' ? rec.command.trim() : '';
  }
  for (const key of ['path', 'filePath', 'outputPath', 'texPath', 'url', 'query']) {
    if (typeof rec[key] === 'string') return rec[key].trim();
  }
  return '';
}

function matchesRule(rule: PermissionRule, toolName: string, input: JsonValue): boolean {
  if (!globMatch(rule.tool, toolName)) return false;
  if (!rule.pattern) return true;
  const target = extractTargetForRule(toolName, input);
  if (target === '') return false;
  return target === rule.pattern || target.startsWith(rule.pattern) || globMatch(rule.pattern, target);
}

/** Suggests a smart default pattern when the user clicks "Allow similar for session / rule". */
export function suggestRulePattern(toolName: string, input: JsonValue): string | undefined {
  const target = extractTargetForRule(toolName, input);
  if (!target) return undefined;
  if (toolName === 'shell' || toolName === 'task_start') {
    const parts = target.split(/\s+/);
    if (parts.length >= 2 && (parts[0] === 'git' || parts[0] === 'pnpm' || parts[0] === 'npm' || parts[0] === 'cargo' || parts[0] === 'python3')) {
      return `${parts[0]} ${parts[1]}*`;
    }
    return parts[0] ? `${parts[0]}*` : undefined;
  }
  if (WORKSPACE_EDIT_TOOLS.has(toolName) || toolName === 'web_search' || toolName === 'web_fetch') {
    return undefined;
  }
  return target;
}

/**
 * Manages 4-tier session permission modes (`plan` | `ask` | `auto-edit` | `sandbox-auto`)
 * plus session-scoped and persistent allow/deny rules.
 */
export class PermissionManager {
  readonly #path: string;
  readonly #sessionRules = new Map<string, PermissionRule[]>();
  #state: StoredPermissions;

  constructor(dataDir: string) {
    this.#path = join(dataDir, 'permissions-v1.json');
    this.#state = { version: 1, defaultMode: 'ask', sessionModes: {}, persistentRules: [] };
    if (existsSync(this.#path)) {
      try {
        this.#state = StoredPermissionsSchema.parse(JSON.parse(readFileSync(this.#path, 'utf8')));
      } catch {
        // Ignore corrupt/legacy file and keep safe defaults.
      }
    }
  }

  #save(): void {
    const dir = dirname(this.#path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.#path}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(this.#state, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, this.#path);
  }

  getPolicy(sessionId: string): SessionPermissionPolicy {
    const mode = this.#state.sessionModes[sessionId] ?? this.#state.defaultMode;
    return {
      mode,
      sessionRules: [...(this.#sessionRules.get(sessionId) ?? [])],
      persistentRules: [...this.#state.persistentRules],
    };
  }

  setMode(sessionId: string, mode: PermissionMode): SessionPermissionPolicy {
    this.#state = {
      ...this.#state,
      sessionModes: { ...this.#state.sessionModes, [sessionId]: mode },
    };
    this.#save();
    return this.getPolicy(sessionId);
  }

  addRule(sessionId: string, input: {
    readonly effect: 'allow' | 'deny';
    readonly tool: string;
    readonly pattern?: string;
    readonly scope: 'session' | 'persistent';
    readonly note?: string;
  }): SessionPermissionPolicy {
    const rule: PermissionRule = {
      id: `perm_${randomUUID().slice(0, 12)}`,
      effect: input.effect,
      tool: input.tool,
      ...(input.pattern ? { pattern: input.pattern } : {}),
      scope: input.scope,
      createdAt: Date.now(),
      ...(input.note ? { note: input.note } : {}),
    };
    if (input.scope === 'session') {
      const list = this.#sessionRules.get(sessionId) ?? [];
      this.#sessionRules.set(sessionId, [...list, rule]);
    } else {
      this.#state = {
        ...this.#state,
        persistentRules: [...this.#state.persistentRules, rule],
      };
      this.#save();
    }
    return this.getPolicy(sessionId);
  }

  removeRule(sessionId: string, ruleId: string): SessionPermissionPolicy {
    const sessionList = this.#sessionRules.get(sessionId);
    if (sessionList) {
      this.#sessionRules.set(sessionId, sessionList.filter(r => r.id !== ruleId));
    }
    const nextPersistent = this.#state.persistentRules.filter(r => r.id !== ruleId);
    if (nextPersistent.length !== this.#state.persistentRules.length) {
      this.#state = { ...this.#state, persistentRules: nextPersistent };
      this.#save();
    }
    return this.getPolicy(sessionId);
  }

  deleteSession(sessionId: string): void {
    this.#sessionRules.delete(sessionId);
    if (sessionId in this.#state.sessionModes) {
      const nextModes = { ...this.#state.sessionModes };
      delete nextModes[sessionId];
      this.#state = { ...this.#state, sessionModes: nextModes };
      this.#save();
    }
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
    const shellCmd = isShell ? extractTargetForRule(input.toolName, input.input) : '';
    const safeReadOnlyShell = isShell && isSafeReadOnlyShellCommand(shellCmd);

    // 2. Plan mode: strictly read-only (blocks all mutating tools without prompting).
    if (policy.mode === 'plan') {
      if (meta.readOnly || safeReadOnlyShell || !input.definitionRequiresApproval) {
        return decide({ kind: 'allow' }, 'plan_read');
      }
      return decide({
        kind: 'deny',
        reason: `当前会话处于「只读规划 (Plan)」模式，已阻止变更操作 ${input.toolName}。请切换到「询问」「自动编辑」或「沙箱全自动」模式后再执行写入。`,
      }, 'plan_block');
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

    // 6. Sandbox-Auto mode: auto-approve sandboxed edits, shell, web, browser & goals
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
    };
  }
}
