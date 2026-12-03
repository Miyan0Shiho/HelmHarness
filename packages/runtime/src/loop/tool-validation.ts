import { Ajv, type ValidateFunction } from 'ajv';
import type { JsonValue } from '../domain/json.js';
import type { ToolCall } from '../domain/messages.js';
import { RuntimeError } from '../domain/errors.js';
import type { ToolDefinition } from '../ports/tools.js';

const ajv = new Ajv({
  allErrors: true,
  strict: false,
  validateSchema: true,
  allowUnionTypes: true,
});

const validatorCache = new WeakMap<ToolDefinition, ValidateFunction>();

export interface ValidatedToolCall {
  readonly call: ToolCall;
  readonly definition: ToolDefinition;
  readonly input: JsonValue;
}

export interface ToolValidationResult {
  readonly valid: readonly ValidatedToolCall[];
  /** toolCallId -> human-readable reason; these calls must not be executed. */
  readonly invalid: ReadonlyMap<string, string>;
  /** Non-null when a tool definition itself is broken; the run must fail. */
  readonly fatal: RuntimeError | null;
}

/**
 * Validates a complete tool-call group before any approval or side effect:
 * unique ids (within the group and against durable history), complete JSON,
 * known tool name, and JSON Schema conformance.
 */
export function validateToolCalls(
  calls: readonly ToolCall[],
  tools: readonly ToolDefinition[],
  existingToolCallIds: ReadonlySet<string>,
): ToolValidationResult {
  const toolsByName = new Map<string, ToolDefinition>();
  for (const tool of tools) {
    if (toolsByName.has(tool.name)) {
      return {
        valid: [],
        invalid: new Map(),
        fatal: new RuntimeError('TOOL_SCHEMA_INVALID', `Tool name "${tool.name}" is registered twice`),
      };
    }
    toolsByName.set(tool.name, tool);
  }

  const counts = new Map<string, number>();
  for (const call of calls) counts.set(call.id, (counts.get(call.id) ?? 0) + 1);

  const valid: ValidatedToolCall[] = [];
  const invalid = new Map<string, string>();

  for (const call of calls) {
    if ((counts.get(call.id) ?? 0) > 1) {
      invalid.set(call.id, `tool call id "${call.id}" appears more than once in this turn`);
      continue;
    }
    if (existingToolCallIds.has(call.id)) {
      invalid.set(call.id, `tool call id "${call.id}" was already used earlier in this session`);
      continue;
    }

    let input: JsonValue;
    try {
      input = parseJsonValue(call.argumentsJson);
    } catch (error) {
      invalid.set(
        call.id,
        `arguments are not complete JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }

    const definition = toolsByName.get(call.name);
    if (definition === undefined) {
      invalid.set(call.id, `unknown tool "${call.name}"`);
      continue;
    }

    let validate: ValidateFunction;
    try {
      validate = getValidator(definition);
    } catch (error) {
      return {
        valid,
        invalid,
        fatal: new RuntimeError(
          'TOOL_SCHEMA_INVALID',
          `Tool "${definition.name}" has an invalid JSON Schema: ${error instanceof Error ? error.message : String(error)}`,
        ),
      };
    }

    if (!validate(input)) {
      invalid.set(
        call.id,
        `arguments do not match the schema of "${definition.name}": ${formatAjvErrors(validate.errors)}`,
      );
      continue;
    }

    valid.push({ call, definition, input });
  }

  return { valid, invalid, fatal: null };
}

function getValidator(definition: ToolDefinition): ValidateFunction {
  const cached = validatorCache.get(definition);
  if (cached !== undefined) return cached;
  const validator = ajv.compile(definition.inputSchema);
  validatorCache.set(definition, validator);
  return validator;
}

function parseJsonValue(text: string): JsonValue {
  if (text.trim() === '') throw new Error('empty arguments');
  const value: unknown = JSON.parse(text);
  if (!isJsonValue(value)) throw new Error('arguments contain a non-JSON value');
  return value;
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null) return true;
  if (typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => isJsonValue(item));
  if (typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).every((item) => isJsonValue(item));
  }
  return false;
}

function formatAjvErrors(errors: ValidateFunction['errors']): string {
  if (errors === null || errors === undefined || errors.length === 0) return 'no details';
  return errors
    .slice(0, 8)
    .map((error) => `${error.instancePath === '' ? '/' : error.instancePath} ${error.message ?? 'is invalid'}`)
    .join('; ');
}

export function collectHistoricalToolCallIds(messages: readonly import('../domain/messages.js').HistoryMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const call of message.toolCalls) ids.add(call.id);
    }
  }
  return ids;
}

