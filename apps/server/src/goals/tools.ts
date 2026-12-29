import { z } from 'zod';
import type {
  DiagnosticPort,
  JsonObject,
  JsonValue,
  PreparedToolCall,
  ToolCall,
  ToolDefinition,
  ToolExecutionContext,
  ToolRegistry,
  ToolResult,
} from '@helmharness/runtime';
import { ToolInputError } from '@helmharness/runtime';
import { GoalStoreError, type GoalRecord, type GoalUpdateAction } from './types.ts';
import type { GoalStore } from './store.ts';

const EvidenceInput = z.object({
  kind: z.string().trim().min(1).max(100),
  summary: z.string().trim().min(1).max(2000),
  details: z.string().max(8000).optional(),
}).strict();

const CreateInput = z.object({
  objective: z.string().trim().min(1).max(4000),
  userRequest: z.string().trim().min(1).max(4000),
  maxRounds: z.number().int().min(1).max(1000).optional(),
}).strict();

const GetInput = z.object({}).strict();

const UpdateInput = z.object({
  goalId: z.string().min(1).max(256),
  expectedRevision: z.number().int().positive(),
  action: z.enum(['edit', 'progress', 'blocked', 'pause', 'resume', 'complete']),
  objective: z.string().trim().min(1).max(4000).optional(),
  note: z.string().trim().min(1).max(2000).optional(),
  reason: z.string().trim().min(1).max(2000).optional(),
  summary: z.string().trim().min(1).max(4000).optional(),
  evidence: z.array(EvidenceInput).max(20).optional(),
}).strict().superRefine((value, context) => {
  if (value.action === 'edit' && value.objective === undefined) {
    context.addIssue({ code: 'custom', path: ['objective'], message: 'edit requires objective' });
  }
  if (value.action === 'progress' && value.note === undefined) {
    context.addIssue({ code: 'custom', path: ['note'], message: 'progress requires note' });
  }
  if (value.action === 'blocked' && value.reason === undefined) {
    context.addIssue({ code: 'custom', path: ['reason'], message: 'blocked requires reason' });
  }
  if (value.action === 'complete') {
    if (value.summary === undefined) {
      context.addIssue({ code: 'custom', path: ['summary'], message: 'complete requires a result summary' });
    }

  }
});

const CREATE_SCHEMA: JsonObject = {
  type: 'object',
  additionalProperties: false,
  properties: {
    objective: { type: 'string', minLength: 1, maxLength: 4000, description: 'The concrete outcome to pursue across turns, stated as a finishable objective.' },
    userRequest: { type: 'string', minLength: 1, maxLength: 4000, description: 'The user\'s explicit request that authorizes a persistent goal. Never invent it from an ordinary task.' },
    maxRounds: { type: 'integer', minimum: 1, maximum: 1000, description: 'Visible continuation budget (default 20).' },
  },
  required: ['objective', 'userRequest'],
};

const GET_SCHEMA: JsonObject = {
  type: 'object',
  additionalProperties: false,
  properties: {},
  required: [],
};

const UPDATE_SCHEMA: JsonObject = {
  type: 'object',
  additionalProperties: false,
  properties: {
    goalId: { type: 'string', description: 'Goal id returned by get_goal.' },
    expectedRevision: { type: 'integer', minimum: 1, description: 'Revision returned by get_goal; stale writes are rejected.' },
    action: {
      type: 'string',
      enum: ['edit', 'progress', 'blocked', 'pause', 'resume', 'complete'],
      description: 'Lifecycle action. complete needs summary and at least one evidence entry.',
    },
    objective: { type: 'string', description: 'Replacement objective for action=edit.' },
    note: { type: 'string', description: 'Progress note for action=progress.' },
    reason: { type: 'string', description: 'Blocking reason for action=blocked.' },
    summary: { type: 'string', description: 'Outcome summary for action=complete.' },
    evidence: {
      type: 'array',
      maxItems: 20,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', description: 'Evidence kind, for example test, command, artifact, review.' },
          summary: { type: 'string', description: 'What was verified and the observed result.' },
          details: { type: 'string', description: 'Optional command, path or excerpt.' },
        },
        required: ['kind', 'summary'],
      },
      description: 'Verification evidence for action=complete.',
    },
  },
  required: ['goalId', 'expectedRevision', 'action'],
};

/**
 * Optional production hook for real autonomous continuation. The tool layer
 * never arms a driver itself: without this control the store still works but
 * the result must report armed=false instead of pretending a round will run.
 */
