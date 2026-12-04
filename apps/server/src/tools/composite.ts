import type {
  JsonValue,
  PreparedToolCall,
  ToolCall,
  ToolDefinition,
  ToolExecutionContext,
  ToolRegistry,
  ToolResult,
} from '@helmharness/runtime';
import { ToolInputError } from '@helmharness/runtime';

/**
 * A registry composed from independent tool providers (filesystem, process,
 * MCP, browser, desktop). The composite owns only routing:
 *
 * - duplicate tool names are rejected up front, so the Runtime's approval and
 *   schema checks always see one definition per name;
 * - the constructor and list() are the only snapshot points. prepare() uses
 *   the last snapshot unchanged, so one Runtime turn validates against the
 *   same definitions it prepared with; a provider registering or changing a
 *   tool mid-turn cannot swap the route under an already-open turn;
 * - prepare() records the exact provider and its prepared object on the
 *   returned value, so execute() never routes by call id alone. A call id may
 *   be reused by another provider (or by a rebuilt turn) without cross-wiring;
 * - the execution context (including the abort signal) is forwarded unchanged,
 *   so approval, start events and cancellation remain Runtime-owned.
 */
const COMPOSITE_PREPARED = Symbol('helmharness.composite-prepared');

interface PreparedRoute {
  readonly owner: CompositeToolRegistry;
  readonly registry: ToolRegistry;
  readonly inner: PreparedToolCall;
}

export class CompositeToolRegistry implements ToolRegistry {
  readonly #registries: readonly ToolRegistry[];
  #routes = new Map<string, ToolRegistry>();
  #definitions: ToolDefinition[] = [];

  constructor(registries: readonly ToolRegistry[]) {
    if (!Array.isArray(registries)) {
      throw new ToolInputError('Composite registries must be an array.', ['registries']);
    }
    this.#registries = [...registries];
    this.#refresh();
  }

  list(): readonly ToolDefinition[] {
    this.#refresh();
    return this.#definitions;
  }

  async prepare(call: ToolCall, input: JsonValue): Promise<PreparedToolCall> {
    // Deliberately no #refresh(): list()/the constructor own snapshot
    // boundaries. Refreshing here could route a call against a definition
    // different from the one the Runtime validated for this turn.
    const registry = this.#routes.get(call.name);
    if (registry === undefined) {
      throw new ToolInputError('No composed registry provides tool "' + call.name + '".', ['name']);
    }
    const inner = await registry.prepare(call, input);
    if (inner.call.id !== call.id || inner.call.name !== call.name) {
      throw new ToolInputError(
        'Composed registry "' + call.name + '" returned a different tool call.',
        ['name'],
      );
    }
    const prepared: PreparedToolCall = { call: inner.call, input: inner.input };
    Object.defineProperty(prepared, COMPOSITE_PREPARED, {
      value: { owner: this, registry, inner } satisfies PreparedRoute,
      enumerable: false,
      configurable: false,
      writable: false,
    });
    return prepared;
  }

  async execute(prepared: PreparedToolCall, context: ToolExecutionContext): Promise<ToolResult> {
    const route = Reflect.get(prepared, COMPOSITE_PREPARED) as PreparedRoute | undefined;
    if (route === undefined || route.owner !== this) {
      throw new ToolInputError(
        'Prepared tool call did not come from this composite registry.',
        [],
      );
    }
    if (prepared.call.id !== context.toolCallId) {
      throw new ToolInputError(
        'Prepared tool call does not match its execution context.',
        ['toolCallId'],
      );
    }
    return route.registry.execute(route.inner, context);
  }

  #refresh(): void {
    const routes = new Map<string, ToolRegistry>();
    const definitions: ToolDefinition[] = [];
    for (const registry of this.#registries) {
      for (const definition of registry.list()) {
        if (routes.has(definition.name)) {
          throw new ToolInputError(
            'Duplicate tool name "' + definition.name + '" in the composite registry.',
            ['name'],
          );
        }
        routes.set(definition.name, registry);
        definitions.push(definition);
      }
    }
    this.#routes = routes;
    this.#definitions = definitions;
  }
}

export function createCompositeTools(registries: readonly ToolRegistry[]): CompositeToolRegistry {
  return new CompositeToolRegistry(registries);
}
