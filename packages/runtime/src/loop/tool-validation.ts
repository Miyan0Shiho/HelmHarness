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

    let reason: string | null;
    try {
      reason = schemaError(definition, getValidator(definition), input);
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

    if (reason !== null) {
      invalid.set(call.id, reason);
      continue;
    }

    valid.push({ call, definition, input });
  }

  return { valid, invalid, fatal: null };
}

function schemaError(definition: ToolDefinition, validate: ValidateFunction, input: JsonValue): string | null {
  return validate(input) ? null
    : `arguments do not match the schema of "${definition.name}": ${formatAjvErrors(validate.errors)}`;
}

/** A hook can replace arguments, but cannot waive the original input contract.
 * Keep a private copy across policy, approval and adapter awaits. */
export function checkedHookInput(
  definition: ToolDefinition,
  replacement: JsonValue,
): { input: JsonValue } | { reason: string } {
  try {
    const input = structuredClone(replacement);
    if (isJsonValue(input)) {
      const reason = schemaError(definition, getValidator(definition), input);
      return reason === null ? { input } : { reason };
    }
  } catch {
    // Non-cloneable and cyclic values are not JSON arguments.
  }
  return { reason: 'arguments contain a non-JSON value' };
}

function getValidator(definition: ToolDefinition): ValidateFunction {
  const cached = validatorCache.get(definition);
  if (cached !== undefined) return cached;
  const validator = ajv.compile(definition.inputSchema);
  // A Promise is truthy even when validation eventually rejects. The input
  // contract is synchronous and must be settled before any tool admission.
  if ('$async' in validator && validator.$async) throw new Error('Async tool schemas are unsupported.');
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
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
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

