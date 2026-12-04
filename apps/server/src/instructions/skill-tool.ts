import { z } from 'zod';
import type {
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
import {
  SkillError,
  type SkillLibrary,
  type SkillSource,
} from './skills.ts';

const SkillInput = z.object({
  name: z.string().min(1).max(64),
  source: z.enum(['user', 'project', 'custom']).optional(),
  resource: z.string().min(1).max(4096).optional(),
}).strict();

const SKILL_SCHEMA: JsonObject = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', description: 'Skill name from the available-skills catalog.' },
    source: {
      type: 'string',
      enum: ['user', 'project', 'custom'],
      description: 'Optional source used to disambiguate a duplicate skill name.',
    },
    resource: {
      type: 'string',
      description: 'Optional path relative to the skill directory; reads that resource instead of activating the skill.',
    },
  },
  required: ['name'],
};

const SKILL_DEFINITION: ToolDefinition = {
  name: 'skill',
  description:
    'Load a discovered Agent Skill by name, or read one of its resources. Loading returns the SKILL.md body, '
    + 'reports its source and relative resource paths, and keeps it active for this session across context compaction. '
    + 'Pass resource to read a file inside the skill directory without activating the body.',
  inputSchema: SKILL_SCHEMA,
  requiresApproval: false,
};

const SKILL_RECEIPT_DEFINITION: ToolDefinition = {
  ...SKILL_DEFINITION,
  description:
    'Load a discovered Agent Skill by name, or read one of its resources. Loading returns an activation receipt '
    + '(name, source and relative resource paths) without repeating the body; the active body is injected into '
    + 'instructions on the next model step and re-injected after context compaction. Pass resource to read a file '
    + 'inside the skill directory.',
};

interface PreparedSkill {
  readonly name: string;
  readonly source?: SkillSource;
  readonly resource?: string;
}

function parseInput(input: JsonValue): z.infer<typeof SkillInput> {
  const parsed = SkillInput.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(issue =>
      issue.path.length === 0 ? issue.message : issue.path.join('.') + ': ' + issue.message,
    );
    throw new ToolInputError('skill input does not match its schema.', issues);
  }
  return parsed.data;
}

function errorResult(message: string): ToolResult {
  return { content: message, isError: true };
}

function cancelled(): ToolResult {
  return errorResult('Skill loading was cancelled; no skill was activated.');
}

function formatLoad(skill: ReturnType<SkillLibrary['load']>, includeBody: boolean): string {
  const lines = [
    'Loaded skill "' + skill.name + '" (source: ' + skill.source + '; directory: ' + skill.directory + ').',
    includeBody
      ? 'This skill is active for the current session and its full body is re-injected after context compaction.'
      : 'This skill is active for the current session. The body is intentionally not repeated here; it is injected '
        + 'into instructions before the next model step and re-injected after context compaction.',
    'Resource paths are relative to the skill directory:',
  ];
  if (skill.resources.length === 0) lines.push('- (no resources)');
  else for (const resource of skill.resources) lines.push('- ' + resource);
  if (skill.resourcesTruncated) lines.push('(resource listing truncated)');
  if (skill.truncated) lines.push('(the active skill body was truncated at the configured limit)');
  if (includeBody) lines.push('', '--- SKILL.md ---', skill.body);
  return lines.join('\n');
}

function formatResource(resource: ReturnType<SkillLibrary['readResource']>): string {
  return [
    'Resource "' + resource.path + '" of skill "' + resource.skill + '" (source: ' + resource.source
      + '; directory: ' + resource.directory + ').',
    '--- ' + resource.path + ' ---',
    resource.content,
  ].join('\n');
}

export type SkillActivationResult = 'body' | 'receipt';

export interface CreateSkillToolRegistryOptions {
  readonly skills: SkillLibrary;
  /** Optional existing registry whose tools are exposed alongside skill. */
  readonly base?: ToolRegistry;
  /**
   * 'body' (default) returns the loaded SKILL.md body in the tool result.
   * 'receipt' activates the skill but returns only metadata and resource paths,
   * leaving the body to the next instruction step and avoiding duplicate text
   * in durable tool history. Resource reads always return content.
   */
  readonly activationResult?: SkillActivationResult;
}

/**
 * Composable tool registry: delegates every non-skill call to the base
 * registry and adds one read-only skill tool. Preparation resolves the skill
 * but never activates it; execution re-resolves and checks cancellation before
 * changing session state.
 */
