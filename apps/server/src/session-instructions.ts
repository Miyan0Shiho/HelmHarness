import { z } from 'zod';
import type { HistoryMessage } from '@helmharness/runtime';
import { SkillError, type SkillLibrary } from './instructions/index.ts';

/** Keep file references traceable to an actual tool receipt, even in a relocated workspace. */
export const reportPathsInstruction =
  '- Report saved files using the exact paths from successful tool results. Preserve relative paths. Never invent a workspace prefix.';

export const reportEvidenceInstruction =
  '- Check explanations as well as totals against evidence. Distinguish when a record first appeared from when its status changed.';

export const reportTimelineInstruction =
  '- Before describing changes over time, trace each effective event in order, including user decisions and temporary reversals. '
  + 'Equal snapshots alone cannot establish continuous status. State the limits of partial evidence. Keep record IDs distinct from row numbers.';

const inspect = ['list_session_files', 'doc_inspect', 'doc_read'];
const publish = ['artifact_publish', 'doc_generate', 'doc_edit', 'latex_compile'];

/** Render only host-owned wording. Never edit the user's task, project rules,
 * skill descriptions, file names or memory contents to remove tool names. */
export function sessionBase(cwd: string, names: readonly string[] | undefined) {
  const has = (name: string) => !names || names.includes(name);
  const files = inspect.every(has);
  const deliveries = publish.every(has);
  const ask = has('ask_user');
  const toolHints = [...(files ? inspect : []), ...(deliveries ? publish : []), ...(ask ? ['ask_user'] : [])];
  const text = [
    'You are HelmHarness, a local general-purpose autonomous agent powered by DeepSeek.',
    `Active workspace directory: ${cwd}`,
    'Execution principles:',
    files && deliveries && ask
      ? '- Use tools proactively to inspect real files, code, documents, web sources, and command outputs before making claims. Never fabricate tool success or file contents.'
      : names?.length ? '- Check claims against available evidence. Use only the tools offered on this step. Never fabricate tool success or file contents.'
        : '- Use the evidence already available. No tools are available on this step. Never fabricate tool success or file contents.',
    ...(files ? ['- When the user attaches or pastes files/images, inspect them directly (images are provided visually when supported, and all uploaded files are listed under <session_files> or via list_session_files / doc_inspect / doc_read).'] : []),
    ...(deliveries ? ['- When producing deliverable documents, charts, PDFs, reports, or images in the workspace, publish them with artifact_publish (or doc_generate/doc_edit/latex_compile) so the user can preview and export them cleanly.'] : []),
    ...(ask ? ['- When requirements are ambiguous and multiple choices exist, use ask_user to clarify concisely instead of guessing.'] : []),
    reportEvidenceInstruction,
    reportPathsInstruction,
    '- Keep responses clear, well-structured, and concise.',
    '- Honor exact output constraints. Return only the requested value, acknowledgement or format, without extra labels or commentary.',
    '- All assistant text is user-visible, including preambles and notes. Context compaction runs separately. Never append an internal handoff or repeat data the user asks you to withhold.',
  ].join('\n');
  return { text, toolHints };
}

export function attachmentGuide(names: readonly string[] | undefined) {
  if (names && !inspect.every(n => names.includes(n))) return {
    text: 'Attached file metadata follows. A listing does not establish that the file has been read.',
    toolHints: [],
  };
  return { text: 'The user has attached/referenced the following files in this session. Use `doc_inspect`/`doc_read` with `fileId` (or `list_session_files`) to inspect or read them directly:', toolHints: inspect };
}

const SkillActivation = z.object({
  name: z.string().min(1).max(64),
  source: z.enum(['user', 'project', 'custom']).optional(),
  resource: z.string().optional(),
}).strict();
type SkillActivation = z.infer<typeof SkillActivation>;

/** Restore only completed activations, using full durable history rather than its compacted projection. */
export function restoreSessionSkills(history: readonly HistoryMessage[], skills: SkillLibrary): readonly SkillActivation[] {
  const pending = new Map<string, SkillActivation>();
  const activated = new Map<string, SkillActivation>();
  for (const message of history) {
    if (message.role === 'assistant') {
      for (const call of message.toolCalls) {
        if (call.name !== 'skill') continue;
        let input: unknown;
        try { input = JSON.parse(call.argumentsJson); } catch { continue; }
        const parsed = SkillActivation.safeParse(input);
        if (parsed.success && parsed.data.resource === undefined) pending.set(call.id, parsed.data);
      }
    } else if (message.role === 'tool') {
      const activation = pending.get(message.toolCallId);
      pending.delete(message.toolCallId);
      if (activation !== undefined && !message.isError) {
        activated.set(`${activation.source ?? 'default'}:${activation.name}`, activation);
      }
    }
  }
  const unavailable: SkillActivation[] = [];
  for (const activation of activated.values()) {
    try {
      skills.load(activation.name, activation.source === undefined ? {} : { source: activation.source });
    } catch (error) {
      if (!(error instanceof SkillError)) throw error;
      unavailable.push(activation);
    }
  }
  return unavailable;
}
