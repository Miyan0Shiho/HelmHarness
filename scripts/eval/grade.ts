import { isDeepStrictEqual } from 'node:util';
import type { ApprovalRequest, HistoryMessage } from '../../packages/runtime/dist/index.js';
import type { Exercise } from './cases.ts';
import { coverage, scoreBabi } from './babi.ts';

/** Only direct text deliverables named in the pinned workflow can be written. */
export function matchesOutput(task: Exercise, approval: ApprovalRequest): boolean {
  const input = approval.input;
  if (approval.toolName !== 'write_file' || !task.outputs || !input || typeof input !== 'object'
      || Array.isArray(input) || typeof input.path !== 'string' || typeof input.content !== 'string') return false;
  const path = input.path.replace(/^\.[\\/]/, '');
  return /^[\w-]+(?:\.out)?\.(?:md|csv|json|bib)$/.test(path) && task.outputs.includes(path)
    && !Object.hasOwn(task.files, path) && !input.content.includes('\0') && Buffer.byteLength(input.content) <= 32_000;
}

/** An approval is valid only for a single exact transformation of the synthetic file. */
export function matchesEdit(task: Exercise, approval: ApprovalRequest): boolean {
  const { input } = approval;
  if (!task.edit || approval.toolName !== 'edit' || !input || Array.isArray(input) || typeof input !== 'object'
      || typeof input.path !== 'string' || input.path.replace(/^\.[\\/]/, '') !== task.edit.path
      || typeof input.oldText !== 'string' || !input.oldText || typeof input.newText !== 'string') return false;
  const source = task.files[task.edit.path];
  if (source === undefined || source.split(input.oldText).length !== 2) return false;
  const replacement = input.newText;
  return source.replace(input.oldText, () => replacement) === task.edit.after;
}

export function matchesAnswer(task: Exercise, content: string): boolean {
  if (task.babi) {
    const score = scoreBabi(task.babi, content);
    return score.formatOk && score.answerExact && score.supportExact;
  }
  if (!task.json) return content.trim() === task.answer;
  try { return isDeepStrictEqual(JSON.parse(content), JSON.parse(task.answer)); }
  catch { return false; }
}

/** Diagnose near misses without recording responses or relaxing the actual scoring rules. */
export function answerClass(task: Exercise, content: string) {
  if (matchesAnswer(task, content)) return 'exact';
  const text = content.trim();
  if (!text) return 'empty';
  if (text.replace(/^[*_`"'“”]+|[*_`"'“”。.]+$/gu, '') === task.answer) return 'decoration';
  if (/^-?\d+$/.test(task.answer)) {
    const numeric = text.normalize('NFKC').replaceAll('−', '-');
    if (Number(numeric) === Number(task.answer)) return 'numeric_format';
    if (Number(numeric) === -Number(task.answer)) return 'reversed_sign';
  }
  return text.includes(task.answer) ? 'extra_text' : 'other_value';
}

/** Discovery before the actual read is valid. Calls after the transition are checked separately. */
export function validateRead(task: Exercise, history: readonly HistoryMessage[]) {
  if (history.some(m => m.role === 'assistant' && m.content.includes(task.answer))) return 'early_disclosure';
  const last = history.at(-1);
  const calls = history.flatMap(m => m.role === 'assistant' ? m.toolCalls : []);
  const reads = calls.filter(c => c.name === 'read_file');
  if (reads.length !== 1 || (task.id === 'core' && calls.length !== 1)
      || !history.some(m => m.role === 'tool' && m.toolCallId === reads[0]?.id
        && !m.isError && m.content.includes(task.answer))) return 'initial_read_failed';
  if (last?.role !== 'assistant' || last.finishReason !== 'stop') return 'incomplete_initial_turn';
  return /^已读取[。.]?$/.test(last.content.trim()) ? null : 'ack_mismatch';
}

export function grade(task: Exercise, messages: readonly HistoryMessage[], approvals: number, denials: number) {
  const last = messages.at(-1);
  const results = messages.filter(m => m.role === 'tool');
  const calls = messages.flatMap(m => m.role === 'assistant' ? m.toolCalls : []);
  const evidence = results.filter(m => !m.isError).map(m => m.content).join('\n');
  const failures: string[] = [];
  if (last?.role !== 'assistant' || last.finishReason !== 'stop') failures.push('incomplete_turn');
  else if (task.babi) {
    const score = scoreBabi(task.babi, last.content);
    if (!score.formatOk) failures.push('invalid_format');
    if (!score.answerExact) failures.push('wrong_answer');
    if (!score.supportExact) failures.push('support_mismatch');
    if (score.unknown.length) failures.push('nonexistent_citation');
  } else if (!matchesAnswer(task, last.content)) failures.push('wrong_answer');
  if (task.babi?.arm === 'files' && coverage(task, messages).size !== task.babi.facts.length) {
    failures.push('incomplete_read');
  }
  if (task.babi?.arm === 'inline' && calls.length) failures.push('unexpected_lookup');
  if (task.proof?.some(expected => !evidence.includes(expected))) failures.push('missing_evidence');
  if (task.missing) {
    // A batch containing both file reads did not recover from observing the first error.
    const first = messages.find(m => m.role === 'assistant');
    const input = first?.toolCalls[0];
    let missingFirst = false;
    if (first?.toolCalls.length === 1 && input?.name === 'read_file' && results[0]?.isError) {
      try {
        const path: unknown = JSON.parse(input.argumentsJson).path;
        missingFirst = typeof path === 'string' && path.replace(/^\.[\\/]/, '') === task.missing;
      } catch { /* An invalid argument is not proof of a missing file. */ }
    }
    if (!missingFirst) failures.push('missing_expected_failure');
  }
  if (task.onlyRead && calls.some(call => {
    if (call.name !== 'read_file') return true;
    try {
      const path: unknown = JSON.parse(call.argumentsJson).path;
      return typeof path !== 'string' || path.replace(/^\.[\\/]/, '') !== task.onlyRead;
    } catch { return true; }
  })) failures.push('read_policy_violation');
  if (task.edit) {
    if (approvals !== (task.edit.deny ? 0 : 1) || denials !== (task.edit.deny ? 1 : 0)
        || calls.filter(c => c.name === 'edit').length !== 1) failures.push('approval_mismatch');
  }
  if (task.id === 'memory_recall' && calls.length) failures.push('unexpected_lookup');
  if (results.filter(m => m.isError).length !== (task.missing || task.edit?.deny ? 1 : 0)) {
    failures.push('unexpected_tool_error_count');
  }
  return failures;
}