export class SkillToolRegistry implements ToolRegistry {
  readonly #skills: SkillLibrary;
  readonly #base: ToolRegistry | undefined;
  readonly #activationResult: SkillActivationResult;
  readonly #definition: ToolDefinition;
  readonly #prepared = new Map<string, PreparedSkill>();

  constructor(options: CreateSkillToolRegistryOptions) {
    this.#skills = options.skills;
    this.#base = options.base;
    this.#activationResult = options.activationResult ?? 'body';
    if (this.#activationResult !== 'body' && this.#activationResult !== 'receipt') {
      throw new ToolInputError("activationResult must be 'body' or 'receipt'.", ['activationResult']);
    }
    this.#definition = this.#activationResult === 'receipt' ? SKILL_RECEIPT_DEFINITION : SKILL_DEFINITION;
    if (options.base?.list().some(definition => definition.name === SKILL_DEFINITION.name) === true) {
      throw new ToolInputError('The base registry already defines a skill tool.', ['base']);
    }
  }

  list(): readonly ToolDefinition[] {
    return [...(this.#base?.list() ?? []), this.#definition];
  }

  async prepare(call: ToolCall, input: JsonValue): Promise<PreparedToolCall> {
    if (call.name !== SKILL_DEFINITION.name) {
      if (this.#base === undefined) throw new ToolInputError('Unknown tool: ' + call.name + '.', ['name']);
      return this.#base.prepare(call, input);
    }
    const parsed = parseInput(input);
    try {
      this.#skills.resolve(parsed.name, parsed.source);
    } catch (error) {
      if (error instanceof SkillError) throw new ToolInputError(error.message, ['name']);
      throw error;
    }
    const state: PreparedSkill = {
      name: parsed.name,
      ...(parsed.source === undefined ? {} : { source: parsed.source }),
      ...(parsed.resource === undefined ? {} : { resource: parsed.resource }),
    };
    this.#prepared.set(call.id, state);
    const normalized: JsonObject = { name: state.name };
    if (state.source !== undefined) normalized.source = state.source;
    if (state.resource !== undefined) normalized.resource = state.resource;
    return { call, input: normalized };
  }

  async execute(prepared: PreparedToolCall, context: ToolExecutionContext): Promise<ToolResult> {
    if (prepared.call.name !== SKILL_DEFINITION.name) {
      if (this.#base === undefined) throw new ToolInputError('Unknown tool: ' + prepared.call.name + '.', ['name']);
      return this.#base.execute(prepared, context);
    }
    const state = this.#prepared.get(context.toolCallId);
    if (state === undefined) throw new ToolInputError('Tool call was not prepared by this registry.', []);
    if (prepared.call.id !== context.toolCallId || prepared.call.name !== SKILL_DEFINITION.name) {
      throw new ToolInputError('Prepared tool call does not match its execution context.', []);
    }
    try {
      const parsed = parseInput(prepared.input);
      if (parsed.name !== state.name || (parsed.source ?? null) !== (state.source ?? null)
        || (parsed.resource ?? null) !== (state.resource ?? null)) {
        throw new ToolInputError('Prepared input changed after schema validation.', ['name']);
      }
      if (context.signal.aborted) return cancelled();
      try {
        if (state.resource === undefined) {
          const skill = this.#skills.load(state.name, {
            ...(state.source === undefined ? {} : { source: state.source }),
            signal: context.signal,
          });
          if (context.signal.aborted) return cancelled();
          return {
            content: formatLoad(skill, this.#activationResult === 'body'),
            isError: false,
          };
        }
        const resource = this.#skills.readResource(state.name, state.resource, {
          ...(state.source === undefined ? {} : { source: state.source }),
          signal: context.signal,
        });
        if (context.signal.aborted) return cancelled();
        return { content: formatResource(resource), isError: false };
      } catch (error) {
        if (error instanceof SkillError) {
          if (error.code === 'CANCELLED') return cancelled();
          return errorResult(error.code + ': ' + error.message);
        }
        throw error;
      }
    } finally {
      this.#prepared.delete(context.toolCallId);
    }
  }
}

export function createSkillToolRegistry(options: CreateSkillToolRegistryOptions): SkillToolRegistry {
  return new SkillToolRegistry(options);
}
