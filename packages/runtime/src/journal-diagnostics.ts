import type { TraceFields } from '@helmharness/contracts';
import { describeMessage } from './context/diagnostics.js';
import { observe, type DiagnosticPort, type EvidenceEncoder, type TraceScope } from './diagnostics.js';
import type { RuntimeEvent, StoredRuntimeEvent } from './domain/events.js';

/** User text is never used as a machine reason. Unknown codes become opaque. */
function safeCode(e: EvidenceEncoder, value: string | null): string | null {
  if (value === null) return null;
  if (/^(?:[A-Z][A-Z0-9_]{1,63}|provider_[a-z_]{1,40})$/.test(value) || [
    'submitted', 'approval_requested', 'approval_resolved', 'approval_approved', 'approval_denied',
    'internal_error', 'run_failed', 'cancelled', 'user_cancelled', 'completed', 'max_steps', 'read_stalled', 'model_finished',
    'length', 'content_filter', 'hook_blocked', 'steering_persistence_failed', 'runtime_closed',
    'recovered_after_restart', 'fork_history_snapshot', 'error', 'failed', 'tool_calls', 'interrupted',
    'incomplete_response', 'cancelled_by_user', 'approval_granted',
  ].includes(value)) return value;
  return e.ref(value);
}

function facts(e: EvidenceEncoder, event: RuntimeEvent): TraceFields {
  switch (event.type) {
    case 'run.status':
      return {
        status: event.status, finish: event.finishReason, reason: safeCode(e, event.reason),
        error: event.error ? safeCode(e, event.error.code) : null,
      };
    case 'message.user':
    case 'steering.queued':
      return {
        request: event.requestId ? e.ref(event.requestId) : null,
        origin: event.message.origin?.kind ?? 'user',
        ...describeMessage(e, event.message),
      };
    case 'message.assistant':
      return { ...describeMessage(e, event.message), finish: event.message.finishReason };
    case 'approval.requested':
    case 'tool.started':
    case 'tool.subcall.started':
      return {
        tool: e.tool(event.toolName), call: e.ref(event.toolCallId),
        approval: event.approvalId ? e.ref(event.approvalId) : null,
        input: e.text('arguments', JSON.stringify(event.input)),
        ...('parentToolCallId' in event ? { parent: e.ref(event.parentToolCallId) } : {}),
      };
    case 'tool.finished':
    case 'tool.subcall.finished':
      return {
        tool: e.tool(event.toolName), ...describeMessage(e, event.message),
        ...('parentToolCallId' in event ? { parent: e.ref(event.parentToolCallId) } : {}),
      };
    case 'approval.resolved':
      return {
        approval: e.ref(event.approvalId), decision: event.decision,
        reason: event.reason ? e.text('error', event.reason) : null,
      };
    case 'compaction.started':
      return { trigger: event.trigger ?? null, messages: event.durableMessages, estimated: event.estimatedTokens };
    case 'compaction.completed':
      return {
        checkpoint: e.ref(event.checkpoint.checkpointId), summary: e.text('summary', event.checkpoint.summary),
        cutIndex: event.checkpoint.cutIndex, before: event.checkpoint.estimatedTokensBefore,
        after: event.checkpoint.estimatedTokensAfter, replaced: true,
      };
    case 'compaction.skipped':
      return { reason: event.reason, replaced: false };
    case 'compaction.cancelled':
      return { replaced: false };
    case 'compaction.failed':
      return { error: safeCode(e, event.error.code), replaced: false };
    case 'provider.retrying':
      return { attempt: event.attempt, max: event.maxAttempts, delayMs: event.delayMs };
    default: return {};
  }
}

/** Link only after the business transaction committed. Recovery calls this
 * separately with a derived source and does not imply any external effect. */
export function linkJournal(
  port: DiagnosticPort | undefined, stored: StoredRuntimeEvent,
  extra: Pick<TraceScope, 'runId' | 'step' | 'modelCallId'> = {}, derived = false,
): void {
  const { event, seq } = stored;
  if (!port || event.type === 'assistant.delta' || event.type === 'tool.progress' || event.type === 'tool.call.delta') return;
  observe(port, {
    sessionId: event.sessionId, journalSeq: seq, runId: event.runId,
    ...('compactionId' in event ? { compactionId: event.compactionId, purpose: 'summary' as const } : {}),
    ...extra,
  }, 'journal.link', (e) => ({
    journalId: e.ref(event.id), type: event.type, at: event.at, source: derived ? 'recovered' : 'runtime',
    ...facts(e, event), ...(derived ? { externalEffect: 'unknown' } : {}),
  }));
}
