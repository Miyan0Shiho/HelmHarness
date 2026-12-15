import { z } from 'zod';
import type { ToolDefinition, ToolRegistry } from '@helmharness/runtime';
import type { QuestionManager } from './manager.ts';
import type { QuestionItem } from './types.ts';

const OptionSchema = z.object({
  label: z.string().trim().min(1).max(160),
  description: z.string().trim().max(300).optional(),
  recommended: z.boolean().optional(),
});

const QuestionItemSchema = z.object({
  id: z.string().trim().min(1).max(64).optional(),
  header: z.string().trim().max(40).optional(),
  question: z.string().trim().min(1).max(600),
  multiSelect: z.boolean().optional(),
  allowCustom: z.boolean().optional(),
  options: z.array(OptionSchema).min(2).max(8),
});

const AskUserInputSchema = z.object({
  title: z.string().trim().max(120).optional(),
  questions: z.array(QuestionItemSchema).min(1).max(6),
});

const ASK_USER_DEFINITION: ToolDefinition = {
  name: 'ask_user',
  description:
    'Ask the user one or more structured clarifying questions simultaneously (supports single-select, multi-select, recommended options, and custom free-text input). Use when design choices, scope, or preferences need explicit user decisions before proceeding.',
  requiresApproval: false,
  inputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'Optional short heading for this decision group.' },
      questions: {
        type: 'array',
        minItems: 1,
        maxItems: 6,
        description: 'One or more questions to present together.',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Short stable identifier (e.g. q1, storage).' },
            header: { type: 'string', description: 'Short tab label (2-8 chars) shown when asking multiple questions.' },
            question: { type: 'string', description: 'Clear question text.' },
            multiSelect: { type: 'boolean', description: 'Allow selecting multiple options (default false).' },
            allowCustom: { type: 'boolean', description: 'Allow custom free-text input in addition to options (default true).' },
            options: {
              type: 'array',
              minItems: 2,
              maxItems: 8,
              items: {
                type: 'object',
                properties: {
                  label: { type: 'string' },
                  description: { type: 'string' },
                  recommended: { type: 'boolean' },
                },
                required: ['label'],
              },
            },
          },
          required: ['question', 'options'],
        },
      },
    },
    required: ['questions'],
  },
};

export function createQuestionTools(
  manager: QuestionManager,
  context: { readonly sessionId: string },
): ToolRegistry {
  return {
    list() {
      return [ASK_USER_DEFINITION];
    },
    async prepare(call, input) {
      if (call.name !== 'ask_user') {
        throw new Error(`Unknown tool: ${call.name}`);
      }
      AskUserInputSchema.parse(input);
      return { call, input };
    },
    async execute(prepared, execContext) {
      if (prepared.call.name !== 'ask_user') {
        return { content: `Unknown tool: ${prepared.call.name}`, isError: true };
      }
      const parsed = AskUserInputSchema.parse(prepared.input);
      const normalizedQuestions: QuestionItem[] = parsed.questions.map((q, idx) => ({
        id: q.id || `q${idx + 1}`,
        ...(q.header === undefined ? {} : { header: q.header }),
        question: q.question,
        multiSelect: q.multiSelect ?? false,
        allowCustom: q.allowCustom ?? true,
        options: q.options.map(opt => ({
          label: opt.label,
          ...(opt.description === undefined ? {} : { description: opt.description }),
          ...(opt.recommended === undefined ? {} : { recommended: opt.recommended }),
        })),
      }));

      const resolution = await manager.ask({
        sessionId: context.sessionId,
        runId: execContext.runId,
        toolCallId: execContext.toolCallId,
        ...(parsed.title === undefined ? {} : { title: parsed.title }),
        questions: normalizedQuestions,
        signal: execContext.signal,
      });

      if (resolution.action === 'dismiss') {
        return {
          content: JSON.stringify(
            {
              status: 'dismissed',
              ...(resolution.note ? { note: resolution.note } : {}),
            },
            null,
            2,
          ),
          isError: false,
        };
      }

      const byId = new Map(resolution.answers.map(a => [a.id, a]));
      const structuredAnswers = normalizedQuestions.map(q => {
        const ans = byId.get(q.id);
        return {
          id: q.id,
          question: q.question,
          selected: ans?.selected ?? [],
          ...(ans?.customText ? { customText: ans.customText } : {}),
        };
      });

      return {
        content: JSON.stringify(
          {
            status: 'answered',
            answers: structuredAnswers,
          },
          null,
          2,
        ),
        isError: false,
      };
    },
  };
}
