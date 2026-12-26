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