export interface GoalControlOutcome {
  readonly armed: boolean;
  readonly detail?: string | undefined;
}

export interface GoalToolControl {
  /** Called after create_goal persisted an active goal. Return the real arm result. */
  readonly onCreated?: (goal: GoalRecord) => Promise<GoalControlOutcome> | GoalControlOutcome;
  /** Return the actual resume result. An exhausted blocker stays blocked and must remain disarmed. */
  readonly onResumed?: (goal: GoalRecord) => Promise<GoalControlOutcome> | GoalControlOutcome;
}

export interface GoalContinuationState {
  readonly configured: boolean;
  readonly armed: boolean;
  readonly detail?: string | undefined;
  readonly error?: string | undefined;
}

const DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: 'create_goal',
    description: 'Create one persistent goal for this session ONLY when the user explicitly asks to pursue an objective across turns. Do not create a goal for an ordinary task, question or one-off request. A session can have at most one unfinished goal (active, paused or blocked). Paused does not free the slot: call get_goal, then update_goal action=resume to continue it, or action=complete with evidence to finish it before creating another.',
    inputSchema: CREATE_SCHEMA,
    requiresApproval: false,
  },
  {
    name: 'get_goal',
    description: 'Read the current unfinished goal for this session, including its revision, status, continuation budget and recorded evidence. Returns goal: null when none exists.',
    inputSchema: GET_SCHEMA,
    requiresApproval: false,
  },
  {
    name: 'update_goal',
    description: 'Revise the session goal with compare-and-set revision checks. Record progress, mark a blocker, pause/resume, edit the objective, or mark complete. Never mark complete without concrete outcome and verification evidence; status alone is not achievement.',
    inputSchema: UPDATE_SCHEMA,
    requiresApproval: false,
  },
];

const DEFINITION_BY_NAME = new Map(DEFINITIONS.map(definition => [definition.name, definition]));

function parseInput<T>(schema: z.ZodType<T>, tool: string, input: JsonValue): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(issue =>
      issue.path.length === 0 ? issue.message : issue.path.join('.') + ': ' + issue.message,
    );
    throw new ToolInputError(tool + ' input does not match its schema.', issues);
  }
  return parsed.data;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorResult(error: unknown): ToolResult {
  if (error instanceof GoalStoreError) {
    return {
      content: JSON.stringify({
        error: { code: error.code, message: error.message, details: error.details },
      }),
      isError: true,
    };
  }
  return {
    content: JSON.stringify({ error: { code: 'GOAL_STORE_FAILURE', message: messageOf(error) } }),
    isError: true,
  };
}

function successResult(value: unknown): ToolResult {
  return { content: JSON.stringify(value), isError: false };
}

function updateAction(input: z.infer<typeof UpdateInput>): GoalUpdateAction {
  switch (input.action) {
    case 'edit':
      if (input.objective === undefined) throw new ToolInputError('update_goal edit requires objective.', ['objective']);
      return { kind: 'edit', objective: input.objective };
    case 'progress':
      if (input.note === undefined) throw new ToolInputError('update_goal progress requires note.', ['note']);
      return { kind: 'progress', note: input.note };
    case 'blocked':
      if (input.reason === undefined) throw new ToolInputError('update_goal blocked requires reason.', ['reason']);
      return { kind: 'blocked', reason: input.reason };
    case 'pause':
      return { kind: 'pause' };
    case 'resume':
      return { kind: 'resume' };
    case 'complete':
      if (input.summary === undefined) {
        throw new ToolInputError('update_goal complete requires a result summary.', ['summary']);
      }
      // Missing or empty evidence intentionally reaches the store so the
      // model receives the structured GOAL_EVIDENCE_REQUIRED contract.
      return { kind: 'complete', summary: input.summary, evidence: input.evidence ?? [] };
  }
}

/**
 * Three session-scoped tools backed by the independent GoalStore.
 *
 * The session id comes from ToolExecutionContext, never from model input, so a
 * run cannot read or mutate another session's goal.
 */
export class GoalToolRegistry implements ToolRegistry {
  readonly #store: GoalStore;
  readonly #control: GoalToolControl | null;

  readonly #diagnostics: DiagnosticPort | undefined;

  constructor(store: GoalStore, control?: GoalToolControl, diagnostics?: DiagnosticPort) {
    this.#store = store;
    this.#diagnostics = diagnostics;
    this.#control = control ?? null;
  }

  list(): readonly ToolDefinition[] {
    return DEFINITIONS;
  }

