import { z } from 'zod';
import type { JsonValue, PreparedToolCall, ToolCall, ToolDefinition, ToolExecutionContext, ToolRegistry, ToolResult } from '@helmharness/runtime';
import { ToolInputError } from '@helmharness/runtime';
import { runJavaScript } from './javascript.ts';

const Input = z.object({
  code: z.string().min(1).max(65_536),
  timeoutMs: z.number().int().min(10).max(120_000).optional(),
}).strict();

const definition: ToolDefinition = {
  name: 'run_code', requiresApproval: false,
  description: 'Execute a stateless JavaScript async function body (top-level await and return). '
    + 'Use await tools.<tool_name>(args) or tools.call(name,args) with the same schemas as direct calls. '
    + 'Tool results have content, isError, and optional structuredContent/contentBlocks; failures reject with toolResult. '
    + 'Use loops and Promise.all to combine tools and filter data before returning it. '
    + 'Only return values and console.log/inspect output enter model context; child calls remain audited and individually approved. '
    + 'No Node.js, imports, filesystem or network globals. No persistent variables. Calls, memory, CPU and output are bounded; '
    + 'elapsed timeout includes approval waits. Unawaited admitted calls are drained, never detached. Recursive run_code is forbidden.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['code'], properties: {
      code: { type: 'string', minLength: 1, maxLength: 65_536 },
      timeoutMs: { type: 'integer', minimum: 10, maximum: 120_000 },
    },
  },
};

export function createCodeModeTools(): ToolRegistry {
  const preparedInputs = new WeakMap<PreparedToolCall, z.infer<typeof Input>>();
  return {
    list: () => [definition],
    async prepare(call: ToolCall, input: JsonValue) {
      if (call.name !== definition.name) throw new ToolInputError('Unknown JavaScript tool.', ['name']);
      const parsed = Input.safeParse(input);
      if (!parsed.success) throw new ToolInputError('run_code requires JavaScript code and an optional timeoutMs (10–120000).', ['code']);
      const prepared = { call, input };
      preparedInputs.set(prepared, parsed.data);
      return prepared;
    },
    async execute(prepared: PreparedToolCall, context: ToolExecutionContext): Promise<ToolResult> {
      const input = preparedInputs.get(prepared);
      if (input === undefined) throw new ToolInputError('Code was not prepared by this registry.', []);
      if (context.invokeTool === undefined) return { content: 'Runtime programmatic dispatch is unavailable.', isError: true };
      return runJavaScript({ code: input.code, timeoutMs: input.timeoutMs ?? 30_000, context });
    },
  };
}
