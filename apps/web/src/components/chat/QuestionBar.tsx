import { useEffect, useMemo, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  HelpCircle,
  Send,
} from 'lucide-react';
import { clsx } from 'clsx';
import type { PendingQuestionPrompt, QuestionAnswerItem } from '../../api/types.ts';
import { describeError } from '../../api/client.ts';
import { formatElapsed } from '../../lib/format.ts';
import { useElapsedMs } from '../../lib/use-elapsed.ts';
import { Button } from '../ui/primitives.tsx';

interface DraftAnswer {
  readonly selected: readonly string[];
  readonly customText: string;
}

function isAnswered(draft: DraftAnswer | undefined): boolean {
  if (!draft) return false;
  return draft.selected.length > 0 || draft.customText.trim() !== '';
}

export function QuestionBar({
  prompts,
  onSubmit,
}: {
  readonly prompts: readonly PendingQuestionPrompt[];
  readonly onSubmit: (
    questionId: string,
    body:
      | { readonly action: 'answer'; readonly answers: readonly QuestionAnswerItem[] }
      | { readonly action: 'dismiss'; readonly note?: string },
  ) => Promise<void>;
}) {
  const current = prompts[0] ?? null;
  const [stepIdx, setStepIdx] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, DraftAnswer>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const waitingMs = useElapsedMs(current?.createdAt ?? null, current !== null);

  useEffect(() => {
    setStepIdx(0);
    setDrafts({});
    setError(null);
  }, [current?.questionId]);

  const questions = current?.questions ?? [];
  const safeStep = questions.length > 0 ? Math.min(stepIdx, questions.length - 1) : 0;
  const activeQ = questions[safeStep] ?? null;

  const answeredCount = useMemo(() => {
    return questions.filter(q => isAnswered(drafts[q.id])).length;
  }, [questions, drafts]);

  const toggleOption = (qId: string, label: string, multiSelect: boolean) => {
    setDrafts(prev => {
      const existing = prev[qId] ?? { selected: [], customText: '' };
      if (multiSelect) {
        const exists = existing.selected.includes(label);
        return {
          ...prev,
          [qId]: {
            ...existing,
            selected: exists
              ? existing.selected.filter(x => x !== label)
              : [...existing.selected, label],
          },
        };
      }
      return {
        ...prev,
        [qId]: {
          ...existing,
          selected: existing.selected[0] === label ? [] : [label],
        },
      };
    });
  };

  const setCustomText = (qId: string, value: string) => {
    setDrafts(prev => {
      const existing = prev[qId] ?? { selected: [], customText: '' };
      return {
        ...prev,
        [qId]: { ...existing, customText: value },
      };
    });
  };

  // Number keys 1-8 quickly toggle options when not typing in an input
  useEffect(() => {
    if (!current || !activeQ) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA') return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const num = Number(e.key);
      if (Number.isInteger(num) && num >= 1 && num <= activeQ.options.length) {
        e.preventDefault();
        toggleOption(activeQ.id, activeQ.options[num - 1]!.label, activeQ.multiSelect);
      } else if (e.key === 'ArrowRight' && safeStep < questions.length - 1) {
        e.preventDefault();
        setStepIdx(s => Math.min(questions.length - 1, s + 1));
      } else if (e.key === 'ArrowLeft' && safeStep > 0) {
        e.preventDefault();
        setStepIdx(s => Math.max(0, s - 1));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [current, activeQ, safeStep, questions.length]);

  if (!current || !activeQ) return null;

  const activeDraft = drafts[activeQ.id] ?? { selected: [], customText: '' };
  const isMultiQuestion = questions.length > 1;
  const isLastStep = safeStep === questions.length - 1;
  const allAnswered = answeredCount === questions.length;
  const canSubmit = answeredCount > 0 && !busy;

  const handleSubmitAnswers = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      const answers: QuestionAnswerItem[] = questions.map(q => {
        const d = drafts[q.id] ?? { selected: [], customText: '' };
        const trimmed = d.customText.trim();
        return {
          id: q.id,
          selected: d.selected,
          ...(trimmed ? { customText: trimmed } : {}),
        };
      });
      await onSubmit(current.questionId, { action: 'answer', answers });
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDismiss = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(current.questionId, { action: 'dismiss' });
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      data-question-bar
      data-question-id={current.questionId}
      className="mx-auto w-full max-w-[800px] mb-2.5 rounded-[10px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-surface)] shadow-[var(--hh-shadow-md)] overflow-hidden hh-animate-in"
    >
      <div className="flex">
        {/* Precision Blue Detent Edge — clearly distinct from Amber Approval */}
        <div className="w-[2.5px] shrink-0 bg-[var(--hh-link)]" />
        <div className="flex-1 min-w-0 px-4 py-3 space-y-2.5">
          {/* Header Row */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <HelpCircle className="w-3.5 h-3.5 text-[var(--hh-link)] shrink-0" />
              <span className="text-[13px] font-semibold text-[var(--hh-text-primary)] truncate">
                {current.title || (isMultiQuestion ? `需要确认 ${questions.length} 个问题` : '需要你的确认')}
              </span>
              {activeQ.multiSelect && (
                <span className="px-1.5 py-0.5 rounded-[4px] bg-[var(--hh-link-bg)] text-[11px] font-medium text-[var(--hh-link)] shrink-0">
                  可多选
                </span>
              )}
            </div>
            {isMultiQuestion && (
              <span className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums shrink-0">
                已答 {answeredCount} / {questions.length}
              </span>
            )}
          </div>

          {/* Multi-Question Horizontal Stepper Tabs */}
          {isMultiQuestion && (
            <div
              role="tablist"
              aria-label="问题切换"
              className="flex items-center gap-1 overflow-x-auto no-scrollbar pb-0.5"
              data-question-tabs
            >
              {questions.map((q, idx) => {
                const active = idx === safeStep;
                const done = isAnswered(drafts[q.id]);
                const tabLabel = q.header || `问题 ${idx + 1}`;
                return (
                  <button
                    key={q.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    data-question-tab={q.id}
                    onClick={() => setStepIdx(idx)}
                    className={clsx(
                      'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[6px] text-[12px] shrink-0 cursor-pointer transition-colors',
                      active
                        ? 'bg-[var(--hh-link-bg)] text-[var(--hh-link)] font-medium'
                        : done
                          ? 'text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)]'
                          : 'text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-secondary)] hover:bg-[var(--hh-bg-hover)]',
                    )}
                  >
                    <span className="tabular-nums text-[11px] opacity-75">{idx + 1}.</span>
                    <span className="truncate max-w-[120px]">{tabLabel}</span>
                    {done && <Check className="w-3 h-3 text-[var(--hh-link)] shrink-0" strokeWidth={2.4} />}
                  </button>
                );
              })}
            </div>
          )}

          {/* Active Question Prompt */}
          <div className="text-[13px] font-medium text-[var(--hh-text-primary)] leading-snug" data-question-text>
            {activeQ.question}
          </div>

          {/* Interactive Option Rows */}
          <div className="space-y-1.5" role={activeQ.multiSelect ? 'group' : 'radiogroup'}>
            {activeQ.options.map((opt, idx) => {
              const selected = activeDraft.selected.includes(opt.label);
              return (
                <button
                  key={opt.label}
                  type="button"
                  data-question-option={`${activeQ.id}:${idx}`}
                  aria-pressed={selected}
                  onClick={() => toggleOption(activeQ.id, opt.label, activeQ.multiSelect)}
                  className={clsx(
                    'w-full flex items-start gap-2.5 px-3 py-2 rounded-[7px] border text-left cursor-pointer transition-colors',
                    selected
                      ? 'border-[var(--hh-link-border)] bg-[var(--hh-link-bg)]'
                      : 'border-[var(--hh-border)] bg-[var(--hh-bg-subtle)] hover:border-[var(--hh-border-strong)] hover:bg-[var(--hh-bg-hover)]',
                  )}
                >
                  {/* Radio / Checkbox Indicator — instant tactile detent */}
                  <span
                    className={clsx(
                      'mt-[2px] flex items-center justify-center w-4 h-4 shrink-0 border',
                      activeQ.multiSelect ? 'rounded-[4px]' : 'rounded-full',
                      selected
                        ? 'border-[var(--hh-link)] bg-[var(--hh-link)] text-white'
                        : 'border-[var(--hh-border-strong)] bg-[var(--hh-bg-surface)]',
                    )}
                  >
                    {selected && <Check className="w-2.5 h-2.5" strokeWidth={3} />}
                  </span>

                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-[13px] font-medium text-[var(--hh-text-primary)]">
                        {opt.label}
                      </span>
                      {opt.recommended && (
                        <span className="px-1.5 py-[1px] rounded-[4px] bg-[var(--hh-link-bg)] text-[10px] font-medium text-[var(--hh-link)]">
                          推荐
                        </span>
                      )}
                    </div>
                    {opt.description && (
                      <div className="text-[12px] text-[var(--hh-text-tertiary)] mt-0.5 leading-snug">
                        {opt.description}
                      </div>
                    )}
                  </div>

                  <span className="text-[11px] font-mono text-[var(--hh-text-tertiary)] opacity-60 shrink-0 tabular-nums mt-0.5">
                    {idx + 1}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Optional Custom Free-Text Supplement */}
          {activeQ.allowCustom && (
            <div>
              <input
                type="text"
                data-question-custom={activeQ.id}
                value={activeDraft.customText}
                onChange={e => setCustomText(activeQ.id, e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    if (!isLastStep) setStepIdx(s => s + 1);
                    else if (canSubmit) void handleSubmitAnswers();
                  }
                }}
                placeholder="或输入自定义回答 / 补充说明（可选）…"
                className="w-full h-8 px-2.5 rounded-[7px] border border-[var(--hh-border)] bg-[var(--hh-bg-canvas)] text-[12px] text-[var(--hh-text-primary)] placeholder:text-[var(--hh-text-tertiary)] focus:outline-none focus:border-[var(--hh-link)] transition-colors"
              />
            </div>
          )}

          {error && (
            <div role="alert" className="text-[12px] text-[var(--hh-err)]">
              {error}
            </div>
          )}

          {/* Footer: Waiting Timer + Multi-Question Nav + Unified Submit */}
          <div className="flex items-center justify-between gap-2 pt-0.5">
            <span className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">
              {waitingMs !== null && waitingMs >= 3000 ? `等待回复 · ${formatElapsed(waitingMs)}` : '等待回复'}
            </span>

            <div className="flex items-center gap-1.5">
              <Button
                size="xs"
                variant="ghost"
                data-question-dismiss
                disabled={busy}
                onClick={() => { void handleDismiss(); }}
              >
                跳过
              </Button>

              {isMultiQuestion && safeStep > 0 && (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={() => setStepIdx(s => Math.max(0, s - 1))}
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                  上一题
                </Button>
              )}

              {isMultiQuestion && !isLastStep && !allAnswered ? (
                <Button
                  size="xs"
                  variant="primary"
                  data-question-next
                  disabled={busy}
                  onClick={() => setStepIdx(s => Math.min(questions.length - 1, s + 1))}
                >
                  下一题
                  <ChevronRight className="w-3.5 h-3.5" />
                </Button>
              ) : (
                <>
                  {isMultiQuestion && !isLastStep && (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() => setStepIdx(s => Math.min(questions.length - 1, s + 1))}
                    >
                      下一题
                    </Button>
                  )}
                  <Button
                    size="xs"
                    variant="primary"
                    data-question-submit
                    disabled={!canSubmit}
                    onClick={() => { void handleSubmitAnswers(); }}
                  >
                    <Send className="w-3 h-3" />
                    <span>
                      {busy
                        ? '提交中…'
                        : isMultiQuestion && !allAnswered
                          ? `提交回答 (${answeredCount}/${questions.length})`
                          : '提交回答'}
                    </span>
                  </Button>
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