  async prepare(call: ToolCall, input: JsonValue): Promise<PreparedToolCall> {
    switch (call.name) {
      case 'create_goal':
        return { call, input: parseInput(CreateInput, call.name, input) as unknown as JsonValue };
      case 'get_goal':
        return { call, input: parseInput(GetInput, call.name, input) as unknown as JsonValue };
      case 'update_goal':
        return { call, input: parseInput(UpdateInput, call.name, input) as unknown as JsonValue };
      default:
        throw new ToolInputError('Unknown goal tool ' + call.name + '.', ['name']);
    }
  }

  // A successful turn can contain a rejected compare-and-set. Preserve the
  // revision actually returned by the authoritative store, never the note.
  #operation(context: ToolExecutionContext, input: z.infer<typeof UpdateInput> | null,
    result: GoalRecord | null, failure?: unknown): void {
    try {
      const error = failure instanceof GoalStoreError ? failure : null;
      const id = result?.goalId ?? input?.goalId;
      const revision = result?.revision ?? error?.details['currentRevision'];
      this.#diagnostics?.record({ sessionId: context.sessionId, runId: context.runId }, 'control.changed', e => ({
        control: 'goal_tool', call: e.ref(context.toolCallId), goal: id ? e.ref(id) : null,
        action: input?.action ?? 'read', expected: input?.expectedRevision ?? null,
        revision: typeof revision === 'number' && Number.isSafeInteger(revision) ? revision : null,
        outcome: failure !== undefined ? 'rejected' : result === null ? 'empty'
          : input && result.revision !== input.expectedRevision ? 'stored' : 'read',
        code: failure !== undefined ? error?.code ?? 'GOAL_STORE_FAILURE' : null,
      }));
    } catch { /* Never let an optional observer change the tool outcome. */ }
  }

  async execute(prepared: PreparedToolCall, context: ToolExecutionContext): Promise<ToolResult> {
    try {
      switch (prepared.call.name) {
        case 'create_goal': {
          const input = parseInput(CreateInput, prepared.call.name, prepared.input);
          const goal = this.#store.create({
            sessionId: context.sessionId,
            objective: input.objective,
            sourceRequest: input.userRequest,
            ...(input.maxRounds === undefined ? {} : { maxRounds: input.maxRounds }),
          });
          const continuation = await this.#runControl('onCreated', goal);
          return successResult({ goal, continuation });
        }
        case 'get_goal': {
          parseInput(GetInput, prepared.call.name, prepared.input);
          const goal = this.#store.getOpen(context.sessionId);
          this.#operation(context, null, goal);
          return successResult({ goal });
        }
        case 'update_goal': {
          const input = parseInput(UpdateInput, prepared.call.name, prepared.input);
          let goal: GoalRecord;
          try {
            goal = this.#store.update({
              sessionId: context.sessionId,
              goalId: input.goalId,
              expectedRevision: input.expectedRevision,
              action: updateAction(input),
            });
          } catch (error) {
            this.#operation(context, input, null, error);
            throw error;
          }
          this.#operation(context, input, goal);
          if (input.action !== 'resume') return successResult({ goal });
          const continuation = await this.#runControl('onResumed', goal);
          return successResult({ goal, continuation });
        }
        default:
          return errorResult(new ToolInputError('Unknown goal tool ' + prepared.call.name + '.', ['name']));
      }
    } catch (error) {
      return errorResult(error);
    }
  }

  async #runControl(
    hook: 'onCreated' | 'onResumed',
    goal: GoalRecord,
  ): Promise<GoalContinuationState> {
    if (this.#control === null) {
      return {
        configured: false,
        armed: false,
        detail: 'No continuation control configured; the goal is stored only and no round will run.',
      };
    }
    const callback = this.#control[hook];
    if (callback === undefined) {
      return {
        configured: true,
        armed: false,
        detail: 'The configured goal control has no ' + hook + ' hook; no round will run.',
      };
    }
    try {
      const outcome = await callback(goal);
      return {
        configured: true,
        armed: outcome.armed,
        ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
      };
    } catch (error) {
      return {
        configured: true,
        armed: false,
        detail: 'Goal control ' + hook + ' failed; the stored goal is not armed.',
        error: messageOf(error),
      };
    }
  }
}

export function createGoalTools(store: GoalStore, control?: GoalToolControl, diagnostics?: DiagnosticPort): ToolRegistry {
  return new GoalToolRegistry(store, control, diagnostics);
}

export { DEFINITIONS as GOAL_TOOL_DEFINITIONS, DEFINITION_BY_NAME as GOAL_TOOL_DEFINITIONS_BY_NAME };
