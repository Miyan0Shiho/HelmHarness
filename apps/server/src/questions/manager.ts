import { randomUUID } from 'node:crypto';
import {
  QuestionError,
  type PendingQuestionPrompt,
  type QuestionItem,
  type QuestionManagementApi,
  type QuestionResolution,
} from './types.ts';

interface PendingEntry {
  readonly prompt: PendingQuestionPrompt;
  readonly resolve: (value: QuestionResolution) => void;
  readonly reject: (reason?: unknown) => void;
}

export type QuestionEvent =
  | { readonly kind: 'asked'; readonly prompt: PendingQuestionPrompt }
  | { readonly kind: 'rejected'; readonly prompt: PendingQuestionPrompt; readonly reason: string;
      readonly answers: number; readonly filled: number; readonly unmatched: number; readonly duplicate: number }
  | { readonly kind: 'resolved'; readonly prompt: PendingQuestionPrompt;
      readonly action: 'answer' | 'dismiss' | 'cancelled'; readonly answers: number; readonly filled: number;
      readonly unmatched: number; readonly duplicate: number; readonly waitMs: number };

function replyCounts(prompt: PendingQuestionPrompt, resolution?: QuestionResolution) {
  const answers = resolution?.action === 'answer' ? resolution.answers : [];
  // Match the tool's last-value map, including the Web client's blank entries.
  const submitted = new Map(answers.map(a => [a.id, a]));
  let filled = 0;
  let unmatched = submitted.size;
  for (const question of prompt.questions) {
    const item = submitted.get(question.id);
    if (!item) continue;
    unmatched--;
    if (item.selected.some(x => x.trim()) || item.customText?.trim()) filled++;
  }
  return { answers: answers.length, filled, unmatched, duplicate: answers.length - submitted.size };
}

export class QuestionManager implements QuestionManagementApi {
  readonly #pending = new Map<string, PendingEntry>();
  readonly #listeners = new Set<(event: QuestionEvent) => void>();

  subscribe(listener: (event: QuestionEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  #emit(event: QuestionEvent): void {
    for (const listener of this.#listeners) {
      try { listener(event); } catch { /* isolate subscriber errors */ }
    }
  }

  listPending(sessionId: string): PendingQuestionPrompt[] {
    const list: PendingQuestionPrompt[] = [];
    for (const entry of this.#pending.values()) {
      if (entry.prompt.sessionId === sessionId) list.push(entry.prompt);
    }
    list.sort((a, b) => a.createdAt - b.createdAt);
    return list;
  }

  ask(input: {
    readonly sessionId: string;
    readonly runId: string;
    readonly toolCallId: string;
    readonly title?: string;
    readonly questions: readonly QuestionItem[];
    readonly signal: AbortSignal;
  }): Promise<QuestionResolution> {
    if (input.signal.aborted) {
      return Promise.reject(input.signal.reason ?? new Error('Question aborted.'));
    }

    const questionId = randomUUID();
    const prompt: PendingQuestionPrompt = {
      questionId,
      sessionId: input.sessionId,
      runId: input.runId,
      toolCallId: input.toolCallId,
      ...(input.title === undefined ? {} : { title: input.title }),
      questions: input.questions,
      createdAt: Date.now(),
    };

    const started = performance.now();
    return new Promise<QuestionResolution>((resolve, reject) => {
      let settled = false;
      const cleanup = (resolution?: QuestionResolution) => {
        if (settled) return;
        settled = true;
        this.#pending.delete(questionId);
        input.signal.removeEventListener('abort', onAbort);
        this.#emit({ kind: 'resolved', prompt, action: resolution?.action ?? 'cancelled',
          waitMs: Math.round((performance.now() - started) * 100) / 100, ...replyCounts(prompt, resolution) });
      };

      const onAbort = () => {
        cleanup();
        reject(input.signal.reason ?? new Error('Question cancelled.'));
      };

      this.#pending.set(questionId, {
        prompt,
        resolve: value => {
          cleanup(value);
          resolve(value);
        },
        reject: err => {
          cleanup();
          reject(err);
        },
      });

      input.signal.addEventListener('abort', onAbort, { once: true });
      // Emit AFTER inserting into #pending so any immediate SSE-triggered GET sees it with zero race.
      this.#emit({ kind: 'asked', prompt });
    });
  }

  resolve(questionId: string, resolution: QuestionResolution): PendingQuestionPrompt {
    const entry = this.#pending.get(questionId);
    if (entry === undefined) {
      throw new QuestionError('QUESTION_NOT_FOUND', '该询问已结束或不再等待回复。', 409);
    }
    if (resolution.action === 'answer') {
      const counts = replyCounts(entry.prompt, resolution);
      const invalidChoice = resolution.answers.some(answer => {
        const item = entry.prompt.questions.find(q => q.id === answer.id);
        return !item || (!item.multiSelect && answer.selected.length > 1) ||
          (!item.allowCustom && !!answer.customText?.trim()) ||
          new Set(answer.selected).size !== answer.selected.length ||
          answer.selected.some(value => !item.options.some(o => o.label === value));
      });
      const reason = counts.unmatched ? 'unknown_item' : counts.duplicate ? 'duplicate_item' :
        invalidChoice ? 'invalid_choice' : !counts.filled ? 'empty_answer' : null;
      if (reason) {
        this.#emit({ kind: 'rejected', prompt: entry.prompt, reason, ...counts });
        throw new QuestionError('QUESTION_INVALID_RESPONSE', '回答与当前问题不匹配或为空，请核对后重新提交。');
      }
    }
    entry.resolve(resolution);
    return entry.prompt;
  }

  cancelSession(sessionId: string): void {
    for (const [id, entry] of this.#pending.entries()) {
      if (entry.prompt.sessionId === sessionId) {
        this.#pending.delete(id);
        entry.reject(new Error('Session closed.'));
      }
    }
  }

  close(): void {
    for (const [id, entry] of this.#pending.entries()) {
      this.#pending.delete(id);
      entry.reject(new Error('Service closed.'));
    }
    this.#listeners.clear();
  }
}
