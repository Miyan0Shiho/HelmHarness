import type { JsonObject, JsonValue } from '../../src/domain/json.js';
import type { ToolCall } from '../../src/domain/messages.js';
import type {
  PreparedToolCall,
  ToolDefinition,
  ToolExecutionContext,
  ToolRegistry,
  ToolResult,
} from '../../src/ports/tools.js';

export interface FakeToolOptions {
  readonly description?: string;
  readonly inputSchema?: JsonObject;
  readonly requiresApproval?: boolean;
  readonly prepareError?: Error;
  readonly run: (input: JsonValue, context: ToolExecutionContext) => ToolResult | Promise<ToolResult>;
}

interface FakeTool {
  readonly definition: ToolDefinition;
  readonly options: FakeToolOptions;
}

const ANY_OBJECT_SCHEMA: JsonObject = {
  type: 'object',
  additionalProperties: true,
};

export class ScriptedTools implements ToolRegistry {
  readonly tools = new Map<string, FakeTool>();
  readonly executions: Array<{ readonly name: string; readonly input: JsonValue }> = [];
  readonly prepares: Array<{ readonly name: string; readonly input: JsonValue }> = [];
  readonly trace: string[] = [];

  add(name: string, options: FakeToolOptions): void {
    this.tools.set(name, {
      definition: {
        name,
        description: options.description ?? `Fake tool ${name}`,
        inputSchema: options.inputSchema ?? ANY_OBJECT_SCHEMA,
        requiresApproval: options.requiresApproval ?? false,
      },
      options,
    });
  }

  list(): readonly ToolDefinition[] {
    return [...this.tools.values()].map((tool) => tool.definition);
  }

  async prepare(call: ToolCall, input: JsonValue): Promise<PreparedToolCall> {
    this.prepares.push({ name: call.name, input });
    this.trace.push(`prepare:${call.name}`);
    const tool = this.tools.get(call.name);
    if (tool?.options.prepareError !== undefined) throw tool.options.prepareError;
    return { call, input };
  }

  async execute(
    prepared: PreparedToolCall,
    context: ToolExecutionContext,
  ): Promise<ToolResult> {
    const tool = this.tools.get(prepared.call.name);
    if (tool === undefined) throw new Error(`Unknown tool ${prepared.call.name}`);
    this.executions.push({ name: prepared.call.name, input: prepared.input });
    this.trace.push(`execute:${prepared.call.name}`);
    return tool.options.run(prepared.input, context);
  }
}
